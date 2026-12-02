// Assemble the static demo site into /dist/ (repo root):
//   web/index.html, web/app.js, web/style.css  -> dist/
//   src/engine/strategies.mjs                  -> dist/strategies.js
//     (the demo imports the very same strategy code the engine ran)
//   a run JSON + its anchor meta               -> dist/runs.json, dist/run-meta.json
//
// CLI mode (`npm run site`) re-assembles from the newest archived run in
// /data/runs/ without any API calls. The runner imports buildSite()
// directly with an in-memory run.

import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = new URL("..", import.meta.url).pathname;

export async function buildSite({ runJson = null, runMeta = null } = {}) {
  const dist = join(ROOT, "dist");
  await mkdir(dist, { recursive: true });
  for (const f of ["index.html", "app.js", "style.css"]) {
    await copyFile(join(ROOT, "web", f), join(dist, f));
  }
  await copyFile(
    join(ROOT, "src/engine/strategies.mjs"),
    join(dist, "strategies.js"),
  );
  if (runJson) await writeFile(join(dist, "runs.json"), runJson);
  if (runMeta) {
    await writeFile(
      join(dist, "run-meta.json"),
      typeof runMeta === "string" ? runMeta : JSON.stringify(runMeta, null, 2),
    );
  }
  return dist;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const runsDir = join(ROOT, "data", "runs");
  const files = (await readdir(runsDir)).filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json")).sort();
  if (!files.length) throw new Error("No archived run in data/runs — run the engine first.");
  const latest = files[files.length - 1];
  const runJson = await readFile(join(runsDir, latest), "utf8");
  let runMeta = null;
  try {
    runMeta = await readFile(join(runsDir, latest.replace(/\.json$/, ".meta.json")), "utf8");
  } catch { /* run may predate anchoring */ }
  const dist = await buildSite({ runJson, runMeta });
  console.log(`site assembled in ${dist} from run ${latest}`);
}
