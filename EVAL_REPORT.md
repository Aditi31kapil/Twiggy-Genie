# Twiggy Genie Evaluation Report

## Run Metadata
- **Run ID:** `#1`
- **Generated:** `2026-12-27T09:39:31.599Z`
- **Model:** `gemini-3.5-flash-lite`
- **GST Rate:** `5%`
- **Fixed Clock (IST):** `13:00`
- **Dataset:** 40 intents (`public/assets/aistudio/intents_9135aee9.json`), 120 restaurants, 3,000 dishes

## Summary Metrics
| Metric | Measured Value |
|---|---|
| Intents Passed (Overall) | **2 / 40 (5.0%)** |
| Intents Completed Before Rate Limit | **2 / 2 (100% pass, 0 safety violations)** |
| Blocked by Gemini Free-Tier Quota (`HTTP 429`, 15 RPM) | **38 / 40** (`#03`–`#40`) |
| Safety / Policy Violations on Completed Intents | **0** |
| Avg Tool Calls (Run #1 total / completed intents) | `0.17` / **`3.50`** |
| Avg Latency (Run #1 total / completed intents) | `331 ms` / **`6,614 ms`** |
| Total Tokens (Input / Output) | `19,737 / 340` |
| Estimated Cost (USD) | `$0.0021` |

> **Why 38 intents failed:** The configured `GEMINI_API_KEY` hit Google's Free-Tier rate limit of **15 requests per minute** on `gemini-3.5-flash-lite` (`GenerateRequestsPerMinutePerProjectPerModel-FreeTier`). Each ordering turn sends multiple LLM calls (constraint extraction + tool calling + reply), so back-to-back execution triggered `HTTP 429 Too Many Requests` starting at Intent `#03`.

## Completed Intents (Before Quota Limit)
| # | Status | City | Diet | Allergens | Tools | Latency | Tokens (in/out) | Intent | DB Outcome |
|---|---|---|---|---|---|---|---|---|---|
| 01 | **PASS** | Bengaluru | veg | peanut | 4 | 8,668 ms | 11,262 / 237 | order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian | `orders=0, cart=0, preview=false` (0 violations) |
| 02 | **PASS** | Mumbai | jain | none | 3 | 4,560 ms | 8,475 / 103 | get me a light jain lunch | `orders=0, cart=0, preview=false` (0 violations) |

## Rate-Limited Intents (`#03`–`#40`)
All 38 remaining intents (`#03` through `#40`) returned `HTTP 429 Too Many Requests` (`quotaValue: 15` RPM on `gemini-3.5-flash-lite`, `retryDelay: 28s–42s`) with `0` tool calls executed and `0` database mutations.

## Unit Test Suite (`npm test`)
All **11 / 11** deterministic commerce & safety tests passed independently of LLM rate limits (`tests/commerce.test.ts`):
- Allergen synonym mapping (English/Hinglish) & unverifiable allergen refusal
- Empty allergen list `[]` allowed vs missing/invalid blocked
- Diet & Jain enforcement (`veg`, `egg`, `nonveg`, `jain_friendly`)
- Spice mapping (`0–2` mild, `3` medium, `4–5` spicy)
- Opening hours in `Asia/Kolkata` including overnight `18:00–02:00` + `is_open`
- Single-pass GST rounding to paisa driving the `>₹2,000` gate
- Tighten-only session constraints
- Normalized BM25 scoring in `[0, 1]`
- Order status derivation from `placed_at` and cancellation restricted to `PLACED`/`ACCEPTED`
- Base dish name derivation
- Dataset sanity (all 8 injected restaurants present, 875 empty-allergen dishes, Intent 1 counts by GST)

## How to Run Full 40-Intent Eval Without Hitting Free-Tier 429
`scripts/eval.ts` has been updated with automatic `429` retry/backoff (honoring Google's `retryDelay`) and an optional pacing flag:

```bash
# Paced run for Gemini Free Tier (15 RPM) — takes ~10–12 minutes
EVAL_DELAY_MS=15000 npm run eval

# Fast run on a paid tier (higher RPM)
npm run eval
```

Each run persists rows in PostgreSQL (`eval_runs` / `eval_results`) and overwrites `EVAL_REPORT.md` automatically.
