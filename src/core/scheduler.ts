/**
 * Scheduler. Runs every minute in-process and can also be triggered by an external cron
 * (POST /v1/internal/cron/tick) so it survives free-tier hosts that sleep.
 *
 * Every task is idempotent (dedupe keys), so overlapping or repeated ticks are harmless:
 *  1. Re-queue jobs whose worker crashed.
 *  2. Missed-run catch-up: any confirmed salary payment without an automatic split gets one.
 *  3. Reconcile payouts stuck in PROCESSING/RETRYING with the provider.
 *  4. Confirm admin test pay-ins whose webhook has not arrived.
 *  5. Retry salary-account provisioning for verified users.
 *  6. Calendar notices in each user's timezone: upcoming salary, salary still awaited,
 *     monthly summary (1st of the month).
 * The expected salary date never triggers a split by itself (PRD FR-08); only a confirmed
 * pay-in does.
 */
import { cyclePeriod, nextExpectedSalaryDate, todayIso, zonedParts, expectedSalaryDate } from '../lib/dates.js';
import { formatNaira } from '../lib/money.js';
import type { Deps } from './deps.js';
import { enqueue, type JobWorker } from './jobs.js';
import { notify } from './notifications.js';

export async function schedulerTick(deps: Deps, worker: JobWorker | null, now = new Date()): Promise<Record<string, number>> {
  const stats: Record<string, number> = {};
  const minuteBucket = Math.floor(now.getTime() / 60_000);
  const hourBucket = Math.floor(now.getTime() / 3_600_000);

  if (worker) stats.staleJobsReleased = await worker.releaseStale();

  // 2. Missed automatic splits.
  const unsplit = await deps.db.salaryPayment.findMany({
    where: { receivedAt: { lt: new Date(now.getTime() - 2 * 60_000) }, executions: { none: { trigger: 'AUTO' } } },
    select: { id: true },
    take: 200,
  });
  for (const p of unsplit) await enqueue(deps.db, 'split.auto', { salaryPaymentId: p.id }, { dedupeKey: `split.auto:${p.id}:catchup:${hourBucket}` });
  stats.missedSplitsQueued = unsplit.length;

  // 3. Stuck payouts.
  const stuck = await deps.db.transaction.findMany({
    where: { type: 'BENEFICIARY_TRANSFER', status: { in: ['PROCESSING', 'RETRYING', 'PENDING'] }, updatedAt: { lt: new Date(now.getTime() - 2 * 60_000) } },
    select: { id: true },
    take: 200,
  });
  for (const t of stuck) await enqueue(deps.db, 'transfer.reconcile', { transactionId: t.id }, { dedupeKey: `transfer.reconcile:${t.id}:tick:${Math.floor(minuteBucket / 5)}` });
  stats.payoutsReconciled = stuck.length;

  // 4. Unconfirmed admin pay-ins.
  const payins = await deps.db.adminPayin.findMany({
    where: { status: 'INITIATED', createdAt: { lt: new Date(now.getTime() - 60_000), gt: new Date(now.getTime() - 24 * 3_600_000) } },
    select: { providerReference: true },
  });
  for (const p of payins) await enqueue(deps.db, 'payin.verify', { reference: p.providerReference }, { dedupeKey: `payin.verify:${p.providerReference}:${Math.floor(minuteBucket / 5)}` });
  stats.payinsVerified = payins.length;

  // 5. Salary accounts.
  const needAccount = await deps.db.user.findMany({
    where: { kycStatus: 'APPROVED', closedAt: null, OR: [{ salaryAccount: null }, { salaryAccount: { status: { in: ['FAILED', 'PENDING'] } } }] },
    select: { id: true },
    take: 100,
  });
  for (const u of needAccount) await enqueue(deps.db, 'salary_account.provision', { userId: u.id }, { dedupeKey: `provision:${u.id}:tick:${hourBucket}` });
  stats.provisioningRetried = needAccount.length;

  // 6. Calendar notices (once per user per day/period thanks to dedupe keys).
  const users = await deps.db.user.findMany({
    where: { kycStatus: 'APPROVED', closedAt: null, salaryAccount: { status: 'ACTIVE' } },
    select: { id: true, timezone: true, expectedSalaryDay: true },
  });
  let notices = 0;
  for (const u of users) {
    const today = zonedParts(now, u.timezone);
    const period = cyclePeriod(now, u.timezone);
    if (u.expectedSalaryDay) {
      const tomorrow = todayIso(new Date(now.getTime() + 24 * 3_600_000), u.timezone);
      if (nextExpectedSalaryDate(now, u.timezone, u.expectedSalaryDay) === tomorrow) {
        const activeRules = await deps.db.splitRule.count({ where: { userId: u.id, status: 'ACTIVE', deletedAt: null } });
        if (activeRules > 0 && (await notify(deps.db, {
          userId: u.id,
          type: 'SPLIT_UPCOMING',
          title: 'Split scheduled for tomorrow',
          body: `Your salary is expected tomorrow (${tomorrow}). When it arrives, your ${activeRules} active rule(s) will run automatically.`,
          dedupeKey: `upcoming:${u.id}:${tomorrow}`,
          mandatory: false,
        }))) notices++;
      }
      const expected = expectedSalaryDate(today.year, today.month, u.expectedSalaryDay);
      if (today.day > expected.day) {
        const received = await deps.db.salaryPayment.count({ where: { userId: u.id, cyclePeriod: period } });
        if (received === 0 && (await notify(deps.db, {
          userId: u.id,
          type: 'SALARY_AWAITED',
          title: 'Salary still awaited',
          body: `Your salary was expected on day ${expected.day} of this month but has not arrived yet. Nothing has been split.`,
          dedupeKey: `awaited:${u.id}:${period}`,
          mandatory: false,
        }))) notices++;
      }
    }
    if (today.day === 1) {
      const prev = new Date(Date.UTC(today.year, today.month - 2, 15));
      const prevPeriod = cyclePeriod(prev, 'UTC');
      const execs = await deps.db.splitExecution.findMany({ where: { userId: u.id, cyclePeriod: prevPeriod } });
      if (execs.length > 0) {
        const w = execs.reduce((s, e) => s + e.toWalletsKobo, 0n);
        const b = execs.reduce((s, e) => s + e.toBeneficiariesKobo, 0n);
        if (await notify(deps.db, {
          userId: u.id,
          type: 'MONTHLY_SUMMARY',
          title: `Your ${prevPeriod} split summary`,
          body: `In ${prevPeriod} PaySplit ran ${execs.length} split(s): ${formatNaira(w)} to wallets and ${formatNaira(b)} to beneficiaries.`,
          dedupeKey: `summary:${u.id}:${prevPeriod}`,
          email: true,
        })) notices++;
      }
    }
  }
  stats.notices = notices;
  deps.kickWorker();
  return stats;
}
