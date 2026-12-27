# Saarthi: food delivery dispatch

When food is ready, the nearest free rider gets an offer within a second. No order goes to two riders, no rider goes over capacity, and the customer sees the rider move live with an ETA.

```mermaid
flowchart LR
  C[Customer] -->|orders| API[Order API]
  P[Payment provider] -->|signed webhook| API
  API --> PG[(Postgres: the truth)]
  API -->|READY, after commit| Q[[BullMQ queue]]
  Q --> W[Dispatch worker + sweeper]
  W -->|take a seat| PG
  R[Rider] -->|ping every 5 s| RD[(Redis GEO + pub/sub)]
  W -->|who is near?| RD
  RD -->|live| T[SSE tracking]
  T --> C
```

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

## Files

| File | Its one job |
|---|---|
| `schema.sql` | tables, and the constraints that enforce the hard rules |
| `src/server.ts` | puts the modules together and starts them |
| `src/db.ts`, `src/error.ts`, `src/docs.ts` | connections and transactions, one error format, `/docs` |
| `src/auth.ts` | JWT, roles, sign-up and login, rate limiting |
| `src/eval.ts` | test hook that creates users with tokens |
| `src/riders.ts` | location pings, nearest riders, online/offline |
| `src/states.ts` | order rules (State pattern) |
| `src/orders.ts` | create, read and move orders |
| `src/payments.ts` | signed webhook (Adapter pattern) |
| `src/queue.ts`, `src/dispatch.ts` | queue, worker, sweeper, offers (Strategy pattern) |
| `src/eta.ts`, `src/tracking.ts` | ETA and live stream |
| `src/support.ts` | delay reasons and AI support |
| `src/ops.ts` | delays, order history and metrics for admins |

## API notes

- **Order body:** `{"restaurant_id", "items": [{"name", "qty"}], "drop": {"lat", "lng"}}`. `drop` defaults to the customer's home. Prices come from the menu. Every new restaurant gets Paneer Butter Masala, Veg Biryani, Masala Dosa and Butter Naan.
- **Status:** `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. A successful payment moves an order to ACCEPTED. Customer and restaurant can cancel before READY, admin before PICKED_UP.
- **Tracking:** SSE at `GET /api/orders/:id/track`. Events are `snapshot`, `status` and `location`, each with `status`, `rider`, `eta_seconds` and `eta_minutes`. Send the `Authorization` header, or `?token=` from a browser.
- **Errors:** always `{"error": {"code", "message"}}`.
- **Admin:** set `ADMIN_EMAIL` and `ADMIN_PASSWORD`, then log in.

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
