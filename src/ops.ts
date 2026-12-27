import type { FastifyInstance } from "fastify";
import { requireRole } from "./auth.js";
import { pool, redis } from "./db.js";
import { loadOrder } from "./orders.js";
import { onlineCount } from "./riders.js";
import { delayReport } from "./support.js";

/** For the operations team. Admin only */
export async function opsRoutes(app: FastifyInstance) {
  const adminOnly = { onRequest: requireRole("admin") };

  app.get("/api/ops/delays", adminOnly, async () => {
    const { rows } = await pool.query(
      `SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 500`,
    );
    const orders = (await Promise.all(rows.map(delayReport))).filter(
      (r) => r.reason !== "NONE" || r.is_late,
    );
    const by_reason: Record<string, number> = {};
    for (const o of orders)
      by_reason[o.reason] = (by_reason[o.reason] ?? 0) + 1;
    return {
      by_reason,
      orders: orders.sort((a, b) => b.minutes_late - a.minutes_late),
    };
  });

  app.get<{ Params: { id: string } }>(
    "/api/ops/orders/:id/trace",
    adminOnly,
    async (req) => {
      const order = await loadOrder(req.actor, req.params.id);
      const { rows } = await pool.query(
        "SELECT type, data, at FROM order_events WHERE order_id = $1 ORDER BY id",
        [order.id],
      );
      return { order_id: order.id, status: order.status, events: rows };
    },
  );

  app.get("/api/ops/metrics", adminOnly, async () => {
    const speed = await pool.query(
      `SELECT count(*)::int AS orders_dispatched_last_hour,
              round(percentile_cont(0.5) WITHIN GROUP (ORDER BY wait)::numeric, 3) AS p50_seconds,
              round(percentile_cont(0.95) WITHIN GROUP (ORDER BY wait)::numeric, 3) AS p95_seconds
       FROM (SELECT extract(epoch FROM min(f.created_at) - o.ready_at) AS wait
             FROM orders o JOIN offers f ON f.order_id = o.id
             WHERE o.created_at > now() - interval '1 hour' GROUP BY o.id) t`,
    );
    const rules = await pool.query(
      `SELECT (SELECT count(*)::int FROM (
                 SELECT 1 FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) a) AS orders_with_two_riders,
              (SELECT count(*)::int FROM (
                 SELECT 1 FROM orders o WHERE status IN ('READY','PICKED_UP') AND rider_id IS NOT NULL GROUP BY rider_id
                 HAVING count(*) > (SELECT count(*) FROM rider_slots WHERE rider_id = o.rider_id)) b) AS riders_over_capacity`,
    );
    return {
      riders_online: await onlineCount(),
      surge: (await redis.get("surge")) === "1",
      ...speed.rows[0],
      ...rules.rows[0],
    };
  });
}
