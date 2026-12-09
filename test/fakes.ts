/**
 * In-memory provider fakes used ONLY by the automated tests. The running service always
 * uses the real sandbox adapters (Supabase, Flutterwave, Paystack, Resend).
 */
import { createHmac, randomUUID } from 'node:crypto';
import { AppError, ProviderError } from '../src/lib/errors.js';
import type {
  AuthIdentity,
  AuthProvider,
  EmailProvider,
  KycCheckInput,
  KycCheckResult,
  KycProvider,
  PaymentEvent,
  PaymentProvider,
  TransferResult,
} from '../src/ports/index.js';

export class FakeAuth implements AuthProvider {
  readonly name = 'fake-auth';
  users = new Map<string, { authId: string; email: string; password: string; verified: boolean }>();

  async signUp(i: { email: string; password: string }) {
    if (this.users.has(i.email)) throw new AppError(409, 'EMAIL_TAKEN', 'taken');
    const authId = randomUUID();
    this.users.set(i.email, { authId, email: i.email, password: i.password, verified: false });
    return { authId, emailVerified: false };
  }
  verify(email: string) {
    this.users.get(email)!.verified = true;
  }
  async signIn(i: { email: string; password: string }) {
    const u = this.users.get(i.email);
    if (!u || u.password !== i.password) throw new AppError(401, 'INVALID_CREDENTIALS', 'bad');
    if (!u.verified) throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'verify');
    return { session: { accessToken: `tok:${u.authId}`, refreshToken: `ref:${u.authId}`, expiresIn: 3600, tokenType: 'bearer' as const }, identity: this.identity(u) };
  }
  private identity(u: { authId: string; email: string; verified: boolean }): AuthIdentity {
    return { authId: u.authId, email: u.email, emailVerified: u.verified };
  }
  async refresh(t: string) {
    const u = [...this.users.values()].find((x) => `ref:${x.authId}` === t);
    if (!u) throw new AppError(401, 'UNAUTHORIZED', 'no');
    return { session: { accessToken: `tok:${u.authId}`, refreshToken: t, expiresIn: 3600, tokenType: 'bearer' as const }, identity: this.identity(u) };
  }
  async signOut() {}
  async resendVerification() {}
  async verifyEmail(): Promise<AuthIdentity> {
    throw new Error('not used');
  }
  async sendPasswordReset() {}
  async resetPassword(): Promise<AuthIdentity> {
    throw new Error('not used');
  }
  async changePassword() {}
  async verifyAccessToken(token: string) {
    const u = [...this.users.values()].find((x) => `tok:${x.authId}` === token);
    if (!u) throw new AppError(401, 'UNAUTHORIZED', 'bad token');
    return this.identity(u);
  }
}

export class FakeKyc implements KycProvider {
  readonly name = 'fake-kyc';
  readonly requires = { selfie: true, bankAccount: false, idTypes: ['BVN', 'NIN'] as ('BVN' | 'NIN')[] };
  /** idNumber -> name on record. */
  records = new Map<string, { first: string; last: string }>([['22222222222', { first: 'Ada', last: 'Obi' }]]);
  livenessFailFor = new Set<string>();
  faceFailFor = new Set<string>();
  down = false;
  supports(c: string) {
    return c === 'NG';
  }
  async verify(i: KycCheckInput): Promise<KycCheckResult> {
    if (this.down) throw new ProviderError('fake-kyc', 'down', true);
    const rec = this.records.get(i.idNumber);
    return {
      provider: this.name,
      providerReference: randomUUID(),
      idFound: !!rec,
      idFirstName: rec?.first ?? null,
      idLastName: rec?.last ?? null,
      livenessPassed: !this.livenessFailFor.has(i.idNumber),
      faceMatchPassed: !!rec && !this.faceFailFor.has(i.idNumber),
      needsReview: false,
      reason: rec ? null : 'not found',
    };
  }
}

type Behaviour = 'success' | 'pending' | 'fail' | 'timeout-then-exists' | 'timeout-not-sent';

export const WEBHOOK_SECRET = 'fake-webhook-secret';

export class FakePayments implements PaymentProvider {
  readonly name = 'paystack'; // routes webhooks through /v1/webhooks/paystack in tests
  readonly isTestMode = true;
  /** Behaviour of the NEXT transfers, consumed in order (default success). */
  behaviours: Behaviour[] = [];
  /** Behaviour for transfers of a specific amount (takes precedence over the queue). */
  byAmount = new Map<bigint, Behaviour>();
  transfers = new Map<string, { amount: bigint; status: TransferResult['status']; calls: number }>();
  initiateCalls = 0;
  payins = new Map<string, { amount: bigint; email: string; metadata: Record<string, string> }>();

  async listBanks() {
    return [{ name: 'Test Bank', code: '001' }, { name: 'Access Bank', code: '044' }];
  }
  async resolveAccount(i: { accountNumber: string }) {
    return { accountName: i.accountNumber === '0000000000' ? 'MAMA OBI' : 'JOHN OBI' };
  }
  async createCustomer() {
    return { customerId: `CUS_${randomUUID().slice(0, 8)}` };
  }
  async provisionVirtualAccount() {
    return { status: 'ACTIVE' as const, accountNumber: String(Math.floor(1e9 + Math.random() * 9e9)), accountName: 'PAYSPLIT/ADA OBI', bankName: 'Test Bank', providerRef: '1' };
  }
  async createRecipient() {
    return { recipientId: `RCP_${randomUUID().slice(0, 8)}` };
  }
  async initiateTransfer(i: { reference: string; amountKobo: bigint }): Promise<TransferResult> {
    this.initiateCalls++;
    const existing = this.transfers.get(i.reference);
    if (existing) {
      existing.calls++;
      return { status: existing.status as TransferResult['status'], providerTransferId: `TRF_${i.reference}`, reason: null };
    }
    const b = this.byAmount.get(i.amountKobo) ?? this.behaviours.shift() ?? 'success';
    if (b === 'timeout-not-sent') throw new ProviderError('fake-pay', 'request timed out', true);
    const status = b === 'fail' ? 'FAILED' : b === 'pending' ? 'PENDING' : 'SUCCESS';
    this.transfers.set(i.reference, { amount: i.amountKobo, status, calls: 1 });
    if (b === 'timeout-then-exists') throw new ProviderError('fake-pay', 'request timed out', true);
    return { status, providerTransferId: `TRF_${i.reference}`, reason: b === 'fail' ? 'Account closed' : null };
  }
  async verifyTransfer(reference: string): Promise<TransferResult> {
    const t = this.transfers.get(reference);
    if (!t) return { status: 'NOT_FOUND', providerTransferId: null, reason: null };
    return { status: t.status, providerTransferId: `TRF_${reference}`, reason: t.status === 'FAILED' ? 'Account closed' : null };
  }
  sign(raw: string) {
    return createHmac('sha512', WEBHOOK_SECRET).update(raw).digest('hex');
  }
  verifyWebhookSignature(raw: string, sig: string | undefined) {
    return !!sig && sig === this.sign(raw);
  }
  parseWebhook(payload: unknown): PaymentEvent {
    const p = payload as { event: string; data: Record<string, any> };
    if (p.event === 'charge.success')
      return {
        kind: 'PAYIN_SUCCESS',
        eventKey: `fake:charge.success:${p.data.reference}`,
        providerReference: p.data.reference,
        amountKobo: BigInt(p.data.amount),
        currency: 'NGN',
        channel: 'dedicated_nuban',
        customerId: null,
        receiverAccountNumber: p.data.account_number ?? null,
        metadata: p.data.metadata ?? {},
        paidAt: new Date(),
      };
    if (p.event.startsWith('transfer.'))
      return {
        kind: 'TRANSFER_UPDATE',
        eventKey: `fake:${p.event}:${p.data.reference}`,
        reference: p.data.reference,
        status: p.event === 'transfer.success' ? 'SUCCESS' : p.event === 'transfer.failed' ? 'FAILED' : 'REVERSED',
        providerTransferId: null,
        reason: p.data.reason ?? null,
      };
    return { kind: 'IGNORED', eventKey: `fake:${p.event}:${randomUUID()}`, eventType: p.event };
  }
  async simulatePayin(i: { reference: string; amountKobo: bigint; email: string; metadata: Record<string, string> }) {
    this.payins.set(i.reference, { amount: i.amountKobo, email: i.email, metadata: i.metadata });
    return { reference: i.reference };
  }
  async verifyPayin(reference: string): Promise<PaymentEvent | null> {
    const p = this.payins.get(reference);
    if (!p) return null;
    return { kind: 'PAYIN_SUCCESS', eventKey: `fake:charge.success:${reference}`, providerReference: reference, amountKobo: p.amount, currency: 'NGN', channel: 'card', customerId: null, receiverAccountNumber: null, metadata: p.metadata, paidAt: new Date() };
  }
}

export class FakeEmail implements EmailProvider {
  readonly name = 'fake-email';
  sent: { to: string; subject: string }[] = [];
  async send(i: { to: string; subject: string }) {
    this.sent.push({ to: i.to, subject: i.subject });
  }
}
