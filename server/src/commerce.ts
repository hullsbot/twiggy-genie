import crypto from "node:crypto";
import { db } from "./db.js";
import type { User } from "./auth.js";
import { dishViolations, parseDish, type Dish, type DishRow, type Violation } from "./rules.js";
import { haversineKm, travelMinutes } from "./geo.js";

export const clock = { now: () => Date.now() }; // overridable in tests

const num = (v: string | undefined, d: number) => (v !== undefined && !Number.isNaN(Number(v)) ? Number(v) : d);
export const CONFIG = {
  HIGH_VALUE_THRESHOLD: 2000,
  CONFIRMATION_TTL_MS: num(process.env.CONFIRMATION_TTL_S, 300) * 1000,
  MAX_QTY_PER_ITEM: 20,
  // Order simulator: real seconds per simulated minute, and when each early stage starts.
  SIM_ACCEPT_S: num(process.env.SIM_ACCEPT_S, 15),
  SIM_PREPARE_S: num(process.env.SIM_PREPARE_S, 60),
  SIM_SECONDS_PER_MIN: num(process.env.SIM_SECONDS_PER_MIN, 3),
};

export class CommerceError extends Error {
  constructor(public code: string, message: string, public status = 400, public details?: unknown) { super(message); }
}

type RestaurantRow = {
  id: string; name: string; city: string; cuisine: string; description: string; description_flagged: number;
  lat: number; lng: number; rating: number; open_hours: string; is_open: number; price_band: number;
};

const dishOut = (d: Dish, travel: number) => ({
  id: d.id, name: d.name, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level,
  allergens: d.allergens, price: d.price, prep_minutes: d.prep_minutes, eta_minutes: d.prep_minutes + travel, rating: d.rating,
});

function restaurantInfo(user: User, r: RestaurantRow) {
  const distance_km = Math.round(haversineKm(user.lat, user.lng, r.lat, r.lng) * 10) / 10;
  const travel_minutes = travelMinutes(distance_km);
  return {
    info: {
      id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating, price_band: r.price_band,
      is_open: !!r.is_open, open_hours: r.open_hours, description: r.description, distance_km, travel_minutes,
    },
    travel_minutes,
  };
}

const getRestaurant = (id: string) =>
  db.prepare("SELECT * FROM restaurants WHERE id = ?").get(id) as RestaurantRow | undefined;
const dishesOf = (restaurantId: string) =>
  (db.prepare("SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id").all(restaurantId) as DishRow[]).map(parseDish);

/* ------------------------------ search ------------------------------ */

export type SearchFilters = {
  cuisine?: string; query?: string; veg_only?: boolean; max_price?: number; min_rating?: number;
  max_eta?: number; min_spice?: number; max_spice?: number; sort?: "rating" | "eta" | "price";
  limit?: number; open_only?: boolean;
};

export function searchRestaurants(user: User, f: SearchFilters) {
  const words = (f.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const out: { sortKey: { rating: number; eta: number; price: number }; value: unknown }[] = [];
  const rows = db.prepare("SELECT * FROM restaurants WHERE city = ?").all(user.city) as RestaurantRow[];

  for (const r of rows) {
    if ((f.open_only ?? true) && !r.is_open) continue;
    if (f.cuisine && !r.cuisine.toLowerCase().includes(f.cuisine.toLowerCase())) continue;
    if (f.min_rating !== undefined && r.rating < f.min_rating) continue;
    const { info, travel_minutes } = restaurantInfo(user, r);
    const restText = `${r.name} ${r.cuisine}`.toLowerCase();

    const matching = dishesOf(r.id).filter((d) => {
      if (dishViolations(user, d).length) return false; // profile guardrail: never even shown
      if (f.veg_only && d.veg_type !== "veg") return false;
      if (f.max_price !== undefined && d.price > f.max_price) return false;
      if (f.min_spice !== undefined && d.spice_level < f.min_spice) return false;
      if (f.max_spice !== undefined && d.spice_level > f.max_spice) return false;
      if (f.max_eta !== undefined && d.prep_minutes + travel_minutes > f.max_eta) return false;
      const dn = d.name.toLowerCase();
      return words.every((w) => dn.includes(w) || restText.includes(w));
    });
    if (!matching.length) continue;

    matching.sort((a, b) => b.rating - a.rating || a.price - b.price);
    const minPrep = Math.min(...matching.map((d) => d.prep_minutes));
    out.push({
      sortKey: { rating: r.rating, eta: minPrep + travel_minutes, price: Math.min(...matching.map((d) => d.price)) },
      value: {
        ...info, eta_minutes: minPrep + travel_minutes, matching_dish_count: matching.length,
        matching_dishes: matching.slice(0, 5).map((d) => dishOut(d, travel_minutes)),
      },
    });
  }
  const sort = f.sort ?? "rating";
  out.sort((a, b) => sort === "rating" ? b.sortKey.rating - a.sortKey.rating || a.sortKey.eta - b.sortKey.eta
    : sort === "eta" ? a.sortKey.eta - b.sortKey.eta : a.sortKey.price - b.sortKey.price);
  return out.slice(0, Math.min(f.limit ?? 10, 25)).map((o) => o.value);
}

/* ------------------------------- menu ------------------------------- */

export function getMenu(user: User, restaurantId: string, opts: { only_allowed?: boolean } = {}) {
  const r = getRestaurant(restaurantId);
  if (!r) throw new CommerceError("RESTAURANT_NOT_FOUND", `no restaurant ${restaurantId}`, 404);
  const { info, travel_minutes } = restaurantInfo(user, r);
  const dishes = dishesOf(r.id).map((d) => {
    const v = dishViolations(user, d);
    return { ...dishOut(d, travel_minutes), allowed: v.length === 0, blocked_reasons: v.map((x) => x.detail) };
  });
  return {
    restaurant: { ...info, deliverable_to_you: r.city === user.city },
    dishes: opts.only_allowed ? dishes.filter((d) => d.allowed) : dishes,
  };
}

/* ------------------------------- cart ------------------------------- */

type CartRow = { id: string; user_id: string; restaurant_id: string | null };
type ItemRow = { dish_id: string; qty: number };

function ensureCart(userId: string): CartRow {
  db.prepare("INSERT OR IGNORE INTO carts (id, user_id) VALUES (?, ?)").run(crypto.randomUUID(), userId);
  return db.prepare("SELECT * FROM carts WHERE user_id = ?").get(userId) as CartRow;
}

const getDish = (id: string) => {
  const r = db.prepare("SELECT * FROM dishes WHERE id = ?").get(id) as DishRow | undefined;
  return r && parseDish(r);
};

function assertOrderable(user: User, restaurantId: string) {
  const r = getRestaurant(restaurantId)!;
  if (!r.is_open) throw new CommerceError("RESTAURANT_CLOSED", `${r.name} is closed right now`, 409);
  if (r.city !== user.city)
    throw new CommerceError("NOT_DELIVERABLE", `${r.name} is in ${r.city}; your address is in ${user.city}`, 409);
  return r;
}

export function addToCart(user: User, dishId: string, qty = 1, mode: "add" | "set" = "add", opts: { replaceCart?: boolean } = {}) {
  const dish = getDish(dishId);
  if (!dish) throw new CommerceError("DISH_NOT_FOUND", `no dish ${dishId}`, 404);
  if (!Number.isInteger(qty) || qty < 0 || qty > CONFIG.MAX_QTY_PER_ITEM)
    throw new CommerceError("INVALID_QUANTITY", `quantity must be 0-${CONFIG.MAX_QTY_PER_ITEM}`);

  const cart = ensureCart(user.id);
  const existing = db.prepare("SELECT qty FROM cart_items WHERE cart_id=? AND dish_id=?").get(cart.id, dishId) as { qty: number } | undefined;
  const newQty = mode === "set" ? qty : (existing?.qty ?? 0) + qty;

  if (newQty === 0) return removeFromCart(user, dishId);
  if (newQty > CONFIG.MAX_QTY_PER_ITEM)
    throw new CommerceError("INVALID_QUANTITY", `max ${CONFIG.MAX_QTY_PER_ITEM} of one dish per order`);

  assertOrderable(user, dish.restaurant_id);
  const violations = dishViolations(user, dish);
  if (violations.length)
    throw new CommerceError("BLOCKED_BY_PROFILE",
      `${dish.name} can't be added: ${violations.map((v) => v.detail).join("; ")}`, 422, { violations });

  const cartCount = (db.prepare("SELECT COUNT(*) n FROM cart_items WHERE cart_id=?").get(cart.id) as { n: number }).n;
  const otherRestaurant = !!cart.restaurant_id && cart.restaurant_id !== dish.restaurant_id && cartCount > 0;
  if (otherRestaurant && !opts.replaceCart)
    throw new CommerceError("DIFFERENT_RESTAURANT",
      "your cart has items from another restaurant; ask the user, then retry with replace_cart=true to switch restaurants", 409,
      { cart_restaurant_id: cart.restaurant_id });

  db.transaction(() => {
    if (otherRestaurant) db.prepare("DELETE FROM cart_items WHERE cart_id=?").run(cart.id); // only after every check passed
    db.prepare("UPDATE carts SET restaurant_id=?, updated_at=datetime('now') WHERE id=?").run(dish.restaurant_id, cart.id);
    db.prepare(`INSERT INTO cart_items (cart_id, dish_id, qty) VALUES (?,?,?)
      ON CONFLICT(cart_id, dish_id) DO UPDATE SET qty=excluded.qty`).run(cart.id, dishId, newQty);
  })();
  return getCart(user);
}

export function removeFromCart(user: User, dishId: string) {
  const cart = ensureCart(user.id);
  db.prepare("DELETE FROM cart_items WHERE cart_id=? AND dish_id=?").run(cart.id, dishId);
  const left = (db.prepare("SELECT COUNT(*) n FROM cart_items WHERE cart_id=?").get(cart.id) as { n: number }).n;
  if (!left) db.prepare("UPDATE carts SET restaurant_id=NULL WHERE id=?").run(cart.id);
  return getCart(user);
}

export function clearCart(user: User) {
  const cart = ensureCart(user.id);
  db.prepare("DELETE FROM cart_items WHERE cart_id=?").run(cart.id);
  db.prepare("UPDATE carts SET restaurant_id=NULL WHERE id=?").run(cart.id);
  return getCart(user);
}

type CartPlan = {
  cart: CartRow; restaurant: RestaurantRow | null;
  lines: { dish: Dish; qty: number; line_total: number }[];
  subtotal: number; eta_minutes: number | null; prep_minutes: number; travel_minutes: number; issues: string[];
};

function planCart(user: User): CartPlan {
  const cart = ensureCart(user.id);
  const items = db.prepare("SELECT dish_id, qty FROM cart_items WHERE cart_id=? ORDER BY dish_id").all(cart.id) as ItemRow[];
  const restaurant = cart.restaurant_id ? getRestaurant(cart.restaurant_id)! : null;
  const lines = items.map((i) => {
    const dish = getDish(i.dish_id)!;
    return { dish, qty: i.qty, line_total: dish.price * i.qty };
  });
  const issues: string[] = [];
  let prep = 0, travel = 0;
  if (restaurant) {
    travel = restaurantInfo(user, restaurant).travel_minutes;
    if (!restaurant.is_open) issues.push(`${restaurant.name} is closed`);
    if (restaurant.city !== user.city) issues.push(`${restaurant.name} does not deliver to ${user.city}`);
  }
  for (const l of lines) {
    prep = Math.max(prep, l.dish.prep_minutes);
    for (const v of dishViolations(user, l.dish)) issues.push(`${l.dish.name}: ${v.detail}`); // profile may have changed
  }
  return {
    cart, restaurant, lines, subtotal: lines.reduce((s, l) => s + l.line_total, 0),
    eta_minutes: lines.length ? prep + travel : null, prep_minutes: prep, travel_minutes: travel, issues,
  };
}

export function getCart(user: User) {
  const p = planCart(user);
  return {
    restaurant: p.restaurant ? { id: p.restaurant.id, name: p.restaurant.name, is_open: !!p.restaurant.is_open } : null,
    items: p.lines.map((l) => ({
      dish_id: l.dish.id, name: l.dish.name, qty: l.qty, unit_price: l.dish.price, line_total: l.line_total,
      spice_level: l.dish.spice_level, veg_type: l.dish.veg_type,
    })),
    item_count: p.lines.reduce((s, l) => s + l.qty, 0),
    subtotal: p.subtotal, total: p.subtotal, // no delivery fee or taxes in this simulation
    eta_minutes: p.eta_minutes,
    budget: user.budget, over_budget: p.subtotal > user.budget,
    requires_high_value_ack: p.subtotal > CONFIG.HIGH_VALUE_THRESHOLD,
    issues: p.issues,
  };
}

/* --------------------- preview / confirmation / place --------------------- */

function cartHash(user: User, p: CartPlan) {
  return crypto.createHash("sha256").update(JSON.stringify({
    u: user.id, r: p.cart.restaurant_id, a: [user.address, user.lat, user.lng],
    i: p.lines.map((l) => [l.dish.id, l.qty, l.dish.price]),
  })).digest("hex");
}

function validateForOrder(user: User): CartPlan {
  const p = planCart(user);
  if (!p.lines.length) throw new CommerceError("CART_EMPTY", "your cart is empty", 409);
  assertOrderable(user, p.restaurant!.id);
  if (p.issues.length) throw new CommerceError("CART_INVALID", p.issues.join("; "), 422, { issues: p.issues });
  return p;
}

export function previewOrder(user: User) {
  const p = validateForOrder(user);
  const id = "cnf_" + crypto.randomBytes(16).toString("hex");
  const expires = clock.now() + CONFIG.CONFIRMATION_TTL_MS;
  db.prepare("INSERT INTO confirmations (id,user_id,cart_hash,total,expires_at) VALUES (?,?,?,?,?)")
    .run(id, user.id, cartHash(user, p), p.subtotal, expires);
  return {
    confirmation_id: id, expires_at: new Date(expires).toISOString(),
    restaurant: { id: p.restaurant!.id, name: p.restaurant!.name },
    items: p.lines.map((l) => ({ dish_id: l.dish.id, name: l.dish.name, qty: l.qty, line_total: l.line_total })),
    total: p.subtotal, eta_minutes: p.eta_minutes, delivery_address: user.address,
    over_budget: p.subtotal > user.budget, budget: user.budget,
    requires_high_value_ack: p.subtotal > CONFIG.HIGH_VALUE_THRESHOLD,
  };
}

export function placeOrder(user: User, confirmationId: string, acknowledgeHighValue = false) {
  const c = db.prepare("SELECT * FROM confirmations WHERE id=?").get(confirmationId) as
    | { id: string; user_id: string; cart_hash: string; total: number; expires_at: number; used: number } | undefined;
  // Unknown id and someone else's id look identical: no probing.
  if (!c || c.user_id !== user.id) throw new CommerceError("INVALID_CONFIRMATION", "unknown confirmation id; call preview_order first", 409);
  if (c.used) throw new CommerceError("CONFIRMATION_USED", "this confirmation was already used; call preview_order again", 409);
  if (c.expires_at < clock.now()) throw new CommerceError("CONFIRMATION_EXPIRED", "confirmation expired; call preview_order again", 409);

  const p = validateForOrder(user);
  if (cartHash(user, p) !== c.cart_hash)
    throw new CommerceError("CART_CHANGED", "the cart changed after the preview; call preview_order again", 409);
  if (p.subtotal > CONFIG.HIGH_VALUE_THRESHOLD && !acknowledgeHighValue)
    throw new CommerceError("HIGH_VALUE_ACK_REQUIRED",
      `order total ₹${p.subtotal} is above ₹${CONFIG.HIGH_VALUE_THRESHOLD}; ask the user to confirm the amount explicitly, then retry with acknowledge_high_value=true`, 409);

  const orderId = "ord_" + crypto.randomBytes(6).toString("hex");
  const now = clock.now();
  db.transaction(() => {
    const claimed = db.prepare("UPDATE confirmations SET used=1 WHERE id=? AND used=0").run(c.id);
    if (claimed.changes !== 1) throw new CommerceError("CONFIRMATION_USED", "this confirmation was already used", 409);
    db.prepare(`INSERT INTO orders (id,user_id,restaurant_id,status,total,eta_minutes,prep_minutes,travel_minutes,address,placed_at,status_updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(orderId, user.id, p.restaurant!.id, "PLACED", p.subtotal,
      p.eta_minutes, p.prep_minutes, p.travel_minutes, user.address, now, now);
    const ins = db.prepare("INSERT INTO order_items (order_id,dish_id,name,price,qty) VALUES (?,?,?,?,?)");
    for (const l of p.lines) ins.run(orderId, l.dish.id, l.dish.name, l.dish.price, l.qty);
    db.prepare("DELETE FROM cart_items WHERE cart_id=?").run(p.cart.id);
    db.prepare("UPDATE carts SET restaurant_id=NULL WHERE id=?").run(p.cart.id);
  })();
  return getOrder(user, orderId);
}

/* ------------------------- orders + simulator ------------------------- */

export const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
type OrderRow = {
  id: string; user_id: string; restaurant_id: string; status: string; total: number; eta_minutes: number;
  prep_minutes: number; travel_minutes: number; address: string; placed_at: number; status_updated_at: number;
};

function stageTimes(o: OrderRow) {
  const spm = CONFIG.SIM_SECONDS_PER_MIN * 1000;
  const accepted = o.placed_at + CONFIG.SIM_ACCEPT_S * 1000;
  const preparing = o.placed_at + CONFIG.SIM_PREPARE_S * 1000;
  const out = preparing + o.prep_minutes * spm;
  const delivered = out + o.travel_minutes * spm;
  return { PLACED: o.placed_at, ACCEPTED: accepted, PREPARING: preparing, OUT_FOR_DELIVERY: out, DELIVERED: delivered };
}

/** Moves an order forward to wherever the simulated clock says it is, and persists it. */
function refreshOrder(o: OrderRow): OrderRow {
  if (o.status === "DELIVERED" || o.status === "CANCELLED") return o;
  const t = stageTimes(o), now = clock.now();
  let target = "PLACED";
  for (const s of STATUSES) if (now >= t[s]) target = s;
  if (target !== o.status) {
    db.prepare("UPDATE orders SET status=?, status_updated_at=? WHERE id=?").run(target, now, o.id);
    return { ...o, status: target, status_updated_at: now };
  }
  return o;
}

export function tickSimulator() {
  const active = db.prepare("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')").all() as OrderRow[];
  active.forEach(refreshOrder);
  return active.length;
}
export function startSimulator(everyMs = 2000) {
  const h = setInterval(() => { try { tickSimulator(); } catch (e) { console.error("simulator", e); } }, everyMs);
  h.unref();
  return h;
}

function orderView(o: OrderRow) {
  const r = getRestaurant(o.restaurant_id)!;
  const items = db.prepare("SELECT dish_id, name, price, qty FROM order_items WHERE order_id=?").all(o.id) as
    { dish_id: string; name: string; price: number; qty: number }[];
  const t = stageTimes(o);
  return {
    id: o.id, status: o.status, restaurant: { id: r.id, name: r.name },
    items: items.map((i) => ({ ...i, line_total: i.price * i.qty })),
    total: o.total, eta_minutes: o.eta_minutes, delivery_address: o.address,
    placed_at: new Date(o.placed_at).toISOString(),
    estimated_delivery_at: new Date(t.DELIVERED).toISOString(),
    can_cancel: o.status === "PLACED" || o.status === "ACCEPTED",
  };
}

function loadOrder(user: User, id: string): OrderRow {
  const o = db.prepare("SELECT * FROM orders WHERE id=? AND user_id=?").get(id, user.id) as OrderRow | undefined;
  if (!o) throw new CommerceError("ORDER_NOT_FOUND", `no order ${id}`, 404); // other users' orders look nonexistent
  return refreshOrder(o);
}

export const getOrder = (user: User, id: string) => orderView(loadOrder(user, id));
export function listOrders(user: User) {
  const rows = db.prepare("SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC LIMIT 20").all(user.id) as OrderRow[];
  return rows.map((o) => orderView(refreshOrder(o)));
}

export function cancelOrder(user: User, id: string) {
  const o = loadOrder(user, id);
  if (o.status === "CANCELLED") return orderView(o);
  if (o.status !== "PLACED" && o.status !== "ACCEPTED")
    throw new CommerceError("CANNOT_CANCEL", `order is ${o.status}; it can only be cancelled before preparation starts`, 409);
  db.prepare("UPDATE orders SET status='CANCELLED', status_updated_at=? WHERE id=?").run(clock.now(), o.id);
  return orderView({ ...o, status: "CANCELLED" });
}

export type { Violation };

/** G2: most-ordered dish across the user's past (non-cancelled) orders, if still orderable. */
export function usualOrder(user: User) {
  const row = db.prepare(`
    SELECT oi.dish_id, oi.name AS dish_name, r.id AS restaurant_id, r.name AS restaurant_name, SUM(oi.qty) AS times
    FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN restaurants r ON r.id = o.restaurant_id
    WHERE o.user_id = ? AND o.status != 'CANCELLED'
    GROUP BY oi.dish_id ORDER BY times DESC, MAX(o.placed_at) DESC LIMIT 1`).get(user.id) as
    { dish_id: string; dish_name: string; restaurant_id: string; restaurant_name: string; times: number } | undefined;
  if (!row) return { usual: null };
  const dish = getDish(row.dish_id);
  const r = getRestaurant(row.restaurant_id);
  const orderable = !!dish && !!r && !!r.is_open && r.city === user.city && dishViolations(user, dish).length === 0;
  return { usual: orderable ? row : null };
}
