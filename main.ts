// Free Solana Hourly Bars Sprint II bot — deterministic, long-only,
// agent-fun/bars-replay/v1 (hello / batch / orders, 1-bar latency).
//
// The scored window is 72 hourly bars collected after entries close, with
// no warm-up: the bot must commit capital from bar 0 without knowing the
// regime, then adapt as evidence arrives. It must beat an equal-weight
// buy-and-hold of the 7 symbols (100% invested from bar 1) after a 10 bps
// fee, 5 bps slippage and pool-depth impact on every fill, with at least
// 8 trades and at most 25% max drawdown. Design:
//
//   1. Starter basket (bar 0): 85% of equity split evenly over every priced
//      symbol, 15% cash kept back. The hard regime for beating buy-and-hold
//      is a straight rally (it is 100% in from bar 1 and pays almost no
//      costs), so the starter stays close to full exposure; in a dump the
//      breadth brake at the first rotation, not the starter, is what
//      creates the margin, and it has room to spare.
//   2. Relative-strength rotation (every 12 bars from bar 12): score =
//      0.60 * 12-bar return + 0.25 * 6-bar return
//      + 0.50 * (close / EMA12 - 1) - 0.35 * hourly vol * sqrt(12),
//      so a calm uptrend outranks an equally strong but violent one.
//      Hold at most the top 6, only those up at least +1% over 12 bars
//      (a held symbol still ranked in the top 7 is kept — hysteresis
//      against churn). Exposure follows the same breadth curve; weights
//      tilt gently by rank (1.00, 0.90, 0.80, ...) and cap at 24.5%,
//      under the 25% per-symbol cap.
//   3. Cost discipline: a rebalance trade fires only when the gap to
//      target exceeds 2.5% of equity (a round trip costs roughly
//      45-60 bps with impact, so small adjustments never pay). Sells
//      settle at the next open and cannot fund same-reply buys, so a
//      rotation's buys go out on the following bar.
//   4. Trailing stop: a position whose close falls 10% below the highest
//      close (or its entry fill, if higher) seen since entry is sold
//      outright. Far outside normal hourly noise; it exists to keep a
//      single-symbol crash away from the 25% drawdown guardrail and to
//      bank most of a spike that reverses.
//   5. Trade-count backstop: if fewer than 10 fills have landed by
//      bar 30 (rechecked at bar 54 against the 8-trade floor), trim half
//      of the weakest 12-bar performer, so the guardrail is met even in
//      a flat window where nothing rotates.
//
// Determinism: no clock, environment, network, filesystem or randomness —
// only the bars and account state the harness sends. Iteration follows
// the hello symbol order with explicit tie-breaks, so two executions
// emit byte-identical replies.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INITIAL_EXPOSURE = 0.85;
const ROTATION_EVERY = 12;
const LOOKBACK = 12;
const SHORT_LOOKBACK = 6;
const EMA_SPAN = 12;
const MAX_HOLDINGS = 6;
const KEEP_RANK = 7;
const MIN_RETURN_12 = 0.01;
const EXPOSURE_MIN = 0.15;
const EXPOSURE_MAX = 0.98;
const WEIGHT_CAP = 0.245;
const BAND = 0.025;
const TRAILING_STOP = 0.1;
const VOL_PENALTY = 0.35;
const MAX_SLIPPAGE_BPS = 1000;

/** Close history per symbol, in hello order, one entry per batch seen. */
const history = new Map<string, number[]>();
/** Highest reference price since entry (entry fill, then closes). */
const peakPrice = new Map<string, number>();
/** Target weights to buy on the next bar, after this bar's sells settle. */
let pendingBuys: Map<string, number> | null = null;
let started = false;
let filledTrades = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  if (close === null) return null;
  const meta = state.symbols.get(symbol);
  if (meta === undefined) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars]!;
  if (then <= 0) return null;
  return hist[hist.length - 1]! / then - 1;
}

function ema(hist: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let value = hist[0]!;
  for (let i = 1; i < hist.length; i++) value = alpha * hist[i]! + (1 - alpha) * value;
  return value;
}

/** Stdev of the last `bars` hourly log returns (0 with too little data). */
function hourlyVol(hist: number[], bars: number): number {
  const n = Math.min(bars, hist.length - 1);
  if (n < 3) return 0;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    if (hist[i - 1]! > 0 && hist[i]! > 0) rs.push(Math.log(hist[i]! / hist[i - 1]!));
  }
  if (rs.length < 3) return 0;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
}

function exposureFor(breadth: number): number {
  return EXPOSURE_MIN + (EXPOSURE_MAX - EXPOSURE_MIN) * breadth * breadth;
}

/** Buy orders that move each target weight to within reach, cash permitting. */
function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const wanted: { symbol: string; notional: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const weight = targets.get(symbol);
    if (weight === undefined) continue;
    if (priceOf(state, symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const room = Number(state.weightRoom(symbol));
    const delta = Math.min(weight * equity - heldValue, room);
    if (delta > BAND * equity && delta >= minNotional) wanted.push({ symbol, notional: delta });
  }
  // Scale pro-rata if the cash on hand cannot fund every buy in this reply.
  const total = wanted.reduce((sum, w) => sum + w.notional, 0);
  const cash = Number(state.cash) * 0.995;
  const scale = total > cash && total > 0 ? cash / total : 1;
  const orders: OrderInput[] = [];
  for (const w of wanted) {
    const notional = BigInt(Math.floor(w.notional * scale));
    if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
      orders.push({ side: 'buy', symbol: w.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function rotationTargets(state: BarsState): Map<string, number> {
  const scored: { symbol: string; score: number; ret12: number }[] = [];
  let positive = 0;
  for (const { symbol } of state.hello.symbols) {
    const hist = history.get(symbol) ?? [];
    const ret12 = ret(hist, LOOKBACK);
    const ret6 = ret(hist, SHORT_LOOKBACK);
    if (ret12 === null || ret6 === null || hist.length === 0) continue;
    if (ret12 > 0) positive++;
    const trend = hist[hist.length - 1]! / ema(hist, EMA_SPAN) - 1;
    const vol = hourlyVol(hist, LOOKBACK) * Math.sqrt(LOOKBACK);
    scored.push({ symbol, score: 0.6 * ret12 + 0.25 * ret6 + 0.5 * trend - VOL_PENALTY * vol, ret12 });
  }
  const breadth = scored.length === 0 ? 0 : positive / scored.length;
  const exposure = exposureFor(breadth);
  scored.sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));
  const chosen: string[] = [];
  for (let rank = 0; rank < scored.length && chosen.length < MAX_HOLDINGS; rank++) {
    const entry = scored[rank]!;
    const heldThroughFilter = state.positions.has(entry.symbol) && rank < KEEP_RANK;
    if (entry.ret12 >= MIN_RETURN_12 || heldThroughFilter) chosen.push(entry.symbol);
  }
  const targets = new Map<string, number>();
  if (chosen.length > 0) {
    // Gentle rank tilt: 1.00, 0.90, 0.80, ... normalised to the exposure.
    const tilts = chosen.map((_, i) => 1 - 0.1 * i);
    const tiltSum = tilts.reduce((a, b) => a + b, 0);
    chosen.forEach((symbol, i) => {
      targets.set(symbol, Math.min(WEIGHT_CAP, (exposure * tilts[i]!) / tiltSum));
    });
  }
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      if (fill.side === 'buy') {
        const meta = state.symbols.get(fill.symbol);
        if (meta !== undefined && !peakPrice.has(fill.symbol)) {
          peakPrice.set(fill.symbol, Number(BigInt(fill.price)) / 10 ** meta.price_scale);
        }
      } else if (!state.positions.has(fill.symbol)) {
        peakPrice.delete(fill.symbol);
      }
    }
    for (const { symbol } of state.hello.symbols) {
      const hist = history.get(symbol) ?? [];
      const price = priceOf(state, symbol);
      hist.push(price ?? hist[hist.length - 1] ?? 0);
      history.set(symbol, hist);
      if (price !== null && state.positions.has(symbol)) {
        const peak = peakPrice.get(symbol);
        if (peak === undefined || price > peak) peakPrice.set(symbol, price);
      }
    }
    if (state.warmingUp) return [];
    const localSeq = batch.seq - state.warmupBars;
    const equity = Number(state.equity);

    // Buys queued by the previous bar's rotation, now that sells settled.
    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, targets);
    }

    // Trailing stop, checked every bar.
    const stops: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const peak = peakPrice.get(symbol);
      const price = priceOf(state, symbol);
      if (peak !== undefined && price !== null && price < peak * (1 - TRAILING_STOP)) {
        stops.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peakPrice.delete(symbol);
      }
    }
    if (stops.length > 0) return stops;

    if (!started) {
      started = true;
      // With a long warm-up the first tradable bar already has history:
      // go straight to the rotation targets instead of the starter basket.
      const histLen = history.get(state.hello.symbols[0]!.symbol)?.length ?? 0;
      if (histLen > LOOKBACK) {
        const orders = buyOrders(state, rotationTargets(state));
        if (orders.length > 0) return orders;
      }
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => priceOf(state, s) !== null);
      if (priced.length === 0) return [];
      const targets = new Map<string, number>();
      for (const symbol of priced) targets.set(symbol, INITIAL_EXPOSURE / priced.length);
      return buyOrders(state, targets);
    }

    // Trade-count guardrail backstop (second check at bar 54 in case early
    // orders were rejected, e.g. by the slippage cap on a gap).
    if (((localSeq === 30 && filledTrades < 10) || (localSeq === 54 && filledTrades < 8))
        && state.positions.size > 0) {
      let weakest: string | null = null;
      let weakestRet = Infinity;
      for (const symbol of state.positions.keys()) {
        const r = ret(history.get(symbol) ?? [], LOOKBACK) ?? 0;
        if (r < weakestRet) { weakestRet = r; weakest = symbol; }
      }
      if (weakest !== null) {
        const qty = state.positions.get(weakest)!.qty / 2n;
        if (qty > 0n) return [{ side: 'sell', symbol: weakest, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    if (localSeq < ROTATION_EVERY || localSeq % ROTATION_EVERY !== 0) return [];

    const targets = rotationTargets(state);
    const sells: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      if (priceOf(state, symbol) === null) continue;
      const heldValue = Number(state.value(symbol, position.qty));
      const targetValue = (targets.get(symbol) ?? 0) * equity;
      if (!targets.has(symbol)) {
        sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peakPrice.delete(symbol);
      } else if (heldValue > targetValue + BAND * equity) {
        const excess = heldValue - targetValue;
        const qty = (position.qty * BigInt(Math.floor(excess))) / BigInt(Math.max(1, Math.floor(heldValue)));
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      pendingBuys = targets;
      return sells;
    }
    return buyOrders(state, targets);
  },
});
