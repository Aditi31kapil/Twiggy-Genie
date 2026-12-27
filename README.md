# Twiggy Genie

Order food across 6 Indian cities (`Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Chennai`, `Pune`) from either **Genie** (Twiggy's own streaming web agent) or any external MCP-compatible AI assistant (**Claude**, **Cursor**, **MCP Inspector**, or automated graders) over a single remote **Streamable HTTP MCP server at `/mcp`**.

## Quick Start

1. Configure environment variables (see `.env.example`):
   - `GEMINI_API_KEY` (server-side only; never exposed to browser)
   - `GEMINI_MODEL` (default `gemini-3.5-flash-lite`)
   - `ADMIN_EMAIL` (grants access to the single-field GST Admin page & Evals view — no personal emails hardcoded in source)
   - `SQL_HOST`, `SQL_USER`, `SQL_PASSWORD`, `SQL_DB_NAME` (Cloud SQL PostgreSQL)
   - `MINUTES_PER_KM` (default `3`)
   - `ENFORCE_OPEN_HOURS` (default `true`; set to `false` only for night-time live demos outside `10:00–23:00` IST)
   - `FIXED_CLOCK_TIME` (optional, e.g. `13:00` IST for deterministic tests/evals)
2. Seed the dataset (`R001`–`R120` and `D0001`–`D3000`):
   ```bash
   npm run seed
   ```
3. Run unit & dataset sanity tests:
   ```bash
   npm test
   ```
4. Start the server (mounts Express, `/mcp`, REST APIs, and Vite dev middleware on port `3000`):
   ```bash
   npm run dev
   ```

## Getting a Bearer Token for `/mcp`

### Automated Test Token Contract (`POST /api/eval/token`)
Create a fresh isolated user (defaulting to that city's restaurant centroid for ETA math) and receive an expiring SHA-256-hashed bearer token (2-hour TTL, rate-limited, never grants admin):

```bash
curl -X POST https://<YOUR_APP_URL>/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response:
```json
{
  "token": "twgeval_...",
  "expiresAt": "2026-...",
  "profile": {
    "city": "Bengaluru",
    "address": "Bengaluru City Centre (Eval Default)",
    "diet": "veg",
    "allergens": ["peanut"],
    "budget": 500
  }
}
```

### Personal MCP Token (Profile Page)
Signed-in users can also open **Profile → Remote MCP Tokens → Generate MCP token** to mint a bearer token for Claude Desktop, Cursor, or MCP Inspector. Only the SHA-256 hash is stored in PostgreSQL.

## Remote MCP Endpoint (`/mcp`)

Transport: **Streamable HTTP** (`Authorization: Bearer <token>`).

Tools exposed (exact 8 required tools with strict Zod schemas):
1. `search_restaurants` (accepts `extraExcludeAllergens`, `maxPriceInr` incl. GST, `maxEtaMin`, cuisine/spice search prefs)
2. `get_menu` (accepts `extraExcludeAllergens`)
3. `add_to_cart` (`mode: 'add' | 'set'`, `quantity: 0` removes, accepts `extraExcludeAllergens`)
4. `view_cart` (returns subtotal, GST, grand total, ETA)
5. `preview_order` (accepts `extraExcludeAllergens` & `maxTotalInr`; returns 5-min `confirmationId` saving snapshot & live `gst_rate`)
6. `place_order` (requires unused `confirmationId`, atomically re-runs all checks, enforces `> ₹2,000` grand-total `highValueConfirmed`)
7. `track_order` (stateless status derived from `placed_at`)
8. `cancel_order` (allowed only in `PLACED` or `ACCEPTED`)

### Honest Limitation for External MCP Clients
Inside **Genie's web app**, `place_order` is **never bound to the LLM** — server code invokes it only after a new user message or Confirm button click (and twice for grand totals above `₹2,000`). External MCP clients (Claude, Cursor, MCP Inspector) must still receive `place_order` in the 8-tool MCP surface; server code enforces the unused `confirmationId`, cart hash, GST rate, expiry, allergen/diet re-checks, and `highValueConfirmed` flag, **but cannot independently verify that a human sent a separate turn inside a third-party client**.

## GST & Opening Hours Notes

- **Delivery fee**: `₹0` (not in dataset).
- **GST**: Admin-configurable `0%–18%`, default **`5%`**, calculated **once on the subtotal and rounded to the paisa**. Price limits, budget, and the `₹2,000` confirmation cap all use the **grand total**. Updating GST atomically invalidates all pending order previews. Note: `0%` GST is safest when running automated suites that assume zero tax.
- **Opening hours**: Dataset has `108` venues `10:00–23:00` and `12` overnight venues `18:00–02:00` (evaluated in `Asia/Kolkata`). `is_open: false` always blocks orders. Keep `ENFORCE_OPEN_HOURS=true` for grading with `FIXED_CLOCK_TIME=13:00`; set `ENFORCE_OPEN_HOURS=false` only when demoing outside `10:00–23:00` IST.

## Running Evals (`npm run eval`)

```bash
FIXED_CLOCK_TIME=13:00 npm run eval
```

Creates a fresh isolated user and empty cart per intent, grades **database state and tool calls** (not reply wording), recognizes truthful refusals/alternatives on impossible intents (`3, 5, 6, 10, 12, 15, 17, 19, 20, 24, 26, 29, 31, 33, 34, 38, 40`), and records exact model name, **GST rate used**, real token counts, estimated cost, latency, and violation count in PostgreSQL (`eval_runs` / `eval_results`).

*(Run `npm run eval` in an environment with live `GEMINI_API_KEY` and Cloud SQL credentials to populate measured results in your submission README — no estimated or fabricated scores are claimed here.)*
