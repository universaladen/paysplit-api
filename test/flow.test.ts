import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { trialBalance } from '../src/core/ledger.js';
import { schedulerTick } from '../src/core/scheduler.js';
import { createHarness, onboard, payin, resetDb, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => h.close());
beforeEach(async () => {
  await resetDb(h);
  h.pay.behaviours = [];
  h.pay.byAmount.clear();
  h.auth.users.clear();
  h.pay.transfers.clear();
  h.pay.initiateCalls = 0;
});

const N = (naira: number) => naira * 100;

async function setupBriefExample(headers: Record<string, string>) {
  const inject = (method: 'POST' | 'GET', url: string, payload?: object) => h.app.inject({ method, url, headers, payload });
  const tithe = (await inject('POST', '/v1/wallets', { name: 'Tithe', category: 'OTHER' })).json();
  const savings = (await inject('POST', '/v1/wallets', { name: 'Savings', category: 'SAVINGS', targetKobo: N(2_000_000) })).json();
  const mum = (await inject('POST', '/v1/beneficiaries', { name: 'Mum', category: 'FAMILY', bankCode: '001', accountNumber: '0000000000', accountName: 'MAMA OBI' })).json();
  const bro = (await inject('POST', '/v1/beneficiaries', { name: 'Brother', category: 'FAMILY', bankCode: '044', accountNumber: '1234567890', accountName: 'John Obi' })).json();
  const mk = async (body: object) => {
    const r = await inject('POST', '/v1/rules', { ...body, activate: true });
    expect(r.statusCode, r.body).toBe(201);
    return r.json();
  };
  await mk({ name: 'Tithe 10%', destinationType: 'WALLET', destinationId: tithe.id, method: 'PERCENTAGE', percentage: 10, priority: 1 });
  await mk({ name: 'Mum', destinationType: 'BENEFICIARY', destinationId: mum.id, method: 'FIXED', fixedKobo: N(100_000), priority: 2 });
  await mk({ name: 'Brother', destinationType: 'BENEFICIARY', destinationId: bro.id, method: 'FIXED', fixedKobo: N(50_000), priority: 3 });
  await mk({ name: 'Save', destinationType: 'WALLET', destinationId: savings.id, method: 'FIXED', fixedKobo: N(200_000), priority: 4 });
  return { tithe, savings, mum, bro };
}

async function ledgerBalanced() {
  const tb = await h.deps.db.$transaction((tx) => trialBalance(tx));
  expect(tb.balanced).toBe(true);
}

describe('end-to-end salary split', () => {
  it('splits a 600,000 salary exactly as in the brief, once, with a balanced ledger', async () => {
    const { headers, userId } = await onboard(h);
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers })).json();
    expect(me.kycStatus).toBe('APPROVED');
    const acc = (await h.app.inject({ method: 'GET', url: '/v1/salary-account', headers })).json();
    expect(acc.status).toBe('ACTIVE');

    const { tithe, savings } = await setupBriefExample(headers);
    const { res, raw } = await payin(h, userId, N(600_000));
    expect(res.statusCode).toBe(200);
    await h.drain();

    const splits = (await h.app.inject({ method: 'GET', url: '/v1/splits', headers })).json();
    expect(splits.data).toHaveLength(1);
    const detail = (await h.app.inject({ method: 'GET', url: `/v1/splits/${splits.data[0].id}`, headers })).json();
    expect(detail.status).toBe('SUCCESSFUL');
    expect(detail.allocations.map((a: { allocatedKobo: number }) => a.allocatedKobo)).toEqual([N(60_000), N(100_000), N(50_000), N(200_000)]);
    expect(detail.toWalletsKobo).toBe(N(260_000));
    expect(detail.toBeneficiariesKobo).toBe(N(150_000));
    expect(detail.remainingKobo).toBe(N(190_000));

    const wallets = (await h.app.inject({ method: 'GET', url: '/v1/wallets', headers })).json().data;
    expect(wallets.find((w: { id: string }) => w.id === tithe.id).balanceKobo).toBe(N(60_000));
    expect(wallets.find((w: { id: string }) => w.id === savings.id).balanceKobo).toBe(N(200_000));
    const sal = (await h.app.inject({ method: 'GET', url: '/v1/salary-account', headers })).json();
    expect(sal.balanceKobo).toBe(N(190_000));

    // Provider redelivers the same webhook: acknowledged, nothing happens twice.
    const again = await h.app.inject({ method: 'POST', url: '/v1/webhooks/paystack', headers: { 'content-type': 'application/json', 'x-paystack-signature': h.pay.sign(raw) }, payload: raw });
    expect(again.json().duplicate).toBe(true);
    await h.drain();
    await schedulerTick(h.deps, h.worker); // missed-run catch-up must not re-split
    await h.drain();
    expect((await h.app.inject({ method: 'GET', url: '/v1/splits', headers })).json().data).toHaveLength(1);
    expect(h.pay.initiateCalls).toBe(2);
    await ledgerBalanced();

    const recon = (await h.app.inject({ method: 'GET', url: '/v1/admin/reconciliation', headers })).statusCode;
    expect(recon).toBe(403); // not an admin

    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date(Date.now() + 86_400_000).toISOString();
    const statement = (await h.app.inject({ method: 'GET', url: `/v1/statements?from=${from}&to=${to}`, headers })).json();
    const csv = await h.app.inject({ method: 'GET', url: `/v1/statements?from=${from}&to=${to}&format=csv`, headers });
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    const pdf = await h.app.inject({ method: 'GET', url: `/v1/statements?from=${from}&to=${to}&format=pdf`, headers });
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
    expect(statement.reconciled).toBe(true);
    expect(statement.totals.closingKobo).toBe(N(190_000 + 260_000));
  });

  it('rejects webhooks with a bad signature', async () => {
    const raw = JSON.stringify({ event: 'charge.success', data: { reference: 'X', amount: 100 } });
    const r = await h.app.inject({ method: 'POST', url: '/v1/webhooks/paystack', headers: { 'content-type': 'application/json', 'x-paystack-signature': 'nope' }, payload: raw });
    expect(r.statusCode).toBe(401);
  });

  it('skips fixed rules when funds are short and reports a partial split', async () => {
    const { headers, userId } = await onboard(h);
    await setupBriefExample(headers);
    await payin(h, userId, N(200_000)); // 10% = 20k, mum 100k, bro 50k, save 200k -> skipped
    await h.drain();
    const s = (await h.app.inject({ method: 'GET', url: '/v1/splits', headers })).json().data[0];
    const d = (await h.app.inject({ method: 'GET', url: `/v1/splits/${s.id}`, headers })).json();
    expect(d.status).toBe('PARTIALLY_COMPLETED');
    expect(d.allocations[3].skipLabel).toBe('Skipped - Insufficient Funds');
    expect(d.remainingKobo).toBe(N(30_000));
    await ledgerBalanced();
  });

  it('returns funds to the salary account when a transfer fails', async () => {
    const { headers, userId } = await onboard(h);
    await setupBriefExample(headers);
    h.pay.byAmount.set(BigInt(N(100_000)), 'fail'); // mum's transfer fails
    await payin(h, userId, N(600_000));
    await h.drain();
    const sal = (await h.app.inject({ method: 'GET', url: '/v1/salary-account', headers })).json();
    expect(sal.balanceKobo).toBe(N(190_000 + 100_000)); // mum's 100k came back
    const txns = (await h.app.inject({ method: 'GET', url: '/v1/transactions?status=FAILED', headers })).json().data;
    expect(txns).toHaveLength(1);
    expect(txns[0].nextStep).toMatch(/returned/);
    const s = (await h.app.inject({ method: 'GET', url: '/v1/splits', headers })).json().data[0];
    expect(s.status).toBe('PARTIALLY_COMPLETED');
    await ledgerBalanced();
  });

  it('reconciles before retrying a timed-out transfer, so the beneficiary is never paid twice', async () => {
    const { headers, userId } = await onboard(h);
    await setupBriefExample(headers);
    h.pay.behaviours = ['timeout-then-exists', 'timeout-not-sent'];
    await payin(h, userId, N(600_000));
    await h.drain();
    // Transfer 1 timed out but the provider had it: retry found it via verify and did not resend.
    // Transfer 2 timed out before reaching the provider: retry sent it once.
    const mumRefs = [...h.pay.transfers.entries()];
    expect(mumRefs).toHaveLength(2);
    for (const [, t] of mumRefs) expect(t.calls).toBe(1);
    const pending = (await h.app.inject({ method: 'GET', url: '/v1/transactions?type=BENEFICIARY_TRANSFER', headers })).json().data;
    expect(pending.every((t: { status: string }) => t.status === 'SUCCESS')).toBe(true);
    await ledgerBalanced();
  });

  it('settles a pending transfer when the provider webhook arrives, and handles reversal', async () => {
    const { headers, userId } = await onboard(h);
    await setupBriefExample(headers);
    h.pay.byAmount.set(BigInt(N(100_000)), 'pending'); // mum's transfer is pending
    await payin(h, userId, N(600_000));
    await h.drain();
    let s = (await h.app.inject({ method: 'GET', url: '/v1/splits', headers })).json().data[0];
    expect(s.status).toBe('PENDING');
    const t = (await h.app.inject({ method: 'GET', url: '/v1/transactions?status=PROCESSING', headers })).json().data[0];
    const send = async (event: string) => {
      const raw = JSON.stringify({ event, data: { reference: t.reference } });
      await h.app.inject({ method: 'POST', url: '/v1/webhooks/paystack', headers: { 'content-type': 'application/json', 'x-paystack-signature': h.pay.sign(raw) }, payload: raw });
      await h.drain();
    };
    await send('transfer.success');
    await send('transfer.success'); // duplicate: no double settlement
    s = (await h.app.inject({ method: 'GET', url: `/v1/splits/${s.id}`, headers })).json();
    expect(s.status).toBe('SUCCESSFUL');
    await send('transfer.failed'); // late contradictory event cannot regress a final state
    expect((await h.app.inject({ method: 'GET', url: `/v1/transactions/${t.id}`, headers })).json().status).toBe('SUCCESS');
    await send('transfer.reversed');
    expect((await h.app.inject({ method: 'GET', url: `/v1/transactions/${t.id}`, headers })).json().status).toBe('REVERSED');
    const sal = (await h.app.inject({ method: 'GET', url: '/v1/salary-account', headers })).json();
    expect(sal.balanceKobo).toBe(N(190_000 + 100_000));
    await ledgerBalanced();
  });
});

describe('run now', () => {
  it('is idempotent per key and never splits the same funds twice', async () => {
    const { headers, userId } = await onboard(h);
    const w = (await h.app.inject({ method: 'POST', url: '/v1/wallets', headers, payload: { name: 'Pot', category: 'SAVINGS' } })).json();
    // No rules yet: the automatic split finds nothing to do and the money stays put.
    await payin(h, userId, N(10_000));
    await h.drain();
    await h.app.inject({ method: 'POST', url: '/v1/rules', headers, payload: { name: 'Half', destinationType: 'WALLET', destinationId: w.id, method: 'PERCENTAGE', percentage: 50, priority: 1, activate: true } });

    const preview = (await h.app.inject({ method: 'GET', url: '/v1/splits/preview', headers })).json();
    expect(preview.allocatedKobo).toBe(N(5_000));

    const run = (key: string) => h.app.inject({ method: 'POST', url: '/v1/splits/run-now', headers: { ...headers, 'idempotency-key': key }, payload: { confirm: true } });
    const [a, b] = await Promise.all([run('key-aaaaaaaa'), run('key-aaaaaaaa')]);
    expect(a.json().id).toBe(b.json().id);
    const replay = await run('key-aaaaaaaa');
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const sal = (await h.app.inject({ method: 'GET', url: '/v1/salary-account', headers })).json();
    expect(sal.balanceKobo).toBe(N(5_000));

    // Two concurrent runs with different keys serialize on the account lock: second sees 5,000 left.
    const [c, d] = await Promise.all([run('key-bbbbbbbb'), run('key-cccccccc')]);
    expect([c.statusCode, d.statusCode].every((s) => s === 201)).toBe(true);
    const wal = (await h.app.inject({ method: 'GET', url: `/v1/wallets/${w.id}`, headers })).json();
    expect(wal.balanceKobo).toBe(N(5_000) + N(2_500) + N(1_250));
    await ledgerBalanced();
  });

  it('requires an Idempotency-Key header', async () => {
    const { headers } = await onboard(h);
    const r = await h.app.inject({ method: 'POST', url: '/v1/splits/run-now', headers, payload: { confirm: true } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
});

describe('verification gating and validation', () => {
  it('lets unverified users draft rules but not activate or run them', async () => {
    const { headers } = await onboard(h, { kyc: false });
    const w = (await h.app.inject({ method: 'POST', url: '/v1/wallets', headers, payload: { name: 'Pot', category: 'SAVINGS' } })).json();
    const draft = await h.app.inject({ method: 'POST', url: '/v1/rules', headers, payload: { name: 'x', destinationType: 'WALLET', destinationId: w.id, method: 'FIXED', fixedKobo: 100, priority: 1 } });
    expect(draft.statusCode).toBe(201);
    expect(draft.json().status).toBe('DRAFT');
    const act = await h.app.inject({ method: 'POST', url: `/v1/rules/${draft.json().id}/activate`, headers });
    expect(act.statusCode).toBe(403);
    expect(act.json().error.code).toBe('KYC_REQUIRED');
    const run = await h.app.inject({ method: 'POST', url: '/v1/splits/run-now', headers: { ...headers, 'idempotency-key': 'zzzzzzzzzz' }, payload: { confirm: true } });
    expect(run.statusCode).toBe(403);
  });

  it('enforces one rule per destination and rejects >100% allocations', async () => {
    const { headers } = await onboard(h);
    const w1 = (await h.app.inject({ method: 'POST', url: '/v1/wallets', headers, payload: { name: 'A', category: 'SAVINGS' } })).json();
    const w2 = (await h.app.inject({ method: 'POST', url: '/v1/wallets', headers, payload: { name: 'B', category: 'SAVINGS' } })).json();
    const base = { destinationType: 'WALLET', method: 'PERCENTAGE', priority: 1, activate: true };
    expect((await h.app.inject({ method: 'POST', url: '/v1/rules', headers, payload: { ...base, name: 'a', destinationId: w1.id, percentage: 70 } })).statusCode).toBe(201);
    const dup = await h.app.inject({ method: 'POST', url: '/v1/rules', headers, payload: { ...base, name: 'a2', destinationId: w1.id, percentage: 10 } });
    expect(dup.json().error.code).toBe('DESTINATION_HAS_RULE');
    const over = await h.app.inject({ method: 'POST', url: '/v1/rules', headers, payload: { ...base, name: 'b', destinationId: w2.id, percentage: 40 } });
    expect(over.json().error.code).toBe('OVER_ALLOCATION');
  });

  it('puts a name mismatch into manual review, which an admin can approve', async () => {
    const admin = await onboard(h, { email: 'admin@paysplit.test', kyc: false });
    const { headers, userId } = await onboard(h, { firstName: 'Chidi', lastName: 'Okeke' });
    const me = (await h.app.inject({ method: 'GET', url: '/v1/me', headers })).json();
    expect(me.kycStatus).toBe('PENDING_REVIEW');
    const r = await h.app.inject({ method: 'POST', url: `/v1/admin/users/${userId}/kyc-review`, headers: admin.headers, payload: { decision: 'APPROVE', reason: 'Name verified from documents' } });
    expect(r.statusCode, r.body).toBe(200);
    await h.drain();
    expect((await h.app.inject({ method: 'GET', url: '/v1/me', headers })).json().kycStatus).toBe('APPROVED');
    expect((await h.app.inject({ method: 'GET', url: '/v1/salary-account', headers })).json().status).toBe('ACTIVE');
  });

  it('rejects a selfie that does not match the ID', async () => {
    h.kyc.faceFailFor.add('22222222222');
    try {
      const { headers } = await onboard(h);
      expect((await h.app.inject({ method: 'GET', url: '/v1/me', headers })).json().kycStatus).toBe('REJECTED');
    } finally {
      h.kyc.faceFailFor.clear();
    }
  });

  it('isolates users from each other', async () => {
    const a = await onboard(h);
    const b = await onboard(h);
    const w = (await h.app.inject({ method: 'POST', url: '/v1/wallets', headers: a.headers, payload: { name: 'Mine', category: 'SAVINGS' } })).json();
    expect((await h.app.inject({ method: 'GET', url: `/v1/wallets/${w.id}`, headers: b.headers })).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'GET', url: '/v1/wallets' })).statusCode).toBe(401);
  });

  it('keeps the ledger append-only at the database level', async () => {
    const { userId } = await onboard(h);
    await payin(h, userId, 1000);
    await h.drain();
    await expect(h.deps.db.$executeRawUnsafe('UPDATE ledger_postings SET "amountKobo" = 1')).rejects.toThrow(/append-only/);
    await expect(h.deps.db.$executeRawUnsafe('DELETE FROM journal_entries')).rejects.toThrow(/append-only/);
  });
});

describe('admin test pay-in', () => {
  it('runs through the same provider event path and split logic', async () => {
    const admin = await onboard(h, { email: 'admin@paysplit.test', kyc: false });
    const { headers, userId } = await onboard(h);
    await setupBriefExample(headers);
    const r = await h.app.inject({ method: 'POST', url: `/v1/admin/users/${userId}/payins`, headers: { ...admin.headers, 'idempotency-key': 'payin-0001' }, payload: { amountKobo: N(600_000) } });
    expect(r.statusCode, r.body).toBe(202);
    await h.app.inject({ method: 'POST', url: '/v1/internal/cron/tick', headers: { 'x-cron-secret': 'test-cron-secret-12345' } });
    await h.drain();
    const payins = (await h.app.inject({ method: 'GET', url: '/v1/admin/payins', headers: admin.headers })).json().data;
    expect(payins[0].status).toBe('CONFIRMED');
    expect(payins[0].split.status).toBe('SUCCESSFUL');
    const recon = (await h.app.inject({ method: 'GET', url: '/v1/admin/reconciliation', headers: admin.headers })).json();
    expect(recon.ledgerBalanced).toBe(true);
    expect(recon.payoutClearing.matches).toBe(true);
    expect(recon.payoutsSettled.matches).toBe(true);
    expect(recon.payins.matches).toBe(true);
  });
});
