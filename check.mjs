// Run with: node check.mjs   (the server must be running)
import { createHmac, randomUUID } from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";

async function api(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof body === "string" ? body : body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
function pay(
  orderId,
  amount,
  { id = randomUUID(), secret = SECRET, age = 0 } = {},
) {
  const raw = JSON.stringify({
    id,
    type: "payment.succeeded",
    data: { order_id: orderId, amount },
  });
  const t = Math.floor(Date.now() / 1000) - age;
  const v1 = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return api("POST", "/api/payments/webhook", null, raw, {
    "x-signature": `t=${t},v1=${v1}`,
  });
}
function check(name, got, want) {
  console.log(
    got === want ? "✅" : "❌",
    name,
    got === want ? "" : `(got ${got}, want ${want})`,
  );
  if (got !== want) process.exitCode = 1;
}
const times = (n, fn) => Promise.all(Array.from({ length: n }, fn));

const actors = (
  await api("POST", "/api/eval/actors", null, {
    riders: 0,
    restaurants: 1,
    customers: 2,
    near: { lat: 12.97, lng: 77.59 },
  })
).body;
const [customer, stranger] = actors.customers,
  shop = actors.restaurants[0];
const place = (key, qty = 2) =>
  api(
    "POST",
    "/api/orders",
    customer.token,
    { restaurant_id: shop.id, items: [{ name: "Masala Dosa", qty }] },
    { "idempotency-key": key },
  );
const move = (who, id, status) =>
  api("POST", `/api/orders/${id}/status`, who.token, { status });
const read = async (id) =>
  (await api("GET", `/api/orders/${id}`, customer.token)).body;

const same = await times(10, () => place("key-1"));
const order = same[0].body;
check(
  "10 identical requests make 1 order",
  new Set(same.map((r) => r.body.id)).size,
  1,
);
check("total comes from the menu", order.total, 181);
check(
  "same key, different order is refused",
  (await place("key-1", 3)).status,
  409,
);
check(
  "a stranger cannot read it",
  (await api("GET", `/api/orders/${order.id}`, stranger.token)).status,
  403,
);
check(
  "cannot accept before payment",
  (await move(shop, order.id, "ACCEPTED")).status,
  409,
);
check(
  "cannot skip to READY",
  (await move(shop, order.id, "READY")).status,
  409,
);
check(
  "customer cannot set DELIVERED",
  (await move(customer, order.id, "DELIVERED")).status,
  403,
);

check(
  "forged webhook is refused",
  (await pay(order.id, 181, { secret: "wrong" })).status,
  401,
);
check(
  "old webhook is refused",
  (await pay(order.id, 181, { age: 3600 })).status,
  401,
);
check("wrong amount is refused", (await pay(order.id, 1)).status, 422);
check("still PLACED", (await read(order.id)).status, "PLACED");
const event = randomUUID();
const paid = await times(8, () => pay(order.id, 181, { id: event }));
check(
  "8 copies of one payment apply once",
  paid.filter((r) => r.body.outcome === "applied").length,
  1,
);
check("paid order is ACCEPTED", (await read(order.id)).status, "ACCEPTED");

check(
  "restaurant sets READY",
  (await move(shop, order.id, "READY")).body.status,
  "READY",
);
check(
  "customer cannot cancel cooked food",
  (await move(customer, order.id, "CANCELLED")).status,
  409,
);
const late = (await place("key-2")).body;
await move(customer, late.id, "CANCELLED");
check(
  "payment after cancel becomes a refund",
  (await pay(late.id, 181)).body.outcome,
  "refund_due",
);
