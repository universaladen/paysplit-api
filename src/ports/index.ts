/**
 * Provider ports. The core (split engine, ledger, scheduler) depends only on these
 * interfaces and never imports a provider SDK. Adapters live in src/adapters.
 */

// ---------- Auth ----------
export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  tokenType: 'bearer';
}

export interface AuthIdentity {
  authId: string;
  email: string;
  emailVerified: boolean;
}

export interface AuthProvider {
  readonly name: string;
  signUp(input: { email: string; password: string; redirectTo: string; metadata: Record<string, string> }): Promise<{ authId: string; emailVerified: boolean }>;
  signIn(input: { email: string; password: string }): Promise<{ session: AuthSession; identity: AuthIdentity }>;
  refresh(refreshToken: string): Promise<{ session: AuthSession; identity: AuthIdentity }>;
  signOut(accessToken: string): Promise<void>;
  resendVerification(email: string, redirectTo: string): Promise<void>;
  verifyEmail(tokenHash: string): Promise<AuthIdentity>;
  sendPasswordReset(email: string, redirectTo: string): Promise<void>;
  /** Completes a reset using the recovery token from the reset email. */
  resetPassword(input: { recoveryToken: string; tokenType: 'access_token' | 'token_hash'; newPassword: string }): Promise<AuthIdentity>;
  changePassword(authId: string, newPassword: string): Promise<void>;
  /** Verifies a bearer token and returns the identity it belongs to. */
  verifyAccessToken(token: string): Promise<AuthIdentity>;
}

// ---------- KYC ----------
export type IdType = 'BVN' | 'NIN';

export interface KycCheckInput {
  country: string;
  idType: IdType;
  idNumber: string;
  /** Required by providers that run liveness / face match. */
  selfieImageBase64?: string;
  /** Required by providers that verify the ID against a bank account (Paystack BVN validation). */
  bankAccount?: { accountNumber: string; bankCode: string };
  email: string;
  firstName: string;
  lastName: string;
}

export interface KycCheckResult {
  provider: string;
  providerReference: string | null;
  idFound: boolean;
  idFirstName: string | null;
  idLastName: string | null;
  /** null = this provider does not run the check. */
  livenessPassed: boolean | null;
  faceMatchPassed: boolean | null;
  /** Provider asked for manual review (not an approval). */
  needsReview: boolean;
  reason: string | null;
}

export interface KycProvider {
  readonly name: string;
  /** What the user must submit for this provider. */
  readonly requires: { selfie: boolean; bankAccount: boolean; idTypes: IdType[] };
  supports(country: string): boolean;
  verify(input: KycCheckInput): Promise<KycCheckResult>;
}

// ---------- Payments ----------
export interface Bank {
  name: string;
  code: string;
}

export interface VirtualAccount {
  status: 'ACTIVE' | 'PENDING';
  accountNumber: string | null;
  accountName: string | null;
  bankName: string | null;
  providerRef: string | null;
}

export type ProviderTransferStatus = 'SUCCESS' | 'PENDING' | 'FAILED' | 'REVERSED' | 'NOT_FOUND';

export interface TransferResult {
  status: ProviderTransferStatus;
  providerTransferId: string | null;
  reason: string | null;
  feeKobo?: bigint;
}

/** Normalized provider events produced by webhook parsing or status verification. */
export type PaymentEvent =
  | {
      kind: 'PAYIN_SUCCESS';
      eventKey: string;
      providerReference: string;
      amountKobo: bigint;
      currency: string;
      channel: string;
      customerId: string | null;
      receiverAccountNumber: string | null;
      metadata: Record<string, unknown>;
      paidAt: Date;
    }
  | {
      kind: 'TRANSFER_UPDATE';
      eventKey: string;
      reference: string;
      status: Exclude<ProviderTransferStatus, 'NOT_FOUND'>;
      providerTransferId: string | null;
      reason: string | null;
    }
  | {
      kind: 'VIRTUAL_ACCOUNT_ASSIGNED';
      eventKey: string;
      customerId: string;
      account: VirtualAccount;
    }
  | { kind: 'IGNORED'; eventKey: string; eventType: string };

export interface PaymentProvider {
  readonly name: string;
  readonly isTestMode: boolean;
  listBanks(): Promise<Bank[]>;
  resolveAccount(input: { accountNumber: string; bankCode: string }): Promise<{ accountName: string }>;
  createCustomer(input: { email: string; firstName: string; lastName: string; phone: string | null }): Promise<{ customerId: string }>;
  provisionVirtualAccount(input: { customerId: string; firstName?: string; lastName?: string; phone?: string | null }): Promise<VirtualAccount>;
  createRecipient(input: { name: string; accountNumber: string; bankCode: string }): Promise<{ recipientId: string }>;
  /** Must be idempotent on `reference`. */
  initiateTransfer(input: {
    reference: string;
    amountKobo: bigint;
    recipientId: string;
    reason: string;
    /** Destination account; providers without stored recipients (Flutterwave) need it. */
    bank?: { code: string; accountNumber: string; accountName: string };
  }): Promise<TransferResult>;
  verifyTransfer(reference: string): Promise<TransferResult>;
  verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean;
  parseWebhook(payload: unknown): PaymentEvent;
  /** Test-mode only: pushes a simulated salary pay-in through the provider, returns its reference. */
  simulatePayin(input: { reference: string; amountKobo: bigint; email: string; metadata: Record<string, string> }): Promise<{ reference: string }>;
  /** Fetches a pay-in by reference and normalizes it as a PAYIN_SUCCESS event when settled. */
  verifyPayin(reference: string): Promise<PaymentEvent | null>;
}

// ---------- Email ----------
export interface EmailProvider {
  readonly name: string;
  send(input: { to: string; subject: string; html: string; text: string; idempotencyKey: string }): Promise<void>;
}
