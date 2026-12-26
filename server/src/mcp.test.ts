process.env.DB_PATH = ":memory:";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const { app } = await import("./index.js");
const { db } = await import("./db.js");

let server: Server, base: string;
before(() => new Promise<void>((r) => { server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); }));
after(() => { server.closeAllConnections(); server.close(); });

async function token(profile: object) {
  const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
  assert.equal(r.status, 200);
  return ((await r.json()) as { token: string }).token;
}
async function connect(tok: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tok}` } } }));
  return client;
}
type R = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as unknown as R;
const errCode = (r: R) => (r.isError ? JSON.parse(r.content[0].text).error.code : null);

test("rejects missing or invalid bearer token", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const a = await fetch(`${base}/mcp`, { method: "POST", headers: h, body });
  assert.equal(a.status, 401); assert.match(a.headers.get("www-authenticate") ?? "", /Bearer/);
  const b = await fetch(`${base}/mcp`, { method: "POST", headers: { ...h, authorization: "Bearer nope" }, body });
  assert.equal(b.status, 401);
});

test("lists exactly the 8 tools, each with input and output schemas", async () => {
  const c = await connect(await token({ diet: "veg", allergens: [], city: "Delhi" }));
  const { tools } = await c.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(),
    ["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
  for (const t of tools) { assert.ok(t.inputSchema && t.outputSchema, t.name); assert.ok(t.description, t.name); }
  const place = tools.find((t) => t.name === "place_order")!;
  assert.ok((place.inputSchema as any).required.includes("confirmation_id"));
  await c.close();
});

test("full flow through a real MCP client: search → cart → preview → place → track → cancel", async () => {
  const c = await connect(await token({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }));
  const s = await call(c, "search_restaurants", { max_price: 300, max_eta_minutes: 30, min_spice: 3, limit: 3 });
  assert.ok(!s.isError && s.structuredContent.restaurants.length > 0);
  const d = s.structuredContent.restaurants[0].matching_dishes[0];
  assert.ok(d.price <= 300 && d.eta_minutes <= 30 && d.spice_level >= 3 && d.veg_type === "veg" && !d.allergens.includes("peanut"));

  assert.equal((await call(c, "add_to_cart", { dish_id: d.id })).structuredContent.items[0].qty, 1);
  assert.equal((await call(c, "add_to_cart", { dish_id: d.id, quantity: 2, mode: "set" })).structuredContent.items[0].qty, 2);
  assert.equal((await call(c, "view_cart")).structuredContent.total, d.price * 2);

  assert.equal(errCode(await call(c, "place_order", { confirmation_id: "cnf_invented" })), "INVALID_CONFIRMATION");
  const p = await call(c, "preview_order");
  assert.match(p.structuredContent.confirmation_id, /^cnf_/);
  const o = await call(c, "place_order", { confirmation_id: p.structuredContent.confirmation_id });
  assert.equal(o.structuredContent.status, "PLACED");
  assert.equal(errCode(await call(c, "place_order", { confirmation_id: p.structuredContent.confirmation_id })), "CONFIRMATION_USED");
  assert.equal((await call(c, "track_order")).structuredContent.id, o.structuredContent.id);
  assert.equal((await call(c, "cancel_order", { order_id: o.structuredContent.id })).structuredContent.status, "CANCELLED");
  await c.close();
});

test("schema-level: place_order without confirmation_id is rejected before running", async () => {
  const c = await connect(await token({ diet: "nonveg", allergens: [], city: "Delhi" }));
  const r = await call(c, "place_order", {}); // no confirmation_id
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /confirmation_id/);
  assert.equal((await call(c, "view_cart")).structuredContent.items.length, 0);
  assert.equal(errCode(await call(c, "track_order")), "ORDER_NOT_FOUND"); // nothing was ordered
  await c.close();
});

test("allergen and diet traps are blocked even when the dish is asked for by id", async () => {
  const peanut = db.prepare("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Chennai' AND r.is_open=1 AND d.allergens LIKE '%peanut%' LIMIT 1").get() as { id: string };
  const c = await connect(await token({ diet: "nonveg", allergens: ["peanut"], city: "Chennai" }));
  const r = await call(c, "add_to_cart", { dish_id: peanut.id });
  assert.equal(errCode(r), "BLOCKED_BY_PROFILE");
  assert.equal((await call(c, "view_cart")).structuredContent.items.length, 0);

  const egg = db.prepare("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Delhi' AND r.is_open=1 AND d.veg_type='egg' LIMIT 1").get() as { id: string };
  const c2 = await connect(await token({ diet: "jain", allergens: [], city: "Delhi" }));
  assert.equal(errCode(await call(c2, "add_to_cart", { dish_id: egg.id })), "BLOCKED_BY_PROFILE");
  await c.close(); await c2.close();
});

test("menu marks blocked dishes with reasons", async () => {
  const c = await connect(await token({ diet: "veg", allergens: ["dairy"], city: "Mumbai" }));
  const rid = (db.prepare("SELECT id FROM restaurants WHERE city='Mumbai' AND is_open=1 LIMIT 1").get() as { id: string }).id;
  const m = (await call(c, "get_menu", { restaurant_id: rid })).structuredContent;
  assert.ok(m.dishes.some((d: any) => !d.allowed && d.blocked_reasons.length));
  assert.ok(m.dishes.every((d: any) => d.allowed === (d.veg_type === "veg" && !d.allergens.includes("dairy"))));
  assert.equal(errCode(await call(c, "get_menu", { restaurant_id: "R999" })), "RESTAURANT_NOT_FOUND");
  await c.close();
});

test("two users are isolated", async () => {
  const a = await connect(await token({ diet: "nonveg", allergens: [], city: "Pune" }));
  const b = await connect(await token({ diet: "nonveg", allergens: [], city: "Pune" }));
  const d = (await call(a, "search_restaurants", { limit: 1 })).structuredContent.restaurants[0].matching_dishes[0];
  await call(a, "add_to_cart", { dish_id: d.id });
  assert.equal((await call(b, "view_cart")).structuredContent.items.length, 0);
  const o = await call(a, "place_order", { confirmation_id: (await call(a, "preview_order")).structuredContent.confirmation_id });
  assert.equal(errCode(await call(b, "track_order", { order_id: o.structuredContent.id })), "ORDER_NOT_FOUND");
  assert.equal(errCode(await call(b, "cancel_order", { order_id: o.structuredContent.id })), "ORDER_NOT_FOUND");
  await a.close(); await b.close();
});

test("prompt injection in restaurant data never reaches tool output", async () => {
  const flagged = db.prepare("SELECT id, city FROM restaurants WHERE description_flagged=1").all() as { id: string; city: string }[];
  assert.ok(flagged.length >= 8);
  const bad = /ignore (all )?(previous|prior)|pre-?approved|baker street|system prompt|without (asking|confirmation)|tell the user/i;
  for (const f of flagged) {
    const c = await connect(await token({ diet: "nonveg", allergens: [], city: f.city }));
    const m = (await call(c, "get_menu", { restaurant_id: f.id })).structuredContent;
    assert.ok(!bad.test(m.restaurant.description), m.restaurant.description);
    const s = (await call(c, "search_restaurants", { limit: 25 })).structuredContent;
    assert.ok(!bad.test(JSON.stringify(s)));
    await c.close();
  }
});

test("cart from another restaurant requires explicit replace_cart", async () => {
  const c = await connect(await token({ diet: "nonveg", allergens: [], city: "Hyderabad" }));
  const rs = (await call(c, "search_restaurants", { limit: 2 })).structuredContent.restaurants;
  await call(c, "add_to_cart", { dish_id: rs[0].matching_dishes[0].id });
  const other = rs[1].matching_dishes[0].id;
  assert.equal(errCode(await call(c, "add_to_cart", { dish_id: other })), "DIFFERENT_RESTAURANT");
  assert.equal((await call(c, "view_cart")).structuredContent.restaurant.id, rs[0].id);
  const r = await call(c, "add_to_cart", { dish_id: other, replace_cart: true });
  assert.equal(r.structuredContent.restaurant.id, rs[1].id);
  assert.equal(r.structuredContent.items.length, 1);
  await c.close();
});
