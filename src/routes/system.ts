import { timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Deps } from '../core/deps.js';
import type { JobWorker } from '../core/jobs.js';
import { schedulerTick } from '../core/scheduler.js';
import { receivePaymentWebhook } from '../core/webhooks.js';
import { AppError, unauthorized } from '../lib/errors.js';

export const systemRoutes =
  (deps: Deps, worker: JobWorker | null): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      '/health',
      { schema: { tags: ['System'], summary: 'Liveness and database check', response: { 200: z.object({ status: z.literal('ok'), db: z.literal('ok'), time: z.string(), paymentsMode: z.string() }) } } },
      async () => {
        await deps.db.$queryRaw`SELECT 1`;
        return { status: 'ok' as const, db: 'ok' as const, time: new Date().toISOString(), paymentsMode: deps.payments.isTestMode ? 'test' : 'live' };
      },
    );

    // Webhooks need the exact raw body for signature verification.
    await app.register(async (hooks) => {
      hooks.removeAllContentTypeParsers();
      hooks.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));
      hooks.post(
        '/webhooks/paystack',
        {
          config: { rateLimit: false },
          schema: {
            tags: ['Webhooks'],
            summary: 'Paystack webhook receiver',
            description: 'Verifies x-paystack-signature (HMAC-SHA512). Events are stored once by key and processed asynchronously; duplicates are acknowledged and ignored.',
            hide: false,
          },
        },
        async (req, reply) => {
          if (deps.payments.name !== 'paystack') throw new AppError(404, 'PROVIDER_NOT_ACTIVE', 'Paystack is not the active payment provider');
          const raw = typeof req.body === 'string' ? req.body : '';
          const sig = req.headers['x-paystack-signature'];
          const r = await receivePaymentWebhook(deps, raw, typeof sig === 'string' ? sig : undefined);
          if (!r.accepted) throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
          reply.status(200);
          return { received: true, duplicate: r.duplicate };
        },
      );
      hooks.post(
        '/webhooks/flutterwave',
        {
          config: { rateLimit: false },
          schema: {
            tags: ['Webhooks'],
            summary: 'Flutterwave webhook receiver',
            description: 'Verifies the flutterwave-signature HMAC (or the verif-hash secret hash). Events are stored once by key and processed asynchronously; duplicates are acknowledged and ignored.',
          },
        },
        async (req, reply) => {
          if (deps.payments.name !== 'flutterwave') throw new AppError(404, 'PROVIDER_NOT_ACTIVE', 'Flutterwave is not the active payment provider');
          const raw = typeof req.body === 'string' ? req.body : '';
          const hmac = req.headers['flutterwave-signature'];
          const hash = req.headers['verif-hash'];
          const sig = typeof hmac === 'string' ? `hmac:${hmac}` : typeof hash === 'string' ? `hash:${hash}` : undefined;
          const r = await receivePaymentWebhook(deps, raw, sig);
          if (!r.accepted) throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
          reply.status(200);
          return { received: true, duplicate: r.duplicate };
        },
      );
    });

    app.post(
      '/internal/cron/tick',
      {
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
        schema: { tags: ['System'], summary: 'Run the scheduler now (called by an external cron)', description: 'Requires header x-cron-secret.', hide: false },
      },
      async (req) => {
        const secret = deps.config.CRON_SECRET;
        const given = req.headers['x-cron-secret'];
        if (!secret || typeof given !== 'string' || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) throw unauthorized('Invalid cron secret');
        const stats = await schedulerTick(deps, worker);
        const processed = worker ? await worker.drain() : 0;
        return { ok: true, stats, jobsProcessed: processed };
      },
    );
  };
