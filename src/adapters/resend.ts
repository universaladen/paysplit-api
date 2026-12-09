import { ProviderError } from '../lib/errors.js';
import type { EmailProvider } from '../ports/index.js';
import { extractMessage, providerFetch } from './http.js';

/** Resend transactional email. Idempotency-Key prevents duplicate sends on job retry. */
export class ResendEmailProvider implements EmailProvider {
  readonly name = 'resend';
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(input: { to: string; subject: string; html: string; text: string; idempotencyKey: string }) {
    const { status, body } = await providerFetch('resend', 'https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': input.idempotencyKey.slice(0, 256),
      },
      body: JSON.stringify({ from: this.from, to: [input.to], subject: input.subject, html: input.html, text: input.text }),
    });
    if (status >= 400) throw new ProviderError('resend', extractMessage(body), status === 409 ? false : status >= 500);
  }
}

/** Used only when no email key is configured (local dev): logs instead of sending. */
export class LogEmailProvider implements EmailProvider {
  readonly name = 'log';
  constructor(private readonly log: (o: object, m: string) => void) {}
  async send(input: { to: string; subject: string }) {
    this.log({ to: input.to, subject: input.subject }, 'email (not sent: RESEND_API_KEY missing)');
  }
}
