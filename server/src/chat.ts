import type { Express, Request, Response } from "express";
import { z } from "zod";
import { HttpError, bearer, requireAuth } from "./auth.js";
import { getCart, getOrder, CommerceError } from "./commerce.js";
import { defaultModel, newSession, runTurn, type GenieEvent, type GenieSession } from "./genie.js";

const chats = new Map<string, GenieSession>(); // one in-memory conversation per user

// Tiny per-user sliding-window limiter so a leaked or looping client can't burn the LLM quota.
const hits = new Map<string, number[]>();
function rateLimit(userId: string) {
  const limit = Number(process.env.CHAT_RATE_PER_MIN ?? 20), now = Date.now();
  const recent = (hits.get(userId) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= limit) throw new HttpError(429, "too many messages; slow down for a minute");
  recent.push(now); hits.set(userId, recent);
}

// The agent calls our own MCP endpoint over loopback, on whatever port this request arrived on.
const mcpUrlFor = (req: Request) => process.env.MCP_INTERNAL_URL ?? `http://127.0.0.1:${req.socket.localPort}/mcp`;

const body = z.object({ message: z.string().min(1).max(2000) });
// Overridable in tests so the whole HTTP path can run with a scripted model instead of a real LLM.
export const chatDeps = { model: () => defaultModel() };
const getModel = () => { try { return chatDeps.model(); } catch (e) { throw new HttpError(503, (e as Error).message); } };

function sse(res: Response) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive", "X-Accel-Buffering": "no",
  });
  return (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function mountChat(app: Express) {
  const guard = (fn: (req: Request, res: Response) => Promise<void> | void) =>
    async (req: Request, res: Response, next: (e?: unknown) => void) => { try { await fn(req, res); } catch (e) { next(e); } };

  app.post("/api/chat", requireAuth, guard(async (req, res) => {
    const { message } = body.parse(req.body);
    const model = getModel();
    rateLimit(req.user!.id);
    const session = chats.get(req.user!.id) ?? newSession();
    chats.set(req.user!.id, session);
    const r = await runTurn(session, message, { token: bearer(req)!, model, mcpUrl: mcpUrlFor(req) });
    res.json({ reply: r.text, trace: r.trace, cart: getCart(req.user!), usage: r.usage, ms: r.ms });
  }));

  // Streaming chat: Server-Sent Events over POST (consumed with fetch in the browser).
  app.post("/api/chat/stream", requireAuth, guard(async (req, res) => {
    const { message } = body.parse(req.body);
    const model = getModel();
    rateLimit(req.user!.id);
    const session = chats.get(req.user!.id) ?? newSession();
    chats.set(req.user!.id, session);
    const send = sse(res);
    try {
      const r = await runTurn(session, message, {
        token: bearer(req)!, model, mcpUrl: mcpUrlFor(req), onEvent: (e: GenieEvent) => send(e.type, e),
      });
      send("done", { reply: r.text, usage: r.usage, ms: r.ms, cart: getCart(req.user!) });
    } catch (e) {
      console.error("chat stream error", e);
      send("error", { message: e instanceof Error ? e.message : "something went wrong" });
    }
    res.end();
  }));

  app.delete("/api/chat", requireAuth, (req, res) => { chats.delete(req.user!.id); res.json({ ok: true }); });

  // Live order tracking pushed to the client (SSE). Emits whenever the status changes.
  app.get("/api/orders/:id/stream", requireAuth, guard((req, res) => {
    const id = String(req.params.id);
    let last = getOrder(req.user!, id); // throws ORDER_NOT_FOUND (404) before we switch to SSE
    const send = sse(res);
    send("status", last);
    const done = (o: { status: string }) => o.status === "DELIVERED" || o.status === "CANCELLED";
    if (done(last)) return void res.end();
    const timer = setInterval(() => {
      try {
        const o = getOrder(req.user!, id);
        if (o.status !== last.status) { last = o; send("status", o); }
        else res.write(": keep-alive\n\n");
        if (done(o)) { clearInterval(timer); res.end(); }
      } catch (e) {
        clearInterval(timer);
        send("error", { message: e instanceof CommerceError ? e.message : "tracking failed" });
        res.end();
      }
    }, 1000);
    req.on("close", () => clearInterval(timer));
  }));
}
