# 20-minute walkthrough

**Before you start:** server running, `/docs` open, the editor open at `schema.sql`, two terminals ready. Run `npm run simulate` once so there is data. Say things in your own words; the quotes are only a guide.

| Time | Topic | Show |
|---|---|---|
| 0–2 | The problem | README diagram |
| 2–4 | The flow of one order | diagram |
| 4–7 | States and idempotency | `states.ts`, `orders.ts` |
| 7–12 | **Dispatch** | `schema.sql`, `dispatch.ts` |
| 12–14 | Locations and tracking | `riders.ts`, `tracking.ts` |
| 14–16 | Payments and AI | `payments.ts`, `support.ts` |
| 16–19 | Live demo | terminals and `/docs` |
| 19–20 | Limits and next steps | |

## 0–2. The problem

> "Finding a nearby rider is easy. The hard part is doing it for many orders at the same moment, with riders who ignore their phones and servers that can crash, and never giving one order to two people."

## 2–4. One order's journey

Order placed → payment webhook accepts it → restaurant marks READY → a job goes in the queue → the worker offers it to the nearest rider → the rider accepts → the customer watches.

> "Postgres is the truth. Redis is speed. If Redis loses a job, the sweeper finds the order again in Postgres."

## 4–7. States and idempotency

- **`states.ts`:** each status is a class with `next`, `enteredBy`, `guard` and `onEnter`. `transition()` is the only code that changes a status.
- **`orders.ts`, `createOrder`:** `UNIQUE (customer_id, idempotency_key)`. Ten equal requests at once give one order. Checking first and inserting later would leave a gap between the two.

## 7–12. Dispatch (20 points, take your time)

1. **`rider_slots` in `schema.sql`.** "A rider with capacity 2 owns two rows, like two seats. There is no third row, so no third order. `order_id` is UNIQUE, so one order cannot sit with two riders."
2. **`takeSeat`.** "`SKIP LOCKED` means two workers never wait for the same seat. The second one tries the next seat."
3. **`dispatchOrder`.** "It locks the order row, so passes over one order take turns. The seat is taken when we *offer*, so a rider never accepts something they have no room for."
4. **`startWorker`.** "The job only says 'look at this order'. Every second a sweeper finds READY orders nobody is deciding on. That covers lost jobs and crashes."

## 12–14. Locations and tracking

- **`savePing`:** overwrites in Redis, no Postgres.
- **`tracking.ts`:** one Redis subscriber for all customers on a server. A ping goes straight to the stream with a new ETA, with no database query.

## 14–16. Payments and AI

- **`MockProvider.verify`:** a forged event has the wrong signature. An event older than 5 minutes is refused, and a repeated event id applies once.
- **`fillBlanks`:** "The AI writes `Your order is {{status}}` and my code fills in the status. If my filter sees the AI state a fact itself, the reply is thrown away and a plain template answers."

## 16–19. Live demo

1. Terminal 1: `npm run simulate`
2. In `/docs`, log in as admin, press **Authorize**, and open `/api/ops/metrics`. Point at `orders_with_two_riders: 0` and `riders_over_capacity: 0`.
3. Open `/api/ops/orders/{id}/trace` for one order and show which riders were considered.
4. Terminal 2: `npm test`. One check waits a real 30 seconds for an offer to run out. Use that time to explain it.

## 19–20. Limits

> "ETA is distance based, not real roads. Refunds are marked but not sent. If a rider disappears after accepting, ops sees it, but reassigning is manual work I would add next."

---

# The three questions they said they will ask

**How do you prevent double assignment?**

> "In three layers. The order row is locked, so passes over one order take turns. A unique index allows one open offer per order. And the seat table makes the wrong state impossible to save: `order_id` is unique, and a rider has only as many rows as their capacity. Even if my code had a bug, Postgres would refuse."

**What happens when a rider accepts after the timeout?**

> "They get a 409 saying the offer is expired. I lock the order first and then compare the expiry with the *database* clock, not the phone's. If the accept and the timeout come at the same instant, the lock makes one go first and the other sees the result. So either they got it in time, or the next rider is asked. Never both."

**How do location writes scale?**

> "Only the latest position matters, so I overwrite in Redis and never insert rows. 2,000 riders at one ping per 5 seconds is 400 writes a second. On my laptop one server handled about 7,400 a second. The server keeps no location state, so I can add servers. Beyond that I would split the GEO key by city or zone."

# Other likely questions

| Question | Short answer |
|---|---|
| Why a queue? | The restaurant's request returns at once. Dispatch can retry, and run on other machines. |
| Why Postgres locks, not a Redis lock? | A Redis lock can expire while its owner is paused. A row lock ends exactly with the transaction. |
| Why SSE, not WebSocket? | Data flows one way, server to customer. SSE is plain HTTP and browsers reconnect by themselves. |
| Two servers? | They share one queue, and a ping to one server reaches a customer on the other. |
| What if everyone declines? | Wait 10 seconds, then start a new round. |
| Does batching break "nearest"? | Only on purpose: same restaurant, drops within 1.5 km, at most 1 km farther. `BATCHING=false` turns it off. |
| What breaks first at 10 times the load? | Probably the single Postgres. Move the worker out and add API servers first. |

# Practise

Explain `dispatchOrder` aloud, line by line, without notes. If you can do that and answer the three questions, you are ready.
