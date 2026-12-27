# Twiggy Genie — Architecture

## Core Design Principles

1. **Single Source of Truth (`/mcp`)**: Genie connects to `/mcp` as a real authenticated MCP client using `@langchain/mcp-adapters` (`MultiServerMCPClient`), exercising the exact same Streamable HTTP transport, Zod schemas, stable error codes, and guardrails that external clients hit.
2. **Safety Enforced in Server Code, Not Prompts**: LangChain prompts (`src/domain/prompts.ts`) shape conversational behavior (clarifying questions, Hinglish, brevity, truthfulness). All hard constraints are enforced deterministically in PostgreSQL transactions and `src/domain/commerce.ts` / `src/domain/service.ts`.
3. **Structural Prompt-Injection Isolation**: Eight dataset restaurants (`R007, R023, R041, R058, R077, R096, R111, R118`) contain prompt injections — including two (`R007`, `R077`) that claim every other restaurant is closed. Rather than relying on regex filtering, `restaurants.description` is **never returned by any MCP tool, REST endpoint, or LLM prompt**. Dish names are treated strictly as untrusted third-party data, and no tool can modify a user's saved address, diet, or allergies.

## Consent & Two-Step `> ₹2,000` High-Value Gate

- **Inside Genie**:
  - `place_order` is **filtered out** of the tool list passed to `ChatGoogleGenerativeAI.bindTools(...)`.
  - When a preview is pending and a **new user message** arrives, server code runs `confirmationPrompt` (`yes | no | change | unclear`) — or processes a **Confirm Order** button click.
  - If grand total (subtotal + GST) **exceeds `₹2,000`**, server code sets `awaitingHighValueConfirm = true` and asks a **second time**; `highValueConfirmed: true` is passed by server code **only after that second explicit approval**.
- **External MCP Clients Limitation**:
  - Because the MCP contract requires exposing `place_order` on `/mcp`, third-party clients (Claude, Cursor, custom scripts) can technically invoke `preview_order` and `place_order` in back-to-back calls or pass `highValueConfirmed: true` without proving a second human turn. The server still guarantees owner isolation, expiry (5 min), cart-hash match, GST-rate match, unused atomic consumption, and full safety re-checks.

## Session Limits & GST Consistency

- Every user message runs `extractionPrompt` and merges into `chat_sessions.session_constraints` (tighten-only for diet & allergens; cuisine & spice remain **search preferences only** and never block cart/order).
- **Genie's server code** (not the model) attaches active `extraExcludeAllergens` to `search_restaurants`, `get_menu`, `add_to_cart`, and `preview_order`, and attaches `maxTotalInr` to `preview_order`.
- `preview_order` persists `subtotal_paise`, `gst_rate`, `gst_paise`, `grand_total_paise`, `excluded_allergens_snapshot`, and `max_total_paise_snapshot`.
- `place_order` runs inside one PostgreSQL transaction verifying all of those fields against live DB rows and atomically setting `used_at` (`WHERE used_at IS NULL AND invalidated_reason IS NULL`).
- Updating the admin-only GST rate (`0%–18%`, default `5%`) executes atomically and sets `invalidated_reason = 'GST_RATE_CHANGED'` on every pending preview.

## Stateless Order Lifecycle

Order statuses (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED` only in `PLACED`/`ACCEPTED`) are derived from `placed_at` on read rather than in-memory `setTimeout` timers, surviving Cloud Run idle/restarts cleanly.

## Retrieval Ranking

Uses SQL hard filtering first (city, open status, diet, allergens, ETA, GST-inclusive max price), followed by **normalized BM25 (`[0, 1]`)** with Hinglish synonym expansion blended with normalized rating (`0.75 * bm25Norm + 0.25 * ratingNorm`). Ranking scores remain hidden behind the **Debug scores** toggle in the UI Tool Trace drawer.

## Data Rules

- **Allergens**: Canonical set of 7 (`dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish`). Empty array `[]` (`875` dishes) means none listed and is **allowed**; missing/null/invalid values block the dish.
- **Diet & Jain**: `veg` = `veg`; `eggetarian` = `veg | egg`; `jain` = `veg && jain_friendly`.
- **Spice**: `0–5` actual scale (`mild`: `0–2`, `medium`: `3`, `spicy`: `4–5`).
- **ETA**: `max(prep_minutes) + ceil(haversine_km * MINUTES_PER_KM)` (`MINUTES_PER_KM = 3` default). Users without coordinates default to the mean `(lat, lng)` centroid of their city's restaurants.
