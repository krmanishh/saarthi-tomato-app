import type { FastifyInstance } from "fastify";
import { verifyToken } from "./auth.js";
import { connectRedis } from "./db.js";
import { etaSeconds } from "./eta.js";
import { loadOrder } from "./orders.js";
import { riderPosition, type Point } from "./riders.js";

// One Redis connection listens for ALL customers on this server, not one connection each
const listeners = new Map<string, Set<(msg: string) => void>>();
const subscriber = connectRedis(null);
subscriber.on("message", (channel: string, msg: string) =>
  listeners.get(channel)?.forEach((fn) => fn(msg)),
);

async function listen(channel: string, fn: (msg: string) => void) {
  if (!listeners.has(channel)) listeners.set(channel, new Set());
  listeners.get(channel)!.add(fn);
  await subscriber.subscribe(channel);
  return () => {
    const set = listeners.get(channel);
    set?.delete(fn);
    if (set?.size === 0) {
      listeners.delete(channel);
      void subscriber.unsubscribe(channel);
    }
  };
}

export async function trackingRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    "/api/orders/:id/track",
    {
      // A browser's EventSource cannot send headers, so ?token= also works here
      onRequest: async (req) => {
        req.actor = await verifyToken(
          req.headers.authorization?.replace(/^Bearer /, "") ?? req.query.token,
        );
      },
    },
    async (req, reply) => {
      let order = await loadOrder(req.actor, req.params.id); // errors are sent as normal JSON, before the stream opens
      let rider: Point | null = null,
        following: string | null = null,
        closed = false;
      let stopOrder = () => {},
        stopRider = () => {};

      reply.hijack(); // from here we write to the connection ourselves
      const res = reply.raw;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": "*",
      });

      const send = (type: "snapshot" | "status" | "location") => {
        if (closed) return;
        const eta = etaSeconds(order, rider);
        const data = {
          type,
          order_id: order.id,
          status: order.status,
          rider: rider && { id: order.rider_id, ...rider },
          eta_seconds: eta,
          eta_minutes: eta === null ? null : Math.ceil(eta / 60),
        };
        res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      // Re-read the order from Postgres. Runs are chained, so two quick changes stay in order
      let chain = Promise.resolve();
      const refresh = (type: "snapshot" | "status" | "heartbeat") =>
        (chain = chain
          .then(async () => {
            if (closed) return;
            const before = `${order.status}${order.rider_id}`;
            order = await loadOrder(req.actor, order.id);
            if (order.rider_id !== following) {
              // a rider was assigned: follow their pings
              stopRider();
              stopRider = () => {};
              following = order.rider_id;
              rider = following ? await riderPosition(following) : null;
              if (following) {
                const stop = await listen(`rider:${following}`, (msg) => {
                  rider = JSON.parse(msg);
                  send("location");
                }); // no database here
                if (closed) stop();
                else stopRider = stop;
              }
            }
            if (closed) return;
            if (type !== "heartbeat") send(type);
            else if (before !== `${order.status}${order.rider_id}`)
              send("status"); // we missed a message: fix it
            else res.write(": still here\n\n");
            if (order.status === "DELIVERED" || order.status === "CANCELLED")
              close();
          })
          .catch((err) => {
            req.log.error(err);
            close();
          })); // the browser reconnects by itself

      const timer = setInterval(() => refresh("heartbeat"), 15_000);
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        stopOrder();
        stopRider();
        res.end();
      };
      res.on("close", close);

      // Listen FIRST, then read. The other way round, a change in between would be missed
      const stop = await listen(`order:${order.id}`, () => refresh("status"));
      if (closed) return stop();
      stopOrder = stop;
      await refresh("snapshot");
    },
  );
}
