// CoinGecko data layer: the only module in TailBack that talks to the
// CoinGecko API. Everything the engine and the demo show comes from here.
//
// Transport, in order:
//   1. COINGECKO_API_KEY env var, or a local key file (COINGECKO_KEY_FILE,
//      default ~/workspace/longtail/coingecko-analyst-key.txt — kept OUTSIDE
//      this repo) -> direct HTTPS to pro-api.coingecko.com with the key in
//      the x-cg-pro-api-key header. The hackathon Analyst key is a Pro key:
//      api.coingecko.com rejects it with error 10010. The key is read at
//      call time and never logged, committed, or written into this repo.
//   2. Fallback: the Muse CoinGecko connector helper (Demo key), invoked as
//      `raw --path <path> --params <json>`; the helper attaches its key at
//      request time, so no raw key touches this process.
//
// Live calls are paced and retried with backoff (the egress proxy
// intermittently resets connections; a 429 gets a longer wait). Responses
// are cached on disk under /data/cache/ (repo root) for 30 minutes so
// repeat runs are cheap and reproducible.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const COINGECKO_ATTRIBUTION = "Data by CoinGecko API";

const PRO_BASE = process.env.COINGECKO_API_BASE || "https://pro-api.coingecko.com/api/v3";
const HELPER =
  "/home/hatch/workspace/custom-connectors/custom.coingecko/bin/coingecko_api.py";
const KEY_FILE =
  process.env.COINGECKO_KEY_FILE ||
  join(homedir(), "workspace/longtail/coingecko-analyst-key.txt");
const ROOT = new URL("../..", import.meta.url).pathname;
const CACHE_DIR = join(ROOT, "data", "cache");
const CACHE_TTL_MS = 30 * 60 * 1000;
const PACE_MS = 1200;
const MAX_ATTEMPTS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let lastLiveCallAt = 0;
async function pace() {
  const wait = lastLiveCallAt + PACE_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastLiveCallAt = Date.now();
}

function fileStem(path, params) {
  const slug =
    path.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) ||
    "root";
  const digest = createHash("sha256")
    .update(path + "\n" + JSON.stringify(params || {}))
    .digest("hex")
    .slice(0, 16);
  return `${slug}--${digest}`;
}

async function readJsonFile(file) {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

async function resolveApiKey() {
  if (process.env.COINGECKO_API_KEY) return process.env.COINGECKO_API_KEY;
  try {
    const k = (await readFile(KEY_FILE, "utf8")).trim();
    return k || undefined;
  } catch {
    return undefined;
  }
}

async function fetchDirect(path, params, apiKey) {
  const qs = new URLSearchParams(
    Object.entries(params || {}).map(([k, v]) => [k, String(v)]),
  );
  const url = qs.toString() ? `${PRO_BASE}${path}?${qs}` : `${PRO_BASE}${path}`;
  const res = await fetch(url, {
    headers: { "x-cg-pro-api-key": apiKey, accept: "application/json" },
    redirect: "manual", // authenticated requests must not follow redirects
  });
  if (!res.ok) {
    const err = new Error(`CoinGecko ${path} -> HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function fetchViaHelper(path, params) {
  return new Promise((resolve, reject) => {
    execFile(
      "python3",
      [HELPER, "raw", "--path", path, "--params", JSON.stringify(params || {})],
      { timeout: 90_000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message).trim().split("\n").pop();
          const wrapped = new Error(`CoinGecko helper ${path} failed: ${detail}`);
          const m = String(stderr).match(/\b(429|401|403|404|500|502|503)\b/);
          if (m) wrapped.status = Number(m[1]);
          reject(wrapped);
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(`CoinGecko helper ${path}: unparseable output`));
        }
      },
    );
  });
}

async function fetchLive(path, params) {
  const apiKey = await resolveApiKey();
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await pace();
    try {
      return apiKey
        ? await fetchDirect(path, params, apiKey)
        : await fetchViaHelper(path, params);
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_ATTEMPTS) break;
      const backoff =
        err.status === 429 ? 20_000 * attempt : 2_000 * 2 ** (attempt - 1);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

// Core GET with a 30-minute disk cache.
export async function get(path, params = {}) {
  const cacheFile = join(CACHE_DIR, `${fileStem(path, params)}.json`);
  const cached = await readJsonFile(cacheFile);
  if (cached && Date.now() - (cached.fetchedAt || 0) < CACHE_TTL_MS) {
    return cached.response;
  }
  const response = await fetchLive(path, params);
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(
    cacheFile,
    JSON.stringify({ fetchedAt: Date.now(), path, params, response }),
  );
  return response;
}

// --- endpoint wrappers --------------------------------------------------------

export function getTopPools(page = 1) {
  return get("/onchain/networks/solana/pools", {
    sort: "h24_volume_usd_desc",
    page,
  });
}

export function getTrendingPools(page = 1) {
  return get("/onchain/networks/solana/trending_pools", { page });
}

export function getTokensMulti(addresses) {
  return get(
    `/onchain/networks/solana/tokens/multi/${addresses.join(",")}`,
    {},
  );
}

// Daily OHLCV for one pool. `token` selects which side of the pair is priced
// ("base" or "quote"). Returns candles ascending by time:
// [{ t, o, h, l, c, v }] with v = USD volume of the candle.
export async function getPoolOhlcvDay(poolAddress, { days = 180, token = "base" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const res = await get(
    `/onchain/networks/solana/pools/${poolAddress}/ohlcv/day`,
    {
      aggregate: 1,
      before_timestamp: now,
      limit: days,
      currency: "usd",
      token,
    },
  );
  const list = res?.data?.attributes?.ohlcv_list || [];
  return list
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }))
    .sort((a, b) => a.t - b.t);
}
