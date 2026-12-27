# Architecture

One deployable Node.js service with clear modules. **Postgres is the truth, Redis is speed.** If Redis loses a job or a location, the system recovers from Postgres and the next ping.

## Diagram

```mermaid
flowchart LR
  C[Customer] -->|orders| API[Order API]
  C -->|where is my order?| AI[AI support]
  P[Payment provider] -->|signed webhook| API
  S[Restaurant] -->|READY| API
  API --> PG[(Postgres)]
  API -->|after commit| Q[[BullMQ queue]]
  Q --> W[Dispatch worker]
  SW[Sweeper, every 1 s] -->|orders nobody is deciding on| Q
  W -->|take a seat, make an offer| PG
  R[Rider] -->|ping every 5 s| RD[(Redis: GEO + pub/sub)]
  R -->|accept or decline| API
  W -->|who is near?| RD
  RD -->|live| T[SSE tracking]
  T --> C
  AI -->|tools| PG
```

The worker and sweeper run in the same process as the API, but never inside an HTTP request.

## One order

```mermaid
sequenceDiagram
  participant C as Customer
  participant A as API
  participant D as Postgres
  participant Q as Queue and worker
  participant R as Rider
  C->>A: POST /api/orders (Idempotency-Key)
  A->>D: PLACED
  A->>D: signed payment webhook, ACCEPTED
  A->>D: restaurant says READY
  A->>Q: look at this order
  Q->>D: lock order, take rider seat, save offer
  R->>A: accept within 30 s
  A->>D: lock order, check time, assign rider
  R->>A: PICKED_UP, then DELIVERED
  A-->>C: every change and ping, live with ETA
```

## Data model

```mermaid
erDiagram
  users ||--o{ rider_slots : "rider has seats"
  users ||--o{ menu_items : "restaurant sells"
  users ||--o{ orders : "places"
  orders ||--o{ offers : "is offered"
  orders ||--o{ order_events : "history"
  orders ||--o{ payment_events : "paid by"
  orders |o--o| rider_slots : "sits in"
```

| Table | Holds | The rule it enforces |
|---|---|---|
| `users` | all four roles | `email` is unique |
| `rider_slots` | one row per seat a rider has | `order_id` is unique, so one order has one rider. A rider has only as many rows as their capacity |
| `menu_items` | dishes and prices | the price comes from here, never from the customer |
| `orders` | status, money, places and times | unique `(customer_id, idempotency_key)`. No ACCEPTED without payment, no PICKED_UP without a rider |
| `offers` | who was asked and what they said | a unique index allows one open offer per order |
| `order_events` | history of each order | written in the same transaction as the change |
| `payment_events` | webhook ids already seen | primary key, so a replay does nothing |

**In Redis**

| Key | Use |
|---|---|
| `riders:geo` | GEO set for nearest-rider search |
| `riders:seen` | last ping time. Older than 60 s means offline |
| `rider:<id>` | last position, and the channel for its pings |
| `order:<id>` | channel that says "this order changed" |
| `rate:*` | rate limit counters |
| BullMQ keys | the dispatch queue |

## The hard parts

**No double assignment.** Three layers:
1. Each dispatch pass locks the order row, so passes over one order take turns.
2. The unique index allows one open offer per order.
3. A seat is taken when the offer is made. The seat table cannot hold one order twice, or more orders than seats.

**Accepting too late.** Accept locks the order, then compares `expires_at` with the database clock. A late accept gets `409 OFFER_CLOSED`. If the accept and the timeout meet, the lock lets one finish and the other sees the result.

**Lost jobs and crashes.** A job only says "look at order X", so running it twice is harmless. Every second the sweeper queues any READY order that has no rider and no open offer.

**Location writes.** A ping overwrites the last position in Redis and never touches Postgres. API servers keep no location state, so more can be added. After that, split the GEO key by city or zone.

**Tracking.** Each server has one Redis subscriber for all its customers. It listens first and reads the order second, so no change is missed.

**An AI that cannot invent a status.** The model writes `Your order is {{status}}` and the code fills the blank from the database. A filter rejects replies where the model states numbers, statuses or causes itself, and a template answers instead. Tools run as the signed-in user, for one order.

## Patterns

| Pattern | Where | Why |
|---|---|---|
| State | `src/states.ts` | each status knows its next steps, who may ask, and its conditions |
| Strategy | `src/dispatch.ts` | ranking riders can change without touching the safety rules |
| Adapter | `src/payments.ts` | a new payment provider is one new class |

## Files

| File | Its one job |
|---|---|
| `schema.sql` | tables and the constraints above |
| `src/server.ts` | puts the modules together and starts them |
| `src/db.ts`, `src/error.ts`, `src/docs.ts` | connections and transactions, one error format, `/docs` |
| `src/auth.ts` | JWT, roles, sign-up and login, rate limiting |
| `src/eval.ts` | test hook and demo logins |
| `src/riders.ts` | pings, nearest riders, online/offline |
| `src/states.ts`, `src/orders.ts` | order rules, and creating, reading and moving orders |
| `src/payments.ts` | signed webhook |
| `src/queue.ts`, `src/dispatch.ts` | queue, worker, sweeper, offers |
| `src/eta.ts`, `src/tracking.ts` | ETA and live stream |
| `src/support.ts`, `src/ops.ts` | AI support, delay reasons, admin views |

## Trade-offs

| I chose | Instead of | What I gain | What it costs |
|---|---|---|---|
| One service | Microservices | simple to run and explain | API and worker scale together, for now |
| Postgres row locks | A Redis lock | the lock ends exactly with the transaction | Postgres will probably be the first bottleneck |
| Taking the seat at offer time | At accept time | a rider can always accept what they are offered | a seat is blocked for up to 30 s |
| Redis for locations | PostGIS | cheap, fast overwrites | no location history |
| SSE | WebSocket | plain HTTP, browsers reconnect | one direction only, which is enough here |
| Asking one rider at a time | Asking many at once | the nearest gets a fair chance, no race to accept | up to 30 s lost when a rider ignores it |
| Fill-in-the-blank AI | Free text | facts come from the database | stiffer sentences, and some good replies are rejected |
| Straight-line ETA × 1.35 | A maps service | free, and runs on every ping | does not know roads or traffic |
