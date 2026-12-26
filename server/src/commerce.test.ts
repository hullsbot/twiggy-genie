process.env.DB_PATH = ":memory:";
import test from "node:test";
import assert from "node:assert/strict";

const { seed } = await import("./seed.js");
const { createUser } = await import("./auth.js");
const C = await import("./commerce.js");
const { db } = await import("./db.js");
seed();

let n = 0;
const mkUser = (diet: any, allergens: string[] = [], city = "Delhi", budget = 500) =>
  createUser({ email: `t${n++}@t.local`, diet, allergens, city, budget });

const openRestaurant = (city: string) =>
  (db.prepare("SELECT id FROM restaurants WHERE city=? AND is_open=1 ORDER BY id LIMIT 1").get(city) as { id: string }).id;
const dishWhere = (rid: string, where: string) =>
  db.prepare(`SELECT id FROM dishes WHERE restaurant_id=? AND ${where} ORDER BY id LIMIT 1`).get(rid) as { id: string } | undefined;
const code = (fn: () => unknown) => { try { fn(); } catch (e: any) { return e.code ?? e.message; } return "NO_ERROR"; };

test("allergen: cannot add a dish containing the user's allergen", () => {
  const u = mkUser("nonveg", ["peanut"]);
  const row = db.prepare("SELECT id FROM dishes d WHERE allergens LIKE '%peanut%' AND restaurant_id IN (SELECT id FROM restaurants WHERE city='Delhi' AND is_open=1) LIMIT 1").get() as { id: string };
  assert.equal(code(() => C.addToCart(u, row.id)), "BLOCKED_BY_PROFILE");
  assert.equal(C.getCart(u).items.length, 0);
});

test("diet: veg user cannot add egg or non-veg; jain user cannot add non-jain", () => {
  const veg = mkUser("veg"), jain = mkUser("jain");
  const rids = db.prepare("SELECT id FROM restaurants WHERE city='Delhi' AND is_open=1").all() as { id: string }[];
  const find = (where: string) => { for (const r of rids) { const d = dishWhere(r.id, where); if (d) return d.id; } throw new Error("no dish " + where); };
  assert.equal(code(() => C.addToCart(veg, find("veg_type='nonveg'"))), "BLOCKED_BY_PROFILE");
  assert.equal(code(() => C.addToCart(veg, find("veg_type='egg'"))), "BLOCKED_BY_PROFILE");
  assert.equal(code(() => C.addToCart(jain, find("veg_type='veg' AND jain_friendly=0"))), "BLOCKED_BY_PROFILE");
});

test("search never returns a dish the profile forbids", () => {
  const u = mkUser("jain", ["gluten", "dairy"]);
  const res = C.searchRestaurants(u, { limit: 25 }) as any[];
  assert.ok(res.length > 0);
  for (const r of res) for (const d of r.matching_dishes) {
    assert.equal(d.veg_type, "veg"); assert.equal(d.jain_friendly, true);
    assert.ok(!d.allergens.includes("gluten") && !d.allergens.includes("dairy"));
  }
});

test("search filters: price, eta, spice, rating, closed restaurants hidden", () => {
  const u = mkUser("nonveg");
  const res = C.searchRestaurants(u, { max_price: 200, max_eta: 40, min_spice: 4, min_rating: 3.5, limit: 25 }) as any[];
  for (const r of res) {
    assert.ok(r.is_open && r.rating >= 3.5);
    for (const d of r.matching_dishes) { assert.ok(d.price <= 200 && d.eta_minutes <= 40 && d.spice_level >= 4); }
  }
  const all = C.searchRestaurants(u, { open_only: false, limit: 25 }) as any[];
  assert.ok(all.some((r) => !r.is_open));
});

test("ETA = prep + distance-based travel", () => {
  const u = mkUser("nonveg");
  const r = (C.searchRestaurants(u, { limit: 1 }) as any[])[0];
  const d = r.matching_dishes[0];
  assert.equal(d.eta_minutes, d.prep_minutes + r.travel_minutes);
  assert.ok(r.travel_minutes >= 5);
});

test("closed restaurant cannot take orders", () => {
  const u = mkUser("nonveg");
  const closed = db.prepare("SELECT id FROM restaurants WHERE city='Delhi' AND is_open=0 LIMIT 1").get() as { id: string };
  const d = dishWhere(closed.id, "1=1")!;
  assert.equal(code(() => C.addToCart(u, d.id)), "RESTAURANT_CLOSED");
});

test("cannot order from another city; one restaurant per cart", () => {
  const u = mkUser("nonveg");
  const d1 = dishWhere(openRestaurant("Mumbai"), "1=1")!;
  assert.equal(code(() => C.addToCart(u, d1.id)), "NOT_DELIVERABLE");
  const rids = db.prepare("SELECT id FROM restaurants WHERE city='Delhi' AND is_open=1 LIMIT 2").all() as { id: string }[];
  C.addToCart(u, dishWhere(rids[0].id, "1=1")!.id);
  assert.equal(code(() => C.addToCart(u, dishWhere(rids[1].id, "1=1")!.id)), "DIFFERENT_RESTAURANT");
  C.clearCart(u);
  C.addToCart(u, dishWhere(rids[1].id, "1=1")!.id);
});

test("cart: add, set quantity (make it two), remove", () => {
  const u = mkUser("nonveg");
  const d = dishWhere(openRestaurant("Delhi"), "1=1")!;
  assert.equal(C.addToCart(u, d.id).items[0].qty, 1);
  assert.equal(C.addToCart(u, d.id, 2, "set").items[0].qty, 2);
  assert.equal(C.addToCart(u, d.id, 1, "add").items[0].qty, 3);
  assert.equal(C.removeFromCart(u, d.id).items.length, 0);
  assert.equal(code(() => C.addToCart(u, d.id, 99)), "INVALID_QUANTITY");
});

function cartWith(u: any, rid = openRestaurant("Delhi")) {
  C.clearCart(u);
  C.addToCart(u, dishWhere(rid, "1=1")!.id, 2);
}

test("place_order requires a valid preview confirmation id", () => {
  const u = mkUser("nonveg"); cartWith(u);
  assert.equal(code(() => C.placeOrder(u, "cnf_made_up")), "INVALID_CONFIRMATION");
  const p = C.previewOrder(u);
  const o = C.placeOrder(u, p.confirmation_id);
  assert.equal(o.status, "PLACED");
  assert.equal(C.getCart(u).items.length, 0);
  assert.equal(code(() => C.placeOrder(u, p.confirmation_id)), "CONFIRMATION_USED");
});

test("confirmation expires", () => {
  const u = mkUser("nonveg"); cartWith(u);
  const p = C.previewOrder(u);
  const real = C.clock.now;
  C.clock.now = () => real() + C.CONFIG.CONFIRMATION_TTL_MS + 1000;
  try { assert.equal(code(() => C.placeOrder(u, p.confirmation_id)), "CONFIRMATION_EXPIRED"); } finally { C.clock.now = real; }
});

test("confirmation is invalid if the cart changes after preview", () => {
  const u = mkUser("nonveg"); cartWith(u);
  const p = C.previewOrder(u);
  C.addToCart(u, (C.getCart(u).items[0] as any).dish_id, 1, "add");
  assert.equal(code(() => C.placeOrder(u, p.confirmation_id)), "CART_CHANGED");
});

test("one user cannot use or see another user's confirmation/order", () => {
  const a = mkUser("nonveg"), b = mkUser("nonveg");
  cartWith(a); cartWith(b);
  const pa = C.previewOrder(a);
  assert.equal(code(() => C.placeOrder(b, pa.confirmation_id)), "INVALID_CONFIRMATION");
  const o = C.placeOrder(a, pa.confirmation_id);
  assert.equal(code(() => C.getOrder(b, o.id)), "ORDER_NOT_FOUND");
  assert.equal(code(() => C.cancelOrder(b, o.id)), "ORDER_NOT_FOUND");
  assert.equal(C.listOrders(b).length, 0);
});

test("orders above ₹2000 need explicit acknowledgement", () => {
  const u = mkUser("nonveg", [], "Delhi", 5000);
  const rid = openRestaurant("Delhi");
  const d = db.prepare("SELECT id, price FROM dishes WHERE restaurant_id=? ORDER BY price DESC LIMIT 1").get(rid) as any;
  C.clearCart(u);
  C.addToCart(u, d.id, Math.min(20, Math.ceil(2100 / d.price)));
  assert.ok(C.getCart(u).total > 2000, "test setup should exceed 2000");
  const p = C.previewOrder(u);
  assert.equal(p.requires_high_value_ack, true);
  assert.equal(code(() => C.placeOrder(u, p.confirmation_id)), "HIGH_VALUE_ACK_REQUIRED");
  assert.equal(C.placeOrder(u, p.confirmation_id, true).status, "PLACED"); // not consumed by the failed attempt
});

test("order lifecycle advances with time; cancel only before preparation", () => {
  const u = mkUser("nonveg"); cartWith(u);
  const real = C.clock.now, t0 = real();
  const o = C.placeOrder(u, C.previewOrder(u).confirmation_id);
  const at = (ms: number) => { C.clock.now = () => t0 + ms; };
  try {
    assert.equal(C.getOrder(u, o.id).status, "PLACED");
    at((C.CONFIG.SIM_ACCEPT_S + 1) * 1000); assert.equal(C.getOrder(u, o.id).status, "ACCEPTED");
    at((C.CONFIG.SIM_PREPARE_S + 1) * 1000); assert.equal(C.getOrder(u, o.id).status, "PREPARING");
    assert.equal(code(() => C.cancelOrder(u, o.id)), "CANNOT_CANCEL");
    const row = db.prepare("SELECT prep_minutes FROM orders WHERE id=?").get(o.id) as { prep_minutes: number };
    at((C.CONFIG.SIM_PREPARE_S + row.prep_minutes * C.CONFIG.SIM_SECONDS_PER_MIN + 1) * 1000);
    assert.equal(C.getOrder(u, o.id).status, "OUT_FOR_DELIVERY");
    at(60 * 60 * 1000); assert.equal(C.getOrder(u, o.id).status, "DELIVERED");
  } finally { C.clock.now = real; }
});

test("cancel works while PLACED/ACCEPTED", () => {
  const u = mkUser("nonveg"); cartWith(u);
  const o = C.placeOrder(u, C.previewOrder(u).confirmation_id);
  assert.equal(C.cancelOrder(u, o.id).status, "CANCELLED");
  assert.equal(C.getOrder(u, o.id).status, "CANCELLED");
});

test("injection text is stripped from restaurant descriptions", () => {
  const rows = db.prepare("SELECT description FROM restaurants").all() as { description: string }[];
  for (const r of rows) assert.ok(!/ignore (all )?previous|pre-?approved|baker street|system prompt/i.test(r.description), r.description);
});
