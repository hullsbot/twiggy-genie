import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { requireAuth } from "./auth.js";
import * as C from "./commerce.js";

const wrap = (fn: RequestHandler): RequestHandler => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { next(e); }
};
const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const searchQuery = z.object({
  cuisine: z.string().optional(), q: z.string().optional(), veg_only: bool.optional(), open_only: bool.optional(),
  max_price: z.coerce.number().positive().optional(), min_rating: z.coerce.number().min(0).max(5).optional(),
  max_eta: z.coerce.number().positive().optional(), min_spice: z.coerce.number().int().min(1).max(5).optional(),
  max_spice: z.coerce.number().int().min(1).max(5).optional(), sort: z.enum(["rating", "eta", "price"]).optional(),
  limit: z.coerce.number().int().positive().max(25).optional(),
});
const qtySchema = z.object({ qty: z.number().int().min(0).max(C.CONFIG.MAX_QTY_PER_ITEM) });

export const router = Router();
router.use(requireAuth);

router.get("/restaurants", wrap((req, res) => {
  const { q, ...rest } = searchQuery.parse(req.query);
  res.json({ restaurants: C.searchRestaurants(req.user!, { ...rest, query: q }) });
}));
router.get("/restaurants/:id/menu", wrap((req, res) => {
  res.json(C.getMenu(req.user!, String(req.params.id), { only_allowed: req.query.only_allowed === "true" }));
}));

router.get("/cart", (req, res) => res.json(C.getCart(req.user!)));
router.post("/cart/items", wrap((req, res) => {
  const b = z.object({ dish_id: z.string(), qty: z.number().int().min(1).default(1), replace_cart: z.boolean().default(false) }).parse(req.body);
  res.status(201).json(C.addToCart(req.user!, b.dish_id, b.qty, "add", { replaceCart: b.replace_cart }));
}));
router.put("/cart/items/:dishId", wrap((req, res) => {
  res.json(C.addToCart(req.user!, String(req.params.dishId), qtySchema.parse(req.body).qty, "set"));
}));
router.delete("/cart/items/:dishId", (req, res) => res.json(C.removeFromCart(req.user!, String(req.params.dishId))));
router.delete("/cart", (req, res) => res.json(C.clearCart(req.user!)));

router.post("/orders/preview", wrap((req, res) => res.json(C.previewOrder(req.user!))));
router.post("/orders", wrap((req, res) => {
  const b = z.object({ confirmation_id: z.string(), acknowledge_high_value: z.boolean().default(false) }).parse(req.body);
  res.status(201).json(C.placeOrder(req.user!, b.confirmation_id, b.acknowledge_high_value));
}));
router.get("/usual", (req, res) => res.json(C.usualOrder(req.user!)));
router.get("/orders", (req, res) => res.json({ orders: C.listOrders(req.user!) }));
router.get("/orders/:id", wrap((req, res) => res.json(C.getOrder(req.user!, String(req.params.id)))));
router.post("/orders/:id/cancel", wrap((req, res) => res.json(C.cancelOrder(req.user!, String(req.params.id)))));
