/**
 * Split executor. Turns an allocation plan into ledger entries, user-facing transactions
 * and queued payouts, atomically.
 *
 * Duplicate protection:
 *  - Every execution has a unique idempotencyKey: `auto:<salaryPaymentId>` for automatic
 *    runs (so a salary payment can never be split twice, whatever the number of webhook
 *    deliveries, retries or cron catch-ups), `manual:<userId>:<Idempotency-Key>` for Run Now.
 *  - The user's salary ledger account is row-locked for the whole transaction, so two
 *    concurrent runs for the same user serialize and the second sees the reduced balance.
 */
import type { SplitExecution } from '@prisma/client';
import { withTx, type Tx } from '../db.js';
import { forbidden, unprocessable } from '../lib/errors.js';
import { cyclePeriod } from '../lib/dates.js';
import { formatNaira } from '../lib/money.js';
import { planAllocation, type AllocationPlan, type EngineRule } from './allocation.js';
import { salaryLedgerAccountId } from './accounts.js';
import type { Deps } from './deps.js';
import { enqueue } from './jobs.js';
import { balanceOf, lockAccount, move, postJournal, systemAccountId } from './ledger.js';
import { outboundLimitFor } from './limits.js';
import { notify } from './notifications.js';

const SKIP_LABEL: Record<string, string> = {
  INSUFFICIENT_FUNDS: 'Skipped - Insufficient Funds',
  ZERO_AMOUNT: 'Skipped - Amount rounds to zero',
  DESTINATION_UNAVAILABLE: 'Skipped - Destination removed',
  LIMIT_EXCEEDED: 'Skipped - Transfer limit exceeded',
  KYC_NOT_APPROVED: 'Skipped - Verification required',
};
export const skipLabel = (r: string | null) => (r ? SKIP_LABEL[r] ?? r : null);

async function loadActiveRules(tx: Tx, userId: string) {
  return tx.splitRule.findMany({
    where: { userId, status: 'ACTIVE', deletedAt: null },
    include: { wallet: true, beneficiary: true },
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
  });
}

type LoadedRule = Awaited<ReturnType<typeof loadActiveRules>>[number];

function toEngineRule(r: LoadedRule): EngineRule {
  const dest = r.destinationType === 'WALLET' ? r.wallet : r.beneficiary;
  return {
    id: r.id,
    priority: r.priority,
    createdAt: r.createdAt,
    method: r.method,
    fixedKobo: r.fixedKobo,
    percentageBps: r.percentageBps,
    destinationType: r.destinationType,
    destinationAvailable: !!dest && !dest.archivedAt,
  };
}

function destinationLabel(r: LoadedRule): string {
  if (r.destinationType === 'WALLET') return `Wallet: ${r.wallet?.name ?? 'removed'}`;
  return `Beneficiary: ${r.beneficiary?.name ?? 'removed'} (${r.beneficiary?.bankName ?? ''} ****${r.beneficiary?.accountNumberLast4 ?? ''})`;
}

/** Computes what a split would do right now, with no side effects (used by Run Now review). */
export async function previewSplit(deps: Deps, userId: string): Promise<{ plan: AllocationPlan; rules: LoadedRule[] }> {
  return withTx(deps.db, async (tx) => {
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    const salaryAcc = await salaryLedgerAccountId(tx, userId);
    const balance = await balanceOf(tx, salaryAcc);
    const rules = await loadActiveRules(tx, userId);
    const limit = await outboundLimitFor(tx, deps.config, user);
    const plan = planAllocation({ baseKobo: balance, availableKobo: balance, rules: rules.map(toEngineRule), outboundLimit: limit });
    return { plan, rules };
  });
}

export interface ExecuteInput {
  userId: string;
  trigger: 'AUTO' | 'MANUAL';
  salaryPaymentId?: string;
  idempotencyKey: string;
  initiatedBy: string | null;
}

export async function executeSplit(deps: Deps, input: ExecuteInput): Promise<SplitExecution> {
  const result = await withTx(deps.db, async (tx) => {
    const salaryAcc = await salaryLedgerAccountId(tx, input.userId);
    await lockAccount(tx, salaryAcc);

    const existing = await tx.splitExecution.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) return { execution: existing, created: false };

    const user = await tx.user.findUniqueOrThrow({ where: { id: input.userId } });
    const balance = await balanceOf(tx, salaryAcc);
    const now = new Date();

    let baseKobo: bigint;
    let availableKobo: bigint;
    if (input.trigger === 'AUTO') {
      if (!input.salaryPaymentId) throw new Error('AUTO split needs salaryPaymentId');
      const payment = await tx.salaryPayment.findUniqueOrThrow({ where: { id: input.salaryPaymentId } });
      // Percentages apply to the confirmed salary; only this payment's funds are used
      // (earlier remainders stay put until the user explicitly runs Run Now).
      baseKobo = payment.amountKobo;
      availableKobo = balance < payment.amountKobo ? balance : payment.amountKobo;
    } else {
      if (user.kycStatus !== 'APPROVED') throw forbidden('KYC_REQUIRED', 'Complete identity verification before running a split');
      if (balance <= 0n) throw unprocessable('NO_FUNDS', 'There are no unallocated funds in your salary account');
      baseKobo = balance;
      availableKobo = balance;
    }
    if (availableKobo < 0n) availableKobo = 0n;

    const rules = await loadActiveRules(tx, input.userId);
    if (input.trigger === 'MANUAL' && rules.length === 0) throw unprocessable('NO_ACTIVE_RULES', 'You have no active split rules');

    const execution = await tx.splitExecution.create({
      data: {
        userId: input.userId,
        trigger: input.trigger,
        salaryPaymentId: input.salaryPaymentId ?? null,
        idempotencyKey: input.idempotencyKey,
        initiatedBy: input.initiatedBy,
        cyclePeriod: cyclePeriod(now, user.timezone),
        baseKobo,
        availableKobo,
        remainingKobo: availableKobo,
        status: 'PENDING',
      },
    });

    // Gate: unverified users never disburse (backend-enforced, not just UI).
    if (user.kycStatus !== 'APPROVED' || rules.length === 0) {
      const reason = user.kycStatus !== 'APPROVED' ? 'KYC_NOT_APPROVED' : 'NO_ACTIVE_RULES';
      const failed = await tx.splitExecution.update({
        where: { id: execution.id },
        data: { status: 'FAILED', failureReason: reason, completedAt: now },
      });
      await notify(tx, {
        userId: user.id,
        type: 'SPLIT_EXECUTED',
        title: 'Salary received but not split',
        body:
          reason === 'KYC_NOT_APPROVED'
            ? 'Your salary arrived but could not be split because identity verification is not complete. The funds remain in your salary account.'
            : 'Your salary arrived but you have no active split rules. The funds remain in your salary account.',
        dedupeKey: `split:${execution.id}:final`,
        email: true,
      });
      return { execution: failed, created: true };
    }

    const limit = await outboundLimitFor(tx, deps.config, user);
    const plan = planAllocation({ baseKobo, availableKobo, rules: rules.map(toEngineRule), outboundLimit: limit });
    const ruleById = new Map(rules.map((r) => [r.id, r]));
    const clearing = await systemAccountId(tx, 'PAYOUT_CLEARING');

    for (const line of plan.lines) {
      const rule = ruleById.get(line.ruleId)!;
      const snapshot = {
        name: rule.name,
        destinationType: rule.destinationType,
        destinationId: rule.walletId ?? rule.beneficiaryId,
        destinationLabel: destinationLabel(rule),
        method: rule.method,
        fixedKobo: rule.fixedKobo?.toString() ?? null,
        percentageBps: rule.percentageBps,
        priority: rule.priority,
      };
      const allocation = await tx.splitAllocation.create({
        data: {
          executionId: execution.id,
          ruleId: rule.id,
          ruleSnapshot: snapshot,
          priority: rule.priority,
          requestedKobo: line.requestedKobo,
          allocatedKobo: line.allocatedKobo,
          status: line.skipped ? 'SKIPPED' : 'PENDING',
          skipReason: line.skipReason,
        },
      });
      if (line.skipped) continue;

      const ref = `PS-${line.destinationType === 'WALLET' ? 'ALC' : 'TRF'}-${allocation.id.replace(/-/g, '').slice(0, 20).toUpperCase()}`;
      if (rule.destinationType === 'WALLET') {
        const wallet = rule.wallet!;
        const journalId = await postJournal(tx, {
          reference: ref,
          type: 'WALLET_ALLOCATION',
          userId: user.id,
          description: `Split to wallet ${wallet.name}`,
          postings: move(salaryAcc, wallet.ledgerAccountId, line.allocatedKobo),
          metadata: { executionId: execution.id, ruleId: rule.id },
        });
        const txn = await tx.transaction.create({
          data: {
            userId: user.id,
            reference: ref,
            type: 'WALLET_ALLOCATION',
            status: 'SUCCESS',
            amountKobo: line.allocatedKobo,
            description: `${rule.name}: allocation to ${wallet.name}`,
            sourceLabel: 'Salary account',
            destinationLabel: `Wallet: ${wallet.name}`,
            walletId: wallet.id,
            ruleId: rule.id,
            executionId: execution.id,
            salaryPaymentId: input.salaryPaymentId ?? null,
            completedAt: now,
          },
        });
        await tx.splitAllocation.update({ where: { id: allocation.id }, data: { status: 'SUCCESSFUL', transactionId: txn.id } });
        void journalId;
      } else {
        const ben = rule.beneficiary!;
        // Hold the funds in clearing until the provider confirms; a failure releases them back.
        await postJournal(tx, {
          reference: `${ref}-HOLD`,
          type: 'PAYOUT_HOLD',
          userId: user.id,
          description: `Hold for transfer to ${ben.name}`,
          postings: move(salaryAcc, clearing, line.allocatedKobo),
          metadata: { executionId: execution.id, ruleId: rule.id },
        });
        const txn = await tx.transaction.create({
          data: {
            userId: user.id,
            reference: ref,
            type: 'BENEFICIARY_TRANSFER',
            status: 'PENDING',
            amountKobo: line.allocatedKobo,
            description: ben.narration ?? `${rule.name}: transfer to ${ben.name}`,
            sourceLabel: 'Salary account',
            destinationLabel: `${ben.name} (${ben.bankName} ****${ben.accountNumberLast4})`,
            beneficiaryId: ben.id,
            ruleId: rule.id,
            executionId: execution.id,
            salaryPaymentId: input.salaryPaymentId ?? null,
            provider: deps.payments.name,
          },
        });
        await tx.splitAllocation.update({ where: { id: allocation.id }, data: { transactionId: txn.id } });
        await enqueue(tx, 'transfer.send', { transactionId: txn.id }, { dedupeKey: `transfer.send:${txn.id}`, maxAttempts: 6 });
      }
    }

    if (plan.lines.some((l) => l.skipReason === 'INSUFFICIENT_FUNDS')) {
      const skipped = plan.lines.filter((l) => l.skipReason === 'INSUFFICIENT_FUNDS').length;
      await notify(tx, {
        userId: user.id,
        type: 'INSUFFICIENT_FUNDS',
        title: 'Some split rules were skipped',
        body: `${skipped} rule(s) were skipped because there were not enough funds when their turn came. Available for this split: ${formatNaira(availableKobo)}.`,
        dedupeKey: `split:${execution.id}:insufficient`,
        email: false,
      });
    }

    const updated = await recomputeExecution(tx, execution.id);
    return { execution: updated, created: true };
  });

  if (result.created) deps.kickWorker();
  return result.execution;
}

/**
 * Derives execution status from its allocations:
 *  PENDING             - at least one payout awaiting provider confirmation
 *  SUCCESSFUL          - every rule succeeded
 *  PARTIALLY_COMPLETED - some succeeded, others skipped or failed
 *  FAILED              - nothing succeeded
 * Sends the "split executed" notification exactly once, when it first becomes final.
 */
export async function recomputeExecution(tx: Tx, executionId: string): Promise<SplitExecution> {
  const exec = await tx.splitExecution.findUniqueOrThrow({ where: { id: executionId }, include: { allocations: true } });
  const allocs = exec.allocations;
  const succeeded = allocs.filter((a) => a.status === 'SUCCESSFUL');
  const pending = allocs.filter((a) => a.status === 'PENDING');
  const held = [...succeeded, ...pending].reduce((s, a) => s + a.allocatedKobo, 0n);

  let status: SplitExecution['status'];
  if (pending.length > 0) status = 'PENDING';
  else if (allocs.length > 0 && succeeded.length === allocs.length) status = 'SUCCESSFUL';
  else if (succeeded.length > 0) status = 'PARTIALLY_COMPLETED';
  else status = 'FAILED';

  const toWallets = succeeded.filter((a) => (a.ruleSnapshot as { destinationType: string }).destinationType === 'WALLET').reduce((s, a) => s + a.allocatedKobo, 0n);
  const toBens = succeeded.filter((a) => (a.ruleSnapshot as { destinationType: string }).destinationType === 'BENEFICIARY').reduce((s, a) => s + a.allocatedKobo, 0n);

  const final = status !== 'PENDING';
  const transitioned = await tx.splitExecution.updateMany({
    where: { id: executionId, status: 'PENDING' },
    data: {
      status,
      toWalletsKobo: toWallets,
      toBeneficiariesKobo: toBens,
      remainingKobo: exec.availableKobo - held,
      completedAt: final ? new Date() : null,
      failureReason: status === 'FAILED' && !exec.failureReason ? 'NO_RULE_SUCCEEDED' : exec.failureReason,
    },
  });

  if (transitioned.count === 1 && final) {
    const label = ({ SUCCESSFUL: 'completed', PARTIALLY_COMPLETED: 'partially completed', FAILED: 'failed' } as Record<string, string>)[status];
    await notify(tx, {
      userId: exec.userId,
      type: 'SPLIT_EXECUTED',
      title: `Split ${label}`,
      body:
        `Your ${exec.trigger === 'AUTO' ? 'automatic' : 'Run Now'} split of ${formatNaira(exec.availableKobo)} ${label}. ` +
        `Wallets: ${formatNaira(toWallets)}, beneficiaries: ${formatNaira(toBens)}, ` +
        `remaining in salary account: ${formatNaira(exec.availableKobo - held)}.`,
      dedupeKey: `split:${executionId}:final`,
      email: true,
    });
  }
  return tx.splitExecution.findUniqueOrThrow({ where: { id: executionId } });
}
