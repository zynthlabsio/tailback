# TailBack — a backtesting studio for Solana long-tail tokens

**Live demo:** https://zynthlabsio.github.io/tailback/
**Track:** CoinGecko × Superteam “Long Tail” hackathon — Trading and financial markets
**Data by CoinGecko API**

TailBack answers a question every long-tail trader asks and almost nobody can
check: *would a simple rule have beaten just holding this token — after fees,
after slippage, and how bad did it get in between?*

It builds a universe of Solana long-tail tokens from CoinGecko's onchain pool
index, fetches each token's real daily pool price history, and runs three
transparent rule strategies against buy-and-hold:

- **Momentum Breakout** — Donchian channel: buy a close above the prior
  20-day high, sell a close below the prior 10-day low.
- **Mean Reversion** — buy when RSI(14) ≤ 30, sell when RSI(14) ≥ 55.
- **Liquidity-Filtered DCA** — buy $250 every 7 days, but only on days the
  pool's USD volume is at least the median of the previous 14 days.

Every result shows the equity curve, the full trade list, total return, max
drawdown and win rate — with the cost model printed next to it: **25 bps swap
fee + 50 bps slippage per side**, deliberately conservative for thin pools.
Open positions are valued at liquidation value (last close minus exit cost)
at the window end, so strategies compare honestly. The numbers are not always
flattering, and that is the point: on the published run, momentum turns RAY's
+136% buy-and-hold into +211% with a fraction of the drawdown, while on Bonk
every strategy loses and DCA loses least. Risk is a first-class output, not a
footnote.

The demo is genuinely interactive: it ships the engine's own strategy code to
the browser, so visitors can pick any token, move the lookbacks, RSI
thresholds, fee and slippage, and watch the curves, metrics and trade tables
recompute from the published price series.

![Published run leaderboard](docs/screenshots/leaderboard.png)
![Studio: RAY momentum breakout vs buy & hold](docs/screenshots/studio-ray-momentum.png)
![Studio: Bonk liquidity-filtered DCA](docs/screenshots/studio-bonk-dca.png)
![Trade list](docs/screenshots/trades.png)

## How CoinGecko API is used

All market data comes from the CoinGecko API (onchain endpoints, network
`solana`), fetched server-side by `src/data/coingecko.mjs`:

| Endpoint | Use |
|---|---|
| `GET /onchain/networks/solana/pools?sort=h24_volume_usd_desc` (pages 1–10) | Universe source: highest-volume pools |
| `GET /onchain/networks/solana/trending_pools` | Universe source: trending pools |
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | Token symbol/name metadata |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/day` | Daily OHLCV price + USD volume series per token — the backtest input |

Universe gates (chosen from what the data actually looks like, and stated in
every published run): the subject is a pool's base token (the quote token
when the base is wrapped SOL or a dollar stable); **pool age ≥ 60 days** —
Solana's by-volume ranking is flooded with same-day clone pools carrying
eight-figure wash volume and no history to test; **pool reserve ≥ $25k**;
**≥ 60 daily candles**. The published run (2 Dec 2026) tested **16 tokens ×
4 strategies** over up to 180 daily candles each; the full headline table is
in [`docs/sample-run/summary.json`](docs/sample-run/summary.json).

Attribution “Data by CoinGecko API” appears on every data surface of the
demo, as required.

## How Solana is used

- The token universe and all price history are **Solana onchain DEX pool
  data** served by the CoinGecko API — Solana is the market being tested,
  not a logo on the page.
- **Verifiable publication:** each published run is hashed (SHA-256 over the
  exact bytes of the published `runs.json`) and the digest is written into a
  **Solana devnet memo transaction** (`tailback:<runId>:<sha256>`, see
  `src/chain/anchor.mjs`). Anyone can open the transaction and check the
  hash against the live demo's data file, so published backtest numbers
  cannot be quietly edited after the fact. The demo's run bar links the
  anchor transaction. Devnet only; no mainnet funds are touched.

Published run anchor:
`265SKbKK1xaVnYrm3UurHnH5G2B3dB3PgfBvytbk3Do4aSkWx7phdjDhTN3A4LmMVjmZhQsncDvFMmtWBdx4NQNk`
([explorer](https://explorer.solana.com/tx/265SKbKK1xaVnYrm3UurHnH5G2B3dB3PgfBvytbk3Do4aSkWx7phdjDhTN3A4LmMVjmZhQsncDvFMmtWBdx4NQNk?cluster=devnet))

## Run it yourself

```bash
npm install
cp .env.example .env   # add your CoinGecko API key (see below)

npm run run:dry        # full engine run, publishes dist/ without anchoring
npm run run            # same, plus the Solana devnet memo anchor
npm run site           # re-assemble dist/ from the newest archived run (no API calls)
```

Serve `dist/` with any static server (or push it to GitHub Pages) to use the
demo. The engine archives every run under `data/runs/` (gitignored) and
writes the headline summary to `docs/sample-run/summary.json`.

**API key:** the hackathon Analyst key is a Pro key — TailBack calls
`https://pro-api.coingecko.com/api/v3` with the `x-cg-pro-api-key` header.
Set `COINGECKO_API_KEY` in `.env`, or point `COINGECKO_KEY_FILE` at a key
file kept outside the repo. With no key configured, the data layer falls
back to a Demo-key connector helper if one is present. **Never commit a
key** — `.env` is gitignored and the demo only ever serves precomputed,
key-free data.

**Anchor wallet:** set `SOLANA_ANCHOR_KEYPAIR_PATH` to a *devnet* keypair
JSON with a little devnet SOL for fees. The anchor module refuses mainnet
RPC URLs and any cluster other than devnet.

## Layout

```
src/data/coingecko.mjs    CoinGecko transport (Pro key or helper fallback, disk cache)
src/engine/universe.mjs   Universe selection from the Solana pool index
src/engine/strategies.mjs The four backtests — canonical code, also shipped to the browser
src/chain/anchor.mjs      Solana devnet memo anchoring of the run digest
scripts/run-backtests.mjs One full run: universe -> series -> backtests -> publish -> anchor
scripts/build-site.mjs    Assemble dist/ (demo + strategies.js + runs.json)
web/                      Demo source (index.html, app.js, style.css)
docs/STRATEGIES.md        Strategy rules and metric definitions in plain language
docs/sample-run/          Headline results of the published run (evidence)
```

Strategy rules and metric definitions: [`docs/STRATEGIES.md`](docs/STRATEGIES.md).

## Honesty notes

- Backtests are simulations on historical data. They are not financial
  advice, and the demo says so.
- Daily candles smooth over intraday illiquidity; the 50 bps slippage
  assumption is a model, not a measurement. Both limits are stated in the
  demo next to the results.
- Universe selection uses CoinGecko's pool index at run time. Tokens whose
  pools died before reaching 60 days of history cannot appear — the gates
  and the skipped list are published with every run so the bias is visible
  rather than hidden.

Built by Zynth Labs during the Long Tail hackathon (from 1 Dec 2026).
MIT licensed.
