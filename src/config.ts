const num = (k: string, d: number) => Number(process.env[k] ?? d);
export const config = {
  port: num('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET ?? (process.env.NODE_ENV === 'production' ? '' : 'dev-secret'),
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  evalHooks: process.env.ENABLE_EVAL_HOOKS === 'true',
  offerTtlMs: num('OFFER_TTL_MS', 30_000),
  offlineMs: num('OFFLINE_MS', 60_000),
  radiusKm: num('DISPATCH_RADIUS_KM', 5),
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,
  anthropicKey: process.env.ANTHROPIC_API_KEY,
  anthropicModel: process.env.ANTHROPIC_MODEL ?? 'claude-haiku-5-5',
};
if (!config.jwtSecret) throw new Error('JWT_SECRET required');
