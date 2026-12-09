/**
 * Flutterwave adapter (test mode). Implements PaymentProvider:
 *  - Static virtual account per user as the salary (collection) account.
 *  - Bank transfers to beneficiaries, idempotent on our `reference`.
 *  - Webhooks verified with the dashboard "secret hash" (verif-hash header, or the
 *    HMAC-SHA256 `flutterwave-signature` header on newer integrations).
 *  - Test pay-in: an encrypted test-card charge carrying our metadata, confirmed by the same
 *    `charge.completed` event as a real credit.
 * Amounts: Flutterwave uses naira with decimals; we convert to/from integer kobo at the edge.
 * Docs: https://developer.flutterwave.com/v3.0/reference
 */
import { createCipheriv, createHmac, timingSafeEqual } from 'node:crypto';
import { ProviderError } from '../lib/errors.js';
import type { Bank, PaymentEvent, PaymentProvider, TransferResult, VirtualAccount } from '../ports/index.js';
import { extractMessage, providerFetch } from './http.js';

const P = 'flutterwave';

interface FlwResponse<T> {
  status: 'success' | 'error';
  message: string;
  data: T;
  meta?: Record<string, any>;
}

export const koboToNaira = (k: bigint): number => Number(k) / 100;
export function nairaToKobo(n: number | string): bigint {
  const [whole, frac = ''] = String(n).split('.');
  const neg = whole!.startsWith('-');
  const w = BigInt(whole!.replace('-', '') || '0');
  const f = BigInt((frac + '00').slice(0, 2));
  const k = w * 100n + f;
  return neg ? -k : k;
}

/** The sandbox prefixes customer emails as "ravesb_<hex>_<email>"; strip it so the email matches our user. */
export const normaliseEmail = (email: string) => email.toLowerCase().replace(/^ravesb_[a-z0-9]+_/, '');

const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class FlutterwaveProvider implements PaymentProvider {
  readonly name = P;
  readonly isTestMode: boolean;

  constructor(
    private readonly secretKey: string,
    private readonly encryptionKey: string,
    private readonly webhookHash: string,
    private readonly opts: {
      baseUrl: string;
      /** Test mode only: BVN used to create static virtual accounts in the sandbox. */
      sandboxBvn: string;
      /** Test mode only: reference suffix that makes sandbox transfers settle successfully. */
      testTransferSuffix: string;
      callbackBaseUrl: string;
      /** Optional second name-enquiry source, used only when Flutterwave's lookup is unavailable (5xx). */
      nameEnquiryFallback?: (input: { accountNumber: string; bankCode: string }) => Promise<{ accountName: string }>;
    },
  ) {
    this.isTestMode = secretKey.startsWith('FLWSECK_TEST');
  }

  private async call<T>(method: string, path: string, body?: unknown) {
    const { status, body: res } = await providerFetch<FlwResponse<T>>(P, `${this.opts.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: 30_000,
    });
    return { ...(res as FlwResponse<T>), httpStatus: status };
  }

  private ok<T>(r: FlwResponse<T> & { httpStatus: number }): T {
    if (r.httpStatus >= 400 || r.status !== 'success') throw new ProviderError(P, extractMessage(r), false, r.httpStatus);
    return r.data;
  }

  /** Our references are uppercase; in test mode a suffix tells the sandbox how to settle. */
  private toProviderRef(reference: string) {
    return this.isTestMode && this.opts.testTransferSuffix ? `${reference}${this.opts.testTransferSuffix}` : reference;
  }
  private fromProviderRef(ref: string) {
    const s = this.opts.testTransferSuffix;
    return s && ref.endsWith(s) ? ref.slice(0, -s.length) : ref;
  }

  async listBanks(): Promise<Bank[]> {
    const data = this.ok(await this.call<{ code: string; name: string }[]>('GET', '/banks/NG'));
    return data.map((b) => ({ name: b.name, code: b.code })).sort((a, b) => a.name.localeCompare(b.name));
  }

  async resolveAccount(input: { accountNumber: string; bankCode: string }) {
    let r: FlwResponse<{ account_name: string }> & { httpStatus: number };
    try {
      r = await this.call<{ account_name: string }>('POST', '/accounts/resolve', { account_number: input.accountNumber, account_bank: input.bankCode });
    } catch (err) {
      if (this.opts.nameEnquiryFallback && err instanceof ProviderError && err.retryable) return this.opts.nameEnquiryFallback(input);
      throw err;
    }
    // The Flutterwave sandbox name enquiry is often down (HTTP 503); fall back to the second source.
    if (r.httpStatus >= 500 && this.opts.nameEnquiryFallback) return this.opts.nameEnquiryFallback(input);
    return { accountName: this.ok(r).account_name };
  }

  /** Flutterwave has no customer object for virtual accounts; the customer's email identifies them on credits. */
  async createCustomer(input: { email: string }) {
    return { customerId: input.email.toLowerCase() };
  }

  async provisionVirtualAccount(input: { customerId: string; firstName?: string; lastName?: string; phone?: string | null }): Promise<VirtualAccount> {
    const data = this.ok(
      await this.call<{ account_number: string; bank_name: string; order_ref: string; flw_ref: string; note?: string }>('POST', '/virtual-account-numbers', {
        email: input.customerId,
        is_permanent: true,
        bvn: this.opts.sandboxBvn,
        tx_ref: `PS-VA-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        firstname: input.firstName,
        lastname: input.lastName,
        phonenumber: input.phone ?? undefined,
        narration: `PaySplit ${input.firstName ?? ''} ${input.lastName ?? ''}`.trim(),
        currency: 'NGN',
      }),
    );
    return {
      status: data.account_number ? 'ACTIVE' : 'PENDING',
      accountNumber: data.account_number ?? null,
      // The response `note` is a payment instruction, not the account holder name.
      accountName: `PaySplit ${input.firstName ?? ''} ${input.lastName ?? ''}`.replace(/\s+/g, ' ').trim(),
      bankName: data.bank_name ?? null,
      providerRef: data.order_ref ?? data.flw_ref ?? null,
    };
  }

  /** Transfers carry bank details directly; no stored recipient (and no account number kept at the provider by us). */
  async createRecipient(input: { bankCode: string }) {
    return { recipientId: `flw:${input.bankCode}` };
  }

  private mapTransfer(d: { id?: number; status?: string; complete_message?: string; fee?: number }): TransferResult {
    const s = (d.status ?? '').toUpperCase();
    const status = s === 'SUCCESSFUL' ? 'SUCCESS' : s === 'FAILED' ? 'FAILED' : 'PENDING';
    return {
      status,
      providerTransferId: d.id ? String(d.id) : null,
      reason: status === 'FAILED' ? d.complete_message || 'Transfer failed' : null,
      feeKobo: d.fee ? nairaToKobo(d.fee) : undefined,
    };
  }

  async initiateTransfer(input: { reference: string; amountKobo: bigint; recipientId: string; reason: string; bank?: { code: string; accountNumber: string; accountName: string } }): Promise<TransferResult> {
    if (!input.bank) throw new ProviderError(P, 'bank details are required for Flutterwave transfers', false);
    const r = await this.call<{ id: number; status: string; complete_message?: string; reference: string }>('POST', '/transfers', {
      account_bank: input.bank.code,
      account_number: input.bank.accountNumber,
      amount: koboToNaira(input.amountKobo),
      narration: input.reason.slice(0, 80),
      currency: 'NGN',
      debit_currency: 'NGN',
      reference: this.toProviderRef(input.reference),
      callback_url: `${this.opts.callbackBaseUrl}/v1/webhooks/flutterwave`,
    });
    if (r.httpStatus >= 400 || r.status !== 'success') {
      const msg = extractMessage(r);
      // Reference already used: the transfer exists, so look it up instead of failing.
      if (/duplicate|already|exists/i.test(msg)) return this.verifyTransfer(input.reference);
      throw new ProviderError(P, msg, false, r.httpStatus);
    }
    return this.mapTransfer(r.data);
  }

  async verifyTransfer(reference: string): Promise<TransferResult> {
    const ref = this.toProviderRef(reference);
    const r = await this.call<{ id: number; reference: string; status: string; complete_message?: string; fee?: number }[]>('GET', `/transfers?reference=${encodeURIComponent(ref)}`);
    if (r.httpStatus >= 400 || r.status !== 'success') throw new ProviderError(P, extractMessage(r), r.httpStatus >= 500, r.httpStatus);
    const hit = (r.data ?? []).find((t) => t.reference === ref);
    if (!hit) return { status: 'NOT_FOUND', providerTransferId: null, reason: null };
    return this.mapTransfer(hit);
  }

  /**
   * `signature` is passed as "hmac:<flutterwave-signature header>" or "hash:<verif-hash header>".
   */
  verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean {
    if (!signature || !this.webhookHash) return false;
    if (signature.startsWith('hmac:')) {
      const expected = createHmac('sha256', this.webhookHash).update(rawBody).digest('base64');
      return safeEq(expected, signature.slice(5));
    }
    if (signature.startsWith('hash:')) return safeEq(this.webhookHash, signature.slice(5));
    return false;
  }

  parseWebhook(payload: unknown): PaymentEvent {
    const p = payload as { event?: string; 'event.type'?: string; type?: string; data?: Record<string, any>; meta_data?: Record<string, unknown> };
    const event = p.event ?? p.type ?? 'unknown';
    const d = p.data ?? {};
    if (event === 'charge.completed') {
      if (String(d.status).toLowerCase() !== 'successful') return { kind: 'IGNORED', eventKey: `flutterwave:charge.${d.status}:${d.tx_ref ?? d.id}`, eventType: `charge.${d.status}` };
      return this.payinEvent(d, (p.meta_data ?? d.meta ?? {}) as Record<string, unknown>);
    }
    if (event === 'transfer.completed') {
      const s = String(d.status).toUpperCase();
      const status = s === 'SUCCESSFUL' ? 'SUCCESS' : s === 'FAILED' ? 'FAILED' : null;
      if (!status) return { kind: 'IGNORED', eventKey: `flutterwave:transfer.${s}:${d.reference}`, eventType: `transfer.${s}` };
      return {
        kind: 'TRANSFER_UPDATE',
        eventKey: `flutterwave:transfer.completed:${d.reference}:${s}`,
        reference: this.fromProviderRef(String(d.reference ?? '')),
        status,
        providerTransferId: d.id ? String(d.id) : null,
        reason: status === 'FAILED' ? d.complete_message ?? null : null,
      };
    }
    return { kind: 'IGNORED', eventKey: `flutterwave:${event}:${d.id ?? d.reference ?? Date.now()}`, eventType: event };
  }

  private payinEvent(d: Record<string, any>, meta: Record<string, unknown>): PaymentEvent {
    return {
      kind: 'PAYIN_SUCCESS',
      eventKey: `flutterwave:charge.completed:${d.tx_ref}`,
      providerReference: String(d.tx_ref),
      amountKobo: nairaToKobo(d.amount ?? 0),
      currency: String(d.currency ?? 'NGN'),
      channel: String(d.payment_type ?? 'unknown'),
      customerId: d.customer?.email ? normaliseEmail(String(d.customer.email)) : null,
      receiverAccountNumber: null,
      metadata: meta,
      paidAt: new Date(d.created_at ?? Date.now()),
    };
  }

  /** 3DES-24 (ECB) encryption Flutterwave requires for direct card charges. */
  private encrypt(payload: object): string {
    const cipher = createCipheriv('des-ede3', Buffer.from(this.encryptionKey, 'utf8').subarray(0, 24), null);
    return Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]).toString('base64');
  }

  async simulatePayin(input: { reference: string; amountKobo: bigint; email: string; metadata: Record<string, string> }) {
    if (!this.isTestMode) throw new ProviderError(P, 'simulatePayin requires test keys', false);
    // Flutterwave's published sandbox test card (test mode only); no real money moves.
    const base = {
      card_number: '5531886652142950',
      cvv: '564',
      expiry_month: '09',
      expiry_year: '32',
      currency: 'NGN',
      amount: koboToNaira(input.amountKobo),
      email: input.email,
      tx_ref: input.reference,
      fullname: 'PaySplit Test Payin',
      meta: input.metadata,
    };
    let r = await this.call<Record<string, any>>('POST', '/charges?type=card', { client: this.encrypt(base) });
    if (r.status === 'success' && r.meta?.authorization?.mode === 'pin') {
      r = await this.call('POST', '/charges?type=card', { client: this.encrypt({ ...base, authorization: { mode: 'pin', pin: '3310' } }) });
    }
    if (r.httpStatus >= 400 || r.status !== 'success') throw new ProviderError(P, extractMessage(r), false, r.httpStatus);
    if (r.meta?.authorization?.mode === 'otp' || r.data?.status === 'pending') {
      const v = await this.call<Record<string, any>>('POST', '/validate-charge', { otp: '12345', flw_ref: r.data.flw_ref, type: 'card' });
      if (v.httpStatus >= 400 || v.status !== 'success') throw new ProviderError(P, `test charge validation failed: ${extractMessage(v)}`, false, v.httpStatus);
    }
    return { reference: input.reference };
  }

  async verifyPayin(reference: string): Promise<PaymentEvent | null> {
    const r = await this.call<Record<string, any>>('GET', `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`);
    if (r.status !== 'success' || !r.data || String(r.data.status).toLowerCase() !== 'successful') return null;
    return this.payinEvent(r.data, (r.data.meta ?? {}) as Record<string, unknown>);
  }
}
