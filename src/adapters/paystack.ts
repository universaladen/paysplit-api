/**
 * Paystack adapter (test mode). Implements PaymentProvider:
 *  - Dedicated Virtual Accounts as the per-user salary account (collection account).
 *  - Transfers to beneficiaries, idempotent on our `reference`.
 *  - Webhooks verified with HMAC-SHA512 over the raw body.
 *  - Test pay-in: a test-mode charge carrying our metadata, which Paystack confirms with
 *    the same `charge.success` webhook as a real credit.
 * Docs: https://paystack.com/docs/api/
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ProviderError } from '../lib/errors.js';
import type { Bank, PaymentEvent, PaymentProvider, TransferResult, VirtualAccount } from '../ports/index.js';
import { extractMessage, providerFetch } from './http.js';

interface PsResponse<T> {
  status: boolean;
  message: string;
  data: T;
}

const P = 'paystack';

export class PaystackProvider implements PaymentProvider {
  readonly name = P;
  readonly isTestMode: boolean;

  constructor(
    private readonly secretKey: string,
    private readonly baseUrl: string,
    private readonly preferredBank: string,
  ) {
    this.isTestMode = secretKey.startsWith('sk_test_');
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<PsResponse<T> & { httpStatus: number }> {
    const { status, body: res } = await providerFetch<PsResponse<T>>(P, `${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { ...(res as PsResponse<T>), httpStatus: status };
  }

  private ok<T>(r: PsResponse<T> & { httpStatus: number }): T {
    if (r.httpStatus >= 400 || !r.status) throw new ProviderError(P, extractMessage(r), false, r.httpStatus);
    return r.data;
  }

  async listBanks(): Promise<Bank[]> {
    const data = this.ok(await this.call<{ name: string; code: string; active: boolean }[]>('GET', '/bank?country=nigeria&perPage=100'));
    return data.filter((b) => b.active !== false).map((b) => ({ name: b.name, code: b.code }));
  }

  async resolveAccount(input: { accountNumber: string; bankCode: string }) {
    const data = this.ok(
      await this.call<{ account_name: string }>('GET', `/bank/resolve?account_number=${encodeURIComponent(input.accountNumber)}&bank_code=${encodeURIComponent(input.bankCode)}`),
    );
    return { accountName: data.account_name };
  }

  async createCustomer(input: { email: string; firstName: string; lastName: string; phone: string | null }) {
    const data = this.ok(
      await this.call<{ customer_code: string }>('POST', '/customer', {
        email: input.email,
        first_name: input.firstName,
        last_name: input.lastName,
        phone: input.phone ?? undefined,
      }),
    );
    return { customerId: data.customer_code };
  }

  async provisionVirtualAccount(input: { customerId: string }): Promise<VirtualAccount> {
    // Reuse an existing account for this customer if one was already assigned.
    const existing = await this.call<{ customer: { customer_code: string }; account_number: string; account_name: string; bank: { name: string }; id: number; active: boolean }[]>(
      'GET',
      `/dedicated_account?customer=${encodeURIComponent(input.customerId)}`,
    );
    const found = existing.status && Array.isArray(existing.data) ? existing.data.find((a) => a.active) : undefined;
    if (found) return { status: 'ACTIVE', accountNumber: found.account_number, accountName: found.account_name, bankName: found.bank?.name ?? null, providerRef: String(found.id) };

    const data = this.ok(
      await this.call<{ account_number: string; account_name: string; bank: { name: string }; id: number }>('POST', '/dedicated_account', {
        customer: input.customerId,
        preferred_bank: this.preferredBank,
      }),
    );
    return { status: data.account_number ? 'ACTIVE' : 'PENDING', accountNumber: data.account_number ?? null, accountName: data.account_name ?? null, bankName: data.bank?.name ?? null, providerRef: data.id ? String(data.id) : null };
  }

  async createRecipient(input: { name: string; accountNumber: string; bankCode: string }) {
    const data = this.ok(
      await this.call<{ recipient_code: string }>('POST', '/transferrecipient', {
        type: 'nuban',
        name: input.name,
        account_number: input.accountNumber,
        bank_code: input.bankCode,
        currency: 'NGN',
      }),
    );
    return { recipientId: data.recipient_code };
  }

  private mapTransfer(d: { status?: string; transfer_code?: string; reason?: string; fee_charged?: number; failures?: unknown }): TransferResult {
    const s = (d.status ?? '').toLowerCase();
    const status = s === 'success' ? 'SUCCESS' : s === 'failed' || s === 'abandoned' || s === 'rejected' ? 'FAILED' : s === 'reversed' ? 'REVERSED' : 'PENDING';
    return {
      status,
      providerTransferId: d.transfer_code ?? null,
      reason: status === 'FAILED' || status === 'REVERSED' ? d.reason ?? 'Transfer failed' : null,
      feeKobo: d.fee_charged ? BigInt(d.fee_charged) : undefined,
    };
  }

  async initiateTransfer(input: { reference: string; amountKobo: bigint; recipientId: string; reason: string }): Promise<TransferResult> {
    const r = await this.call<{ status: string; transfer_code: string; reason?: string }>('POST', '/transfer', {
      source: 'balance',
      amount: Number(input.amountKobo),
      recipient: input.recipientId,
      reference: input.reference.toLowerCase(),
      reason: input.reason,
      currency: 'NGN',
    });
    if (r.httpStatus >= 400 || !r.status) {
      const msg = extractMessage(r);
      // Same reference already used: the transfer exists; look it up instead of failing.
      if (/duplicate|already/i.test(msg)) return this.verifyTransfer(input.reference);
      throw new ProviderError(P, msg, false, r.httpStatus);
    }
    return this.mapTransfer(r.data);
  }

  async verifyTransfer(reference: string): Promise<TransferResult> {
    const r = await this.call<{ status: string; transfer_code: string; reason?: string; fee_charged?: number }>('GET', `/transfer/verify/${encodeURIComponent(reference.toLowerCase())}`);
    if (r.httpStatus === 404 || (!r.status && /not found/i.test(r.message ?? ''))) return { status: 'NOT_FOUND', providerTransferId: null, reason: null };
    return this.mapTransfer(this.ok(r));
  }

  verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean {
    if (!signature) return false;
    const expected = createHmac('sha512', this.secretKey).update(rawBody).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  parseWebhook(payload: unknown): PaymentEvent {
    const p = payload as { event?: string; data?: Record<string, any> };
    const event = p.event ?? 'unknown';
    const d = p.data ?? {};
    if (event === 'charge.success') return this.payinEvent(d, `paystack:charge.success:${d.reference}`);
    if (event === 'transfer.success' || event === 'transfer.failed' || event === 'transfer.reversed') {
      const status = event === 'transfer.success' ? 'SUCCESS' : event === 'transfer.failed' ? 'FAILED' : 'REVERSED';
      return {
        kind: 'TRANSFER_UPDATE',
        eventKey: `paystack:${event}:${d.reference}`,
        reference: String(d.reference ?? '').toUpperCase(),
        status,
        providerTransferId: d.transfer_code ?? null,
        reason: status === 'SUCCESS' ? null : d.reason ?? d.gateway_response ?? null,
      };
    }
    if (event === 'dedicatedaccount.assign.success') {
      const acc = d.dedicated_account ?? {};
      return {
        kind: 'VIRTUAL_ACCOUNT_ASSIGNED',
        eventKey: `paystack:${event}:${d.customer?.customer_code}:${acc.account_number}`,
        customerId: d.customer?.customer_code,
        account: { status: 'ACTIVE', accountNumber: acc.account_number ?? null, accountName: acc.account_name ?? null, bankName: acc.bank?.name ?? null, providerRef: acc.id ? String(acc.id) : null },
      };
    }
    return { kind: 'IGNORED', eventKey: `paystack:${event}:${d.reference ?? d.id ?? Date.now()}`, eventType: event };
  }

  private payinEvent(d: Record<string, any>, eventKey: string): PaymentEvent {
    let metadata: Record<string, unknown> = {};
    if (d.metadata && typeof d.metadata === 'object') metadata = d.metadata;
    else if (typeof d.metadata === 'string') {
      try {
        metadata = JSON.parse(d.metadata);
      } catch {
        /* ignore */
      }
    }
    return {
      kind: 'PAYIN_SUCCESS',
      eventKey,
      providerReference: String(d.reference),
      amountKobo: BigInt(d.amount ?? 0),
      currency: String(d.currency ?? 'NGN'),
      channel: String(d.channel ?? 'unknown'),
      customerId: d.customer?.customer_code ?? null,
      receiverAccountNumber: d.authorization?.receiver_bank_account_number ?? null,
      metadata,
      paidAt: new Date(d.paid_at ?? d.paidAt ?? Date.now()),
    };
  }

  async simulatePayin(input: { reference: string; amountKobo: bigint; email: string; metadata: Record<string, string> }) {
    if (!this.isTestMode) throw new ProviderError(P, 'simulatePayin requires a test secret key', false);
    // Paystack's published test card (test mode only); no real money moves.
    let r = await this.call<{ status: string; reference: string; display_text?: string }>('POST', '/charge', {
      email: input.email,
      amount: Number(input.amountKobo),
      reference: input.reference,
      metadata: input.metadata,
      card: { number: '4084084084084081', cvv: '408', expiry_month: '12', expiry_year: '2030' },
      pin: '0000',
    });
    for (let i = 0; i < 3 && r.status && r.data?.status && r.data.status !== 'success'; i++) {
      const s = r.data.status;
      if (s === 'send_pin') r = await this.call('POST', '/charge/submit_pin', { pin: '0000', reference: input.reference });
      else if (s === 'send_otp') r = await this.call('POST', '/charge/submit_otp', { otp: '123456', reference: input.reference });
      else if (s === 'send_phone') r = await this.call('POST', '/charge/submit_phone', { phone: '08012345678', reference: input.reference });
      else if (s === 'send_birthday') r = await this.call('POST', '/charge/submit_birthday', { birthday: '1990-01-01', reference: input.reference });
      else break;
    }
    if (r.httpStatus >= 400 || !r.status) throw new ProviderError(P, extractMessage(r), false, r.httpStatus);
    if (r.data?.status === 'failed') throw new ProviderError(P, `test charge failed: ${r.data.display_text ?? r.message}`, false);
    return { reference: input.reference };
  }

  async verifyPayin(reference: string): Promise<PaymentEvent | null> {
    const r = await this.call<Record<string, any>>('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
    if (!r.status || !r.data || r.data.status !== 'success') return null;
    // Same event key as the webhook so whichever arrives first wins and the other is a no-op.
    return this.payinEvent(r.data, `paystack:charge.success:${reference}`);
  }
}
