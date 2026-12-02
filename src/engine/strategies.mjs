// TailBack strategy engine: deterministic, long-only backtests on daily
// candles. This file is the single canonical implementation — the Node
// engine runs it server-side to publish results, and the public demo ships
// the same file to the browser so visitors can re-run the tests with
// different parameters and get identical rules.
//
// Candles: [{ t, o, h, l, c, v }] ascending by time (t = unix seconds,
// v = USD volume of the candle).
//
// Cost model (shown next to every result in the demo and README):
// every buy and every sell pays (feeBps + slippageBps) / 10000 of the
// traded value. Defaults: 25 bps swap fee + 50 bps slippage per side —
// deliberately conservative for thin long-tail pools.
//
// End-of-window convention: a position still open at the last candle is
// valued at liquidation value (last close minus the exit cost), so every
// strategy's final equity is comparable cash.

export const DEFAULT_COSTS = { feeBps: 25, slippageBps: 50 };
export const DEFAULT_CAPITAL = 10_000;

function costRate(opts) {
  const fee = opts.feeBps ?? DEFAULT_COSTS.feeBps;
  const slip = opts.slippageBps ?? DEFAULT_COSTS.slippageBps;
  return (fee + slip) / 10_000;
}

function maxDrawdownPct(equity) {
  let peak = -Infinity;
  let worst = 0;
  for (const e of equity) {
    if (e > peak) peak = e;
    if (peak > 0) worst = Math.min(worst, (e / peak - 1) * 100);
  }
  return worst; // negative number, e.g. -42.5
}

function summarize(strategy, label, params, equityCurve, trades, extra = {}) {
  const finalEquityUsd = equityCurve.length
    ? equityCurve[equityCurve.length - 1][1]
    : (extra.startCapital ?? DEFAULT_CAPITAL);
  const start = extra.startCapital ?? DEFAULT_CAPITAL;
  const closed = trades.filter((t) => t.pnlUsd !== undefined);
  const wins = closed.filter((t) => t.pnlUsd > 0).length;
  return {
    strategy,
    label,
    params,
    finalEquityUsd,
    totalReturnPct: (finalEquityUsd / start - 1) * 100,
    maxDrawdownPct: maxDrawdownPct(equityCurve.map(([, e]) => e)),
    winRatePct:
      extra.winRatePct !== undefined
        ? extra.winRatePct
        : closed.length
          ? (wins / closed.length) * 100
          : null,
    numTrades: extra.numTrades ?? trades.length,
    equity: equityCurve,
    trades,
    ...extra.summary,
  };
}

// --- Buy & Hold (benchmark) ---------------------------------------------------

export function runBuyAndHold(candles, opts = {}) {
  const capital = opts.startCapital ?? DEFAULT_CAPITAL;
  const cost = costRate(opts);
  const params = { feeBps: opts.feeBps ?? DEFAULT_COSTS.feeBps, slippageBps: opts.slippageBps ?? DEFAULT_COSTS.slippageBps };
  if (!candles.length) return summarize("buyhold", "Buy & Hold", params, [], [], { startCapital: capital });
  const entry = candles[0];
  const qty = (capital * (1 - cost)) / entry.c;
  const equity = candles.map(({ t, c }) => [t, qty * c]);
  const last = candles[candles.length - 1];
  const liquidation = qty * last.c * (1 - cost);
  equity[equity.length - 1] = [last.t, liquidation];
  const trades = [
    {
      entryT: entry.t,
      entryPrice: entry.c,
      exitT: last.t,
      exitPrice: last.c,
      qty,
      pnlUsd: liquidation - capital,
      returnPct: (liquidation / capital - 1) * 100,
      openEnded: true,
    },
  ];
  return summarize("buyhold", "Buy & Hold", params, equity, trades, { startCapital: capital });
}

// --- Momentum Breakout (Donchian channel) --------------------------------------
// Buy when the close breaks above the highest close of the previous
// `entryLookback` days; sell when it breaks below the lowest close of the
// previous `exitLookback` days. All-in / all-out.

export function runMomentum(candles, opts = {}) {
  const capital = opts.startCapital ?? DEFAULT_CAPITAL;
  const cost = costRate(opts);
  const entryLookback = opts.entryLookback ?? 20;
  const exitLookback = opts.exitLookback ?? 10;
  const params = {
    entryLookback,
    exitLookback,
    feeBps: opts.feeBps ?? DEFAULT_COSTS.feeBps,
    slippageBps: opts.slippageBps ?? DEFAULT_COSTS.slippageBps,
  };
  let cash = capital;
  let qty = 0;
  let open = null;
  const trades = [];
  const equity = [];
  const closeAt = (i) => candles[i].c;

  for (let i = 0; i < candles.length; i++) {
    const { t, c } = candles[i];
    if (qty === 0 && i >= entryLookback) {
      let high = -Infinity;
      for (let j = i - entryLookback; j < i; j++) high = Math.max(high, closeAt(j));
      if (c > high) {
        qty = (cash * (1 - cost)) / c;
        open = { entryT: t, entryPrice: c, qty, spent: cash };
        cash = 0;
      }
    } else if (qty > 0 && i >= exitLookback) {
      let low = Infinity;
      for (let j = i - exitLookback; j < i; j++) low = Math.min(low, closeAt(j));
      if (c < low) {
        const proceeds = qty * c * (1 - cost);
        trades.push({
          entryT: open.entryT,
          entryPrice: open.entryPrice,
          exitT: t,
          exitPrice: c,
          qty,
          pnlUsd: proceeds - open.spent,
          returnPct: (proceeds / open.spent - 1) * 100,
          openEnded: false,
        });
        cash = proceeds;
        qty = 0;
        open = null;
      }
    }
    equity.push([t, cash + qty * c]);
  }
  if (qty > 0 && open) {
    const last = candles[candles.length - 1];
    const proceeds = qty * last.c * (1 - cost);
    trades.push({
      entryT: open.entryT,
      entryPrice: open.entryPrice,
      exitT: last.t,
      exitPrice: last.c,
      qty,
      pnlUsd: proceeds - open.spent,
      returnPct: (proceeds / open.spent - 1) * 100,
      openEnded: true,
    });
    equity[equity.length - 1] = [last.t, proceeds];
  }
  return summarize("momentum", "Momentum Breakout", params, equity, trades, { startCapital: capital });
}

// --- Mean Reversion (RSI) -------------------------------------------------------
// Buy when RSI(period) falls to/below `buyRsi` (oversold); sell when it
// rises to/above `sellRsi`. Wilder-smoothed RSI. All-in / all-out.

export function computeRsi(closes, period = 14) {
  const rsi = new Array(closes.length).fill(null);
  if (closes.length <= period) return rsi;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  rsi[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    rsi[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return rsi;
}

export function runMeanReversion(candles, opts = {}) {
  const capital = opts.startCapital ?? DEFAULT_CAPITAL;
  const cost = costRate(opts);
  const rsiPeriod = opts.rsiPeriod ?? 14;
  const buyRsi = opts.buyRsi ?? 30;
  const sellRsi = opts.sellRsi ?? 55;
  const params = {
    rsiPeriod,
    buyRsi,
    sellRsi,
    feeBps: opts.feeBps ?? DEFAULT_COSTS.feeBps,
    slippageBps: opts.slippageBps ?? DEFAULT_COSTS.slippageBps,
  };
  const rsi = computeRsi(candles.map((k) => k.c), rsiPeriod);
  let cash = capital;
  let qty = 0;
  let open = null;
  const trades = [];
  const equity = [];

  for (let i = 0; i < candles.length; i++) {
    const { t, c } = candles[i];
    const r = rsi[i];
    if (r !== null) {
      if (qty === 0 && r <= buyRsi) {
        qty = (cash * (1 - cost)) / c;
        open = { entryT: t, entryPrice: c, qty, spent: cash };
        cash = 0;
      } else if (qty > 0 && r >= sellRsi) {
        const proceeds = qty * c * (1 - cost);
        trades.push({
          entryT: open.entryT,
          entryPrice: open.entryPrice,
          exitT: t,
          exitPrice: c,
          qty,
          pnlUsd: proceeds - open.spent,
          returnPct: (proceeds / open.spent - 1) * 100,
          openEnded: false,
        });
        cash = proceeds;
        qty = 0;
        open = null;
      }
    }
    equity.push([t, cash + qty * c]);
  }
  if (qty > 0 && open) {
    const last = candles[candles.length - 1];
    const proceeds = qty * last.c * (1 - cost);
    trades.push({
      entryT: open.entryT,
      entryPrice: open.entryPrice,
      exitT: last.t,
      exitPrice: last.c,
      qty,
      pnlUsd: proceeds - open.spent,
      returnPct: (proceeds / open.spent - 1) * 100,
      openEnded: true,
    });
    equity[equity.length - 1] = [last.t, proceeds];
  }
  return summarize("meanrev", "Mean Reversion (RSI)", params, equity, trades, { startCapital: capital });
}

// --- Liquidity-Filtered DCA ------------------------------------------------------
// Buy a fixed USD amount every `intervalDays` days, but only when the
// pool actually traded that day: the day's USD volume must be at least the
// median volume of the previous `liquidityWindow` days (once that much
// history exists). Skipped buys keep their cash for later buys.
// Win rate = share of buys made below the final close.

export function runDca(candles, opts = {}) {
  const capital = opts.startCapital ?? DEFAULT_CAPITAL;
  const cost = costRate(opts);
  const intervalDays = opts.intervalDays ?? 7;
  const amountUsd = opts.amountUsd ?? 250;
  const liquidityWindow = opts.liquidityWindow ?? 14;
  const params = {
    intervalDays,
    amountUsd,
    liquidityWindow,
    feeBps: opts.feeBps ?? DEFAULT_COSTS.feeBps,
    slippageBps: opts.slippageBps ?? DEFAULT_COSTS.slippageBps,
  };
  let cash = capital;
  let qty = 0;
  let invested = 0;
  const buys = [];
  const equity = [];

  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };

  for (let i = 0; i < candles.length; i++) {
    const { t, c, v } = candles[i];
    if (i % intervalDays === 0 && cash > 0) {
      let liquidEnough = true;
      if (i >= liquidityWindow) {
        const windowVols = candles.slice(i - liquidityWindow, i).map((k) => k.v);
        liquidEnough = v >= median(windowVols);
      }
      if (liquidEnough) {
        const spend = Math.min(amountUsd, cash);
        const got = (spend * (1 - cost)) / c;
        qty += got;
        cash -= spend;
        invested += spend;
        buys.push({ t, price: c, amountUsd: spend, qty: got });
      }
    }
    equity.push([t, cash + qty * c]);
  }
  const last = candles[candles.length - 1];
  let winRatePct = null;
  if (last && buys.length) {
    const finalValue = cash + qty * last.c * (1 - cost);
    equity[equity.length - 1] = [last.t, finalValue];
    winRatePct = (buys.filter((b) => b.price < last.c).length / buys.length) * 100;
  }
  const result = summarize("dca", "Liquidity-Filtered DCA", params, equity, [], {
    startCapital: capital,
    winRatePct,
    numTrades: buys.length,
    summary: { totalInvestedUsd: invested },
  });
  result.buys = buys;
  return result;
}

// --- convenience ------------------------------------------------------------------

export const STRATEGIES = {
  buyhold: runBuyAndHold,
  momentum: runMomentum,
  meanrev: runMeanReversion,
  dca: runDca,
};

export function runAll(candles, opts = {}) {
  return {
    buyhold: runBuyAndHold(candles, opts),
    momentum: runMomentum(candles, opts),
    meanrev: runMeanReversion(candles, opts),
    dca: runDca(candles, opts),
  };
}
