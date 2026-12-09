import { z } from 'zod';

export const Kobo = z.number().int().describe('Amount in kobo (1 NGN = 100 kobo)');
export const PositiveKobo = z
  .number()
  .int()
  .positive()
  .max(100_000_000_000_00, 'amount too large')
  .describe('Positive amount in kobo (1 NGN = 100 kobo)');

export const Id = z.string().uuid();
export const IdParams = z.object({ id: Id });

export const ErrorBody = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
  requestId: z.string(),
});

export const Ok = z.object({ ok: z.literal(true) });

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional().describe('Opaque cursor from the previous page (nextCursor)'),
});

export const IdempotencyHeader = z.object({
  'idempotency-key': z.string().min(8).max(128).optional().describe('REQUIRED. Unique key per logical operation. Retrying with the same key returns the original result.'),
});

export const errorResponses = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
  422: ErrorBody,
  429: ErrorBody,
};

export const trimmed = (min = 1, max = 100) => z.string().trim().min(min).max(max);
