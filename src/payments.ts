import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { logEvent, tx } from "./db.js";
import { AppError, checkId } from "./error.js";
import { announce, lockOrder } from "./orders.js";
import { transition } from "./states.js";

// Tell TypeScript that requests carry the raw bytes (server.ts puts them there)
declare module "fastify" {
  interface FastifyRequest {
    rawBody: Buffer;
  }
}

type PaymentEvent = {
  id: string;
  type: string;
  orderId: string;
  amount: number;
};

/** ADAPTER PATTERN. Each provider signs differently. A new provider = one new class */
interface PaymentProvider {
  verify(header: unknown, rawBody: Buffer): void;
  parse(body: any): PaymentEvent;
}

class MockProvider implements PaymentProvider {
  constructor(private secret: string) {}

  verify(header: unknown, rawBody: Buffer) {
    const [, t, v1] =
      /^t=(\d+),\s*v1=([0-9a-f]{64})$/i.exec(String(header)) ?? [];
    const reject = (why: string) => new AppError(401, "INVALID_SIGNATURE", why);
    if (!t || !v1)
      throw reject("X-Signature must be t=<unix seconds>,v1=<hex>");
    if (Math.abs(Date.now() / 1000 - Number(t)) > 300)
      throw reject("This event is older than 5 minutes"); // replayed
    const expected = createHmac("sha256", this.secret)
      .update(`${t}.`)
      .update(rawBody ?? "")
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(v1, "hex")))
      throw reject("Signature does not match"); // forged
  }

  parse(body: any) {
    return {
      id: body.id,
      type: body.type,
      orderId: body.data.order_id ?? "",
      amount: body.data.amount ?? 0,
    };
  }
}

const provider: PaymentProvider = new MockProvider(
  process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test",
);

async function paymentSucceeded(event: PaymentEvent) {
  const orderId = checkId(event.orderId, "Order");
  const outcome = await tx(async (db) => {
    const order = await lockOrder(db, orderId);
    // The event id is a primary key, so a second delivery inserts nothing and stops here
    const first = await db.query(
      "INSERT INTO payment_events (id, order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [event.id, orderId],
    );
    if (!first.rowCount) return "duplicate";
    if (event.amount !== order.total)
      throw new AppError(
        422,
        "AMOUNT_MISMATCH",
        `Expected ${order.total}, got ${event.amount}`,
      );
    if (order.payment_status !== "PENDING") return "already_paid";

    const status = order.status === "CANCELLED" ? "REFUND_DUE" : "PAID"; // paid after cancelling: refund, don't revive
    const updated = (
      await db.query(
        "UPDATE orders SET payment_status = $2 WHERE id = $1 RETURNING *",
        [orderId, status],
      )
    ).rows[0];
    await logEvent(db, orderId, `PAYMENT_${status}`, { event_id: event.id });
    if (status === "REFUND_DUE") return "refund_due";
    await transition(db, updated, "ACCEPTED", "payment");
    return "applied";
  });
  if (outcome === "applied") await announce(orderId);
  return outcome;
}

const webhookBody = {
  type: "object",
  required: ["id", "type", "data"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 200 },
    type: { type: "string" },
    data: {
      type: "object",
      properties: { order_id: { type: "string" }, amount: { type: "number" } },
    },
  },
};

export async function paymentRoutes(app: FastifyInstance) {
  app.post(
    "/api/payments/webhook",
    {
      preValidation: async (req) =>
        provider.verify(req.headers["x-signature"], req.rawBody), // before we trust any field
      schema: { body: webhookBody },
    },
    async (req) => {
      const event = provider.parse(req.body);
      // Answer 200 to types we don't use, or the provider keeps retrying them
      return {
        received: true,
        outcome:
          event.type === "payment.succeeded"
            ? await paymentSucceeded(event)
            : "ignored",
      };
    },
  );
}
