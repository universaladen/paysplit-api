import type { User } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from '../core/deps.js';
import { AppError, forbidden, unauthorized } from '../lib/errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
    accessToken: string | null;
  }
}

function bearer(req: FastifyRequest): string {
  const h = req.headers.authorization;
  if (!h || !h.toLowerCase().startsWith('bearer ')) throw unauthorized();
  return h.slice(7).trim();
}

/** Authenticates the bearer token and loads the PaySplit user. */
export function authenticate(deps: Deps) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const token = bearer(req);
    const identity = await deps.auth.verifyAccessToken(token);
    let user = await deps.db.user.findUnique({ where: { authId: identity.authId } });
    if (!user) throw unauthorized('Account not found');
    if (user.closedAt) throw new AppError(403, 'ACCOUNT_CLOSED', 'This account has been closed');
    if (identity.emailVerified && !user.emailVerified) {
      user = await deps.db.user.update({ where: { id: user.id }, data: { emailVerified: true } });
    }
    req.user = user;
    req.accessToken = token;
  };
}

/** Requires a verified email (PRD FR-01: no profile setup until verified). */
export function requireVerifiedEmail(deps: Deps) {
  const auth = authenticate(deps);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await auth(req, reply);
    if (!req.user!.emailVerified) throw forbidden('EMAIL_NOT_VERIFIED', 'Verify your email address to continue');
  };
}

export function requireAdmin(deps: Deps) {
  const auth = authenticate(deps);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await auth(req, reply);
    if (req.user!.role !== 'ADMIN') throw forbidden('ADMIN_ONLY', 'Administrator access required');
  };
}

export function currentUser(req: FastifyRequest): User {
  if (!req.user) throw unauthorized();
  return req.user;
}
