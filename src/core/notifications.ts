/**
 * In-app notifications + transactional email. Each notification has a dedupe key so the
 * same event (e.g. a webhook delivered twice) never notifies twice. Email is sent by a
 * background job after the surrounding transaction commits.
 */
import type { Db, Tx } from '../db.js';
import type { EmailProvider } from '../ports/index.js';
import { enqueue } from './jobs.js';

export type NotificationType =
  | 'WELCOME'
  | 'KYC_RESULT'
  | 'SALARY_ACCOUNT_READY'
  | 'SALARY_RECEIVED'
  | 'SALARY_AWAITED'
  | 'SPLIT_UPCOMING'
  | 'SPLIT_EXECUTED'
  | 'INSUFFICIENT_FUNDS'
  | 'TRANSFER_RECEIPT'
  | 'TRANSFER_FAILED'
  | 'TRANSFER_RETRYING'
  | 'TRANSFER_REVERSED'
  | 'MONTHLY_SUMMARY'
  | 'SECURITY_LOGIN';

export interface NotifyInput {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  dedupeKey: string;
  email?: boolean;
  mandatory?: boolean;
}

export async function notify(db: Db | Tx, n: NotifyInput): Promise<boolean> {
  const r = await db.notification.createMany({
    data: [
      {
        userId: n.userId,
        type: n.type,
        title: n.title,
        body: n.body,
        dedupeKey: n.dedupeKey,
        mandatory: n.mandatory ?? true,
        emailStatus: n.email ? 'QUEUED' : 'NONE',
      },
    ],
    skipDuplicates: true,
  });
  if (r.count === 1 && n.email) {
    await enqueue(db, 'email.send', { dedupeKey: n.dedupeKey }, { dedupeKey: `email:${n.dedupeKey}`, maxAttempts: 5 });
  }
  return r.count === 1;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export async function sendNotificationEmail(db: Db, email: EmailProvider, dedupeKey: string): Promise<void> {
  const n = await db.notification.findUnique({ where: { dedupeKey }, include: { user: true } });
  if (!n || n.emailStatus === 'SENT') return;
  try {
    await email.send({
      to: n.user.email,
      subject: `PaySplit: ${n.title}`,
      text: `Hi ${n.user.firstName},\n\n${n.body}\n\nPaySplit`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:520px">
        <h2 style="margin:0 0 12px">${escapeHtml(n.title)}</h2>
        <p>Hi ${escapeHtml(n.user.firstName)},</p>
        <p>${escapeHtml(n.body).replace(/\n/g, '<br>')}</p>
        <p style="color:#666;font-size:12px">You are receiving this because of activity on your PaySplit account.</p>
      </div>`,
      idempotencyKey: dedupeKey,
    });
    await db.notification.update({ where: { id: n.id }, data: { emailStatus: 'SENT' } });
  } catch (err) {
    await db.notification.update({ where: { id: n.id }, data: { emailStatus: 'FAILED' } });
    throw err;
  }
}
