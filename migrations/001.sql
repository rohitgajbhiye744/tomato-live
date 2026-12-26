BEGIN;
CREATE TABLE IF NOT EXISTS actors (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role text NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
 lat float8 NOT NULL,lng float8 NOT NULL,capacity int NOT NULL CHECK(capacity BETWEEN 1 AND 10), busy int DEFAULT 0 NOT NULL CHECK(busy BETWEEN 0 AND capacity)
);
CREATE TABLE IF NOT EXISTS orders (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES actors, restaurant_id uuid NOT NULL REFERENCES actors,
 total int NOT NULL CHECK(total>0),dropoff jsonb NOT NULL, idem text NOT NULL, UNIQUE(customer_id,idem),
 status text NOT NULL DEFAULT 'PLACED' CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
 paid boolean NOT NULL DEFAULT false,rider_id uuid REFERENCES actors, due timestamptz DEFAULT now(),
 created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dispatch_due ON orders(due) WHERE status='READY' AND rider_id IS NULL;
CREATE TABLE IF NOT EXISTS payments(id text PRIMARY KEY,order_id uuid NOT NULL REFERENCES orders,amount int NOT NULL);
CREATE TABLE IF NOT EXISTS offers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,rider_id uuid NOT NULL REFERENCES actors,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','expired','closed')),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '30 seconds'
);
CREATE UNIQUE INDEX IF NOT EXISTS one_live ON offers(order_id) WHERE state IN ('pending','accepted');
CREATE INDEX IF NOT EXISTS rider_load ON offers(rider_id,state);
CREATE INDEX IF NOT EXISTS history ON offers(order_id,expires_at);
COMMIT;
