# Solana 1H Momentum Rotation (paper)

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/plm34554a/solana-1h-momentum-rotation-dec21/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/plm34554a/solana-1h-momentum-rotation-dec21/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-replay/v1`, 1-hour bars, long-only, ranked by net PnL over a 72-hour
forward window; a prize requires beating the equal-weight buy-and-hold
baseline, at least 8 trades, and max drawdown of 25% or less).

## Strategy

- **Start** equal-weight across the universe, like the baseline, so no
  capital sits idle while price history builds.
- **Rotate every 6 bars** into the top 3 symbols ranked by
  volatility-normalised momentum (6h and 12h log returns scaled by realised
  hourly volatility), penalising symbols trading below their 12-bar EMA.
- **Size by conviction**: strong positive scores take the full 25% weight
  cap, middling scores 15%, weak/negative scores a 6% probe. In a broad
  risk-off tape (median score deeply negative) every slice is halved, so
  most capital waits in cash instead of riding a falling market down —
  while in a rising market the book is concentrated in the leaders, which
  is how it can beat the equal-weight baseline.
- **Hourly risk exits** between rebalances: a 3.5% stop-loss from the entry
  reference close, and a trailing exit after a position is up more than 6%
  and falls 2.5% from its peak close. Stopped symbols cool down past the
  next rebalance.
- Sells settle before buys: if a rebalance sells, the buys go out on the
  next bar with the proceeds in cash.

The bot is fully deterministic (no clock, environment, or randomness), so
the two grading executions produce identical action logs.

## Layout

- `main.ts` — the strategy (Node 22+, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `bars-replay/v1` protocol shim,
  vendored unchanged as the kit instructs.

## Run

The grader runs `node /bot/main.ts`; locally, grade with the kit:

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```
