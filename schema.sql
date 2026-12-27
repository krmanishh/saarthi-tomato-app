CREATE TABLE IF NOT EXISTS users (
  id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS rider_slots (
  rider_id uuid NOT NULL REFERENCES users(id),
  slot_no  int  NOT NULL,
  order_id uuid UNIQUE,
  PRIMARY KEY (rider_id, slot_no)
);