CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           float8,
  lng           float8
);

CREATE TABLE IF NOT EXISTS rider_slots (
  rider_id uuid NOT NULL REFERENCES users(id),
  slot_no  int  NOT NULL,
  order_id uuid UNIQUE,
  PRIMARY KEY (rider_id, slot_no)
);


CREATE TABLE IF NOT EXISTS menu_items (
  restaurant_id uuid NOT NULL REFERENCES users(id),
  name          text NOT NULL,
  price         numeric(10,2) NOT NULL CHECK (price > 0),
  PRIMARY KEY (restaurant_id, name)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES users(id),
  rider_id        uuid REFERENCES users(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','REFUND_DUE')),
  items           jsonb NOT NULL,
  total           numeric(12,2) NOT NULL CHECK (total > 0),
  pickup_lat float8 NOT NULL, pickup_lng float8 NOT NULL,
  drop_lat   float8 NOT NULL, drop_lng   float8 NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  dispatch_round  int NOT NULL DEFAULT 1,
  promised_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  UNIQUE (customer_id, idempotency_key),  -- the same request twice = one order
  CHECK (status NOT IN ('ACCEPTED','READY','PICKED_UP','DELIVERED') OR payment_status = 'PAID'),
  CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id),
  rider_id   uuid NOT NULL REFERENCES users(id),
  round      int  NOT NULL,
  status     text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','DECLINED','EXPIRED','VOID')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  closed_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_offer ON offers (order_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_by_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_by_order ON offers (order_id);

CREATE TABLE IF NOT EXISTS order_events (  -- the history of each order
  id       bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  type     text NOT NULL,
  data     jsonb NOT NULL DEFAULT '{}',
  at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS events_by_order ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS payment_events (
  id       text PRIMARY KEY,  -- the same webhook twice = applied once
  order_id uuid NOT NULL REFERENCES orders(id)
);
