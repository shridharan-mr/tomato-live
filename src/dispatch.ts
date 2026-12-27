import { Worker } from 'bullmq';
import { PoolClient } from 'pg';
import { config } from './config';
import { pool, tx } from './db';
import { redis, publish } from './redis';
import { nearby, km, sweepOffline } from './geo';
import { enqueueDispatch, enqueueExpiry } from './queue';
import { AppError } from './http';
import { view } from './orders';

/** Assigned orders plus live pending offers. Call only while holding the rider row lock. */
async function load(c: PoolClient, riderId: string) {
  const { rows } = await c.query(
    `SELECT (SELECT count(*) FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP'))
          + (SELECT count(*) FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at > clock_timestamp()) AS n`,
    [riderId]);
  return Number(rows[0].n);
}

/** Batching: favour a rider already holding a not-yet-picked order with a close pickup and drop. */
async function rank(order: any, riders: { id: string; km: number }[]) {
  if (!riders.length) return riders;
  const { rows } = await pool.query(
    `SELECT rider_id, rest_lat, rest_lng, drop_lat, drop_lng FROM orders WHERE status='READY' AND rider_id = ANY($1)`,
    [riders.map((r) => r.id)]);
  const batch = new Set(rows.filter((o) =>
    km({ lat: o.rest_lat, lng: o.rest_lng }, { lat: order.rest_lat, lng: order.rest_lng }) < 0.5 &&
    km({ lat: o.drop_lat, lng: o.drop_lng }, { lat: order.drop_lat, lng: order.drop_lng }) < 2).map((o) => o.rider_id));
  return [...riders].sort((a, b) => (a.km - (batch.has(a.id) ? 1 : 0)) - (b.km - (batch.has(b.id) ? 1 : 0)));
}

export async function dispatch(orderId: string) {
  const order = (await pool.query(`SELECT * FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL`, [orderId])).rows[0];
  if (!order) return null;
  // surge: widen the search when many orders are waiting
  const backlog = Number((await pool.query(`SELECT count(*) FROM orders WHERE status='READY' AND rider_id IS NULL`)).rows[0].count);
  const radius = config.radiusKm * (backlog > 20 ? 2 : 1);
  const candidates = await rank(order, await nearby({ lat: order.rest_lat, lng: order.rest_lng }, radius));

  const offer = await tx(async (c) => {
    const o = (await c.query(`SELECT id FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL FOR UPDATE`, [orderId])).rows[0];
    if (!o) return null;
    await c.query(`UPDATE offers SET status='EXPIRED' WHERE order_id=$1 AND status='PENDING' AND expires_at <= clock_timestamp()`, [orderId]);
    if ((await c.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId])).rowCount) return null;
    const tried = new Map<string, number>(
      (await c.query('SELECT rider_id, count(*) n FROM offers WHERE order_id=$1 GROUP BY rider_id', [orderId]))
        .rows.map((r) => [r.rider_id, Number(r.n)]));
    // untried riders first; the sort is stable so distance order holds within each group
    const ordered = [...candidates].sort((a, b) => (tried.get(a.id) ?? 0) - (tried.get(b.id) ?? 0));
    for (const r of ordered) {
      const rider = (await c.query(`SELECT capacity FROM users WHERE id=$1 AND role='rider' FOR UPDATE SKIP LOCKED`, [r.id])).rows[0];
      if (!rider || (await load(c, r.id)) >= rider.capacity) continue;
      return (await c.query(
        `INSERT INTO offers(order_id,rider_id,expires_at)
         VALUES($1,$2,clock_timestamp() + $3 * interval '1 millisecond') RETURNING *`,
        [orderId, r.id, config.offerTtlMs])).rows[0];
    }
    return null;
  });
  if (offer) await enqueueExpiry(orderId, offer.id, config.offerTtlMs + 100);
  return offer;
}

export async function acceptOffer(riderId: string, offerId: string) {
  const res = await tx(async (c) => {
    const f = (await c.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId])).rows[0];
    if (!f) throw new AppError(404, 'NOT_FOUND', 'offer not found');
    // lock order: order row, then rider row (same as dispatch)
    const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [f.order_id])).rows[0];
    const rider = (await c.query('SELECT capacity FROM users WHERE id=$1 FOR UPDATE', [riderId])).rows[0];
    const offer = (await c.query('SELECT status, expires_at > clock_timestamp() AS live FROM offers WHERE id=$1', [offerId])).rows[0];
    if (offer.status === 'ACCEPTED' && o.rider_id === riderId) return { order: o, fresh: false };
    if (offer.status !== 'PENDING' || !offer.live) throw new AppError(409, 'OFFER_EXPIRED', 'offer no longer available');
    if (o.status !== 'READY' || o.rider_id) throw new AppError(409, 'ORDER_UNAVAILABLE', 'order no longer available');
    const held = await c.query(`SELECT 1 FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')`, [riderId]);
    if ((held.rowCount ?? 0) >= rider.capacity) throw new AppError(409, 'CAPACITY_EXCEEDED', 'rider at capacity');
    await c.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
    const order = (await c.query('UPDATE orders SET rider_id=$2, assigned_at=now() WHERE id=$1 RETURNING *', [o.id, riderId])).rows[0];
    return { order, fresh: true };
  });
  const v = await view(res.order);
  if (res.fresh) {
    await redis.sadd(`rider:orders:${riderId}`, res.order.id);
    await publish(res.order.id, 'status', { status: v.status, rider_id: riderId, eta_seconds: v.eta_seconds });
  }
  return v;
}

export function startWorker() {
  const connection = redis.duplicate();
  const worker = new Worker('dispatch', async (job) => { await dispatch(job.data.orderId); }, { connection, concurrency: 10 });
  worker.on('error', (e) => console.error('worker', e.message));
  // self-healing: re-queue waiting orders (no rider free, lost job, restart)
  const sweep = setInterval(async () => {
    try {
      const { rows } = await pool.query(
        `SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL AND NOT EXISTS
           (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING' AND f.expires_at > clock_timestamp())
         ORDER BY ready_at LIMIT 500`);
      for (const r of rows) await enqueueDispatch(r.id);
      await sweepOffline();
    } catch (e) { console.error('sweep', e); }
  }, 2000);
  return async () => { clearInterval(sweep); await worker.close(); connection.disconnect(); };
}
