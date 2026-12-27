/**
 * A small city: 200 orders, 100 moving riders, over the public API only.
 * The reviewer's load: ORDERS=300 SPREAD_SEC=110 npm run simulate
 * Start the server with EVAL_HOOKS=true, then: npm run simulate
 * Riders move faster than real life (SPEEDUP) so a run takes about a minute or two instead of an hour.
 */
import { createHmac, randomUUID } from "node:crypto";

const env = (k: string, d: number) => Number(process.env[k] ?? d);
const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const SECRET = process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const ORDERS = env("ORDERS", 200),
  RIDERS = env("RIDERS", 100),
  CAPACITY = env("CAPACITY", 2);
const TICK_MS = env("TICK_MS", 1000),
  SPEEDUP = env("SPEEDUP", 20),
  MAX_MINUTES = env("MAX_MINUTES", 10);
const SPREAD_SEC = env("SPREAD_SEC", 10); // orders arrive over this many seconds
const near = { lat: env("LAT", 12.9716), lng: env("LNG", 77.5946) };

type User = { id: string; token: string };
type Point = { lat: number; lng: number };
type Job = { id: string; pickup: Point; drop: Point; picked: boolean };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined && { "content-type": "application/json" }),
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body:
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const must = async (p: ReturnType<typeof api>) => {
  const r = await p;
  if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

const metres = (a: Point, b: Point) =>
  Math.hypot(
    (b.lat - a.lat) * 111_320,
    (b.lng - a.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180),
  );
function towards(a: Point, b: Point, step: number): Point {
  const d = metres(a, b),
    k = d <= step ? 1 : step / d;
  return { lat: a.lat + (b.lat - a.lat) * k, lng: a.lng + (b.lng - a.lng) * k };
}

const owner = new Map<string, string>(); // order -> rider, as the riders themselves saw it
const seen = {
  delivered: 0,
  declined: 0,
  ignored: 0,
  lateAccept: 0,
  violations: [] as string[],
};
let running = true;

async function rider(me: User) {
  let at: Point = {
    lat: near.lat + (Math.random() - 0.5) * 0.02,
    lng: near.lng + (Math.random() - 0.5) * 0.02,
  };
  const jobs: Job[] = [],
    ignored = new Set<string>();
  while (running) {
    const started = Date.now();
    try {
      await must(api("POST", `/api/riders/${me.id}/location`, me.token, at));
      for (const o of (
        await must(api("GET", `/api/riders/${me.id}/offers`, me.token))
      ).offers) {
        if (ignored.has(o.offer_id)) continue;
        const mood = Math.random();
        if (mood < 0.02) {
          ignored.add(o.offer_id);
          seen.ignored++;
          continue;
        } // phone in pocket: the offer times out
        if (mood < 0.1) {
          await api(
            "POST",
            `/api/riders/${me.id}/offers/${o.offer_id}/decline`,
            me.token,
          );
          seen.declined++;
          continue;
        }
        const res = await api(
          "POST",
          `/api/riders/${me.id}/offers/${o.offer_id}/accept`,
          me.token,
        );
        if (res.status !== 200) {
          seen.lateAccept++;
          continue;
        }
        if (owner.has(o.order_id))
          seen.violations.push(`order ${o.order_id} went to two riders`);
        owner.set(o.order_id, me.id);
        jobs.push({
          id: o.order_id,
          pickup: res.body.order.pickup,
          drop: res.body.order.drop,
          picked: false,
        });
        if (jobs.length > CAPACITY)
          seen.violations.push(`rider ${me.id} carries ${jobs.length}`);
      }
      const job = jobs.find((j) => !j.picked) ?? jobs[0]; // collect everything first, then deliver
      if (job) {
        const goal = job.picked ? job.drop : job.pickup;
        at = towards(at, goal, (22 / 3.6) * SPEEDUP * (TICK_MS / 1000));
        if (metres(at, goal) < 5) {
          await must(
            api("POST", `/api/orders/${job.id}/status`, me.token, {
              status: job.picked ? "DELIVERED" : "PICKED_UP",
            }),
          );
          if (job.picked) {
            jobs.splice(jobs.indexOf(job), 1);
            seen.delivered++;
          } else job.picked = true;
        }
      }
    } catch (err) {
      console.error("rider:", (err as Error).message);
    }
    await sleep(Math.max(0, TICK_MS - (Date.now() - started)));
  }
}

async function order(customer: User, restaurant: User) {
  const o = await must(
    api(
      "POST",
      "/api/orders",
      customer.token,
      {
        restaurant_id: restaurant.id,
        items: [
          { name: "Veg Biryani", qty: 1 + Math.floor(Math.random() * 3) },
        ],
      },
      { "idempotency-key": randomUUID() },
    ),
  );
  const raw = JSON.stringify({
    id: `evt_${randomUUID()}`,
    type: "payment.succeeded",
    data: { order_id: o.id, amount: o.total },
  });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
  await must(
    api("POST", "/api/payments/webhook", undefined, raw, {
      "x-signature": `t=${t},v1=${v1}`,
    }),
  );
  await sleep(Math.random() * 5000); // cooking
  await must(
    api("POST", `/api/orders/${o.id}/status`, restaurant.token, {
      status: "READY",
    }),
  );
  return o.id as string;
}

const city = await must(
  api("POST", "/api/eval/actors", undefined, {
    riders: RIDERS,
    restaurants: 20,
    customers: ORDERS,
    near,
    rider_capacity: CAPACITY,
  }),
);
console.log(
  `${ORDERS} orders, ${RIDERS} riders, capacity ${CAPACITY}, against ${BASE}`,
);
const fleet = city.riders.map(rider);
const start = Date.now();
const orders = Promise.all(
  city.customers.map(async (c: User, i: number) => {
    await sleep(Math.random() * SPREAD_SEC * 1000);
    return order(c, city.restaurants[i % 20]);
  }),
);
orders.catch((err) => {
  console.error(err);
  process.exit(1);
});

while (seen.delivered < ORDERS && Date.now() - start < MAX_MINUTES * 60_000) {
  await sleep(5000);
  console.log(
    `${Math.round((Date.now() - start) / 1000)}s  assigned ${owner.size}  delivered ${seen.delivered}  declined ${seen.declined}  ignored ${seen.ignored}`,
  );
}
running = false;
await Promise.all(fleet);

console.log(
  "\nDelivered",
  seen.delivered,
  "of",
  ORDERS,
  "| rule violations seen by riders:",
  seen.violations.length,
);
seen.violations.forEach((v) => console.log(" !", v));
if (process.env.ADMIN_EMAIL) {
  const { token } = await must(
    api("POST", "/api/auth/login", undefined, {
      email: process.env.ADMIN_EMAIL,
      password: process.env.ADMIN_PASSWORD,
    }),
  );
  console.log(
    JSON.stringify(await must(api("GET", "/api/ops/metrics", token)), null, 2),
  );
}
process.exit(seen.delivered === ORDERS && !seen.violations.length ? 0 : 1);
