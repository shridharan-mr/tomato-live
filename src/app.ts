import express from 'express';
import bcrypt from 'bcryptjs';
import swagger from 'swagger-ui-express';
import { z } from 'zod';
import { config } from './config';
import { pool } from './db';
import { redis, publish, subscribe } from './redis';
import { AppError, auth, parse, uuid, sign, errorHandler, forbidden, notFound, rateLimit, User } from './http';
import { createOrder, getOrder, setStatus, view } from './orders';
import { acceptOffer } from './dispatch';
import { savePing } from './geo';
import { eta } from './eta';
import { handleWebhook } from './payments';
import { ask, delayReason } from './support';
import spec from './openapi';

const point = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });
const orderBody = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({ name: z.string().max(100), qty: z.number().int().min(1).max(100), price: z.number().min(0).max(100000) })).max(50).default([]),
  total: z.number().positive().max(1_000_000).optional(),
  drop: point.optional(),
});
const creds = z.object({ email: z.string().email(), password: z.string().min(8).max(72) });

/** A rider may only act as themselves. */
const self = (req: express.Request, res: express.Response) => {
  const u = res.locals.user as User;
  if (u.role !== 'admin' && u.id !== req.params.id) throw forbidden();
  return uuid(req.params.id);
};

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.post('/api/payments/webhook', express.raw({ type: () => true, limit: '64kb' }), async (req, res) => {
    res.json(await handleWebhook(req.get('x-signature'), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)));
  });
  app.use(express.json({ limit: '64kb' }));
  app.use('/docs', swagger.serve, swagger.setup(spec));
  app.get('/health', async (_req, res) => { await pool.query('SELECT 1'); await redis.ping(); res.json({ ok: true }); });

  app.post('/api/auth/register', rateLimit('auth', 30), async (req, res) => {
    const b = parse(creds.extend({ role: z.enum(['customer', 'restaurant', 'rider']), location: point.optional() }), req.body);
    if (b.role === 'restaurant' && !b.location) throw new AppError(400, 'VALIDATION_ERROR', 'restaurant needs location');
    const { rows } = await pool.query(
      `INSERT INTO users(role,email,password_hash,lat,lng) VALUES($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING RETURNING id, role`,
      [b.role, b.email.toLowerCase(), await bcrypt.hash(b.password, 10), b.location?.lat, b.location?.lng]);
    if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'email already registered');
    res.status(201).json({ id: rows[0].id, token: sign(rows[0]) });
  });
  app.post('/api/auth/login', rateLimit('auth', 30), async (req, res) => {
    const b = parse(creds, req.body);
    const u = (await pool.query('SELECT * FROM users WHERE email=$1', [b.email.toLowerCase()])).rows[0];
    if (!u || !(await bcrypt.compare(b.password, u.password_hash))) throw new AppError(401, 'BAD_CREDENTIALS', 'wrong email or password');
    res.json({ id: u.id, token: sign(u) });
  });

  if (config.evalHooks) app.post('/api/eval/actors', async (req, res) => {
    const count = z.number().int().min(0).max(1000).default(0);
    const b = parse(z.object({ riders: count, restaurants: count, customers: count, near: point, rider_capacity: z.number().int().min(1).max(10).default(2) }), req.body);
    const make = async (role: User['role'], n: number, spread: number) => {
      const lats = Array.from({ length: n }, () => b.near.lat + (Math.random() - 0.5) * spread);
      const lngs = Array.from({ length: n }, () => b.near.lng + (Math.random() - 0.5) * spread);
      const { rows } = await pool.query(
        `INSERT INTO users(role,capacity,lat,lng) SELECT $1,$2,a,b FROM unnest($3::float8[],$4::float8[]) AS t(a,b) RETURNING id, role, capacity`,
        [role, b.rider_capacity, lats, lngs]);
      return rows.map((u) => ({ id: u.id, token: sign(u), ...(role === 'rider' ? { capacity: u.capacity } : {}) }));
    };
    res.status(201).json({
      riders: await make('rider', b.riders, 0.02),
      restaurants: await make('restaurant', b.restaurants, 0.02),
      customers: await make('customer', b.customers, 0.04),
    });
  });

  app.post('/api/orders', auth('customer'), rateLimit('orders', 1000), async (req, res) => {
    const key = req.get('idempotency-key');
    if (!key || key.length > 200) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
    const { order, replayed } = await createOrder(res.locals.user, key, req.body, parse(orderBody, req.body));
    if (replayed) res.set('Idempotent-Replayed', 'true');
    res.status(201).json(await view(order));
  });
  app.get('/api/orders/:id', auth(), async (req, res) => {
    res.json(await view(await getOrder(uuid(req.params.id), res.locals.user)));
  });
  app.post('/api/orders/:id/status', auth(), async (req, res) => {
    const { status } = parse(z.object({ status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) }), req.body);
    res.json(await setStatus(uuid(req.params.id), status, res.locals.user));
  });

  app.get('/api/orders/:id/track', auth(), async (req, res) => {
    const id = uuid(req.params.id);
    await getOrder(id, res.locals.user);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (event: string, data: object) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let closed = false;
    // subscribe before the snapshot so no update falls in between
    const off = await subscribe(id, (m) => send(m.event, m.data));
    const beat = setInterval(() => res.write(': ping\n\n'), 15_000);
    res.on('close', () => { closed = true; clearInterval(beat); off(); });
    const snapshot = await view(await getOrder(id, res.locals.user));
    if (!closed) send('snapshot', snapshot);
  });

  app.post('/api/riders/:id/location', auth('rider', 'admin'), async (req, res) => {
    const id = self(req, res);
    const p = parse(point, req.body);
    await savePing(id, p);
    const orders = await redis.smembers(`rider:orders:${id}`);
    if (orders.length) {
      const { rows } = await pool.query('SELECT * FROM orders WHERE id = ANY($1)', [orders]);
      for (const o of rows) await publish(o.id, 'location', { ...p, eta_seconds: eta(o, p), at: new Date().toISOString() });
    }
    res.json({ ok: true });
  });
  app.get('/api/riders/:id/offers', auth('rider', 'admin'), async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id AS offer_id, order_id, expires_at FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
      [self(req, res)]);
    res.json({ offers: rows });
  });
  app.post('/api/riders/:id/offers/:offerId/accept', auth('rider', 'admin'), async (req, res) => {
    res.json(await acceptOffer(self(req, res), uuid(req.params.offerId)));
  });

  app.post('/api/support/ask', auth('customer', 'admin'), rateLimit('support', 30), async (req, res) => {
    const b = parse(z.object({ question: z.string().min(1).max(500), order_id: z.string().uuid().optional() }), req.body);
    res.json(await ask(res.locals.user, b.question, b.order_id));
  });
  app.get('/api/ops/delays', auth('admin'), async (_req, res) => {
    const { rows } = await pool.query(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 500`);
    res.json({ delays: rows.map((o) => ({ order_id: o.id, status: o.status, reason: delayReason(o) })).filter((d) => d.reason !== 'ON_TIME') });
  });

  app.use(() => { throw notFound(); });
  app.use(errorHandler);
  return app;
}
