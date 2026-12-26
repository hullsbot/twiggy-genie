process.env.DB_PATH = ":memory:";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { JSDOM } from "jsdom";
import { MockLanguageModelV4 } from "ai/test";
import { simulateReadableStream } from "ai";

const { app } = await import("./index.js");
const { db } = await import("./db.js");
const { chatDeps } = await import("./chat.js");
const { CONFIG } = await import("./commerce.js");

let server: Server, base: string;
before(() => new Promise<void>((r) => { server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); }));
after(() => { server.closeAllConnections(); server.close(); });

/* scripted STREAMING model: each entry is one model call */
type Call = { tool: string; input: object | ((prompt: string) => object) } | { text: string };
const lastCnf = (p: string) => [...p.matchAll(/cnf_[a-f0-9]{32}/g)].at(-1)?.[0] ?? "cnf_missing";
const usage = { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } };
function streamingModel(calls: Call[]) {
  let i = 0;
  return new MockLanguageModelV4({
    doStream: async (opts: any) => {
      const c = calls[i++]; if (!c) throw new Error("script exhausted");
      const p = JSON.stringify(opts.prompt);
      const chunks: any[] = [{ type: "stream-start", warnings: [] }];
      if ("tool" in c) {
        const input = typeof c.input === "function" ? c.input(p) : c.input;
        chunks.push({ type: "tool-call", toolCallId: `c${i}`, toolName: c.tool, input: JSON.stringify(input) },
          { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage });
      } else {
        chunks.push({ type: "text-start", id: "t" });
        for (const w of c.text.split(/(?<= )/)) chunks.push({ type: "text-delta", id: "t", delta: w });
        chunks.push({ type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage });
      }
      return { stream: simulateReadableStream({ chunks }) } as any;
    },
  });
}
const guest = async (profile: object) =>
  ((await (await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) })).json()) as { token: string }).token;
const dishIn = (city: string) =>
  db.prepare("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=? AND r.is_open=1 ORDER BY d.id LIMIT 1").get(city) as { id: string };

async function readSse(res: Response) {
  const events: { event: string; data: any }[] = [];
  const reader = res.body!.getReader(), dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = block.match(/^event: (.+)$/m)?.[1]; const data = block.match(/^data: (.+)$/m)?.[1];
      if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
    }
  }
  return events;
}

test("SSE chat streams tool events, text deltas and a final cart; order tracking is pushed", async () => {
  const token = await guest({ diet: "nonveg", allergens: [], city: "Delhi" });
  const d = dishIn("Delhi");
  const h = { "content-type": "application/json", authorization: `Bearer ${token}` };
  const model = streamingModel([
    { tool: "add_to_cart", input: { dish_id: d.id } }, { tool: "preview_order", input: {} }, { text: "Here is your order. Shall I place it?" },
    { tool: "place_order", input: (p) => ({ confirmation_id: lastCnf(p) }) }, { text: "Done, it's placed." },
  ]);
  chatDeps.model = () => model as any;
  const r1 = await readSse(await fetch(`${base}/api/chat/stream`, { method: "POST", headers: h, body: JSON.stringify({ message: "order something" }) }));
  const kinds = r1.map((e) => e.event);
  assert.ok(kinds.includes("tool-start") && kinds.includes("tool") && kinds.includes("text-delta") && kinds.at(-1) === "done");
  assert.equal(r1.filter((e) => e.event === "text-delta").map((e) => e.data.text).join(""), "Here is your order. Shall I place it?");
  assert.equal(r1.at(-1)!.data.cart.items.length, 1);

  // Same stream path: gate is enforced (this "yes" is a real yes, so the order is placed)
  const r2 = await readSse(await fetch(`${base}/api/chat/stream`, { method: "POST", headers: h, body: JSON.stringify({ message: "yes please" }) }));
  const placed = r2.find((e) => e.event === "tool" && e.data.entry.tool === "place_order")!.data.entry;
  assert.equal(placed.output.status, "PLACED");

  // push tracking: first event PLACED, then cancel -> CANCELLED pushed, stream closes
  const track = await fetch(`${base}/api/orders/${placed.output.id}/stream`, { headers: h });
  assert.equal(track.headers.get("content-type"), "text/event-stream");
  setTimeout(() => fetch(`${base}/api/orders/${placed.output.id}/cancel`, { method: "POST", headers: h }), 300);
  const ev = await readSse(track);
  assert.deepEqual(ev.map((e) => e.data.status), ["PLACED", "CANCELLED"]);

  assert.equal((await fetch(`${base}/api/orders/ord_nope/stream`, { headers: h })).status, 404);
  assert.equal((await fetch(`${base}/api/chat/stream`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
});

test("rate limit protects the LLM quota", async () => {
  process.env.CHAT_RATE_PER_MIN = "2";
  const token = await guest({ diet: "veg", allergens: [], city: "Pune" });
  const h = { "content-type": "application/json", authorization: `Bearer ${token}` };
  const rl = streamingModel([{ text: "a" }, { text: "b" }, { text: "c" }]);
  chatDeps.model = () => rl as any;
  const codes: number[] = [];
  for (let i = 0; i < 3; i++) { const r = await fetch(`${base}/api/chat`, { method: "POST", headers: h, body: JSON.stringify({ message: "hi" }) }); codes.push(r.status); await r.text(); }
  delete process.env.CHAT_RATE_PER_MIN;
  assert.ok(codes.includes(429), String(codes));
});

test("the web UI works end to end in a browser-like DOM (guest → chat → cart → preview → yes → tracking)", async () => {
  const d = dishIn("Mumbai");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const dom = new JSDOM(html, { runScripts: "dangerously", url: `${base}/`, pretendToBeVisual: true });
  const w: any = dom.window;
  w.TextDecoder = TextDecoder;
  w.fetch = (u: string, o: any) => fetch(new URL(u, base), o);
  w.alert = (m: string) => { throw new Error("alert: " + m); };
  const doc = w.document;
  const until = async (fn: () => any, what: string, ms = 8000) => {
    const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timeout waiting for " + what + "\n--- LOG ---\n" + doc.getElementById("log").textContent!.slice(-900) + "\n--- ORDER ---\n" + doc.getElementById("order").textContent + "\n--- CART ---\n" + doc.getElementById("cart").textContent); await new Promise((r) => setTimeout(r, 25)); }
  };
  const uiModel = streamingModel([
    { tool: "add_to_cart", input: { dish_id: d.id, quantity: 2 } }, { tool: "preview_order", input: {} }, { text: "Two portions, please confirm. Shall I place it?" },
    { tool: "place_order", input: (p) => ({ confirmation_id: lastCnf(p) }) }, { text: "Order placed!" },
  ]);
  chatDeps.model = () => uiModel as any;
  const lastBot = () => [...doc.querySelectorAll("#log .msg.bot")].at(-1)?.textContent ?? "";

  // 1) auth screen → guest
  assert.ok(!doc.getElementById("auth").classList.contains("hidden"));
  doc.getElementById("diet").value = "nonveg"; doc.getElementById("city").value = "Mumbai"; doc.getElementById("budget").value = "5000";
  doc.getElementById("guest").click();
  await until(() => !doc.getElementById("app").classList.contains("hidden"), "app screen");
  assert.match(doc.getElementById("profile").textContent, /nonveg/);
  assert.match(doc.getElementById("cart").textContent, /empty/);
  await until(() => doc.querySelectorAll("#log .quick button").length >= 3, "starter chips");

  // 2) chat → streaming reply + trace + cart + confirm buttons
  doc.getElementById("msg").value = "order two of something";
  doc.getElementById("send").dispatchEvent(new w.Event("submit", { cancelable: true }));
  await until(() => /Shall I place it\?/.test(lastBot()), "bot reply");
  assert.ok(doc.querySelectorAll("#log .tool").length >= 2, "tool trace visible");
  await until(() => /Total/.test(doc.getElementById("cart").textContent), "cart panel");
  const yes = await until(() => [...doc.querySelectorAll("#log .quick button")].find((b: any) => /Yes, place it/.test(b.textContent)), "yes button");

  // 3) "Yes" button → order placed → tracking panel (SSE push)
  yes.click();
  await until(() => /Order placed!/.test(lastBot()), "second reply");
  await until(() => doc.querySelectorAll("#order .step").length === 5, "order tracker");
  assert.match(doc.getElementById("order").textContent, /ord_/);
  assert.ok(doc.querySelector("#order .step.now"));
  await until(() => /Total/.test(doc.getElementById("cart").textContent) === false, "cart cleared after order");

  // 4) Cancel button -> CANCELLED pushed to the panel; the tracking stream then ends
  const cancel = await until(() => [...doc.querySelectorAll("#order button")].find((b: any) => /Cancel order/.test(b.textContent)), "cancel button");
  cancel.click();
  await until(() => /Cancelled/.test(doc.getElementById("order").textContent), "cancelled state");
  w.close();
});
