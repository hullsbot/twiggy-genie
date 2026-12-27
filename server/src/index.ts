import "./env.js";
import express from "express";
import cors from "cors";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { db } from "./db.js";
import { seed } from "./seed.js";
import { router as apiRouter } from "./routes.js";
import { mountMcp } from "./mcp.js";
import { mountChat } from "./chat.js";
import { CommerceError, startSimulator } from "./commerce.js";
import {
  HttpError, bearer, checkPassword, createUser, findByEmail, hashPassword, normalizeAllergens,
  parseDiet, requireAuth, signToken, getUserById,
} from "./auth.js";

// Auto-seed on first boot so a fresh deploy just works.
const n = (db.prepare("SELECT COUNT(*) n FROM restaurants").get() as { n: number }).n;
if (n === 0) console.log("seeded", seed());

export const app = express();
app.use(cors({ exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"] }));
app.set("trust proxy", 1);
app.use((req, res, next) => { if (req.path !== "/health") res.on("finish", () => console.log(new Date().toISOString().slice(11, 19), req.method, req.originalUrl, res.statusCode)); next(); });
app.use(express.json({ limit: "100kb" }));

const wrap = (fn: express.RequestHandler): express.RequestHandler => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { next(e); }
};

app.get("/health", (_req, res) => res.json({ ok: true }));

const publicUser = (u: NonNullable<ReturnType<typeof getUserById>>) => ({
  id: u.id, email: u.email, diet: u.diet, allergens: u.allergens, city: u.city,
  budget: u.budget, address: u.address,
});

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  diet: z.string(),
  allergens: z.array(z.string()).default([]),
  city: z.string(),
  budget: z.number().int().positive().default(500),
  address: z.string().optional(),
});

app.post("/api/signup", wrap(async (req, res) => {
  const b = signupSchema.parse(req.body);
  const email = b.email.toLowerCase();
  if (findByEmail(email)) throw new HttpError(409, "email already registered");
  const user = createUser({
    email, passwordHash: await hashPassword(b.password), diet: parseDiet(b.diet),
    allergens: normalizeAllergens(b.allergens), city: b.city, budget: b.budget, address: b.address,
  });
  res.status(201).json({ token: signToken(user.id), user: publicUser(user) });
}));

app.post("/api/login", wrap(async (req, res) => {
  const b = z.object({ email: z.string().email(), password: z.string() }).parse(req.body);
  const row = findByEmail(b.email);
  // same error for unknown email / wrong password
  if (!row?.password_hash || !(await checkPassword(b.password, row.password_hash)))
    throw new HttpError(401, "invalid credentials");
  res.json({ token: signToken(row.id), user: publicUser(getUserById(row.id)!) });
}));

app.get("/api/me", requireAuth, (req, res) => res.json(publicUser(req.user!)));

const profileSchema = z.object({
  diet: z.string().optional(), allergens: z.array(z.string()).optional(),
  budget: z.number().int().positive().optional(), address: z.string().optional(),
});
app.patch("/api/me", requireAuth, wrap((req, res) => {
  const b = profileSchema.parse(req.body);
  const u = req.user!;
  db.prepare("UPDATE users SET diet=?, allergens=?, budget=?, address=? WHERE id=?").run(
    b.diet ? parseDiet(b.diet) : u.diet,
    JSON.stringify(b.allergens ? normalizeAllergens(b.allergens) : u.allergens),
    b.budget ?? u.budget, b.address ?? u.address, u.id);
  res.json(publicUser(getUserById(u.id)!));
}));

// Test hook required by the brief: fresh user from a profile -> token usable as the MCP bearer.
// Tokens last 30 days so a long grading run never hits expiry.
app.post("/api/eval/token", wrap((req, res) => {
  const b = z.object({
    diet: z.string(), allergens: z.array(z.string()).default([]),
    city: z.string().default("Bengaluru"), budget: z.number().int().positive().default(500),
  }).parse(req.body ?? {});
  const user = createUser({
    email: `eval-${crypto.randomUUID()}@eval.twiggy.local`, diet: parseDiet(b.diet),
    allergens: normalizeAllergens(b.allergens), city: b.city, budget: b.budget, isEval: true,
  });
  res.json({ token: signToken(user.id, "30d") });
}));

mountChat(app);
app.use("/api", apiRouter);
mountMcp(app);
app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public")));

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof z.ZodError) return res.status(400).json({ error: "invalid input", details: err.issues });
  if (err instanceof CommerceError)
    return res.status(err.status).json({ error: err.message, code: err.code, details: err.details });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: "internal error" });
});

const port = Number(process.env.PORT ?? 3000);
if (process.argv[1]?.endsWith("index.ts")) {
  startSimulator();
  app.listen(port, () => console.log(`twiggy server on :${port}`));
}
void bearer;
