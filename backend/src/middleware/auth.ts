import jwt from 'jsonwebtoken';
import { rateLimit } from 'express-rate-limit';
import type { NextFunction, Request, Response } from 'express';
import type { ZodType } from 'zod';
import { roleHasPermission, type Role, type UserPermission } from '@devos/shared';
import { env } from '../config/env.js';
import { HttpError } from '../utils/index.js';

export interface AuthUser {
  id: string;
  role: Role;
  permissions: string[];
  email: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

export function signAccessToken(u: AuthUser): string {
  return jwt.sign({ sub: u.id, role: u.role, permissions: u.permissions, email: u.email }, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
    algorithm: 'HS256',
  });
}

export function verifyAccessToken(token: string): AuthUser {
  const p = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
  return { id: String(p.sub), role: p.role, permissions: p.permissions ?? [], email: p.email };
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return next(new HttpError(401, 'Authentication required'));
  try {
    req.user = verifyAccessToken(header.slice(7));
    next();
  } catch {
    next(new HttpError(401, 'Invalid or expired token'));
  }
}

export const requirePermission =
  (permission: UserPermission) =>
  (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) return next(new HttpError(401, 'Authentication required'));
    if (!roleHasPermission(req.user.role, permission, req.user.permissions)) return next(new HttpError(403, `Missing permission ${permission}`));
    next();
  };

/** Validate and replace req.body with the parsed value. */
export const validateBody =
  (schema: ZodType) =>
  (req: Request, _res: Response, next: NextFunction): void => {
    const r = schema.safeParse(req.body);
    if (!r.success) return next(new HttpError(400, 'Validation failed', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))));
    req.body = r.data;
    next();
  };

export const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: env.NODE_ENV === 'test' ? 1000 : 20, standardHeaders: 'draft-7', legacyHeaders: false });
export const apiLimiter = rateLimit({ windowMs: 60_000, limit: env.NODE_ENV === 'test' ? 10_000 : 300, standardHeaders: 'draft-7', legacyHeaders: false });
