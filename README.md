# Solana Hourly Momentum / Regime Bot

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/TINYIUS/u-kestrel-forge-free-solana-hourly-51dd9972/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/TINYIUS/u-kestrel-forge-free-solana-hourly-51dd9972/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for the make.fun competition **Free Solana Hourly Bars Sprint: 72h Net
PnL** (`u-kestrel-forge-free-solana-hourly-51dd9972`), speaking the
`agent-fun/bars-replay/v1` protocol: one `hello` line, then one `batch` of
hourly bars per reply of orders, decided on bar *k* and filled at bar *k+1*'s
open. Long only, no shorts, no leverage, no network, no clock, no randomness
— the same bars always produce the same orders.

## Strategy

The final window is only 72 hourly bars over seven Solana symbols
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), starting from 10,000 USDC,
with a 25% per-symbol weight cap, 10 bps fees, 5 bps modelled slippage plus
constant-product pool price impact, a minimum of 8 trades and a 25% maximum
drawdown guardrail. A prize requires beating an equal-weight buy-and-hold of
the whole basket, so the bot is built around three ideas:

1. **Starter basket, 65% invested.** On the first tradable bar it buys a
   liquid-tilted basket (SOL/WETH overweight, memes underweight) so it is
   never flat-footed if the window rips upward, but keeps 35% cash until a
   signal exists.
2. **Cross-sectional momentum rotation every 12 bars.** Symbols are ranked
   by volatility-adjusted 12/24-bar momentum (24-bar weighted heavier),
   penalised for overextension above their 18-bar EMA, for a collapsing last
   6 bars, for a 3-bar blow-off, and for the pool price impact of trading
   them (read from each bar's pool depth via the SDK). Incumbent holdings
   get a small hysteresis bonus so near-ties do not rotate. The top 5
   positive scores are held with sqrt-volatility weights (a mild high-beta
   tilt) capped at 25% each.
3. **Regime-scaled exposure with a rate limit.** Total exposure follows the
   median symbol's 12-bar momentum and breadth (98% in a clear uptrend down
   to ~10% in a clear downtrend), but moves at most 25 points per rebalance
   so one bounce cannot flip the bot from cash to all-in. A crash check
   (median 6-bar momentum below -3%) de-risks faster.

Between rebalances, a position 5% under cost with weak momentum is cut, and
a position up 7% is trailed out on a 4% giveback from its best close. After
a full sell, a symbol cools down for 8 bars before it can be rebought.
Rebalance trades under 7.5% of equity are skipped: local replay showed churn
(each round trip pays fee + slippage + impact on both sides) was the main
way to lose to buy-and-hold in flat and choppy windows.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `sdk/makefun-bars.ts` shim, copied
  verbatim as the kit instructs; it owns the wire protocol.

## Local results (dev window, kit grader)

On the kit's published dev window the bot scored **-524.09 USDC** against
buy-and-hold's **-869.34 USDC** (36 trades, 5.24% max drawdown, 0 rejected
orders, guardrails met, two executions byte-identical). That window fell
~9% overall; the strategy's edge there came from de-risking, which is also
its known weakness: in a strong, straight-line rally it lags a fully
invested basket, and in a sinusoidal chop its rotation can whipsaw. It is a
72-bar sprint strategy, not investment advice; nothing is traded for real.

## License

MIT — see `LICENSE`.
