// Shared by the tests: they talk to the running server, the way a reviewer would
import { createHmac, randomUUID } from "node:crypto";

export const BASE = process.env.BASE_URL ?? "http://localhost:3000";
export const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function api(method, path, token, body, headers = {}) {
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
export function check(name, ok, info = "") {
  console.log(ok ? "✅" : "❌", name, ok ? "" : info);
  if (!ok) process.exitCode = 1;
}
/** Each check gets its own far-away town, so riders never mix */
export async function town(riders, restaurants = 1, customers = 1) {
  const near = {
    lat: Math.random() * 120 - 60,
    lng: Math.random() * 300 - 150,
  };
  return {
    ...(
      await api("POST", "/api/eval/actors", null, {
        riders,
        restaurants,
        customers,
        near,
        rider_capacity: 2,
      })
    ).body,
    near,
  };
}
export const move = (who, id, status) =>
  api("POST", `/api/orders/${id}/status`, who.token, { status });
export const read = async (who, id) =>
  (await api("GET", `/api/orders/${id}`, who.token)).body;
export const offers = async (r) =>
  (await api("GET", `/api/riders/${r.id}/offers`, r.token)).body.offers;
export const accept = (r, offerId) =>
  api("POST", `/api/riders/${r.id}/offers/${offerId}/accept`, r.token);
export const ping = (r, lat, lng) =>
  api("POST", `/api/riders/${r.id}/location`, r.token, { lat, lng });

/** Place, pay and cook an order */
export async function ready(customer, shop) {
  const { body: o } = await api(
    "POST",
    "/api/orders",
    customer.token,
    { restaurant_id: shop.id, items: [{ name: "Masala Dosa", qty: 1 }] },
    { "idempotency-key": randomUUID() },
  );
  const raw = JSON.stringify({
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: o.id, amount: o.total },
  });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
  await api("POST", "/api/payments/webhook", null, raw, {
    "x-signature": `t=${t},v1=${v1}`,
  });
  await move(shop, o.id, "READY");
  return o.id;
}
export async function until(fn, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error("Timed out waiting");
}
