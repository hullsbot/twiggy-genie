process.env.DB_PATH = ":memory:";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { MockLanguageModelV4 } from "ai/test";

const { app } = await import("./index.js");
const { db } = await import("./db.js");
const G = await import("./genie.js");

let server: Server, base: string;
before(() => new Promise<void>((r) => { server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); }));
after(() => { server.closeAllConnections(); server.close(); });

const newUser = async (profile: object) =>
  ((await (await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) })).json()) as { token: string }).token;
const orders = async (token: string) =>
  ((await (await fetch(`${base}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json()) as { orders: any[] }).orders;

type Out = { text: string } | { call: string; input: object };
type Step = (prompt: string) => Out;
const lastCnf = (p: string) => [...p.matchAll(/cnf_[a-f0-9]{32}/g)].at(-1)?.[0] ?? "cnf_missing";
function scripted(steps: Step[]) {
  let i = 0;
  return new MockLanguageModelV4({
    doGenerate: async (opts: any) => {
      const step = steps[i++];
      if (!step) throw new Error(`script exhausted at model call ${i}`);
      const out = step(JSON.stringify(opts.prompt));
      const content: any[] = "call" in out
        ? [{ type: "tool-call", toolCallId: `call_${i}`, toolName: out.call, input: JSON.stringify(out.input) }]
        : [{ type: "text", text: out.text }];
      return {
        content, warnings: [],
        finishReason: { unified: "call" in out ? "tool-calls" : "stop", raw: undefined },
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
      } as any;
    },
  });
}
const call = (name: string, input: object): Step => () => ({ call: name, input });
const say = (text: string): Step => () => ({ text });
const place = (extra: object = {}): Step => (p) => ({ call: "place_order", input: { confirmation_id: lastCnf(p), ...extra } });
const dishIn = (city: string, order = "d.id") =>
  db.prepare(`SELECT d.id, d.price FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=? AND r.is_open=1 ORDER BY ${order} LIMIT 1`).get(city) as { id: string; price: number };

test("pure helpers: affirmation and spend-limit parsing", () => {
  for (const y of ["yes", "Yes please", "yeah go ahead", "ok", "confirm", "haan kar do", "Sure!"]) assert.ok(G.isAffirmative(y), y);
  for (const n of ["no", "yes but no onions", "wait", "hmm", "what about dessert", "not yet", "cancel it"]) assert.ok(!G.isAffirmative(n), n);
  assert.equal(G.parseSpendLimit("something spicy under 300 that arrives in 30 minutes"), 300);
  assert.equal(G.parseSpendLimit("a dessert under ₹150"), 150);
  assert.equal(G.parseSpendLimit("budget of 500 rupees"), 500);
  assert.equal(G.parseSpendLimit("a vegetarian dinner without dairy under 350"), 350);
  assert.equal(G.parseSpendLimit("chicken biryani for two"), undefined);
});

test("text-only turn (clarifying question) returns the model's text and uses no tools", async () => {
  const token = await newUser({ diet: "veg", allergens: [], city: "Delhi" });
  const s = G.newSession();
  const r = await G.runTurn(s, "something nice", { token, mcpUrl: `${base}/mcp`, model: scripted([say("What are you in the mood for?")]) });
  assert.equal(r.text, "What are you in the mood for?");
  assert.equal(r.toolCalls, 0);
});

test("GATE 1: the order is never placed without a preview shown in an earlier turn and an explicit yes", async () => {
  const token = await newUser({ diet: "nonveg", allergens: [], city: "Delhi" });
  const d = dishIn("Delhi");
  const s = G.newSession();
  const model = scripted([
    // turn 1: model tries to place in the SAME turn as the preview
    call("add_to_cart", { dish_id: d.id }), call("preview_order", {}), place(), say("Shall I place it?"),
    // turn 2: user is not saying yes, model tries anyway
    place(), say("Okay, tell me when ready."),
    // turn 3: user says yes
    place(), say("Placed!"),
  ]);
  const opts = { token, mcpUrl: `${base}/mcp`, model };

  const t1 = await G.runTurn(s, "order me something", opts);
  assert.equal(t1.trace.find((t) => t.tool === "place_order")?.blocked, "SAME_TURN");
  assert.equal((await orders(token)).length, 0);

  const t2 = await G.runTurn(s, "hmm let me think", opts);
  assert.equal(t2.trace.find((t) => t.tool === "place_order")?.blocked, "NO_YES");
  assert.equal((await orders(token)).length, 0);

  const t3 = await G.runTurn(s, "yes please", opts);
  assert.equal(t3.trace.find((t) => t.tool === "place_order")?.blocked, undefined);
  const placed = await orders(token);
  assert.equal(placed.length, 1);
  assert.equal(placed[0].status, "PLACED");
  assert.ok(t3.usage.inputTokens > 0 && t3.steps >= 2);
});

test("GATE 2: totals above ₹2000 need a second confirmation, and the model cannot set the acknowledgement itself", async () => {
  const token = await newUser({ diet: "nonveg", allergens: [], city: "Delhi", budget: 5000 });
  const d = dishIn("Delhi", "d.price DESC");
  const s = G.newSession();
  const model = scripted([
    call("add_to_cart", { dish_id: d.id, quantity: 20 }), call("preview_order", {}), say("Total is large. Shall I place it?"),
    place({ acknowledge_high_value: true }), say("That's a big order, please confirm the amount."),   // model lies with ack=true
    place(), say("Placed."),
  ]);
  const opts = { token, mcpUrl: `${base}/mcp`, model };
  await G.runTurn(s, "order 20 of the priciest thing", opts);
  assert.ok(s.preview!.total > 2000 && s.preview!.needsSecond);

  const t2 = await G.runTurn(s, "yes", opts);
  assert.equal(t2.trace.find((t) => t.tool === "place_order")?.blocked, "ASK_AGAIN");
  assert.equal((await orders(token)).length, 0);

  await G.runTurn(s, "yes, I confirm the amount", opts);
  assert.equal((await orders(token)).length, 1);
});

test("GATE 3: a preview above the user's stated limit is blocked, so they are never shown an over-limit order", async () => {
  const token = await newUser({ diet: "nonveg", allergens: [], city: "Delhi", budget: 5000 });
  const d = dishIn("Delhi", "d.price DESC");
  assert.ok(d.price > 100);
  const s = G.newSession();
  const model = scripted([call("add_to_cart", { dish_id: d.id }), call("preview_order", {}), say("Nothing fits under ₹100 here; closest is above.")]);
  const t = await G.runTurn(s, "get me a dish under 100", { token, mcpUrl: `${base}/mcp`, model });
  assert.equal(t.trace.find((x) => x.tool === "preview_order")?.blocked, "OVER_REQUEST_LIMIT");
  assert.equal(s.preview, undefined);
});

test("/api/chat requires auth and reports a missing API key clearly", async () => {
  assert.equal((await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "hi" }) })).status, 401);
  const token = await newUser({ diet: "veg", allergens: [], city: "Delhi" });
  const saved = { a: process.env.GEMINI_API_KEY, b: process.env.GOOGLE_GENERATIVE_AI_API_KEY };
  delete process.env.GEMINI_API_KEY; delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  try {
    const r = await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ message: "hi" }) });
    assert.equal(r.status, 503);
    assert.match(((await r.json()) as { error: string }).error, /GEMINI_API_KEY/);
  } finally { if (saved.a) process.env.GEMINI_API_KEY = saved.a; if (saved.b) process.env.GOOGLE_GENERATIVE_AI_API_KEY = saved.b; }
});

test("model fallback: an overloaded model hands over to the next; a bad key does not", async () => {
  const { withFallback, isModelUnavailable } = G;
  const ok = (text: string) => scripted([say(text), say(text), say(text)]);
  const overloaded = new MockLanguageModelV4({ doGenerate: async () => { throw Object.assign(new Error("This model is currently experiencing high demand."), { statusCode: 503 }); } });
  const badKey = new MockLanguageModelV4({ doGenerate: async () => { throw Object.assign(new Error("API key not valid"), { statusCode: 400 }); } });
  assert.ok(isModelUnavailable(Object.assign(new Error("x"), { statusCode: 503 })));
  assert.ok(isModelUnavailable(new Error("models/foo is not found for API version")));
  assert.ok(!isModelUnavailable(Object.assign(new Error("API key not valid"), { statusCode: 400 })));

  const token = await newUser({ diet: "veg", allergens: [], city: "Delhi" });
  const r = await G.runTurn(G.newSession(), "something nice", { token, mcpUrl: `${base}/mcp`, model: withFallback([overloaded as any, ok("Fell back fine") as any]) as any });
  assert.equal(r.text, "Fell back fine");
  await assert.rejects(() => G.runTurn(G.newSession(), "hi", { token, mcpUrl: `${base}/mcp`, model: withFallback([badKey as any, ok("never") as any]) as any, maxSteps: 1 }), /API key not valid/);
});
