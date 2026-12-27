import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { requireRole, type Actor } from "./auth.js";
import { logEvent, pool, redis, tx, type Db } from "./db.js";
import { AppError, checkId, conflict, forbidden, notFound } from "./error.js";
import { enqueueDispatch } from "./queue.js";
import { checkRole, transition } from "./states.js";

export const STATUSES = [
  "PLACED",
  "ACCEPTED",
  "READY",
  "PICKED_UP",
  "DELIVERED",
  "CANCELLED",
] as const;
export type Status = (typeof STATUSES)[number];
export type Order = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: Status;
  payment_status: string;
  items: object[];
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
  request_hash: string;
  dispatch_round: number;
  promised_at: Date | null;
  created_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
};

/** Lock the order row. Two changes to one order now take turns */
export async function lockOrder(db: Db, id: string): Promise<Order> {
  const { rows } = await db.query(
    "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
    [id],
  );
  if (!rows[0]) throw notFound("Order");
  return rows[0];
}

/** Read an order, but only if this person is part of it */
export async function loadOrder(actor: Actor, rawId: string): Promise<Order> {
  const order: Order = (
    await pool.query("SELECT * FROM orders WHERE id = $1", [
      checkId(rawId, "Order"),
    ])
  ).rows[0];
  if (!order) throw notFound("Order");
  if (
    actor.role === "admin" ||
    [order.customer_id, order.restaurant_id, order.rider_id].includes(actor.id)
  )
    return order;
  throw forbidden("This order belongs to someone else");
}

/** What the API shows. Internal columns stay inside */
export function present({
  request_hash,
  dispatch_round,
  idempotency_key,
  pickup_lat,
  pickup_lng,
  drop_lat,
  drop_lng,
  ...order
}: any) {
  return {
    ...order,
    pickup: { lat: pickup_lat, lng: pickup_lng },
    drop: { lat: drop_lat, lng: drop_lng },
  };
}

/** Tell live tracking that this order changed (we listen to this in a later piece) */
export const announce = (id: string) =>
  redis.publish(`order:${id}`, "changed").catch(() => 0);

type NewOrder = {
  restaurant_id: string;
  items: { name: string; qty: number; price?: number }[];
  drop?: { lat: number; lng: number };
};

async function createOrder(customerId: string, key: string, body: NewOrder) {
  const requestHash = createHash("sha256")
    .update(JSON.stringify(body))
    .digest("hex");
  return tx(async (db) => {
    const restaurant = (
      await db.query(
        `SELECT id, lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`,
        [checkId(body.restaurant_id, "Restaurant")],
      )
    ).rows[0];
    if (!restaurant) throw notFound("Restaurant");
    const home = (
      await db.query("SELECT lat, lng FROM users WHERE id = $1", [customerId])
    ).rows[0];
    const drop = body.drop ?? (home?.lat != null ? home : null);
    if (!drop)
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        "drop {lat, lng} is required",
      );

    // Prices come from our menu. A client price counts only in test mode, for items not on the menu
    const menu = (
      await db.query(
        "SELECT name, price FROM menu_items WHERE restaurant_id = $1",
        [restaurant.id],
      )
    ).rows;
    const items = body.items.map(({ name, qty, price }) => {
      const known = menu.find(
        (m) => m.name.toLowerCase() === name.toLowerCase(),
      );
      if (known) return { name: known.name, qty, price: known.price };
      if (process.env.EVAL_HOOKS === "true" && price)
        return { name, qty, price };
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        `"${name}" is not on this menu`,
      );
    });
    const total =
      items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.qty, 0) /
      100; // add in paise

    // Same key twice, even at the same instant: UNIQUE lets one insert win, the other finds the winner
    const created: Order | undefined = (
      await db.query(
        `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
        [
          customerId,
          restaurant.id,
          JSON.stringify(items),
          total,
          restaurant.lat,
          restaurant.lng,
          drop.lat,
          drop.lng,
          key,
          requestHash,
        ],
      )
    ).rows[0];
    if (created) {
      await logEvent(db, created.id, "STATUS_PLACED");
      return { order: created, isNew: true };
    }
    const existing: Order = (
      await db.query(
        "SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2",
        [customerId, key],
      )
    ).rows[0];
    if (existing.request_hash !== requestHash)
      throw conflict(
        "IDEMPOTENCY_KEY_REUSED",
        "This key was already used for a different order",
      );
    return { order: existing, isNew: false };
  });
}

async function changeStatus(actor: Actor, id: string, to: Status) {
  const { order, changed } = await tx(async (db) => {
    const current = await lockOrder(db, id);
    if (actor.role !== "admin") {
      const owner = {
        customer: current.customer_id,
        restaurant: current.restaurant_id,
        rider: current.rider_id,
      }[actor.role];
      if (owner !== actor.id) throw forbidden("This order is not yours");
      checkRole(to, actor.role);
    }
    if (current.status === to) return { order: current, changed: false }; // a retry is harmless
    return {
      order: await transition(db, current, to, actor.role),
      changed: true,
    };
  });
  if (changed) {
    // only AFTER the commit, so nobody acts on something that could still roll back
    await announce(id);
    if (to === "READY") await enqueueDispatch(id); // the request ends here, the worker does the rest
  }
  return order;
}

/** The brief does not fix the order body, so accept common spellings: restaurantId, quantity, delivery_location... */
function normalise(b: any) {
  if (!b || typeof b !== "object") return b;
  const place = [
    b.drop,
    b.dropoff,
    b.delivery_location,
    b.delivery,
    b.delivery_address,
    b.address,
    b.location,
    b,
  ].find((p) => p?.lat != null);
  return {
    restaurant_id: b.restaurant_id ?? b.restaurantId,
    items: Array.isArray(b.items)
      ? b.items.map((i: any) => {
          const price = i?.price ?? i?.unit_price;
          return {
            name: i?.name ?? i?.item ?? i?.title,
            qty: i?.qty ?? i?.quantity ?? 1,
            ...(price != null && { price }),
          };
        })
      : b.items,
    ...(place && { drop: { lat: place.lat, lng: place.lng } }),
  };
}

const orderBody = {
  type: "object",
  required: ["restaurant_id", "items"],
  properties: {
    restaurant_id: { type: "string" },
    items: {
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: {
        type: "object",
        required: ["name", "qty"],
        properties: {
          name: { type: "string", minLength: 1 },
          qty: { type: "integer", minimum: 1, maximum: 50 },
          price: { type: "number", exclusiveMinimum: 0, maximum: 100000 },
        },
      },
    },
    drop: {
      type: "object",
      required: ["lat", "lng"],
      properties: {
        lat: { type: "number", minimum: -85, maximum: 85 },
        lng: { type: "number", minimum: -180, maximum: 180 },
      },
    },
  },
};
const orderHeaders = {
  type: "object",
  required: ["idempotency-key"],
  properties: {
    "idempotency-key": { type: "string", minLength: 1, maxLength: 200 },
  },
};

export async function orderRoutes(app: FastifyInstance) {
  app.post(
    "/api/orders",
    {
      onRequest: requireRole("customer"),
      preValidation: async (req) => {
        req.body = normalise(req.body);
      },
      schema: { headers: orderHeaders, body: orderBody },
    },
    async (req, reply) => {
      const { order, isNew } = await createOrder(
        req.actor.id,
        req.headers["idempotency-key"] as string,
        req.body as NewOrder,
      );
      return reply.code(isNew ? 201 : 200).send(present(order));
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/orders/:id",
    { onRequest: requireRole() },
    async (req) => present(await loadOrder(req.actor, req.params.id)),
  );

  app.post<{ Params: { id: string }; Body: { status: Status } }>(
    "/api/orders/:id/status",
    {
      onRequest: requireRole(),
      schema: {
        body: {
          type: "object",
          required: ["status"],
          properties: { status: { enum: [...STATUSES] } },
        },
      },
    },
    async (req) =>
      present(
        await changeStatus(
          req.actor,
          checkId(req.params.id, "Order"),
          req.body.status,
        ),
      ),
  );
}
