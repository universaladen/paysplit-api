import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Deps } from '../src/core/deps.js';
import { jobHandlers } from '../src/core/handlers.js';
import { JobWorker } from '../src/core/jobs.js';
import { createDb } from '../src/db.js';
import { FieldCipher } from '../src/lib/crypto.js';
import { FakeAuth, FakeEmail, FakeKyc, FakePayments } from './fakes.js';

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5433/paysplit_test';

export interface Harness {
  app: FastifyInstance;
  deps: Deps;
  worker: JobWorker;
  auth: FakeAuth;
  kyc: FakeKyc;
  pay: FakePayments;
  email: FakeEmail;
  /** Runs queued jobs until none are due. */
  drain: () => Promise<void>;
  close: () => Promise<void>;
}

const silent = { info: () => {}, warn: () => {}, error: () => {} };

export async function createHarness(): Promise<Harness> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DB_URL,
    DATA_ENCRYPTION_KEY: 'test-key-test-key-test-key-test-key-1234',
    CRON_SECRET: 'test-cron-secret-12345',
    ADMIN_EMAILS: 'admin@paysplit.test',
  } as NodeJS.ProcessEnv);
  const db = createDb(TEST_DB_URL);
  const auth = new FakeAuth();
  const kyc = new FakeKyc();
  const pay = new FakePayments();
  const email = new FakeEmail();
  const deps: Deps = { db, config, auth, kycProviders: [kyc], payments: pay, email, cipher: new FieldCipher(config.DATA_ENCRYPTION_KEY), log: silent, kickWorker: () => undefined };
  const worker = new JobWorker(db, jobHandlers(deps), silent);
  const app = await buildApp(deps, worker);
  await app.ready();
  return {
    app,
    deps,
    worker,
    auth,
    kyc,
    pay,
    email,
    drain: async () => {
      // Make backed-off jobs due immediately so tests do not wait on real time.
      for (let i = 0; i < 10; i++) {
        await db.job.updateMany({ where: { status: 'QUEUED' }, data: { runAt: new Date(Date.now() - 1000) } });
        const n = await worker.drain();
        if (n === 0) break;
      }
    },
    close: async () => {
      await app.close();
      await db.$disconnect();
    },
  };
}

export async function resetDb(h: Harness) {
  const tables = [
    'split_allocations',
    'split_executions',
    'admin_payins',
    'salary_payments',
    'transactions',
    'split_rules',
    'wallets',
    'beneficiaries',
    'salary_accounts',
    'kyc_verifications',
    'notifications',
    'audit_logs',
    'idempotency_records',
    'jobs',
    'webhook_events',
    'ledger_postings',
    'journal_entries',
    'ledger_accounts',
    'users',
  ];
  // TRUNCATE bypasses the row-level immutability triggers (test-only cleanup).
  await h.deps.db.$executeRawUnsafe(`TRUNCATE ${tables.join(', ')} CASCADE`);
}

let seq = 0;
/** Signs up, verifies email, completes profile and (optionally) KYC. Returns auth header. */
export async function onboard(h: Harness, opts: { kyc?: boolean; email?: string; firstName?: string; lastName?: string } = {}) {
  const email = opts.email ?? `user${++seq}-${Date.now()}@paysplit.test`;
  const password = 'Secret123';
  const su = await h.app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { firstName: opts.firstName ?? 'Ada', lastName: opts.lastName ?? 'Obi', email, password, confirmPassword: password } });
  if (su.statusCode !== 201) throw new Error(`signup failed: ${su.body}`);
  h.auth.verify(email);
  const si = await h.app.inject({ method: 'POST', url: '/v1/auth/signin', payload: { email, password } });
  const token = si.json().session.accessToken as string;
  const headers = { authorization: `Bearer ${token}` };
  const userId = si.json().user.id as string;
  await h.app.inject({ method: 'PATCH', url: '/v1/me', headers, payload: { country: 'NG', phone: '08031234567', expectedSalaryDay: 25 } });
  if (opts.kyc !== false) {
    const r = await h.app.inject({ method: 'POST', url: '/v1/kyc/verifications', headers, payload: { idType: 'BVN', idNumber: '22222222222', selfieImage: 'x'.repeat(200) } });
    if (r.statusCode !== 201) throw new Error(`kyc failed: ${r.body}`);
    await h.drain();
  }
  return { headers, userId, email, password };
}

export async function payin(h: Harness, userId: string, amountKobo: number, reference = `REF-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`) {
  const raw = JSON.stringify({ event: 'charge.success', data: { reference, amount: amountKobo, metadata: { paysplit_user_id: userId } } });
  const res = await h.app.inject({ method: 'POST', url: '/v1/webhooks/paystack', headers: { 'content-type': 'application/json', 'x-paystack-signature': h.pay.sign(raw) }, payload: raw });
  return { res, reference, raw };
}
