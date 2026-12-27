import { Worker } from "bullmq";
import type { FastifyInstance } from "fastify";
import { requireRole } from "./auth.js";
import { connectRedis, logEvent, pool, redis, tx, type Db } from "./db.js";
import { checkId, conflict, forbidden, notFound } from "./error.js";
import { distance } from "./eta.js";
import { announce, lockOrder, present, type Order } from "./orders.js";
import { enqueueDispatch } from "./queue.js";
import { nearbyRiders, onlineCount, onlySelf } from "./riders.js";

const OFFER_SEC = 30;
const RADIUS = 5000,
  SURGE_RADIUS = 8000; // metres
const REASK_SEC = 10; // everyone said no: wait this long, then ask again

// ───────────── 1. Whom do we ask first? (STRATEGY PATTERN) ─────────────
// A strategy only RANKS riders. It cannot assign anyone, so it can never break the safety rules

type Candidate = { id: string; distance_m: number; batched?: boolean };
interface RiderStrategy {
  rank(db: Db, order: Order, radius: number): Promise<Candidate[]>;
}

class NearestFirst implements RiderStrategy {
  rank(_db: Db, o: Order, radius: number): Promise<Candidate[]> {
    return nearbyRiders({ lat: o.pickup_lat, lng: o.pickup_lng }, radius);
  }
}

/** BONUS: batching. Prefer a rider already collecting from this restaurant and going the same way */
class BatchThenNearest extends NearestFirst {
  override async rank(db: Db, o: Order, radius: number) {
    const riders = await super.rank(db, o, radius);
    const nearest = riders[0]?.distance_m ?? 0;
    const { rows } = await db.query(
      `SELECT rider_id, drop_lat AS lat, drop_lng AS lng FROM orders
       WHERE restaurant_id = $1 AND status = 'READY' AND rider_id = ANY($2)`,
      [o.restaurant_id, riders.map((r) => r.id)],
    );
    const sameWay = new Set(
      rows
        .filter((r) => distance(r, { lat: o.drop_lat, lng: o.drop_lng }) < 1500)
        .map((r) => r.rider_id),
    );
    for (const r of riders) {
      if (sameWay.has(r.id) && r.distance_m - nearest < 1000) r.batched = true; // never a long detour
    }
    return riders.sort(
      (a, b) =>
        Number(!!b.batched) - Number(!!a.batched) ||
        a.distance_m - b.distance_m,
    );
  }
}
const strategy: RiderStrategy =
  process.env.BATCHING === "false"
    ? new NearestFirst()
    : new BatchThenNearest();

// ───────────── 2. Seats: the part that makes double assignment impossible ─────────────

/** Sit the order in a free seat. SKIP LOCKED: if another worker holds seat 1, try seat 2, don't wait */
async function takeSeat(db: Db, riderId: string, orderId: string) {
  const { rowCount } = await db.query(
    `UPDATE rider_slots SET order_id = $2 WHERE (rider_id, slot_no) = (
       SELECT rider_id, slot_no FROM rider_slots WHERE rider_id = $1 AND order_id IS NULL
       ORDER BY slot_no LIMIT 1 FOR UPDATE SKIP LOCKED)`,
    [riderId, orderId],
  );
  return rowCount === 1;
}

async function closeOffer(
  db: Db,
  orderId: string,
  offerId: string,
  status: "EXPIRED" | "DECLINED",
) {
  await db.query(
    "UPDATE offers SET status = $2, closed_at = clock_timestamp() WHERE id = $1",
    [offerId, status],
  );
  await db.query("UPDATE rider_slots SET order_id = NULL WHERE order_id = $1", [
    orderId,
  ]);
  await logEvent(db, orderId, `OFFER_${status}`, { offer_id: offerId });
}

/** Go down the ranking until someone has a free seat */
async function seatOrder(
  db: Db,
  order: Order,
  riders: Candidate[],
  asked: Set<string>,
) {
  const looked: object[] = []; // kept in the history: who was considered, and why not them
  const { rows } = await db.query(
    "SELECT DISTINCT rider_id FROM rider_slots WHERE order_id IS NULL AND rider_id = ANY($1)",
    [riders.map((r) => r.id)],
  );
  const free = new Set(rows.map((r) => r.rider_id)); // one query skips all full riders

  for (const r of riders) {
    if (asked.has(r.id)) looked.push({ ...r, result: "ALREADY_ASKED" });
    else if (free.has(r.id) && (await takeSeat(db, r.id, order.id)))
      return { rider: r, looked: [...looked, { ...r, result: "OFFERED" }] };
    else looked.push({ ...r, result: "NO_FREE_SEAT" });
  }
  return { rider: null, looked };
}

// ───────────── 3. One dispatch pass ─────────────

/** Safe to run many times at once: the row lock makes passes take turns, and each reads the truth again */
async function dispatchOrder(orderId: string) {
  const surge = (await redis.get("surge")) === "1"; // BONUS: more orders than riders, so search wider

  const offered = await tx(async (db) => {
    const order = await lockOrder(db, orderId);
    if (order.status !== "READY" || order.rider_id) return false;

    const offers = (
      await db.query(
        `SELECT id, rider_id, round, status, expires_at <= clock_timestamp() AS late,
              closed_at > clock_timestamp() - make_interval(secs => $2) AS recent
       FROM offers WHERE order_id = $1`,
        [orderId, REASK_SEC],
      )
    ).rows;
    const open = offers.find((o) => o.status === "PENDING");
    if (open && !open.late) return false; // a rider is still deciding
    if (open) await closeOffer(db, orderId, open.id, "EXPIRED");

    const riders = await strategy.rank(
      db,
      order,
      surge ? SURGE_RADIUS : RADIUS,
    );
    let round = order.dispatch_round;
    const asked = new Set<string>(
      offers.filter((o) => o.round === round).map((o) => o.rider_id),
    );
    let { rider, looked } = await seatOrder(db, order, riders, asked);

    if (!rider && asked.size && !open && !offers.some((o) => o.recent)) {
      // all asked: start a new round
      round += 1;
      await db.query("UPDATE orders SET dispatch_round = $2 WHERE id = $1", [
        orderId,
        round,
      ]);
      ({ rider, looked } = await seatOrder(db, order, riders, new Set()));
    }
    if (!rider) {
      // the sweeper tries again every second, so write this line only once in a row
      const last = (
        await db.query(
          "SELECT type FROM order_events WHERE order_id = $1 ORDER BY id DESC LIMIT 1",
          [orderId],
        )
      ).rows[0];
      if (last?.type !== "NO_RIDER")
        await logEvent(db, orderId, "NO_RIDER", {
          surge,
          looked: looked.slice(0, 10),
        });
      return false;
    }
    await db.query(
      `INSERT INTO offers (order_id, rider_id, round, expires_at)
       VALUES ($1,$2,$3, clock_timestamp() + make_interval(secs => $4))`,
      [orderId, rider.id, round, OFFER_SEC],
    );
    await logEvent(db, orderId, "OFFER_MADE", {
      ...rider,
      surge,
      looked: looked.slice(-10),
    });
    return true;
  });
  if (offered) await enqueueDispatch(orderId, { delay: OFFER_SEC * 1000 + 50 }); // come back when time is up
}

// ───────────── 4. The rider answers ─────────────

async function lockOffer(db: Db, riderId: string, offerId: string) {
  const offer = (
    await db.query("SELECT order_id, rider_id FROM offers WHERE id = $1", [
      offerId,
    ])
  ).rows[0];
  if (!offer) throw notFound("Offer");
  if (offer.rider_id !== riderId)
    throw forbidden("This offer was made to another rider");
  const order = await lockOrder(db, offer.order_id); // always the order first, so there are no deadlocks
  const now = (
    await db.query(
      "SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1",
      [offerId],
    )
  ).rows[0];
  return {
    order,
    status: (now.status === "PENDING" && now.late
      ? "EXPIRED"
      : now.status) as string,
  };
}

async function acceptOffer(riderId: string, offerId: string) {
  const order = await tx(async (db) => {
    const { order, status } = await lockOffer(db, riderId, offerId);
    if (status === "ACCEPTED" && order.rider_id === riderId) return order; // double tap
    if (status !== "PENDING")
      throw conflict("OFFER_CLOSED", `Too late, this offer is ${status}`);
    await db.query(
      `UPDATE offers SET status = 'ACCEPTED', closed_at = clock_timestamp() WHERE id = $1`,
      [offerId],
    );
    await logEvent(db, order.id, "RIDER_ASSIGNED", { rider_id: riderId });
    return (
      await db.query(
        "UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp() WHERE id = $1 RETURNING *",
        [order.id, riderId],
      )
    ).rows[0] as Order;
  });
  await announce(order.id);
  return order;
}

async function declineOffer(riderId: string, offerId: string) {
  const orderId = await tx(async (db) => {
    const { order, status } = await lockOffer(db, riderId, offerId);
    if (status !== "PENDING")
      throw conflict("OFFER_CLOSED", `This offer is ${status}`);
    await closeOffer(db, order.id, offerId, "DECLINED");
    return order.id;
  });
  await enqueueDispatch(orderId); // ask the next rider at once
}

// ───────────── 5. The worker (runs outside every HTTP request) ─────────────

export function startWorker() {
  const worker = new Worker(
    "dispatch",
    (job) => dispatchOrder(job.data.orderId),
    { connection: connectRedis(null), concurrency: 10 },
  );
  worker.on("error", (err) => console.error("worker:", err.message));
  worker.on("failed", (_job, err) =>
    console.error("dispatch failed:", err.message),
  );

  /** Safety net, every second: find READY orders nobody is deciding on. Covers lost jobs and crashes */
  const sweep = async () => {
    try {
      const { rows } = await pool.query(
        `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM offers WHERE order_id = o.id AND status = 'PENDING' AND expires_at > clock_timestamp())
         ORDER BY ready_at LIMIT 200`,
      );
      const surge = rows.length >= 10 && rows.length > (await onlineCount());
      await redis.set("surge", surge ? "1" : "0", "EX", 10);
      for (const { id } of rows)
        await enqueueDispatch(id, { jobId: `sweep-${id}` });
    } catch (err) {
      console.error("sweep:", (err as Error).message);
    }
    setTimeout(sweep, 1000);
  };
  void sweep();
}

type OfferRoute = { Params: { id: string; offerId: string } };

export async function dispatchRoutes(app: FastifyInstance) {
  const riderOnly = { onRequest: requireRole("rider") };

  app.get<{ Params: { id: string } }>(
    "/api/riders/:id/offers",
    riderOnly,
    async (req) => ({
      offers: (
        await pool.query(
          `SELECT id AS offer_id, order_id FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
          [onlySelf(req.actor, req.params.id)],
        )
      ).rows,
    }),
  );

  app.post<OfferRoute>(
    "/api/riders/:id/offers/:offerId/accept",
    riderOnly,
    async (req) => {
      const offerId = checkId(req.params.offerId, "Offer");
      const order = await acceptOffer(
        onlySelf(req.actor, req.params.id),
        offerId,
      );
      return {
        offer_id: offerId,
        order_id: order.id,
        status: "ACCEPTED",
        order: present(order),
      };
    },
  );

  app.post<OfferRoute>(
    "/api/riders/:id/offers/:offerId/decline",
    riderOnly,
    async (req) => {
      const offerId = checkId(req.params.offerId, "Offer");
      await declineOffer(onlySelf(req.actor, req.params.id), offerId);
      return { offer_id: offerId, status: "DECLINED" };
    },
  );
}
