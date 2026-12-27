import type { Role } from "./auth.js";
import { logEvent, type Db } from "./db.js";
import { conflict, forbidden } from "./error.js";
import { etaSeconds } from "./eta.js";
import type { Order, Status } from "./orders.js";

/**
 * STATE PATTERN. Each status is a class that knows its own rules:
 *   next       where can an order go from here?
 *   enteredBy  which roles may ask for this status? (admin always may)
 *   guard()    what must be true before entering?
 *   onEnter()  what else happens on entering?
 */
abstract class OrderState {
  abstract next: Status[];
  abstract enteredBy: Role[];
  abstract column: string; // remembers when this status began
  guard(_order: Order, _by: string): void {}
  async onEnter(_db: Db, order: Order): Promise<Order> {
    return order;
  }
}

class Placed extends OrderState {
  next: Status[] = ["ACCEPTED", "CANCELLED"];
  enteredBy: Role[] = [];
  column = "created_at";
}

class Accepted extends OrderState {
  next: Status[] = ["READY", "CANCELLED"];
  enteredBy: Role[] = ["restaurant"];
  column = "accepted_at";
  override guard(order: Order) {
    if (order.payment_status !== "PAID")
      throw conflict(
        "PAYMENT_REQUIRED",
        "The order can be accepted only after payment",
      );
  }
  override async onEnter(db: Db, order: Order) {
    // our promise to the customer: first ETA + 10 minutes
    const promised = new Date(
      Date.now() + (etaSeconds(order, null)! + 600) * 1000,
    );
    return (
      await db.query(
        "UPDATE orders SET promised_at = $2 WHERE id = $1 RETURNING *",
        [order.id, promised],
      )
    ).rows[0];
  }
}

class Ready extends OrderState {
  next: Status[] = ["PICKED_UP", "CANCELLED"];
  enteredBy: Role[] = ["restaurant"];
  column = "ready_at";
}

class PickedUp extends OrderState {
  next: Status[] = ["DELIVERED"];
  enteredBy: Role[] = ["rider"];
  column = "picked_up_at";
  override guard(order: Order) {
    if (!order.rider_id)
      throw conflict("NO_RIDER", "No rider has accepted this order yet");
  }
}

/** Both endings free the rider's seat and close any open offer */
abstract class Final extends OrderState {
  next: Status[] = [];
  override async onEnter(db: Db, order: Order): Promise<Order> {
    await db.query(
      "UPDATE rider_slots SET order_id = NULL WHERE order_id = $1",
      [order.id],
    );
    await db.query(
      `UPDATE offers SET status = 'VOID', closed_at = clock_timestamp() WHERE order_id = $1 AND status = 'PENDING'`,
      [order.id],
    );
    return order;
  }
}

class Delivered extends Final {
  enteredBy: Role[] = ["rider"];
  column = "delivered_at";
}

class Cancelled extends Final {
  enteredBy: Role[] = ["customer", "restaurant"];
  column = "cancelled_at";
  override guard(order: Order, by: string) {
    if (order.status === "READY" && by !== "admin")
      throw conflict(
        "ILLEGAL_TRANSITION",
        "Food is ready: only an admin can cancel now",
      );
  }
  override async onEnter(db: Db, order: Order) {
    await super.onEnter(db, order);
    if (order.payment_status !== "PAID") return order;
    return (
      await db.query(
        `UPDATE orders SET payment_status = 'REFUND_DUE' WHERE id = $1 RETURNING *`,
        [order.id],
      )
    ).rows[0];
  }
}

const STATES: Record<Status, OrderState> = {
  PLACED: new Placed(),
  ACCEPTED: new Accepted(),
  READY: new Ready(),
  PICKED_UP: new PickedUp(),
  DELIVERED: new Delivered(),
  CANCELLED: new Cancelled(),
};

export function checkRole(to: Status, role: Role) {
  if (role !== "admin" && !STATES[to].enteredBy.includes(role))
    throw forbidden(`A ${role} cannot set ${to}`);
}

/** The ONLY code that changes orders.status. The order row must already be locked */
export async function transition(
  db: Db,
  order: Order,
  to: Status,
  by: string,
): Promise<Order> {
  if (!STATES[order.status].next.includes(to))
    throw conflict(
      "ILLEGAL_TRANSITION",
      `Cannot go from ${order.status} to ${to}`,
    );
  STATES[to].guard(order, by);
  const { rows } = await db.query(
    `UPDATE orders SET status = $2, ${STATES[to].column} = clock_timestamp() WHERE id = $1 RETURNING *`,
    [order.id, to],
  );
  const moved = await STATES[to].onEnter(db, rows[0]);
  await logEvent(db, order.id, `STATUS_${to}`, { from: order.status, by });
  return moved;
}
