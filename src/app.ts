import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { Prisma } from '@prisma/client';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Deps } from './core/deps.js';
import type { JobWorker } from './core/jobs.js';
import { AppError } from './lib/errors.js';
import { activityRoutes } from './routes/activity.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { destinationRoutes } from './routes/destinations.js';
import { profileRoutes } from './routes/profile.js';
import { ruleRoutes } from './routes/rules.js';
import { systemRoutes } from './routes/system.js';

export const API_DESCRIPTION = `
PaySplit routes a user's incoming salary into wallets (internal savings pots) and beneficiaries
(external bank accounts) according to rules the user defines, automatically every pay cycle.

**Auth**: \`Authorization: Bearer <accessToken>\` from \`POST /v1/auth/signin\`. Tokens expire (see \`expiresIn\`);
refresh with \`POST /v1/auth/refresh\`.

**Money**: every amount is an integer in **kobo** (\`...Kobo\` fields; 100 kobo = NGN 1). Currency is NGN.

**Idempotency**: money-moving POSTs require an \`Idempotency-Key\` header. Retrying with the same key returns
the original result (\`Idempotent-Replayed: true\`) and never moves money twice.

**Errors**: \`{ "error": { "code", "message", "details"? }, "requestId" }\`. Codes are stable and safe to switch on.

**Typical flow**: sign up -> verify email -> PATCH /me (country, phone, expectedSalaryDay) -> POST /kyc/verifications
-> GET /salary-account (share with employer) -> create wallets and beneficiaries -> create + activate rules ->
salary arrives (automatic split) or Run Now -> track /splits, /transactions, /notifications.
`;

export async function buildApp(deps: Deps, worker: JobWorker | null): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.config.NODE_ENV === 'test' ? false : { level: deps.config.LOG_LEVEL, redact: ['req.headers.authorization', 'req.headers["x-cron-secret"]', 'req.headers["x-paystack-signature"]'] },
    trustProxy: true,
    bodyLimit: 1024 * 1024,
    genReqId: () => crypto.randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('user', null);
  app.decorateRequest('accessToken', null);

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: deps.config.CORS_ORIGINS === '*' ? true : deps.config.CORS_ORIGINS.split(',').map((s) => s.trim()),
    exposedHeaders: ['Idempotent-Replayed', 'Content-Disposition'],
  });
  await app.register(rateLimit, { global: true, max: 300, timeWindow: '1 minute', allowList: () => deps.config.NODE_ENV === 'test' });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: { title: 'PaySplit API', version: '1.0.0', description: API_DESCRIPTION },
      servers: [{ url: deps.config.PUBLIC_BASE_URL }],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: [
        { name: 'Auth' },
        { name: 'Profile' },
        { name: 'KYC' },
        { name: 'Salary account' },
        { name: 'Wallets' },
        { name: 'Beneficiaries' },
        { name: 'Split rules' },
        { name: 'Splits' },
        { name: 'Transactions' },
        { name: 'Dashboard' },
        { name: 'Notifications' },
        { name: 'Admin' },
        { name: 'Webhooks' },
        { name: 'System' },
      ],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      // Keep the token across page reloads.
      persistAuthorization: true,
      // Sign-in or refresh from the docs page authorizes the page automatically,
      // so nobody has to copy the access token by hand. This function is
      // serialized into the page, where `ui` is the Swagger UI instance.
      responseInterceptor: function (res) {
        const r = res as unknown as { ok: boolean; url: string; obj?: { session?: { accessToken?: string } } };
        const token = r.ok && /\/v1\/auth\/(signin|refresh)$/.test(r.url) ? r.obj?.session?.accessToken : undefined;
        // @ts-expect-error `ui` exists only in the browser page this function runs in
        if (token) ui.preauthorizeApiKey('bearerAuth', token);
        return res;
      },
    },
  });
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
  app.get('/', { schema: { hide: true } }, async () => ({ name: 'PaySplit API', docs: '/docs', openapi: '/openapi.json', health: '/v1/health' }));

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const requestId = String(req.id);
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details }, requestId });
    }
    if ((err as { validation?: unknown }).validation) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: err.message, details: (err as { validation?: unknown }).validation }, requestId });
    }
    if (err.statusCode === 429) {
      return reply.status(429).send({ error: { code: 'RATE_LIMITED', message: 'Too many requests, slow down' }, requestId });
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return reply.status(409).send({ error: { code: 'CONFLICT', message: 'A record with these details already exists' }, requestId });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: { code: err.code ?? 'BAD_REQUEST', message: err.message }, requestId });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Quote the requestId if you contact support.' }, requestId });
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: `${req.method} ${req.url} does not exist` }, requestId: String(req.id) }));

  await app.register(
    async (v1) => {
      await v1.register(systemRoutes(deps, worker));
      await v1.register(authRoutes(deps));
      await v1.register(profileRoutes(deps));
      await v1.register(destinationRoutes(deps));
      await v1.register(ruleRoutes(deps));
      await v1.register(activityRoutes(deps));
      await v1.register(adminRoutes(deps));
    },
    { prefix: '/v1' },
  );

  return app;
}
