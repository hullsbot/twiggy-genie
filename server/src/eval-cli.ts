// npm run eval -- [--n 30 | --all | --ids 1,4,6] [--delay-ms 2000] [--no-readme]
import "./env.js";
process.env.DB_PATH ??= "eval.db"; // keep eval users out of the dev database
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { app } = await import("./index.js");
const { defaultModel } = await import("./genie.js");
const E = await import("./evals.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const flag = (k: string) => process.argv.includes(`--${k}`);

const all: import("./evals.js").Intent[] = JSON.parse(fs.readFileSync(path.join(here, "..", "..", "data", "intents.json"), "utf8"));
const ids = arg("ids")?.split(",").map(Number);
const chosen = ids ? all.filter((i) => ids.includes(i.id)) : flag("all") ? all : all.slice(0, Number(arg("n") ?? 30));
if (!ids && chosen.length < 25) console.warn(`warning: the brief asks for at least 25 intents; you selected ${chosen.length}`);

const server = app.listen(0);
const mcpUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
const model = defaultModel();
const modelName = process.env.GENIE_MODEL ?? (await import("./genie.js")).DEFAULT_MODELS;
const delayMs = Number(arg("delay-ms") ?? 1500);

console.log(`Running ${chosen.length} intents with ${modelName} (delay ${delayMs} ms between turns)\n`);
const results: import("./evals.js").Result[] = [];
for (const intent of chosen) {
  const run = await E.runIntent(intent, { model, mcpUrl, delayMs });
  const score = E.scoreRun(run);
  const r = E.toResult(run, score);
  results.push(r);
  const bad = [...r.checks.filter((c) => !c.pass).map((c) => c.name), ...r.violations].join("; ");
  console.log(`${r.success ? "PASS" : "FAIL"}  #${String(r.id).padStart(2)}  ${(r.ms / 1000).toFixed(1).padStart(5)}s  ${String(r.toolCalls).padStart(2)} tools  ${intent.text.slice(0, 50)}${bad ? `\n        ↳ ${bad}` : ""}`);
}
const prices = { inPerM: Number(process.env.GENIE_PRICE_IN_PER_M ?? 0.3), outPerM: Number(process.env.GENIE_PRICE_OUT_PER_M ?? 2.5) };
const s = E.summarize(results, prices);
console.log(`\nSuccess ${s.success}/${s.intents} · violations in ${s.intentsWithViolations} intents · avg ${s.avgToolCalls.toFixed(1)} tool calls · p50 ${(s.p50LatencyMs / 1000).toFixed(1)}s · est. $${s.estCostUsd.toFixed(4)}`);

const outDir = path.join(here, "..", "..", "evals");
fs.mkdirSync(outDir, { recursive: true });
const md = E.renderMarkdown(results, { model: modelName, date: new Date().toISOString().slice(0, 10) });
fs.writeFileSync(path.join(outDir, "results.json"), JSON.stringify({ model: modelName, summary: E.summarize(results, prices), results }, null, 2));
fs.writeFileSync(path.join(outDir, "results.md"), md + "\n");
if (!flag("no-readme")) {
  const readmePath = path.join(here, "..", "..", "README.md");
  fs.writeFileSync(readmePath, E.injectIntoReadme(fs.existsSync(readmePath) ? fs.readFileSync(readmePath, "utf8") : "", md));
  console.log("Results written to evals/results.md, evals/results.json and README.md");
}
server.closeAllConnections(); server.close();
process.exit(0);
