import { randomUUID } from "node:crypto";
import { api, check } from "./helpers.mjs";

const email = `${randomUUID()}@example.com`,
  password = randomUUID();
const register = (extra) =>
  api("POST", "/api/auth/register", null, {
    role: "customer",
    name: "Asha",
    email,
    password,
    ...extra,
  });
const login = (e, p) =>
  api("POST", "/api/auth/login", null, { email: e, password: p });

const made = await register();
check(
  "register gives a token",
  made.status === 201 && !!made.body.token,
  JSON.stringify(made.body),
);
check(
  "the same email is refused",
  (await register({ email: email.toUpperCase() })).status === 409,
);
check(
  "nobody can register as admin",
  (await register({ role: "admin", email: `a${email}` })).status === 400,
);
check(
  "a short password is refused",
  (await register({ password: "short", email: `b${email}` })).status === 400,
);
check("login works", (await login(email, password)).body.id === made.body.id);
check(
  "a wrong password is refused",
  (await login(email, "wrong-password")).status === 401,
);
check(
  "the token says who I am",
  (await api("GET", "/api/auth/me", made.body.token)).body.role === "customer",
);

for (const role of ["customer", "restaurant", "rider"]) {
  check(
    `the demo ${role} from the README can log in`,
    (await login(`${role}@demo.example.com`, "demo-saarthi-2026")).body.role ===
      role,
  );
}

const lost = await api("GET", "/api/nowhere");
check(
  "unknown routes use the same error format",
  lost.status === 404 && lost.body.error?.code === "NOT_FOUND",
);
const docs = (await api("GET", "/docs/json")).body.paths;
check(
  "/docs lists the required routes",
  [
    "/api/orders",
    "/api/orders/{id}/status",
    "/api/payments/webhook",
    "/api/riders/{id}/offers/{offerId}/accept",
  ].every((p) => docs[p]),
);
check(
  "ops is for admins only",
  (await api("GET", "/api/ops/metrics", made.body.token)).status === 403,
);

const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
if (!ADMIN_EMAIL)
  console.log(
    "➖ admin checks skipped: set ADMIN_EMAIL and ADMIN_PASSWORD in .env",
  );
else {
  const admin = (await login(ADMIN_EMAIL, ADMIN_PASSWORD)).body.token;
  const metrics = (await api("GET", "/api/ops/metrics", admin)).body;
  check(
    "ops metrics: the two hard rules hold",
    metrics.orders_with_two_riders === 0 && metrics.riders_over_capacity === 0,
    JSON.stringify(metrics),
  );
  check(
    "ops can see delay reasons",
    !!(await api("GET", "/api/ops/delays", admin)).body.by_reason,
  );
}
