const s = { type: 'string' }, n = { type: 'number' };
const point = { type: 'object', properties: { lat: n, lng: n } };
const obj = (properties: object, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const op = (summary: string, path: string, body?: object, extra: any = {}) => ({
  summary,
  security: [{ bearer: [] }],
  parameters: [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ in: 'path', name: m[1], required: true, schema: s })).concat(extra.parameters ?? []),
  ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } } : {}),
  responses: { 200: { description: 'OK' }, default: { description: '{"error":{"code","message","details?"}}' } },
  ...(extra.public ? { security: [] } : {}),
});
const routes: [string, string, string, object?, any?][] = [
  ['post', '/api/auth/register', 'Register', obj({ role: { enum: ['customer', 'restaurant', 'rider'] }, email: s, password: s, location: point }, ['role', 'email', 'password']), { public: true }],
  ['post', '/api/auth/login', 'Login', obj({ email: s, password: s }), { public: true }],
  ['post', '/api/orders', 'Create order (customer)', obj({ restaurant_id: s, items: { type: 'array', items: obj({ name: s, qty: n, price: n }) }, drop: point }, ['restaurant_id']), { parameters: [{ in: 'header', name: 'Idempotency-Key', required: true, schema: s }] }],
  ['get', '/api/orders/{id}', 'Get order'],
  ['post', '/api/orders/{id}/status', 'Change status', obj({ status: { enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } })],
  ['get', '/api/orders/{id}/track', 'SSE stream: snapshot, status, location, payment events (token may be ?token=)'],
  ['post', '/api/riders/{id}/location', 'Location ping', point],
  ['get', '/api/riders/{id}/offers', 'Pending offers'],
  ['post', '/api/riders/{id}/offers/{offerId}/accept', 'Accept offer'],
  ['post', '/api/payments/webhook', 'Signed payment webhook (X-Signature)', obj({ id: s, type: s, data: obj({ order_id: s, amount: n }) }), { public: true }],
  ['post', '/api/support/ask', 'AI support', obj({ question: s, order_id: s }, ['question'])],
  ['get', '/api/ops/delays', 'Delay classification (admin)'],
  ['post', '/api/eval/actors', 'Test actors (env flag)', obj({ riders: n, restaurants: n, customers: n, near: point, rider_capacity: n }), { public: true }],
];
const paths: any = {};
for (const [m, p, sum, body, extra] of routes) (paths[p] ??= {})[m] = op(sum, p, body, extra);
export default { openapi: '3.0.3', info: { title: 'Tomato Live', version: '1.0.0' }, components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } }, paths };
