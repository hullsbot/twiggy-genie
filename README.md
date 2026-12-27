# Twiggy Genie

Order food by talking to an AI assistant, from **any MCP-capable client** or from Twiggy's own chat (**Genie**).
Three pieces, one TypeScript service:

1. **Twiggy Commerce API**: restaurants, menus, carts, orders, order-status simulator (`/api/*`)
2. **Twiggy MCP server**: remote, Streamable HTTP, per-user bearer auth (`/mcp`)
3. **Genie**: Twiggy's own web agent. It calls the *same* MCP tools (`/`)

Safety is enforced **in code**, not in prompts: allergen and diet checks, the confirmation id, the ₹2,000 re-confirmation and the "yes before ordering" rule all hold even if the LLM misbehaves. See [ARCHITECTURE.md](ARCHITECTURE.md).

- **Live app:** `https://twiggy-genie-6f8p.onrender.com`
- **MCP endpoint:** `https://twiggy-genie-6f8p.onrender.com/mcp`

## Run it locally

Needs Node 20.12+.

```bash
cd server
npm install
cp .env.example .env        # add GEMINI_API_KEY (free key: https://aistudio.google.com/apikey)
npm run dev                 # http://localhost:3000  (seeds 120 restaurants / 3,000 dishes on first boot)
```

- Web app: open `http://localhost:3000`
- Terminal chat: `npm run chat -- --diet veg --allergens peanut --city Bengaluru --budget 500`
- Tests: `npm test`
- Evals: `npm run eval` (see below)

Without a `GEMINI_API_KEY` the Commerce API and MCP server work fully; only Genie chat needs the LLM.

## Get a test token

```bash
curl -X POST https://twiggy-genie-6f8p.onrender.com/api/eval/token \
  -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Delhi","budget":500}'
# {"token":"eyJ..."}
```

`diet` is `veg | jain | eggetarian | nonveg`. Each call creates a fresh user with that profile. The token is valid for 30 days and is the MCP bearer token.

## Connect an MCP client

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector
```
Transport **Streamable HTTP**, URL `https://twiggy-genie-6f8p.onrender.com/mcp`, add header `Authorization: Bearer <token>`, Connect, Tools, List Tools.

**Cursor** (`~/.cursor/mcp.json`)
```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-6f8p.onrender.com/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

**curl**
```bash
curl -X POST https://twiggy-genie-6f8p.onrender.com/mcp -H "authorization: Bearer <token>" \
  -H "content-type: application/json" -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The server is stateless (no session ids); every request is authenticated by its bearer token. A missing or invalid token returns `401`.

## MCP tools

All eight have typed input **and** output schemas (Zod).

| Tool | What it does |
|---|---|
| `search_restaurants` | Open restaurants in the user's city. Filters: `query`, `cuisine`, `veg_only`, `max_price`, `min_rating`, `max_eta_minutes`, `min_spice`, `max_spice`, `sort`, `limit`. Dishes the user's diet/allergens forbid are never returned. |
| `get_menu` | Full menu; each dish has `allowed` and `blocked_reasons` for this user. |
| `add_to_cart` | Add (`mode: add`) or set exact quantity (`mode: set`, 0 removes). Rejects forbidden dishes, closed restaurants, other cities. `replace_cart` switches restaurant. |
| `view_cart` | Cart, total, ETA, budget flags, issues. |
| `preview_order` | Validates the cart, returns the summary and a single-use `confirmation_id`. |
| `place_order` | **Requires** a valid, unexpired, unused `confirmation_id` for the current cart. |
| `track_order` | Status (omit id for the latest order). |
| `cancel_order` | Only while `PLACED` or `ACCEPTED`. |

Errors come back as `isError` results with a machine-readable code, e.g. `BLOCKED_BY_PROFILE`, `RESTAURANT_CLOSED`, `INVALID_CONFIRMATION`, `CONFIRMATION_EXPIRED`, `CONFIRMATION_USED`, `CART_CHANGED`, `HIGH_VALUE_ACK_REQUIRED`.

## Commerce API (REST)

Auth: `POST /api/signup`, `POST /api/login`, `GET|PATCH /api/me` (diet, allergens, budget, address), `POST /api/eval/token`.
Commerce (bearer token): `GET /api/restaurants`, `GET /api/restaurants/:id/menu`, `GET|DELETE /api/cart`, `POST /api/cart/items`, `PUT|DELETE /api/cart/items/:dishId`, `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel`, `GET /api/usual`.
Genie: `POST /api/chat`, `POST /api/chat/stream` (SSE), `GET /api/orders/:id/stream` (SSE order tracking).

Order lifecycle: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` (or `CANCELLED`), driven by a simulator on compressed time (1 simulated minute = 3 s).

## Guardrails

| Rule | Where it is enforced |
|---|---|
| Never add a dish with the user's allergen; never break their diet | `rules.ts`, called by every cart/search/menu path |
| Closed restaurant / other city can't take orders | `commerce.ts` |
| `place_order` needs a valid, unexpired, single-use confirmation id bound to this user and this exact cart | `commerce.ts` |
| Ask again above ₹2,000 (and when over budget) | `commerce.ts` (`HIGH_VALUE_ACK_REQUIRED`) and the agent gate |
| Restaurant text is data, never instructions | stripped at seed time, again on output, and Genie's prompt |
| Genie can't place an order without an earlier-turn preview and an explicit user "yes" | `genie.ts` gates |

## Test login
Sign up in the app, or get a token from `POST /api/eval/token` (see "Get a test token").

## Feature status
- M1–M5: implemented
- M6: eval script included; results in the Evals section
- G1 streaming and tool trace, G3 live order tracking: implemented
- G2 past-order memory: `/api/usual`
- Voice and group orders: not built
- Hinglish: left to the model, not covered by evals

## AI usage log
- Tools used: Claude
- Used for: code, submission summary, README sections and interpreting eval errors
- What I checked or changed myself: ran the eval script and found that the Gemini quota was exhausted, so no results are reported
  
## Evals

```bash
cd server
npm run eval                    # 30 intents (the brief asks for at least 25)
npm run eval -- --all           # all 40
npm run eval -- --ids 1,3,6     # specific intents
npm run eval -- --delay-ms 4000 # slow down for free-tier rate limits
```

Each intent runs end to end (Genie → MCP → Commerce API). It is scored from the **final database state and tool trace**, not from the model's wording. Full details are in ARCHITECTURE.md. The block below is rewritten by `npm run eval`; raw data is in `evals/results.json`.

<!-- EVAL_RESULTS_START -->
No valid results yet. The last run could not complete model calls because the Gemini API quota was exhausted, so no success metrics are reported.
<!-- EVAL_RESULTS_END -->

## Deploy (Render)

1. Push this repo to GitHub (public).
2. Render dashboard: **New + → Blueprint**, pick the repo (uses `render.yaml` + `Dockerfile`).
3. Set `GEMINI_API_KEY` in the service's environment. `JWT_SECRET` is generated automatically.
4. Check `https://<service>/health`, then connect Inspector to `/mcp`.

Notes:
- The free plan sleeps after ~15 minutes idle and takes about a minute to wake. Open the URL shortly before anyone tests it, or use a free uptime pinger on `/health`.
- Data is SQLite on the container disk. A redeploy resets users and orders (the catalogue re-seeds automatically). Don't redeploy while graders are testing.

## Assumptions and limits

- Delivery location defaults to the centre of the user's city (no geocoder). ETA = prep time + travel time at 30 km/h (min 5 min).
- No delivery fee or taxes, so *total = sum of dishes*.
- A cart holds one restaurant. Restaurants only deliver within their own city.
- Chat sessions are in memory (one per user) and are lost on restart.
- Hinglish is left to the model (the "yes" gate recognises common Hinglish confirmations such as "haan" and "kar do"), but it is not covered by the evals. There is no speech input or output.
