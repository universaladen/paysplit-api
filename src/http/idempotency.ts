import type { Prisma } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from '../core/deps.js';
import { sha256 } from '../lib/crypto.js';
import { badRequest, unprocessable } from '../lib/errors.js';

/**
 * Idempotency-Key support for money-moving POSTs. The first response for a (user, route, key)
 * is stored; a retry with the same key and body replays it instead of acting again.
 */
export async function withIdempotency<T>(
  deps: Deps,
  req: FastifyRequest,
  reply: FastifyReply,
  scope: string,
  fn: (key: string) => Promise<{ status: number; body: T }>,
): Promise<T> {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 8 || key.length > 128) {
    throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (8-128 chars) with this request');
  }
  const fullScope = `${req.user?.id ?? 'anon'}:${scope}`;
  const requestHash = sha256(JSON.stringify(req.body ?? {}) + JSON.stringify(req.params ?? {}));
  const existing = await deps.db.idempotencyRecord.findUnique({ where: { scope_key: { scope: fullScope, key } } });
  if (existing) {
    if (existing.requestHash !== requestHash) throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request');
    reply.header('Idempotent-Replayed', 'true');
    reply.status(existing.statusCode);
    return existing.responseBody as T;
  }
  const result = await fn(key);
  await deps.db.idempotencyRecord.createMany({
    data: [{ scope: fullScope, key, requestHash, statusCode: result.status, responseBody: result.body as Prisma.InputJsonValue }],
    skipDuplicates: true,
  });
  reply.status(result.status);
  return result.body;
}
