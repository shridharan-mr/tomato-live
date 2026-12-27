import { createHash } from 'crypto';
import { tx, pool } from './db';
import { AppError, User, notFound, forbidden } from './http';
import { redis, publish } from './redis';
import { riderPosition } from './geo';
import { eta } from './eta';
import { enqueueDispatch } from './queue';

export type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
type Rule = { from: Status[]; who: User['role'][] };

export function transition(from: Status, to: Status, role: User['role']) {
  const rules: Record<Exclude<Status, 'PLACED'>, Rule> = {
    ACCEPTED: { from: ['PLACED'], who: ['restaurant', 'admin'] },
    READY: { from: ['ACCEPTED'], who: ['restaurant', 'admin'] },
    PICKED_UP: { from: ['READY'], who: ['rider', 'admin'] },
    DELIVERED: { from: ['PICKED_UP'], who: ['rider', 'admin'] },
    CANCELLED: {
      from: role === 'customer' ? ['PLACED'] : role === 'restaurant' ? ['PLACED', 'ACCEPTED'] : ['PLACED', 'ACCEPTED', 'READY'],
      who: ['customer', 'restaurant', 'admin'],
    },
  };
  const rule = rules[to as Exclude<Status, 'PLACED'>];
  if (!rule?.from.includes(from)) throw new AppError(409, 'ILLEGAL_TRANSITION', `cannot move ${from} to ${to}`);
  if (!rule.who.includes(role)) throw forbidden();
}

export const owns = (o: any, u: User) =>
  u.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id][['customer', 'restaurant', 'rider'].indexOf(u.role)] === u.id;

export async function view(o: any) {
  const rider = o.rider_id && !['DELIVERED', 'CANCELLED'].includes(o.status) ? await riderPosition(o.rider_id) : null;
  return {
    id: o.id, status: o.status, total: Number(o.total), items: o.items,
    customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
    paid: !!o.paid_at, refund_due: o.refund_due, drop: { lat: o.drop_lat, lng: o.drop_lng },
    rider_location: rider, eta_seconds: eta(o, rider), created_at: o.created_at,
  };
}

export async function getOrder(id: string, u: User) {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id=$1', [id]);
  if (!rows[0] || !owns(rows[0], u)) throw notFound();
  return rows[0];
}

export async function createOrder(u: User, key: string, raw: unknown, body: any) {
  const hash = createHash('sha256').update(JSON.stringify(raw)).digest('hex');
  return tx(async (c) => {
    const ins = await c.query(
      `INSERT INTO idempotency_keys(user_id,key,request_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key`,
      [u.id, key, hash]); // a concurrent duplicate blocks here until we commit
    if (!ins.rowCount) {
      const prev = (await c.query('SELECT * FROM idempotency_keys WHERE user_id=$1 AND key=$2', [u.id, key])).rows[0];
      if (prev.request_hash !== hash) throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'key used with a different body');
      return { order: (await c.query('SELECT * FROM orders WHERE id=$1', [prev.order_id])).rows[0], replayed: true };
    }
    const r = (await c.query(`SELECT * FROM users WHERE id=$1 AND role='restaurant'`, [body.restaurant_id])).rows[0];
    if (!r) throw new AppError(400, 'VALIDATION_ERROR', 'unknown restaurant_id');
    const total = body.items.length
      ? body.items.reduce((s: number, i: any) => s + i.price * i.qty, 0)
      : body.total ?? 100;
    const drop = body.drop ?? { lat: r.lat + 0.01, lng: r.lng + 0.01 };
    const order = (await c.query(
      `INSERT INTO orders(customer_id,restaurant_id,total,items,rest_lat,rest_lng,drop_lat,drop_lng)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [u.id, r.id, total.toFixed(2), JSON.stringify(body.items), r.lat, r.lng, drop.lat, drop.lng])).rows[0];
    await c.query('UPDATE idempotency_keys SET order_id=$3 WHERE user_id=$1 AND key=$2', [u.id, key, order.id]);
    return { order, replayed: false };
  });
}

export async function setStatus(id: string, to: Status, u: User) {
  const o = await tx(async (c) => {
    const cur = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!cur || !owns(cur, u)) throw notFound();
    transition(cur.status, to, u.role);
    if (to === 'ACCEPTED' && !cur.paid_at) throw new AppError(409, 'PAYMENT_REQUIRED', 'payment not received');
    if (to === 'PICKED_UP' && !cur.rider_id) throw new AppError(409, 'NO_RIDER', 'no rider assigned');
    const stamp = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at' }[to as string];
    if (to === 'CANCELLED') await c.query(`UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status IN ('PENDING','ACCEPTED')`, [id]);
    return (await c.query(
      `UPDATE orders SET status=$2 ${stamp ? `, ${stamp}=now()` : ''}
       ${to === 'CANCELLED' ? ', refund_due = paid_at IS NOT NULL' : ''} WHERE id=$1 RETURNING *`, [id, to])).rows[0];
  });
  if (o.rider_id && (to === 'DELIVERED' || to === 'CANCELLED')) await redis.srem(`rider:orders:${o.rider_id}`, o.id);
  const v = await view(o);
  await publish(o.id, 'status', { status: o.status, eta_seconds: v.eta_seconds });
  if (to === 'READY') await enqueueDispatch(o.id);
  return v;
}
