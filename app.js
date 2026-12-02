// TailBack demo app. Loads the published run (runs.json) and re-runs the
// engine's own strategy code (strategies.js — the same file the Node
// engine executed server-side) in the browser, so every number on this
// page is computed live from the published CoinGecko price series.

import {
  runBuyAndHold,
  runDca,
  runMeanReversion,
  runMomentum,
} from "./strategies.js";

const $ = (id) => document.getElementById(id);
const fmtUsd = (x) =>
  "$" + x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtPct = (x) =>
  x === null || x === undefined ? "—" : (x >= 0 ? "+" : "") + x.toFixed(2) + "%";
const fmtPrice = (x) => {
  if (x >= 100) return x.toFixed(2);
  if (x >= 1) return x.toFixed(4);
  return Number(x.toPrecision(4)).toString();
};
const fmtDate = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const cls = (x) => (x >= 0 ? "pos" : "neg");

let run = null;
let meta = null;
let selToken = 0;

const PARAM_DEFS = {
  momentum: [
    ["entryLookback", "Entry lookback (d)", 20, 2, 90],
    ["exitLookback", "Exit lookback (d)", 10, 2, 90],
  ],
  meanrev: [
    ["rsiPeriod", "RSI period", 14, 2, 40],
    ["buyRsi", "Buy RSI ≤", 30, 5, 60],
    ["sellRsi", "Sell RSI ≥", 55, 30, 95],
  ],
  dca: [
    ["intervalDays", "Buy every (days)", 7, 1, 30],
    ["amountUsd", "Amount per buy ($)", 250, 10, 5000],
  ],
  buyhold: [],
};

const RUNNERS = {
  momentum: runMomentum,
  meanrev: runMeanReversion,
  dca: runDca,
  buyhold: runBuyAndHold,
};

function currentOpts() {
  const opts = {
    startCapital: Number($("capital").value) || 10000,
    feeBps: Number($("feeBps").value) || 0,
    slippageBps: Number($("slippageBps").value) || 0,
  };
  for (const [key] of PARAM_DEFS[$("strategySel").value]) {
    const el = $("param_" + key);
    if (el) opts[key] = Number(el.value);
  }
  return opts;
}

function renderParamFields() {
  const strat = $("strategySel").value;
  $("paramFields").innerHTML = PARAM_DEFS[strat]
    .map(
      ([key, label, def, min, max]) =>
        `<label>${label}<input type="number" id="param_${key}" value="${def}" min="${min}" max="${max}" step="1"></label>`,
    )
    .join("");
  for (const [key] of PARAM_DEFS[strat]) {
    $("param_" + key).addEventListener("input", runStudio);
  }
}

// --- charts ---------------------------------------------------------------------

function drawChart(canvas, series, { fmtY }) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const all = series.flatMap((s) => s.points);
  if (!all.length) return;
  let min = Infinity, max = -Infinity, t0 = Infinity, t1 = -Infinity;
  for (const [t, v] of all) {
    if (v < min) min = v;
    if (v > max) max = v;
    if (t < t0) t0 = t;
    if (t > t1) t1 = t;
  }
  const pad = (max - min) * 0.06 || 1;
  min -= pad; max += pad;
  const L = 64, R = 8, T = 8, B = 20;
  const X = (t) => L + ((t - t0) / (t1 - t0 || 1)) * (w - L - R);
  const Y = (v) => T + (1 - (v - min) / (max - min)) * (h - T - B);
  ctx.font = "11px ui-monospace, monospace";
  ctx.strokeStyle = "#22304f";
  ctx.fillStyle = "#8fa1c7";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const v = min + ((max - min) * i) / 4;
    const y = Y(v);
    ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(w - R, y); ctx.stroke();
    ctx.fillText(fmtY(v), 4, y + 3);
  }
  for (const frac of [0, 0.5, 1]) {
    const t = t0 + (t1 - t0) * frac;
    const label = fmtDate(t);
    const x = Math.min(
      Math.max(X(t) - 28, L),
      w - R - ctx.measureText(label).width,
    );
    ctx.fillText(label, x, h - 5);
  }
  for (const s of series) {
    ctx.beginPath();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width || 1.8;
    ctx.setLineDash(s.dashed ? [5, 4] : []);
    s.points.forEach(([t, v], i) => {
      const x = X(t), y = Y(v);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }
  ctx.setLineDash([]);
}

// --- rendering --------------------------------------------------------------------

function renderRunbar() {
  const parts = [
    `run <strong>${run.runId}</strong>`,
    `generated ${run.generatedAt.slice(0, 16).replace("T", " ")} UTC`,
    `${run.tokenCount} tokens`,
    `${run.source.windowDays}d daily candles`,
    `sha256 ${meta?.sha256 ? meta.sha256.slice(0, 16) + "…" : "—"}`,
  ];
  if (meta?.anchored && meta.anchor) {
    parts.push(
      `<a href="${meta.anchor.explorerUrl}" target="_blank" rel="noopener">Solana devnet anchor ↗</a>`,
    );
  }
  $("runbar").innerHTML = parts.map((p) => `<span>${p}</span>`).join("");
}

function renderLeaderboard() {
  const keys = [
    ["buyhold", "B&H"],
    ["momentum", "MOM"],
    ["meanrev", "MR"],
    ["dca", "DCA"],
  ];
  const tb = $("leaderboard").querySelector("tbody");
  tb.innerHTML = run.tokens
    .map((t, i) => {
      const rs = keys.map(([k]) => t.results[k].totalReturnPct);
      const bestIdx = rs.indexOf(Math.max(...rs));
      const cells = rs
        .map(
          (v, j) =>
            `<td class="${cls(v)} ${j === bestIdx ? "best" : ""}">${fmtPct(v)}</td>`,
        )
        .join("");
      return `<tr data-i="${i}" class="${i === selToken ? "selected" : ""}">
        <td><strong>${t.symbol}</strong> <span class="muted">${t.name}</span></td>
        <td>${t.firstDay} → ${t.lastDay}</td>
        <td class="${cls(t.priceChangePct)}">${fmtPct(t.priceChangePct)}</td>
        ${cells}
        <td class="best">${keys[bestIdx][1]}</td>
      </tr>`;
    })
    .join("");
  tb.querySelectorAll("tr").forEach((tr) =>
    tr.addEventListener("click", () => {
      selToken = Number(tr.dataset.i);
      $("tokenSel").value = String(selToken);
      renderLeaderboard();
      runStudio();
      $("studio").scrollIntoView({ behavior: "smooth", block: "start" });
    }),
  );
}

function renderTrades(result) {
  const thead = $("trades").querySelector("thead");
  const tbody = $("trades").querySelector("tbody");
  if (result.buys) {
    thead.innerHTML =
      "<tr><th>Buy date</th><th>Price</th><th>Amount</th><th>Qty</th><th>vs final close</th></tr>";
    const finalClose = run.tokens[selToken].candles.at(-1)[4];
    tbody.innerHTML = result.buys.length
      ? result.buys
          .map(
            (b) => `<tr>
              <td>${fmtDate(b.t)}</td><td>${fmtPrice(b.price)}</td>
              <td>${fmtUsd(b.amountUsd)}</td><td>${Number(b.qty).toPrecision(5)}</td>
              <td class="${b.price < finalClose ? "pos" : "neg"}">${b.price < finalClose ? "below" : "above"}</td>
            </tr>`,
          )
          .join("")
      : `<tr><td colspan="5" class="muted">No buys passed the liquidity filter in this window.</td></tr>`;
    return;
  }
  thead.innerHTML =
    "<tr><th>Entry</th><th>Entry price</th><th>Exit</th><th>Exit price</th><th>Return</th><th>PnL</th></tr>";
  tbody.innerHTML = result.trades.length
    ? result.trades
        .map(
          (t) => `<tr>
            <td>${fmtDate(t.entryT)}</td><td>${fmtPrice(t.entryPrice)}</td>
            <td>${fmtDate(t.exitT)}${t.openEnded ? ' <span class="muted">(end)</span>' : ""}</td>
            <td>${fmtPrice(t.exitPrice)}</td>
            <td class="${cls(t.returnPct)}">${fmtPct(t.returnPct)}</td>
            <td class="${cls(t.pnlUsd)}">${fmtUsd(t.pnlUsd)}</td>
          </tr>`,
        )
        .join("")
    : `<tr><td colspan="6" class="muted">No trades in this window.</td></tr>`;
}

function runStudio() {
  const token = run.tokens[selToken];
  const stratKey = $("strategySel").value;
  const opts = currentOpts();
  const candles = token.candles.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
  const bench = runBuyAndHold(candles, opts);
  const result = RUNNERS[stratKey](candles, opts);

  $("tokenMeta").innerHTML =
    `<strong>${token.symbol}</strong> · ${token.name} · pool ${token.poolName} · ` +
    `reserve $${token.reserveUsd.toLocaleString("en-US")} · 24h volume $${token.volume24hUsd.toLocaleString("en-US")} · ` +
    `${token.candleCount} daily candles (${token.firstDay} → ${token.lastDay})`;
  $("legendStrat").textContent = result.label;

  drawChart($("priceChart"), [
    { points: candles.map((k) => [k.t, k.c]), color: "#8fa1c7", width: 1.2 },
  ], { fmtY: (v) => fmtPrice(v) });

  const series = [{ points: result.equity, color: "#b6f09c" }];
  if (stratKey !== "buyhold") {
    series.push({ points: bench.equity, color: "#f2b04e", dashed: true, width: 1.4 });
  }
  drawChart($("equityChart"), series, { fmtY: (v) => "$" + Math.round(v).toLocaleString("en-US") });

  const cards = [
    ["Final equity", fmtUsd(result.finalEquityUsd), ""],
    ["Total return", fmtPct(result.totalReturnPct), cls(result.totalReturnPct)],
    ["Max drawdown", fmtPct(result.maxDrawdownPct), "neg"],
    ["Win rate", result.winRatePct === null ? "—" : result.winRatePct.toFixed(1) + "%", ""],
    ["Trades", String(result.numTrades), ""],
    ["Buy & Hold return", fmtPct(bench.totalReturnPct), cls(bench.totalReturnPct)],
  ];
  if (result.totalInvestedUsd !== undefined) {
    cards.push(["Total invested (DCA)", fmtUsd(result.totalInvestedUsd), ""]);
  }
  $("metrics").innerHTML = cards
    .map(([k, v, c]) => `<div class="metric"><div class="k">${k}</div><div class="v ${c}">${v}</div></div>`)
    .join("");

  let note =
    `Assumptions: $${opts.startCapital.toLocaleString("en-US")} starting capital · ` +
    `${opts.feeBps} bps fee + ${opts.slippageBps} bps slippage per side · long-only · ` +
    `open positions valued at liquidation value (last close minus exit cost) at the window end.`;
  if (stratKey === "dca") {
    note += " DCA win rate = share of buys made below the final close.";
  }
  $("assumptions").textContent = note;

  renderTrades(result);
}

// --- boot ---------------------------------------------------------------------------

async function boot() {
  run = await (await fetch("runs.json")).json();
  try {
    meta = await (await fetch("run-meta.json")).json();
  } catch {
    meta = null;
  }
  renderRunbar();
  $("tokenSel").innerHTML = run.tokens
    .map((t, i) => `<option value="${i}">${t.symbol} — ${t.name}</option>`)
    .join("");
  $("tokenSel").addEventListener("change", () => {
    selToken = Number($("tokenSel").value);
    renderLeaderboard();
    runStudio();
  });
  $("strategySel").addEventListener("change", () => {
    renderParamFields();
    runStudio();
  });
  for (const id of ["feeBps", "slippageBps", "capital"]) {
    $(id).addEventListener("input", runStudio);
  }
  window.addEventListener("resize", runStudio);
  renderLeaderboard();
  renderParamFields();
  runStudio();
}

boot().catch((err) => {
  $("runbar").innerHTML = `<span class="neg">Failed to load run data: ${err.message}</span>`;
});
