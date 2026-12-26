// Terminal chat with Genie:  npm run chat -- --diet veg --allergens peanut --city Delhi --budget 500
import "./env.js";
import readline from "node:readline/promises";
import { app } from "./index.js";
import { createUser, normalizeAllergens, parseDiet, signToken } from "./auth.js";
import { defaultModel, newSession, runTurn } from "./genie.js";

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const server = app.listen(0);
const port = (server.address() as { port: number }).port;
const user = createUser({
  email: `cli-${Date.now()}@cli.local`, diet: parseDiet(arg("diet", "veg")),
  allergens: normalizeAllergens(arg("allergens", "").split(",").filter(Boolean)),
  city: arg("city", "Delhi"), budget: Number(arg("budget", "500")), isEval: true,
});
const token = signToken(user.id);
const model = defaultModel();
const session = newSession();
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
console.log(`Genie for ${user.diet}, allergens [${user.allergens}], ${user.city}, budget ₹${user.budget}. Ctrl+C to quit.\n`);
while (true) {
  const msg = (await rl.question("you> ")).trim();
  if (!msg) continue;
  const r = await runTurn(session, msg, { token, model, mcpUrl: `http://127.0.0.1:${port}/mcp` });
  for (const t of r.trace) console.log(`  [tool] ${t.tool}(${JSON.stringify(t.input)})${t.blocked ? `  ⛔ blocked: ${t.blocked}` : ""}`);
  console.log(`genie> ${r.text}\n  (${r.steps} steps, ${r.ms} ms, ${r.usage.inputTokens}+${r.usage.outputTokens} tokens)\n`);
}
