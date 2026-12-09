/**
 * Webhook intake: verify signature -> store once (unique event key) -> process in a job.
 * Storing before processing means a provider retry or a crash mid-processing never loses
 * or double-applies an event; processing itself is idempotent as well.
 */
import type { Prisma } from '@prisma/client';
import type { Deps } from './deps.js';
import { enqueue } from './jobs.js';
import { ingestPayin, onVirtualAccountAssigned } from './salary.js';
import { applyTransferUpdate } from './transfers.js';

export async function receivePaymentWebhook(deps: Deps, rawBody: string, signature: string | undefined): Promise<{ accepted: boolean; duplicate: boolean }> {
  if (!deps.payments.verifyWebhookSignature(rawBody, signature)) return { accepted: false, duplicate: false };
  const payload = JSON.parse(rawBody) as unknown;
  const event = deps.payments.parseWebhook(payload);
  const stored = await deps.db.$transaction(async (tx) => {
    const r = await tx.webhookEvent.createMany({
      data: [{ provider: deps.payments.name, eventKey: event.eventKey, eventType: event.kind === 'IGNORED' ? event.eventType : event.kind, payload: payload as Prisma.InputJsonValue }],
      skipDuplicates: true,
    });
    if (r.count === 0) return false;
    const row = await tx.webhookEvent.findUniqueOrThrow({ where: { eventKey: event.eventKey } });
    await enqueue(tx, 'webhook.process', { webhookEventId: row.id }, { dedupeKey: `webhook:${row.id}` });
    return true;
  });
  if (stored) deps.kickWorker();
  return { accepted: true, duplicate: !stored };
}

export async function processWebhookEvent(deps: Deps, webhookEventId: string): Promise<void> {
  const row = await deps.db.webhookEvent.findUnique({ where: { id: webhookEventId } });
  if (!row || row.processedAt) return;
  const event = deps.payments.parseWebhook(row.payload);
  switch (event.kind) {
    case 'PAYIN_SUCCESS':
      await ingestPayin(deps, event);
      break;
    case 'TRANSFER_UPDATE':
      await applyTransferUpdate(deps, { reference: event.reference, status: event.status, providerTransferId: event.providerTransferId, reason: event.reason, source: 'webhook' });
      break;
    case 'VIRTUAL_ACCOUNT_ASSIGNED':
      await onVirtualAccountAssigned(deps, event);
      break;
    case 'IGNORED':
      break;
  }
  await deps.db.webhookEvent.update({ where: { id: row.id }, data: { processedAt: new Date() } });
}
