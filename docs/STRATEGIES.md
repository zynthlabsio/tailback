# TailBack — strategy rules and metric definitions

All strategies are long-only and trade on daily closes from CoinGecko pool
OHLCV. Starting capital is $10,000 per token per strategy. Every buy and
every sell pays `(feeBps + slippageBps) / 10000` of the traded value
(defaults: 25 + 50 bps per side). A position still open at the last candle
is valued at liquidation value — last close minus the exit cost — and its
trade is marked `(end)` in the trade list.

## Buy & Hold (benchmark)
Buy at the first close with all capital; hold to the window end.

## Momentum Breakout (Donchian)
- Buy when today's close is above the highest close of the previous
  `entryLookback` days (default 20).
- Sell when today's close is below the lowest close of the previous
  `exitLookback` days (default 10).
- All-in / all-out. Signals use only prior days' closes — no lookahead.

## Mean Reversion (RSI)
- RSI(14) with Wilder smoothing.
- Buy when RSI ≤ `buyRsi` (default 30); sell when RSI ≥ `sellRsi`
  (default 55). All-in / all-out.

## Liquidity-Filtered DCA
- Every `intervalDays` days (default 7), buy `amountUsd` (default $250)
  while cash remains.
- Liquidity filter: the buy happens only if the day's USD volume (from the
  pool OHLCV) is at least the median volume of the previous
  `liquidityWindow` days (default 14); before 14 days of history exist,
  buys proceed unfiltered. Skipped buys keep their cash for later buys.
- Win rate for DCA = share of buys made below the final close.

## Metrics
- **Total return** — final equity / starting capital − 1, in %.
- **Max drawdown** — worst peak-to-trough fall of the daily equity curve, in %.
- **Win rate** — share of closed round trips with positive PnL (DCA: see above).
- **Trades** — closed + end-of-window round trips (DCA: number of buys).

The browser demo runs this exact code (`src/engine/strategies.mjs`, served
as `strategies.js`) on the published price series; its outputs were
verified to match the server-side published results.
