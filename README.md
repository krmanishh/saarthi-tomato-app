# Saarthi: food delivery dispatch

When food is ready, the nearest free rider gets an offer within a second. No order goes to two riders, no rider goes over capacity, and the customer sees the rider move live with an ETA.

**Live:** [saarthi-f1vj.onrender.com](https://saarthi-f1vj.onrender.com/docs/) (opens the API docs; the first visit can take a minute while the free server wakes up) · **Design:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Run

Needs Node 22.9 or newer, and Docker.

```bash
cp .env.example .env   # then change the secrets
docker compose up -d
npm install
npm run dev            # http://localhost:3000/docs
```

In a second terminal, with the server running:

```bash
npm test               # includes the dispatch races, about 35 seconds
npm run simulate       # 200 orders, 100 moving riders
ORDERS=300 SPREAD_SEC=110 npm run simulate   # 300 orders in 2 minutes
```

Every setting is explained in [.env.example](.env.example).

## Test logins

| Role | Email | Password |
|---|---|---|
| Customer | `customer@demo.example.com` | `demo-saarthi-2026` |
| Restaurant | `restaurant@demo.example.com` | `demo-saarthi-2026` |
| Rider | `rider@demo.example.com` | `demo-saarthi-2026` |
| Admin | from `ADMIN_EMAIL` | from `ADMIN_PASSWORD`, never in this repo |

Log in at `POST /api/auth/login`, copy the `token`, and press **Authorize** in `/docs`. The demo accounts and `POST /api/eval/actors` work only when `EVAL_HOOKS=true`.

## Feature status

| | Feature | Status | Where |
|---|---|---|---|
| M1 | JWT, four roles, validation, one error format | ✅ Done | `auth.ts`, `error.ts` |
| M2 | State machine, cancellation rules, idempotent orders | ✅ Done | `states.ts`, `orders.ts` |
| M3 | Redis GEO locations, offline after 60 s | ✅ Done | `riders.ts` |
| M4 | Nearest-rider dispatch, 30 s offers, safe in parallel | ✅ Done | `dispatch.ts`, `queue.ts` |
| M5 | Live tracking with ETA (SSE) | ✅ Done | `tracking.ts`, `eta.ts` |
| M6 | Signed, idempotent payment webhook | ✅ Done | `payments.ts` |
| M7 | AI support and delay reasons for ops | ✅ Done. The AI path is tested with a stand-in model; without an API key a template answers from the same data | `support.ts`, `ops.ts` |
| G1 | Tests for dispatch races | ✅ Done | `test/dispatch.test.mjs` |
| G2 | Simulator: 200 orders, 100 moving riders | ✅ Done | `scripts/simulate.ts` |
| Bonus | Batching, surge, rate limiting | ✅ Done | `dispatch.ts`, `auth.ts` |
| | Real refunds, road-based ETA, automatic reassignment | ❌ Not built | see Limits |

## API notes

- **Order body:** `{"restaurant_id", "items": [{"name", "qty"}], "drop": {"lat", "lng"}}`. `drop` defaults to the customer's home. Prices come from the menu. Every new restaurant gets Paneer Butter Masala, Veg Biryani, Masala Dosa and Butter Naan.
- **Status:** `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. A successful payment moves an order to ACCEPTED. Customer and restaurant can cancel before READY, admin before PICKED_UP.
- **Tracking:** SSE at `GET /api/orders/:id/track`. Events are `snapshot`, `status` and `location`, each with `status`, `rider`, `eta_seconds` and `eta_minutes`. Send the `Authorization` header, or `?token=` from a browser.
- **Errors:** always `{"error": {"code", "message"}}`.
- **AI support tools:** `get_order_status` and `get_delay_report`. The answer lists the ones used in `tool_calls`.

## Bonus features

- **Batching:** a second order from the same restaurant, with drops within 1.5 km, prefers the rider already coming, if they are at most 1 km farther than the nearest. `BATCHING=false` gives strictly nearest-first.
- **Surge:** when at least 10 orders wait and they outnumber the online riders, the search radius grows from 5 to 8 km.
- **Rate limiting:** counted in Redis, so it works across servers. Answers 429.

## Measured

On a laptop, with the server, Postgres and Redis in Docker and the load script on the same machine:

| | |
|---|---|
| 300 orders in about 25 seconds, 100 riders | 300 delivered, 0 rule violations |
| READY to first offer | p50 5 ms, p95 14 ms |
| Location pings | about 7,400 per second |

## Limits

- ETA uses straight-line distance × 1.35 at 22 km/h, not real roads or traffic.
- Refunds are marked (`REFUND_DUE`), not sent.
- A rider who goes silent after accepting is reported as `RIDER_OFFLINE`, but the order is not reassigned by itself.
- `EVAL_HOOKS=true` hands out tokens to anyone. It is for testing only.

## Deploy

`render.yaml` is a Render Blueprint (web service, Postgres, Redis). Any host that runs a Dockerfile works. Redis must use the `noeviction` policy, and the server must be always on: a sleeping server also stops dispatch.

## AI usage log

I built this with Claude (Anthropic): first in chat for the plan, then in Claude Code. **Most of the code, tests and documents were written by the AI from my prompts.**

| Step | What I asked for | What the AI did |
|---|---|---|
| Plan | A step-by-step plan I could follow and explain | Split the brief into pieces |
| Design | Proper OOP patterns for M2, M4 and M6 | State, Strategy and Adapter patterns |
| Orders, payments, locations, dispatch | Code piece by piece, which I copied in and checked | Wrote the modules and the check scripts |
| Tracking and AI support | A bigger piece, to save time | Wrote the modules. The live check failed in my project |
| Debugging | Why the live check failed | Found a missing `redis` import in `auth.ts` and fixed it |
| Login, docs, ops, tests, simulator, deployment | The rest of the brief | Wrote the files into the project and ran them in Docker |
| README, ARCHITECTURE | The submission checklist | Checked the list and wrote the documents |

**Problems found in AI-written code, and fixed**
- Failed queue jobs were kept, so the sweeper could not add the same order again. Failed jobs are now removed.
- Requests hung when Redis was down. They now give up after two tries.

**AI inside the product:** `/api/support/ask` uses Claude Opus 5.6 when `ANTHROPIC_API_KEY` is set. The model picks a tool and writes a sentence with blanks; the code fills in the facts.
