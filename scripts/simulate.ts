import { createHmac, randomUUID } from 'crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS ?? 100), ORDERS = Number(process.env.ORDERS ?? 200);
const SPREAD_MS = Number(process.env.SPREAD_MS ?? 60_000);
const near = { lat: 13.05, lng: 80.25 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  if (r.status >= 500) failures++;
  return { status: r.status, body: (await r.json()) as any };
}

(async () => {
  const a = (await api('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 20, customers: 50, near, rider_capacity: 2 })).body;
  const created = new Set<string>(), owner = new Map<string, string>();
  let delivered = 0, doubles = 0, maxHeld = 0, stop = false;
  const started = Date.now();

  const riders = a.riders.map(async (r: any) => {
    const mine = new Set<string>();
    const pos = { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 };
    let lastPing = 0;
    while (!stop) {
      if (Date.now() - lastPing >= 5000) {
        pos.lat += (Math.random() - 0.5) * 0.001; pos.lng += (Math.random() - 0.5) * 0.001;
        await api('POST', `/api/riders/${r.id}/location`, r.token, pos); lastPing = Date.now();
      }
      for (const o of (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers) {
        if ((await api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token)).status !== 200) continue;
        if (owner.has(o.order_id) && owner.get(o.order_id) !== r.id) doubles++;
        owner.set(o.order_id, r.id); mine.add(o.order_id); maxHeld = Math.max(maxHeld, mine.size);
        setTimeout(async () => {
          await api('POST', `/api/orders/${o.order_id}/status`, r.token, { status: 'PICKED_UP' });
          mine.delete(o.order_id);
          if ((await api('POST', `/api/orders/${o.order_id}/status`, r.token, { status: 'DELIVERED' })).status === 200 && created.has(o.order_id)) delivered++;
        }, 3000 + Math.random() * 3000);
      }
      await sleep(1000);
    }
  });

  await sleep(1000);
  await Promise.all(Array.from({ length: ORDERS }, async (_, i) => {
    await sleep((i / ORDERS) * SPREAD_MS);
    const c = a.customers[i % a.customers.length], rest = a.restaurants[i % a.restaurants.length];
    const o = (await api('POST', '/api/orders', c.token, { restaurant_id: rest.id }, { 'idempotency-key': randomUUID() })).body;
    created.add(o.id);
    const hook = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    const t = Math.floor(Date.now() / 1000);
    await api('POST', '/api/payments/webhook', undefined, hook, { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${hook}`).digest('hex')}` });
    for (const status of ['ACCEPTED', 'READY']) await api('POST', `/api/orders/${o.id}/status`, rest.token, { status });
  }));

  const deadline = Date.now() + 120_000;
  while (delivered < ORDERS && Date.now() < deadline) await sleep(500);
  stop = true; await Promise.all(riders);
  console.log({ orders: ORDERS, delivered, doubleAssignments: doubles, maxHeldByOneRider: maxHeld, serverErrors: failures, seconds: (Date.now() - started) / 1000 });
  process.exit(delivered === ORDERS && !doubles && maxHeld <= 2 && !failures ? 0 : 1);
})();
