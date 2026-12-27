import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from './config';
import { redis } from './redis';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type User = { id: string; role: Role };

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}
export const notFound = () => new AppError(404, 'NOT_FOUND', 'resource not found');
export const forbidden = () => new AppError(403, 'FORBIDDEN', 'not allowed');

export const sign = (u: User) => jwt.sign({ sub: u.id, role: u.role }, config.jwtSecret, { expiresIn: '12h' });

export const auth = (...roles: Role[]) => (req: Request, res: Response, next: NextFunction) => {
  const token = req.headers.authorization?.replace(/^Bearer /, '') ?? (req.query.token as string | undefined);
  try {
    const p = jwt.verify(token ?? '', config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    res.locals.user = { id: p.sub!, role: p.role } as User;
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'missing or invalid token');
  }
  if (roles.length && !roles.includes(res.locals.user.role)) throw forbidden();
  next();
};

export function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw new AppError(400, 'VALIDATION_ERROR', 'invalid input', r.error.issues);
  return r.data;
}
export const uuid = (v: unknown) => {
  const r = z.string().uuid().safeParse(v);
  if (!r.success) throw notFound();
  return r.data;
};

export const rateLimit = (name: string, max: number) => async (req: Request, res: Response, next: NextFunction) => {
  const key = `rl:${name}:${res.locals.user?.id ?? req.ip}:${Math.floor(Date.now() / 60_000)}`;
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, 60);
  if (n > max) throw new AppError(429, 'RATE_LIMITED', 'too many requests');
  next();
};

export function errorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  let e = err;
  if (!(e instanceof AppError)) {
    if (err.type === 'entity.parse.failed') e = new AppError(400, 'INVALID_JSON', 'malformed JSON body');
    else if (err.type === 'entity.too.large') e = new AppError(413, 'TOO_LARGE', 'body too large');
    else { console.error(err); e = new AppError(500, 'INTERNAL', 'internal error'); }
  }
  res.status(e.status).json({ error: { code: e.code, message: e.message, details: e.details } });
}
