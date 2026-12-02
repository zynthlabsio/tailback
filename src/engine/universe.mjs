// Universe builder: pick the Solana long-tail tokens TailBack tests.
// Sources (CoinGecko onchain, network = solana):
//   - top pools by 24h USD volume, pages 1-10
//   - trending pools, page 1 (what the market is rotating into now)
// For each pool the subject is the base token — unless the base is wrapped
// SOL or a dollar stable, in which case the quote token is the subject.
// One pool per token (its highest-volume pool).
//
// Two quality gates, both forced by what the data actually looks like:
//   - Pool age >= 60 days. Solana's by-volume pool ranking is flooded with
//     pools created the same day (clone launches with eight-figure wash
//     volume), which have no history to backtest. pool_created_at comes
//     from the API itself.
//   - Pool reserve >= $25k, so "real liquidity" is more than a slogan.
// History length is then enforced again by the runner (>= 60 daily
// candles), which is where pools whose tokens have faded are kept or
// dropped on evidence, not on today's ranking alone.

import { getTokensMulti, getTopPools, getTrendingPools } from "../data/coingecko.mjs";

const EXCLUDED = new Set([
  "So11111111111111111111111111111111111111112", // wrapped SOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "USDH1SM1ojwWUga67PGrgFWUHibbjqMvuMaDkRJTgkX", // USDH
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
  "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", // USD1
]);

const MIN_RESERVE_USD = 25_000;
const MIN_POOL_AGE_DAYS = 60;
const MAX_CANDIDATES = 40;

function relAddress(rel) {
  const id = rel?.data?.id || "";
  return id.startsWith("solana_") ? id.slice("solana_".length) : id;
}

function poolSubject(pool) {
  const base = relAddress(pool.relationships?.base_token);
  const quote = relAddress(pool.relationships?.quote_token);
  if (base && !EXCLUDED.has(base)) return { address: base, side: "base" };
  if (quote && !EXCLUDED.has(quote)) return { address: quote, side: "quote" };
  return null;
}

export async function buildUniverse(log = console.log) {
  const byToken = new Map();
  const ingest = (pools, source) => {
    for (const pool of pools || []) {
      const subject = poolSubject(pool);
      if (!subject) continue;
      const a = pool.attributes || {};
      const createdAt = a.pool_created_at ? Date.parse(a.pool_created_at) : NaN;
      const candidate = {
        tokenAddress: subject.address,
        side: subject.side,
        poolAddress: a.address,
        poolName: a.name,
        reserveUsd: Number(a.reserve_in_usd || 0),
        volume24hUsd: Number(a.volume_usd?.h24 || 0),
        poolAgeDays: Number.isNaN(createdAt)
          ? null
          : Math.floor((Date.now() - createdAt) / 86_400_000),
        source,
      };
      const prev = byToken.get(subject.address);
      if (!prev || candidate.volume24hUsd > prev.volume24hUsd) {
        byToken.set(subject.address, candidate);
      }
    }
  };

  for (let page = 1; page <= 10; page++) {
    const res = await getTopPools(page);
    ingest(res.data, `top-pools p${page}`);
    log(`universe: top pools page ${page} -> ${res.data?.length || 0} pools`);
  }
  const trending = await getTrendingPools(1);
  ingest(trending.data, "trending");
  log(`universe: trending -> ${trending.data?.length || 0} pools`);

  const all = [...byToken.values()];
  const aged = all.filter(
    (c) => c.poolAgeDays !== null && c.poolAgeDays >= MIN_POOL_AGE_DAYS,
  );
  log(
    `universe: ${all.length} subjects, ${aged.length} with pool age >= ${MIN_POOL_AGE_DAYS}d`,
  );
  let candidates = aged
    .filter((c) => c.reserveUsd >= MIN_RESERVE_USD)
    .sort((a, b) => b.volume24hUsd - a.volume24hUsd)
    .slice(0, MAX_CANDIDATES);
  log(`universe: ${candidates.length} candidates after reserve filter (>= $${MIN_RESERVE_USD})`);

  // Token metadata (symbol / name) in batches of 30.
  for (let i = 0; i < candidates.length; i += 30) {
    const batch = candidates.slice(i, i + 30);
    const res = await getTokensMulti(batch.map((c) => c.tokenAddress));
    const meta = new Map(
      (res.data || []).map((t) => [t.attributes.address, t.attributes]),
    );
    for (const c of batch) {
      const m = meta.get(c.tokenAddress);
      c.symbol = m?.symbol || "?";
      c.name = m?.name || c.poolName || "Unknown";
    }
  }
  candidates = candidates.filter((c) => c.symbol && c.symbol !== "?");
  log(`universe: ${candidates.length} candidates with metadata`);
  return candidates;
}
