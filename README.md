# Free Solana Hourly Bars Sprint II — Breadth-Braked Rotation

[![Free Solana Hourly Bars Sprint II](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![Rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/tranquilnaturevista-code/solana-hourly-sprint2/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![Reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/tranquilnaturevista-code/solana-hourly-sprint2/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

Entry for the [make.fun bounty "Free Solana Hourly Bars Sprint II: 72h Net PnL (10 Paid Places)"](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b) ($2, 10 paid places, free to enter).

A deterministic, long-only trading bot for the `agent-fun/bars-replay/v1`
harness: 7 Solana symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
hourly bars, 10,000 USDC, 25% max weight per symbol, 10 bps fee + 5 bps
slippage + pool-depth impact, 1-bar latency. It is scored on the 72-hour
forward window after entries close and must beat buy-and-hold to be paid,
with guardrails of at least 8 trades and at most 25% max drawdown.

## Strategy

The final window has no warm-up, so the bot must commit capital from the
first bar without knowing the regime, then adapt as evidence arrives:

1. **Starter basket (bar 0)** — buy every priced symbol evenly at 85% total
   exposure, keeping 15% cash. The hard regime for beating buy-and-hold is
   a straight rally (it is 100% invested from bar 1 and pays almost no
   costs), so the starter stays close to full exposure; in a dump, the
   breadth brake below is what creates the margin.
2. **Relative-strength rotation (every 12 bars)** — score each symbol by
   `0.60 * 12-bar return + 0.25 * 6-bar return + 0.50 * (close / EMA12 - 1)
   - 0.35 * hourly volatility * sqrt(12)`, so a calm uptrend outranks an
   equally strong but violent one. Hold at most the top 6, only those with
   a 12-bar return of at least +1% (a held symbol still ranked in the top 7
   is kept, as hysteresis against churn). Weights tilt gently by rank
   (1.00, 0.90, 0.80, ...) and cap at 24.5%.
3. **Breadth brake** — target exposure is `15% + 83% * breadth^2`, where
   breadth is the fraction of symbols with a positive 12-bar return. Broad
   strength means ~98% invested; broad weakness means mostly cash, which
   is where the edge over buy-and-hold comes from in a falling market.
4. **Cost-aware rebalancing** — trades only fire when the gap to target
   exceeds 2.5% of equity, because a round trip costs roughly 45–60 bps
   once pool-depth impact is included. Rotation sells settle at the next
   open, so the buys go out on the following bar.
5. **Guardrails** — a 10% trailing stop per position (from the highest
   close since entry; far outside hourly noise, it banks most of a spike
   that reverses and protects the 25% drawdown limit) and a trade-count
   backstop that trims the weakest holding if fewer than 10 fills have
   landed by bar 30 (rechecked at bar 54).

Determinism: no clock, environment, network, filesystem or randomness —
only the bars and account state the harness sends, with explicit
tie-breaks, so two executions emit byte-identical replies.

## Local test results

Graded locally with the competition kit (`grade-local --driver process`;
docker was not available on the build machine) on the published 136-bar
dev window:

| Bot | Net PnL (USDC) | Trades | Max drawdown | Guardrails |
| --- | ---: | ---: | ---: | --- |
| This bot | **-309.02** | 48 | 3.70% | met |
| Buy-and-hold baseline | -869.34 | 7 | 10.92% | not met (trades < 8) |

The dev window was a broad sell-off, so both numbers are negative; the
bot lost about a third as much as buy-and-hold by braking exposure as
breadth collapsed. The two grading executions reproduced byte for byte
(action log sha256
`89c5a5d896f9840abd166209596a471f6065683ad5023d8bcb64be5afb53e306`).
An earlier variant with an additional mid-course breadth check every
6 bars was tested and removed: it churned (84 trades) and scored
-1,016.95 USDC on the same window, worse than buy-and-hold. Parameters
were chosen for robustness across regimes rather than fitted to the dev
window's exact path — in particular the 85% starter basket deliberately
gives up some down-market protection (a 75% starter scored -280.21 USDC
on dev) to stay closer to buy-and-hold if the final window rallies,
which is the regime where beating it is hardest.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, vendored
  byte-identically as the baselines do.
- `.makefun/owner.json` — entry owner wallet.
- `LICENSE` — MIT.
