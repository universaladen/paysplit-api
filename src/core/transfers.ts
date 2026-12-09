/**
 * Beneficiary payouts: a small state machine on Transaction.status.
 *
 *   PENDING -> PROCESSING -> SUCCESS -> (REVERSED)
 *        \         \-> FAILED
 *         \-> RETRYING -> PROCESSING ...
 *
 * Rules:
 *  - The provider reference is our Transaction.reference and never changes, so the provider
 *    itself rejects a second transfer with the same reference.
 *  - Before any retry we first ask the provider whether the transfer already exists
 *    ("reconcile before retry"), so a timeout can never turn into a double payment.
 *  - Final states never regress. Every transition is a conditional UPDATE, so a webhook and
 *    the reconcile job racing on the same transfer apply the ledger effect exactly once.
 *  - An uncertain outcome (timeout, 5xx) is RETRYING, never FAILED. Funds are only released
 *    back to the salary account once the provider confirms failure (or never saw the transfer).
 */
import type { TransactionStatus } from '@prisma/client';
import { withTx, type Tx } from '../db.js';
import { ProviderError } from '../lib/errors.js';
import { formatNaira } from '../lib/money.js';
import type { ProviderTransferStatus, TransferResult } from '../ports/index.js';
import { advisoryLock, salaryLedgerAccountId } from './accounts.js';
import { audit } from './audit.js';
import type { Deps } from './deps.js';
import { enqueue } from './jobs.js';
import { move, postJournal, systemAccountId } from './ledger.js';
import { notify } from './notifications.js';
import { recomputeExecution } from './splits.js';

const OPEN: TransactionStatus[] = ['PENDING', 'PROCESSING', 'RETRYING'];
/** If the provider still has no record of a transfer this long after our last attempt, release the funds. */
const GIVE_UP_AFTER_MS = 60 * 60 * 1000;

export async function sendTransfer(deps: Deps, transactionId: string, attempt: number): Promise<void> {
  const txn = await deps.db.transaction.findUnique({ where: { id: transactionId } });
  if (!txn || txn.type !== 'BENEFICIARY_TRANSFER' || !OPEN.includes(txn.status)) return;

  // Reconcile before retry: if we have tried before, the provider may already have it.
  if (txn.attempts > 0) {
    const existing = await deps.payments.verifyTransfer(txn.reference);
    if (existing.status !== 'NOT_FOUND') {
      await applyTransferUpdate(deps, { reference: txn.reference, ...existing, source: 'reconcile' });
      return;
    }
  }

  const ben = await deps.db.beneficiary.findUniqueOrThrow({ where: { id: txn.beneficiaryId! } });
  const accountNumber = deps.cipher.decrypt(ben.accountNumberEnc);
  let recipientId = ben.providerRecipientId;
  if (!recipientId) {
    const created = await deps.payments.createRecipient({
      name: ben.accountName,
      accountNumber,
      bankCode: ben.bankCode,
    });
    recipientId = created.recipientId;
    await deps.db.beneficiary.update({ where: { id: ben.id }, data: { providerRecipientId: recipientId } });
  }

  await deps.db.transaction.updateMany({
    where: { id: txn.id, status: { in: OPEN } },
    data: { status: 'PROCESSING', attempts: { increment: 1 } },
  });

  let result: TransferResult;
  try {
    result = await deps.payments.initiateTransfer({
      reference: txn.reference,
      amountKobo: txn.amountKobo,
      recipientId,
      reason: txn.description.slice(0, 100),
      bank: { code: ben.bankCode, accountNumber, accountName: ben.accountName },
    });
  } catch (err) {
    const retryable = !(err instanceof ProviderError) || err.retryable;
    const message = err instanceof Error ? err.message : String(err);
    if (!retryable) {
      await applyTransferUpdate(deps, { reference: txn.reference, status: 'FAILED', providerTransferId: null, reason: message, source: 'initiate' });
      return;
    }
    await deps.db.transaction.updateMany({
      where: { id: txn.id, status: { in: OPEN } },
      data: { status: 'RETRYING', lastError: message.slice(0, 500) },
    });
    if (attempt === 1) {
      await notify(deps.db, {
        userId: txn.userId,
        type: 'TRANSFER_RETRYING',
        title: 'Transfer delayed',
        body: `Your transfer of ${formatNaira(txn.amountKobo)} to ${txn.destinationLabel} is taking longer than usual. We are checking with the bank and will retry safely; you will not be charged twice.`,
        dedupeKey: `transfer:${txn.id}:retrying`,
        email: false,
      });
    }
    throw err; // let the job queue retry with backoff
  }
  await applyTransferUpdate(deps, { reference: txn.reference, ...result, source: 'initiate' });
}

/** Periodic check for transfers stuck in PROCESSING/RETRYING. */
export async function reconcileTransfer(deps: Deps, transactionId: string): Promise<void> {
  const txn = await deps.db.transaction.findUnique({ where: { id: transactionId } });
  if (!txn || !OPEN.includes(txn.status)) return;
  const r = await deps.payments.verifyTransfer(txn.reference);
  if (r.status === 'NOT_FOUND') {
    const stale = Date.now() - txn.updatedAt.getTime() > GIVE_UP_AFTER_MS;
    if (txn.status === 'RETRYING' || txn.status === 'PENDING') {
      if (stale && txn.attempts > 0) {
        await applyTransferUpdate(deps, {
          reference: txn.reference,
          status: 'FAILED',
          providerTransferId: null,
          reason: 'Transfer was never accepted by the payment provider',
          source: 'reconcile',
        });
      } else {
        await enqueue(deps.db, 'transfer.send', { transactionId }, { dedupeKey: `transfer.send:${transactionId}:${txn.attempts}`, maxAttempts: 6 });
      }
    }
    return;
  }
  await applyTransferUpdate(deps, { reference: txn.reference, ...r, source: 'reconcile' });
}

export async function applyTransferUpdate(
  deps: Deps,
  u: {
    reference: string;
    status: Exclude<ProviderTransferStatus, 'NOT_FOUND'> | 'NOT_FOUND';
    providerTransferId: string | null;
    reason: string | null;
    feeKobo?: bigint;
    source: 'initiate' | 'reconcile' | 'webhook';
  },
): Promise<void> {
  if (u.status === 'NOT_FOUND') return;
  await withTx(deps.db, async (tx) => {
    await advisoryLock(tx, `transfer:${u.reference}`);
    const txn = await tx.transaction.findUnique({ where: { reference: u.reference } });
    if (!txn || txn.type !== 'BENEFICIARY_TRANSFER') {
      deps.log.warn({ reference: u.reference }, 'transfer update for unknown reference');
      return;
    }
    const now = new Date();

    if (u.status === 'PENDING') {
      const r = await tx.transaction.updateMany({
        where: { id: txn.id, status: { in: ['PENDING', 'RETRYING'] } },
        data: { status: 'PROCESSING', providerTransferId: u.providerTransferId ?? txn.providerTransferId },
      });
      if (r.count || txn.status === 'PROCESSING') {
        await enqueue(tx, 'transfer.reconcile', { transactionId: txn.id }, {
          dedupeKey: `transfer.reconcile:${txn.id}:${Math.floor(now.getTime() / 120_000)}`,
          runAt: new Date(now.getTime() + 120_000),
        });
      }
      return;
    }

    const clearing = await systemAccountId(tx, 'PAYOUT_CLEARING');
    const salaryAcc = await salaryLedgerAccountId(tx, txn.userId);

    if (u.status === 'SUCCESS') {
      const r = await tx.transaction.updateMany({
        where: { id: txn.id, status: { in: OPEN } },
        data: {
          status: 'SUCCESS',
          providerTransferId: u.providerTransferId ?? txn.providerTransferId,
          providerReference: txn.reference,
          feeKobo: u.feeKobo ?? 0n,
          completedAt: now,
          lastError: null,
        },
      });
      if (r.count === 0) {
        if (txn.status === 'FAILED') await flagMismatch(tx, txn.id, 'provider reports SUCCESS for a transfer we released as FAILED');
        return;
      }
      const settled = await systemAccountId(tx, 'PAYOUTS_SETTLED');
      await postJournal(tx, {
        reference: `${txn.reference}-SETTLE`,
        type: 'PAYOUT_SETTLE',
        userId: txn.userId,
        description: `Transfer settled: ${txn.destinationLabel}`,
        postings: move(clearing, settled, txn.amountKobo),
      });
      await finishAllocation(tx, txn.id, 'SUCCESSFUL');
      await notify(tx, {
        userId: txn.userId,
        type: 'TRANSFER_RECEIPT',
        title: 'Transfer successful',
        body: `Receipt: ${formatNaira(txn.amountKobo)} sent to ${txn.destinationLabel}.\nReference: ${txn.reference}\nDate: ${now.toISOString()}`,
        dedupeKey: `transfer:${txn.id}:success`,
        email: true,
      });
      return;
    }

    if (u.status === 'FAILED' || (u.status === 'REVERSED' && txn.status !== 'SUCCESS')) {
      const r = await tx.transaction.updateMany({
        where: { id: txn.id, status: { in: OPEN } },
        data: { status: 'FAILED', failureReason: u.reason ?? 'Transfer failed', completedAt: now },
      });
      if (r.count === 0) return;
      // Release held funds back to the salary account: no incorrect permanent deduction.
      await postJournal(tx, {
        reference: `${txn.reference}-RELEASE`,
        type: 'PAYOUT_RELEASE',
        userId: txn.userId,
        description: `Transfer failed, funds returned: ${txn.destinationLabel}`,
        postings: move(clearing, salaryAcc, txn.amountKobo),
      });
      await finishAllocation(tx, txn.id, 'FAILED');
      await notify(tx, {
        userId: txn.userId,
        type: 'TRANSFER_FAILED',
        title: 'Transfer failed',
        body: `Your transfer of ${formatNaira(txn.amountKobo)} to ${txn.destinationLabel} failed${u.reason ? `: ${u.reason}` : ''}. The money has been returned to your salary account.`,
        dedupeKey: `transfer:${txn.id}:failed`,
        email: true,
      });
      return;
    }

    if (u.status === 'REVERSED') {
      const r = await tx.transaction.updateMany({
        where: { id: txn.id, status: 'SUCCESS' },
        data: { status: 'REVERSED', failureReason: u.reason ?? 'Reversed by bank' },
      });
      if (r.count === 0) return;
      const settled = await systemAccountId(tx, 'PAYOUTS_SETTLED');
      await postJournal(tx, {
        reference: `${txn.reference}-REVERSAL`,
        type: 'PAYOUT_REVERSAL',
        userId: txn.userId,
        description: `Transfer reversed: ${txn.destinationLabel}`,
        postings: move(settled, salaryAcc, txn.amountKobo),
      });
      await tx.transaction.create({
        data: {
          userId: txn.userId,
          reference: `${txn.reference}-REV`,
          type: 'REVERSAL',
          status: 'SUCCESS',
          amountKobo: txn.amountKobo,
          description: `Reversal of transfer ${txn.reference}`,
          sourceLabel: txn.destinationLabel,
          destinationLabel: 'Salary account',
          beneficiaryId: txn.beneficiaryId,
          executionId: txn.executionId,
          relatedTransactionId: txn.id,
          completedAt: now,
        },
      });
      await notify(tx, {
        userId: txn.userId,
        type: 'TRANSFER_REVERSED',
        title: 'Transfer reversed',
        body: `Your transfer of ${formatNaira(txn.amountKobo)} to ${txn.destinationLabel} was reversed by the bank and the money is back in your salary account.`,
        dedupeKey: `transfer:${txn.id}:reversed`,
        email: true,
      });
    }
  });
}

async function finishAllocation(tx: Tx, transactionId: string, status: 'SUCCESSFUL' | 'FAILED'): Promise<void> {
  const alloc = await tx.splitAllocation.findUnique({ where: { transactionId } });
  if (!alloc) return;
  await tx.splitAllocation.update({
    where: { id: alloc.id },
    data: { status, allocatedKobo: alloc.allocatedKobo },
  });
  await recomputeExecution(tx, alloc.executionId);
}

async function flagMismatch(tx: Tx, transactionId: string, message: string): Promise<void> {
  await audit(tx, {
    actorId: null,
    actorRole: 'SYSTEM',
    action: 'RECONCILIATION_MISMATCH',
    targetType: 'transaction',
    targetId: transactionId,
    metadata: { message },
  });
}
