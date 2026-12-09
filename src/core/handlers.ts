import type { Deps } from './deps.js';
import type { JobHandler } from './jobs.js';
import { sendNotificationEmail } from './notifications.js';
import { provisionSalaryAccount, verifyPayin } from './salary.js';
import { executeSplit } from './splits.js';
import { reconcileTransfer, sendTransfer } from './transfers.js';
import { processWebhookEvent } from './webhooks.js';

export function jobHandlers(deps: Deps): Record<string, JobHandler> {
  return {
    'webhook.process': (p) => processWebhookEvent(deps, String(p.webhookEventId)),
    'split.auto': async (p) => {
      const payment = await deps.db.salaryPayment.findUnique({ where: { id: String(p.salaryPaymentId) } });
      if (!payment) return;
      await executeSplit(deps, {
        userId: payment.userId,
        trigger: 'AUTO',
        salaryPaymentId: payment.id,
        idempotencyKey: `auto:${payment.id}`,
        initiatedBy: null,
      });
    },
    'transfer.send': (p, job) => sendTransfer(deps, String(p.transactionId), job.attempts),
    'transfer.reconcile': (p) => reconcileTransfer(deps, String(p.transactionId)),
    'salary_account.provision': (p) => provisionSalaryAccount(deps, String(p.userId)),
    'payin.verify': (p) => verifyPayin(deps, String(p.reference)),
    'email.send': (p) => sendNotificationEmail(deps.db, deps.email, String(p.dedupeKey)),
  };
}
