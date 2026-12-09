/**
 * Income: salary account provisioning and pay-in ingestion.
 *
 * A pay-in (real virtual-account credit or an admin test pay-in) always arrives through the
 * same path: provider event -> ingestPayin(). It is idempotent on the provider reference,
 * credits the ledger, and enqueues exactly one automatic split for that payment.
 */
import { withTx } from '../db.js';
import { forbidden, unprocessable } from '../lib/errors.js';
import { cyclePeriod } from '../lib/dates.js';
import { formatNaira } from '../lib/money.js';
import type { PaymentEvent } from '../ports/index.js';
import { advisoryLock, salaryLedgerAccountId } from './accounts.js';
import { audit } from './audit.js';
import type { Deps } from './deps.js';
import { enqueue } from './jobs.js';
import { move, postJournal, systemAccountId } from './ledger.js';
import { notify } from './notifications.js';

export async function provisionSalaryAccount(deps: Deps, userId: string): Promise<void> {
  const user = await deps.db.user.findUniqueOrThrow({ where: { id: userId }, include: { salaryAccount: true } });
  if (user.kycStatus !== 'APPROVED') return; // provisioned only after eligibility
  if (user.salaryAccount?.status === 'ACTIVE') return;

  const ledgerAccountId = await withTx(deps.db, (tx) => salaryLedgerAccountId(tx, userId));
  const base = { userId, provider: deps.payments.name, ledgerAccountId };
  await deps.db.salaryAccount.upsert({ where: { userId }, update: {}, create: { ...base, status: 'PENDING' } });

  try {
    let customerId = user.providerCustomerId;
    if (!customerId) {
      customerId = (await deps.payments.createCustomer({ email: user.email, firstName: user.firstName, lastName: user.lastName, phone: user.phone })).customerId;
      await deps.db.user.update({ where: { id: userId }, data: { providerCustomerId: customerId } });
    }
    const va = await deps.payments.provisionVirtualAccount({ customerId, firstName: user.firstName, lastName: user.lastName, phone: user.phone });
    await deps.db.salaryAccount.update({
      where: { userId },
      data: {
        status: va.status,
        accountNumber: va.accountNumber,
        accountName: va.accountName,
        bankName: va.bankName,
        providerRef: va.providerRef,
        failureReason: null,
      },
    });
    if (va.status === 'ACTIVE') await salaryAccountReady(deps, userId, va.accountNumber!, va.bankName!);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await deps.db.salaryAccount.update({ where: { userId }, data: { status: 'FAILED', failureReason: message.slice(0, 300) } });
    throw err; // job retries
  }
}

async function salaryAccountReady(deps: Deps, userId: string, accountNumber: string, bankName: string) {
  await notify(deps.db, {
    userId,
    type: 'SALARY_ACCOUNT_READY',
    title: 'Your salary account is ready',
    body: `Share these details with your employer: ${bankName}, account ${accountNumber}. Every salary paid in will be split by your active rules.`,
    dedupeKey: `salary-account:${userId}:ready`,
    email: true,
  });
}

export async function onVirtualAccountAssigned(deps: Deps, e: Extract<PaymentEvent, { kind: 'VIRTUAL_ACCOUNT_ASSIGNED' }>) {
  const user = await deps.db.user.findFirst({ where: { providerCustomerId: e.customerId } });
  if (!user) return;
  await deps.db.salaryAccount.updateMany({
    where: { userId: user.id },
    data: {
      status: 'ACTIVE',
      accountNumber: e.account.accountNumber,
      accountName: e.account.accountName,
      bankName: e.account.bankName,
      providerRef: e.account.providerRef,
      failureReason: null,
    },
  });
  if (e.account.accountNumber && e.account.bankName) await salaryAccountReady(deps, user.id, e.account.accountNumber, e.account.bankName);
}

export async function ingestPayin(
  deps: Deps,
  e: Extract<PaymentEvent, { kind: 'PAYIN_SUCCESS' }>,
): Promise<{ status: 'CREDITED' | 'DUPLICATE' | 'UNMATCHED'; salaryPaymentId?: string }> {
  const res = await withTx(deps.db, async (tx) => {
    await advisoryLock(tx, `payin:${e.providerReference}`);
    const dup = await tx.salaryPayment.findUnique({ where: { providerReference: e.providerReference } });
    if (dup) return { status: 'DUPLICATE' as const, salaryPaymentId: dup.id };

    // Identify whose salary this is.
    const metaUser = typeof e.metadata.paysplit_user_id === 'string' ? e.metadata.paysplit_user_id : null;
    let user = metaUser ? await tx.user.findUnique({ where: { id: metaUser } }) : null;
    if (!user && e.receiverAccountNumber) {
      const acc = await tx.salaryAccount.findFirst({ where: { accountNumber: e.receiverAccountNumber }, include: { user: true } });
      user = acc?.user ?? null;
    }
    if (!user && e.customerId) user = await tx.user.findFirst({ where: { providerCustomerId: e.customerId } });
    if (!user) {
      // Admin test pay-ins are recorded before the charge, so the reference identifies the user.
      const p = await tx.adminPayin.findUnique({ where: { providerReference: e.providerReference } });
      if (p) user = await tx.user.findUnique({ where: { id: p.userId } });
    }
    if (!user) {
      await audit(tx, { actorId: null, actorRole: 'PROVIDER', action: 'PAYIN_UNMATCHED', metadata: { reference: e.providerReference, amountKobo: e.amountKobo.toString() } });
      return { status: 'UNMATCHED' as const };
    }
    if (e.currency !== 'NGN') {
      await audit(tx, { actorId: null, actorRole: 'PROVIDER', action: 'PAYIN_UNSUPPORTED_CURRENCY', targetId: user.id, metadata: { reference: e.providerReference, currency: e.currency } });
      return { status: 'UNMATCHED' as const };
    }

    const salaryAcc = await salaryLedgerAccountId(tx, user.id);
    const settlement = await systemAccountId(tx, 'PROVIDER_SETTLEMENT');
    const journalId = await postJournal(tx, {
      reference: `PAYIN-${e.providerReference}`,
      type: 'SALARY_RECEIPT',
      userId: user.id,
      description: 'Salary received',
      postings: move(settlement, salaryAcc, e.amountKobo),
      metadata: { channel: e.channel },
    });
    const isAdminPayin = !!(await tx.adminPayin.findUnique({ where: { providerReference: e.providerReference } }));
    const source = isAdminPayin ? 'ADMIN_PAYIN' : 'VIRTUAL_ACCOUNT';
    const payment = await tx.salaryPayment.create({
      data: {
        userId: user.id,
        providerReference: e.providerReference,
        amountKobo: e.amountKobo,
        currency: e.currency,
        source,
        cyclePeriod: cyclePeriod(e.paidAt, user.timezone),
        receivedAt: e.paidAt,
        journalEntryId: journalId,
      },
    });
    await tx.transaction.create({
      data: {
        userId: user.id,
        reference: `PAYIN-${e.providerReference}`,
        type: 'SALARY_RECEIVED',
        status: 'SUCCESS',
        amountKobo: e.amountKobo,
        description: source === 'ADMIN_PAYIN' ? 'Salary received (test pay-in)' : 'Salary received',
        sourceLabel: 'Employer / sender',
        destinationLabel: 'Salary account',
        salaryPaymentId: payment.id,
        provider: deps.payments.name,
        providerReference: e.providerReference,
        completedAt: e.paidAt,
      },
    });
    await tx.adminPayin.updateMany({
      where: { providerReference: e.providerReference, status: { not: 'CONFIRMED' } },
      data: { status: 'CONFIRMED', salaryPaymentId: payment.id },
    });
    await notify(tx, {
      userId: user.id,
      type: 'SALARY_RECEIVED',
      title: 'Salary received',
      body: `${formatNaira(e.amountKobo)} arrived in your salary account. Your active split rules will run now.`,
      dedupeKey: `salary:${payment.id}:received`,
      email: true,
    });
    await enqueue(tx, 'split.auto', { salaryPaymentId: payment.id }, { dedupeKey: `split.auto:${payment.id}` });
    return { status: 'CREDITED' as const, salaryPaymentId: payment.id };
  });
  if (res.status === 'CREDITED') deps.kickWorker();
  return res;
}

/**
 * Admin test pay-in (PRD FR-32). Pushes money through the provider's test environment;
 * the resulting provider event is ingested by the same code path as a real salary credit.
 */
export async function createAdminPayin(deps: Deps, input: { adminId: string; userId: string; amountKobo: bigint; ip: string | null }) {
  if (!deps.payments.isTestMode) throw forbidden('NOT_TEST_MODE', 'Test pay-ins are only available with test-mode provider keys');
  const user = await deps.db.user.findUniqueOrThrow({ where: { id: input.userId }, include: { salaryAccount: true } });
  if (user.kycStatus !== 'APPROVED') throw unprocessable('USER_NOT_VERIFIED', 'Pay-ins are only allowed for verified users');
  if (user.salaryAccount?.status !== 'ACTIVE') throw unprocessable('NO_SALARY_ACCOUNT', 'User has no active salary account');

  const reference = `PS-PAYIN-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`.toUpperCase();
  const payin = await deps.db.adminPayin.create({
    data: { adminId: input.adminId, userId: user.id, amountKobo: input.amountKobo, providerReference: reference },
  });
  await audit(deps.db, {
    actorId: input.adminId,
    actorRole: 'ADMIN',
    action: 'ADMIN_PAYIN_INITIATED',
    targetType: 'user',
    targetId: user.id,
    metadata: { reference, amountKobo: input.amountKobo.toString() },
    ip: input.ip,
  });
  try {
    await deps.payments.simulatePayin({
      reference,
      amountKobo: input.amountKobo,
      email: user.email,
      metadata: { paysplit_user_id: user.id, purpose: 'admin_test_payin' },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await deps.db.adminPayin.update({ where: { id: payin.id }, data: { status: 'FAILED', failureReason: message.slice(0, 300) } });
    throw err;
  }
  // The webhook normally confirms it; this job is the fallback if the webhook is delayed or lost.
  await enqueue(deps.db, 'payin.verify', { reference }, { dedupeKey: `payin.verify:${reference}`, runAt: new Date(Date.now() + 15_000) });
  deps.kickWorker();
  return deps.db.adminPayin.findUniqueOrThrow({ where: { id: payin.id } });
}

export async function verifyPayin(deps: Deps, reference: string): Promise<void> {
  const event = await deps.payments.verifyPayin(reference);
  if (!event) throw new Error(`pay-in ${reference} not settled yet`); // job retries with backoff
  if (event.kind === 'PAYIN_SUCCESS') await ingestPayin(deps, event);
}
