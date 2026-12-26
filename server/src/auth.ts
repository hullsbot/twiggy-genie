import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { db, DIETS, ALLERGENS, type Diet } from "./db.js";

const JWT_SECRET = process.env.JWT_SECRET ?? "dev-only-secret-change-me";
if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET must be set in production");
}

export type User = {
  id: string; email: string; diet: Diet; allergens: string[]; city: string;
  budget: number; address: string; lat: number; lng: number;
};

type UserRow = Omit<User, "allergens"> & { allergens: string };
const toUser = (r: UserRow): User => ({ ...r, allergens: JSON.parse(r.allergens) });

export const getUserById = (id: string): User | undefined => {
  const r = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
  return r && toUser(r);
};

export const signToken = (userId: string, ttl: string | number = "7d") =>
  jwt.sign({ sub: userId }, JWT_SECRET, { expiresIn: ttl as jwt.SignOptions["expiresIn"] });

/** Resolve a bearer token to a user. Shared by REST middleware and the MCP endpoint. */
export function userFromToken(token: string | undefined): User | null {
  if (!token) return null;
  try {
    const p = jwt.verify(token, JWT_SECRET) as { sub: string };
    return getUserById(p.sub) ?? null;
  } catch {
    return null;
  }
}

export const bearer = (req: Request) => req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];

declare global { namespace Express { interface Request { user?: User } } }

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const user = userFromToken(bearer(req));
  if (!user) return res.status(401).json({ error: "unauthorized" });
  req.user = user;
  next();
}

/** Default delivery location = centroid of the city's restaurants (no geocoder needed). */
export function cityCentroid(city: string): { lat: number; lng: number } | null {
  const r = db.prepare(
    "SELECT AVG(lat) lat, AVG(lng) lng, COUNT(*) n FROM restaurants WHERE lower(city) = lower(?)"
  ).get(city) as { lat: number; lng: number; n: number };
  return r.n ? { lat: r.lat, lng: r.lng } : null;
}

export function canonicalCity(city: string): string | null {
  const r = db.prepare("SELECT city FROM restaurants WHERE lower(city) = lower(?) LIMIT 1").get(city) as { city: string } | undefined;
  return r?.city ?? null;
}

export function normalizeAllergens(a: unknown): string[] {
  if (!Array.isArray(a)) return [];
  return [...new Set(a.map((x) => String(x).toLowerCase().trim().replace(/[\s-]+/g, "_")))]
    .map((x) => (x === "nut" || x === "nuts" || x === "treenut" ? "tree_nut" : x))
    .filter((x) => (ALLERGENS as readonly string[]).includes(x));
}

type NewUser = {
  email: string; passwordHash?: string | null; diet: Diet; allergens: string[];
  city: string; budget: number; address?: string; isEval?: boolean;
};

export function createUser(u: NewUser): User {
  const city = canonicalCity(u.city);
  if (!city) throw new HttpError(400, `unknown city '${u.city}'`);
  const c = cityCentroid(city)!;
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO users (id,email,password_hash,diet,allergens,city,budget,address,lat,lng,is_eval)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, u.email, u.passwordHash ?? null, u.diet, JSON.stringify(u.allergens), city,
    u.budget, u.address ?? `${city} (default location)`, c.lat, c.lng, u.isEval ? 1 : 0);
  return getUserById(id)!;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export const parseDiet = (d: unknown): Diet => {
  const v = String(d ?? "").toLowerCase().replace(/[\s-]+/g, "");
  const aliases: Record<string, Diet> = { vegetarian: "veg", nonvegetarian: "nonveg", "non_veg": "nonveg", egg: "eggetarian" };
  const diet = (aliases[v] ?? v) as Diet;
  if (!(DIETS as readonly string[]).includes(diet)) throw new HttpError(400, `diet must be one of ${DIETS.join(", ")}`);
  return diet;
};

export const hashPassword = (p: string) => bcrypt.hash(p, 10);
export const checkPassword = (p: string, h: string) => bcrypt.compare(p, h);
export const findByEmail = (email: string) =>
  db.prepare("SELECT * FROM users WHERE email = ?").get(email.toLowerCase()) as (UserRow & { password_hash: string | null }) | undefined;
