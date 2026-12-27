// Run with: node check-dispatch.mjs   (the server must be running). Takes about 35 seconds,
// because one check waits for a real 30-second offer to run out.
import { createHmac, randomUUID } from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
function check(name, ok, info = "") {
  console.log(ok ? "✅" : "❌", name, ok ? "" : info);
  if (!ok) process.exitCode = 1;
}
/** Each check gets its own far-away town, so riders never mix */
async function town(riders, restaurants = 1, customers = 1) {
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
const move = (who, id, status) =>
  api("POST", `/api/orders/${id}/status`, who.token, { status });
const read = async (who, id) =>
  (await api("GET", `/api/orders/${id}`, who.token)).body;
const offers = async (r) =>
  (await api("GET", `/api/riders/${r.id}/offers`, r.token)).body.offers;
const accept = (r, offerId) =>
  api("POST", `/api/riders/${r.id}/offers/${offerId}/accept`, r.token);
const ping = (r, lat, lng) =>
  api("POST", `/api/riders/${r.id}/location`, r.token, { lat, lng });

/** Place, pay and cook an order */
async function ready(customer, shop) {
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
async function until(fn, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error("Timed out waiting");
}

async function race() {
  const t = await town(30, 4, 40),
    owner = new Map();
  let twice = 0;
  const ids = await Promise.all(
    t.customers.map((c, i) => ready(c, t.restaurants[i % 4])),
  );
  await until(async () => {
    await Promise.all(
      t.riders.map(async (r) => {
        for (const o of await offers(r)) {
          for (const res of await Promise.all([
            accept(r, o.offer_id),
            accept(r, o.offer_id),
          ])) {
            if (res.status !== 200) continue;
            if (owner.has(o.order_id) && owner.get(o.order_id) !== r.id)
              twice++;
            owner.set(o.order_id, r.id);
          }
        }
      }),
    );
    return owner.size === ids.length;
  }, 20_000);
  const load = t.riders.map(
    (r) => [...owner.values()].filter((x) => x === r.id).length,
  );
  check(
    "RACE: 40 orders, 30 riders, no order went to two riders",
    twice === 0,
    twice,
  );
  check("RACE: no rider has more than 2 orders", Math.max(...load) <= 2, load);
}

async function capacity() {
  const t = await town(1, 1, 5),
    rider = t.riders[0];
  await Promise.all(t.customers.map((c) => ready(c, t.restaurants[0])));
  const two = await until(async () => {
    const o = await offers(rider);
    return o.length === 2 && o;
  });
  await Promise.all(two.map((o) => accept(rider, o.offer_id)));
  await sleep(2500);
  check(
    "5 orders, 1 rider with 2 seats: no third offer",
    (await offers(rider)).length === 0,
  );
  await move(rider, two[0].order_id, "PICKED_UP");
  await move(rider, two[0].order_id, "DELIVERED");
  check(
    "a delivery frees the seat, the next offer comes",
    !!(await until(async () => (await offers(rider))[0])),
  );
}

async function timeout() {
  const t = await town(2),
    [far, near] = t.riders;
  await ping(far, t.near.lat + 0.02, t.near.lng);
  await ping(near, t.near.lat + 0.01, t.near.lng);
  const id = await ready(t.customers[0], t.restaurants[0]);
  const first = await until(async () => (await offers(near))[0]);
  check(
    "the nearest rider is asked first, and only that rider",
    (await offers(far)).length === 0,
  );
  const second = await until(async () => (await offers(far))[0], 40_000);
  check("after 30 seconds the next rider is asked", true);
  check(
    "a late accept is refused",
    (await accept(near, first.offer_id)).status === 409,
  );
  check(
    "another rider's offer is refused",
    (await accept(near, second.offer_id)).status === 403,
  );
  await accept(far, second.offer_id);
  check(
    "the second rider gets the order",
    (await read(t.customers[0], id)).rider_id === far.id,
  );
}

async function declined() {
  const t = await town(2),
    [a, b] = t.riders;
  await ready(t.customers[0], t.restaurants[0]);
  const [rider, offer] = await until(async () => {
    for (const r of [a, b]) {
      const o = (await offers(r))[0];
      if (o) return [r, o];
    }
  });
  await api(
    "POST",
    `/api/riders/${rider.id}/offers/${offer.offer_id}/decline`,
    rider.token,
  );
  const other = rider === a ? b : a;
  check(
    "after a decline the next rider is asked at once",
    !!(await until(async () => (await offers(other))[0], 1500)),
  );
}

async function batching() {
  const t = await town(2),
    [a, b] = t.riders,
    shop = t.restaurants[0];
  await ping(a, t.near.lat + 0.01, t.near.lng);
  await ping(b, t.near.lat + 0.03, t.near.lng);
  await ready(t.customers[0], shop);
  await accept(a, (await until(async () => (await offers(a))[0])).offer_id);
  await ping(b, t.near.lat + 0.008, t.near.lng); // now b is a little nearer
  await ready(t.customers[0], shop);
  check(
    "BONUS batching: same kitchen, same way, same rider",
    !!(await until(async () => (await offers(a))[0])),
  );
}

const results = await Promise.allSettled([
  race(),
  capacity(),
  timeout(),
  declined(),
  batching(),
]);
for (const r of results)
  if (r.status === "rejected") check(r.reason.message, false, r.reason.stack);
