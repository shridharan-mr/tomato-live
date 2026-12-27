const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const password = 'DemoPass123!';
const users = [
  { role: 'customer', email: 'customer@demo.tomato' },
  { role: 'restaurant', email: 'restaurant@demo.tomato', location: { lat: 13.05, lng: 80.25 } },
  { role: 'rider', email: 'rider@demo.tomato' },
];
(async () => {
  for (const u of users) {
    const post = (path: string, body: object) =>
      fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const r = await post('/api/auth/register', { ...u, password });
    if (r.status !== 201 && r.status !== 409) throw new Error(`${u.role}: ${r.status} ${await r.text()}`);
    const login = (await (await post('/api/auth/login', { email: u.email, password })).json()) as { id: string };
    console.log(u.role, u.email, login.id);
  }
})();
