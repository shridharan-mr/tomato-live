import { Pool, PoolClient } from 'pg';
import bcrypt from 'bcryptjs';
import { config } from './config';

export const pool = new Pool({ connectionString: config.databaseUrl, max: 20 });

export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email text UNIQUE, password_hash text,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  lat double precision, lng double precision
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users, restaurant_id uuid NOT NULL REFERENCES users,
  rider_id uuid REFERENCES users,
  status text NOT NULL DEFAULT 'PLACED' CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  total numeric(12,2) NOT NULL, items jsonb NOT NULL,
  rest_lat double precision NOT NULL, rest_lng double precision NOT NULL,
  drop_lat double precision NOT NULL, drop_lng double precision NOT NULL,
  paid_at timestamptz, accepted_at timestamptz, ready_at timestamptz, assigned_at timestamptz,
  picked_up_at timestamptz, delivered_at timestamptz, refund_due boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders(rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_waiting ON orders(ready_at) WHERE status='READY' AND rider_id IS NULL;
CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders, rider_id uuid NOT NULL REFERENCES users,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers(order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers(rider_id) WHERE status='PENDING';
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id uuid NOT NULL, key text NOT NULL, request_hash text NOT NULL, order_id uuid,
  PRIMARY KEY (user_id, key)
);
CREATE TABLE IF NOT EXISTS webhook_events (id text PRIMARY KEY, received_at timestamptz NOT NULL DEFAULT now());
`;

export async function migrate() {
  await pool.query(schema);
  if (config.adminEmail && config.adminPassword) {
    await pool.query(
      `INSERT INTO users(role,email,password_hash) VALUES('admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
      [config.adminEmail, await bcrypt.hash(config.adminPassword, 10)],
    );
  }
}
