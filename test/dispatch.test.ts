import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'crypto';

process.env.ENABLE_EVAL_HOOKS = 'true';
process.env.OFFER_TTL_MS = '600';

let base = '', server: any, pool: any, redis: any, closeRedis: any, queue: any, dispatch: any, config: any;
const near = { lat: 13.05, lng: 80.25 };

before(async () => {
  ({ pool } = await import('../src/db'));
  ({ redis, closeRedis } = await import('../src/redis'));
  ({ queue } = await import('../src/queue'));
  ({ dispatch } = await import('../src/dispatch'));
  ({ config } = await import('../src/config'));
  await (await import('../src/db')).migrate();
  server = (await import('../src/app')).createApp().listen(0);
  base = `http://localhost:${server.address().port}`;
});
after(async () => { server.closeAllConnections(); server.close(); await queue.close(); closeRedis(); await pool.end(); });

const api = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
};
const reset = async () => { await pool.query('TRUNCATE offers, orders, idempotency_keys, webhook_events, users CASCADE'); await redis.flushdb(); };
const actors = async (riders: number, capacity = 2) =>
  (await api('POST', '/api/eval/actors', undefined, { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity })).body;
const signed = (body: string, t = Math.floor(Date.now() / 1000), secret = config.webhookSecret) =>
  ({ 'x-signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}` });
const create = (a: any, key: string = randomUUID()) =>
  api('POST', '/api/orders', a.customers[0].token, { restaurant_id: a.restaurants[0].id }, { 'idempotency-key': key });
async function readyOrder(a: any) {
  const o = (await create(a)).body;
  const hook = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  await api('POST', '/api/payments/webhook', undefined, hook, signed(hook));
  for (const status of ['ACCEPTED', 'READY'])
    assert.equal((await api('POST', `/api/orders/${o.id}/status`, a.restaurants[0].token, { status })).status, 200);
  return o.id as string;
}
const ping = (r: any) => api('POST', `/api/riders/${r.id}/location`, r.token, near);
const offers = async (r: any) => (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers;
const accept = (r: any, id: string) => api('POST', `/api/riders/${r.id}/offers/${id}/accept`, r.token);

test('parallel same key creates one order', async () => {
  await reset();
  const a = await actors(0);
  const res = await Promise.all(Array.from({ length: 10 }, () => create(a, 'same')));
  assert.equal(new Set(res.map((r) => r.body.id)).size, 1);
});

test('illegal transition and unpaid accept rejected', async () => {
  await reset();
  const a = await actors(0);
  const o = (await create(a)).body;
  const set = (status: string) => api('POST', `/api/orders/${o.id}/status`, a.restaurants[0].token, { status });
  assert.equal((await set('READY')).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await set('ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
});

test('webhook rejects forged and stale, ignores replay', async () => {
  await reset();
  const a = await actors(0);
  const o = (await create(a)).body;
  const hook = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const send = (h: Record<string, string>) => api('POST', '/api/payments/webhook', undefined, hook, h);
  assert.equal((await send(signed(hook, undefined, 'wrong'))).status, 401);
  assert.equal((await send(signed(hook, Math.floor(Date.now() / 1000) - 3600))).status, 401);
  assert.equal((await send(signed(hook))).body.duplicate, false);
  assert.equal((await send(signed(hook))).body.duplicate, true);
});

test('parallel dispatch of one order yields one offer', async () => {
  await reset();
  const a = await actors(5);
  await Promise.all(a.riders.map(ping));
  const id = await readyOrder(a);
  await Promise.all(Array.from({ length: 20 }, () => dispatch(id)));
  const { rows } = await pool.query(`SELECT * FROM offers WHERE status='PENDING'`);
  assert.equal(rows.length, 1);
});

test('capacity holds under parallel dispatch and accept', async () => {
  await reset();
  const a = await actors(3, 2);
  await Promise.all(a.riders.map(ping));
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push(await readyOrder(a));
  await Promise.all(ids.flatMap((id) => [dispatch(id), dispatch(id)]));
  await Promise.all(a.riders.map(async (r: any) => Promise.all((await offers(r)).flatMap((o: any) => [accept(r, o.offer_id), accept(r, o.offer_id)]))));
  const { rows } = await pool.query('SELECT rider_id, count(*)::int n FROM orders WHERE rider_id IS NOT NULL GROUP BY rider_id');
  assert.ok(rows.every((r: any) => r.n <= 2));
  assert.equal(rows.reduce((s: number, r: any) => s + r.n, 0), 6);
});

test('late accept is rejected and order moves to next rider', async () => {
  await reset();
  const a = await actors(2);
  await Promise.all(a.riders.map(ping));
  const id = await readyOrder(a);
  const first = await dispatch(id);
  await new Promise((r) => setTimeout(r, 700));
  const r1 = a.riders.find((r: any) => r.id === first.rider_id);
  assert.equal((await accept(r1, first.id)).body.error.code, 'OFFER_EXPIRED');
  const second = await dispatch(id);
  assert.notEqual(second.rider_id, first.rider_id);
});

test('silent rider gets no offer', async () => {
  await reset();
  const a = await actors(1);
  await ping(a.riders[0]);
  await redis.zadd('riders:seen', Date.now() - 61_000, a.riders[0].id);
  assert.equal(await dispatch(await readyOrder(a)), null);
});
