// TailBack engine runner: one full backtest run.
//   1. Build the token universe from CoinGecko's Solana onchain pool index.
//   2. Fetch daily pool OHLCV per token (CoinGecko API).
//   3. Run the four deterministic strategies (src/engine/strategies.mjs).
//   4. Publish dist/runs.json (the demo's data) + archive the run.
//   5. Anchor the SHA-256 of the published bytes in a Solana devnet memo
//      transaction (skip with --no-anchor) and publish dist/run-meta.json.
//   6. Assemble the static site into dist/.
//
// Usage: node scripts/run-backtests.mjs [--no-anchor]

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { COINGECKO_ATTRIBUTION, getPoolOhlcvDay } from "../src/data/coingecko.mjs";
import { buildUniverse } from "../src/engine/universe.mjs";
import { runAll } from "../src/engine/strategies.mjs";
import { anchorDigest } from "../src/chain/anchor.mjs";
import { buildSite } from "./build-site.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const NO_ANCHOR = process.argv.includes("--no-anchor");
const WINDOW_DAYS = Number(process.env.TAILBACK_WINDOW_DAYS || 180);
const MIN_CANDLES = 60;
const MAX_TOKENS = 24;
const OPTS = { startCapital: 10_000, feeBps: 25, slippageBps: 50 };

const num = (x, p = 8) => (x === null || x === undefined ? null : Number(Number(x).toPrecision(p)));
const r2 = (x) => (x === null || x === undefined ? null : Math.round(x * 100) / 100);

function roundResult(res) {
  if (!res) return res;
  const out = {
    ...res,
    finalEquityUsd: r2(res.finalEquityUsd),
    totalReturnPct: r2(res.totalReturnPct),
    maxDrawdownPct: r2(res.maxDrawdownPct),
    winRatePct: res.winRatePct === null ? null : r2(res.winRatePct),
    equity: res.equity.map(([t, e]) => [t, r2(e)]),
    trades: (res.trades || []).map((t) => ({
      ...t,
      entryPrice: num(t.entryPrice),
      exitPrice: num(t.exitPrice),
      qty: num(t.qty),
      pnlUsd: r2(t.pnlUsd),
      returnPct: r2(t.returnPct),
    })),
  };
  if (res.buys) {
    out.buys = res.buys.map((b) => ({ ...b, price: num(b.price), qty: num(b.qty), amountUsd: r2(b.amountUsd) }));
    delete out.trades;
  }
  if (res.totalInvestedUsd !== undefined) out.totalInvestedUsd = r2(res.totalInvestedUsd);
  return out;
}

const now = new Date();
const runId =
  now.toISOString().slice(0, 10).replace(/-/g, "") +
  "-" +
  now.toISOString().slice(11, 16).replace(":", "");
console.log(`TailBack run ${runId} — window ${WINDOW_DAYS}d, capital $${OPTS.startCapital}, costs ${OPTS.feeBps}+${OPTS.slippageBps} bps/side`);

const candidates = await buildUniverse();
const tokens = [];
const skipped = [];

for (const c of candidates) {
  if (tokens.length >= MAX_TOKENS) break;
  let candles;
  try {
    candles = await getPoolOhlcvDay(c.poolAddress, { days: WINDOW_DAYS, token: c.side });
  } catch (err) {
    skipped.push({ symbol: c.symbol, reason: `OHLCV fetch failed: ${err.message}` });
    console.log(`skip ${c.symbol}: OHLCV failed (${err.message})`);
    continue;
  }
  candles = candles.filter((k) => k.c > 0);
  if (candles.length < MIN_CANDLES) {
    skipped.push({ symbol: c.symbol, reason: `only ${candles.length} daily candles (< ${MIN_CANDLES})` });
    console.log(`skip ${c.symbol}: ${candles.length} candles < ${MIN_CANDLES}`);
    continue;
  }
  const results = runAll(candles, OPTS);
  const first = candles[0];
  const last = candles[candles.length - 1];
  tokens.push({
    address: c.tokenAddress,
    symbol: c.symbol,
    name: c.name,
    poolAddress: c.poolAddress,
    poolName: c.poolName,
    pricedSide: c.side,
    reserveUsd: Math.round(c.reserveUsd),
    volume24hUsd: Math.round(c.volume24hUsd),
    poolAgeDays: c.poolAgeDays,
    universeSource: c.source,
    candleCount: candles.length,
    firstDay: new Date(first.t * 1000).toISOString().slice(0, 10),
    lastDay: new Date(last.t * 1000).toISOString().slice(0, 10),
    priceChangePct: r2((last.c / first.c - 1) * 100),
    candles: candles.map((k) => [k.t, num(k.o), num(k.h), num(k.l), num(k.c), Math.round(k.v)]),
    results: {
      buyhold: roundResult(results.buyhold),
      momentum: roundResult(results.momentum),
      meanrev: roundResult(results.meanrev),
      dca: roundResult(results.dca),
    },
  });
  const r = tokens[tokens.length - 1].results;
  console.log(
    `ok ${c.symbol}: ${candles.length} candles | B&H ${r.buyhold.totalReturnPct}% | MOM ${r.momentum.totalReturnPct}% | MR ${r.meanrev.totalReturnPct}% | DCA ${r.dca.totalReturnPct}%`,
  );
}

if (!tokens.length) throw new Error("No token passed the filters — nothing to publish.");

const run = {
  product: "TailBack",
  version: 1,
  runId,
  generatedAt: now.toISOString(),
  attribution: COINGECKO_ATTRIBUTION,
  source: {
    api: "CoinGecko API — onchain Solana pool index + pool OHLCV (daily)",
    endpoints: [
      "/onchain/networks/solana/pools (sort=h24_volume_usd_desc)",
      "/onchain/networks/solana/trending_pools",
      "/onchain/networks/solana/tokens/multi/{addresses}",
      "/onchain/networks/solana/pools/{pool}/ohlcv/day",
    ],
    windowDays: WINDOW_DAYS,
    candleInterval: "1d",
  },
  assumptions: {
    startCapitalUsd: OPTS.startCapital,
    feeBpsPerSide: OPTS.feeBps,
    slippageBpsPerSide: OPTS.slippageBps,
    note: "Long-only, all-in/all-out for breakout and mean-reversion; DCA buys $250 weekly behind a volume filter. Open positions are valued at liquidation value (last close minus exit cost) at the window end.",
  },
  universeNote:
    "Subjects are base tokens of Solana's highest-volume and trending pools (quote token when the base is wrapped SOL or a dollar stable), one pool per token. Gates: pool age >= 60 days (the by-volume ranking is flooded with same-day clone pools that have no history to test), pool reserve >= $25k, >= 60 daily candles. Selection uses CoinGecko's pool index at run time; faded tokens stay in if their history is long enough.",
  tokenCount: tokens.length,
  skipped,
  tokens,
};

const runJson = JSON.stringify(run);
const sha256 = createHash("sha256").update(runJson).digest("hex");

const runsDir = join(ROOT, "data", "runs");
await mkdir(runsDir, { recursive: true });
await writeFile(join(runsDir, `${runId}.json`), runJson);
console.log(`run archived: data/runs/${runId}.json (${(runJson.length / 1024).toFixed(0)} KiB), sha256 ${sha256.slice(0, 16)}…`);

let meta = { runId, sha256, anchored: false };
if (!NO_ANCHOR) {
  const anchor = await anchorDigest(runId, sha256);
  meta = { runId, sha256, anchored: true, anchor };
  console.log(`anchored on devnet: ${anchor.signature}`);
  console.log(`explorer: ${anchor.explorerUrl}`);
} else {
  console.log("anchor skipped (--no-anchor)");
}
await writeFile(join(runsDir, `${runId}.meta.json`), JSON.stringify(meta, null, 2));

// Headline summary committed to the repo as evidence (no price series).
const summary = {
  runId,
  generatedAt: run.generatedAt,
  sha256,
  anchor: meta.anchored ? meta.anchor : null,
  assumptions: run.assumptions,
  tokens: tokens.map((t) => ({
    symbol: t.symbol,
    name: t.name,
    address: t.address,
    poolAddress: t.poolAddress,
    candles: t.candleCount,
    window: `${t.firstDay}..${t.lastDay}`,
    priceChangePct: t.priceChangePct,
    returnsPct: {
      buyhold: t.results.buyhold.totalReturnPct,
      momentum: t.results.momentum.totalReturnPct,
      meanrev: t.results.meanrev.totalReturnPct,
      dca: t.results.dca.totalReturnPct,
    },
    maxDrawdownPct: {
      buyhold: t.results.buyhold.maxDrawdownPct,
      momentum: t.results.momentum.maxDrawdownPct,
      meanrev: t.results.meanrev.maxDrawdownPct,
      dca: t.results.dca.maxDrawdownPct,
    },
  })),
  skipped,
};
await mkdir(join(ROOT, "docs", "sample-run"), { recursive: true });
await writeFile(join(ROOT, "docs", "sample-run", "summary.json"), JSON.stringify(summary, null, 2));

const dist = await buildSite({ runJson, runMeta: meta });
console.log(`site assembled: ${dist}`);
console.log(`DONE — ${tokens.length} tokens, ${skipped.length} skipped.`);
