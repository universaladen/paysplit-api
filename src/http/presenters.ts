/**
 * Response shapes. Money is always `...Kobo` integers plus `currency`. Sensitive data
 * (account numbers, ID numbers) is masked.
 */
import type {
  Beneficiary,
  KycVerification,
  Notification,
  SalaryAccount,
  SplitAllocation,
  SplitExecution,
  SplitRule,
  Transaction,
  User,
  Wallet,
} from '@prisma/client';
import { z } from 'zod';
import type { Config } from '../config.js';
import { limitsSummary } from '../core/limits.js';
import { skipLabel } from '../core/splits.js';
import { bpsToPercent, toJsonKobo } from '../lib/money.js';

const k = (v: bigint | null | undefined) => toJsonKobo(v) as number;
const kn = (v: bigint | null | undefined) => toJsonKobo(v);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export const UserOut = z.object({
  id: z.string(),
  email: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  phone: z.string().nullable(),
  country: z.string().nullable(),
  role: z.enum(['USER', 'ADMIN']),
  emailVerified: z.boolean(),
  kycStatus: z.string(),
  expectedSalaryDay: z.number().nullable(),
  expectedSalaryKobo: z.number().nullable(),
  timezone: z.string(),
  limits: z.object({ tier: z.number(), canDisburse: z.boolean(), singleTransferMaxKobo: z.number(), dailyOutflowMaxKobo: z.number() }),
  setup: z.object({
    profileComplete: z.boolean(),
    kycApproved: z.boolean(),
  }),
  createdAt: z.string(),
});
export function userOut(u: User, config: Config): z.infer<typeof UserOut> {
  const l = limitsSummary(config, u.kycStatus);
  return {
    id: u.id,
    email: u.email,
    firstName: u.firstName,
    lastName: u.lastName,
    phone: u.phone,
    country: u.country,
    role: u.role,
    emailVerified: u.emailVerified,
    kycStatus: u.kycStatus,
    expectedSalaryDay: u.expectedSalaryDay,
    expectedSalaryKobo: kn(u.expectedSalaryKobo),
    timezone: u.timezone,
    limits: { tier: l.tier, canDisburse: l.canDisburse, singleTransferMaxKobo: k(l.singleTransferMaxKobo), dailyOutflowMaxKobo: k(l.dailyOutflowMaxKobo) },
    setup: { profileComplete: !!(u.country && u.phone), kycApproved: u.kycStatus === 'APPROVED' },
    createdAt: u.createdAt.toISOString(),
  };
}

export const KycOut = z.object({
  id: z.string(),
  provider: z.string(),
  idType: z.string(),
  idNumberMasked: z.string(),
  status: z.string(),
  checks: z.object({ idFound: z.boolean().nullable(), liveness: z.boolean().nullable(), faceMatch: z.boolean().nullable(), nameMatch: z.boolean().nullable() }),
  reason: z.string().nullable(),
  createdAt: z.string(),
});
export const kycOut = (v: KycVerification): z.infer<typeof KycOut> => ({
  id: v.id,
  provider: v.provider,
  idType: v.idType,
  idNumberMasked: v.idNumberMasked,
  status: v.status,
  checks: { idFound: v.idCheckPassed, liveness: v.livenessPassed, faceMatch: v.faceMatchPassed, nameMatch: v.nameMatchPassed },
  reason: v.reason,
  createdAt: v.createdAt.toISOString(),
});

export const SalaryAccountOut = z.object({
  status: z.enum(['NOT_ELIGIBLE', 'PENDING', 'ACTIVE', 'FAILED']),
  accountNumber: z.string().nullable(),
  accountName: z.string().nullable(),
  bankName: z.string().nullable(),
  provider: z.string().nullable(),
  balanceKobo: z.number(),
  currency: z.string(),
  message: z.string().nullable(),
});
export function salaryAccountOut(a: SalaryAccount | null, balance: bigint, kycApproved: boolean): z.infer<typeof SalaryAccountOut> {
  if (!a)
    return {
      status: kycApproved ? 'PENDING' : 'NOT_ELIGIBLE',
      accountNumber: null,
      accountName: null,
      bankName: null,
      provider: null,
      balanceKobo: k(balance),
      currency: 'NGN',
      message: kycApproved ? 'Your salary account is being set up.' : 'Complete identity verification to get your salary account.',
    };
  return {
    status: a.status,
    accountNumber: a.accountNumber,
    accountName: a.accountName,
    bankName: a.bankName,
    provider: a.provider,
    balanceKobo: k(balance),
    currency: 'NGN',
    message:
      a.status === 'ACTIVE'
        ? null
        : a.status === 'FAILED'
          ? 'We could not create your salary account yet. We will retry automatically, or you can retry now.'
          : 'Your salary account is being set up.',
  };
}

export const WalletOut = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  description: z.string().nullable(),
  targetKobo: z.number().nullable(),
  balanceKobo: z.number(),
  targetProgressPercent: z.number().nullable(),
  currency: z.string(),
  ruleId: z.string().nullable(),
  archived: z.boolean(),
  createdAt: z.string(),
});
export function walletOut(w: Wallet, balance: bigint, ruleId: string | null): z.infer<typeof WalletOut> {
  return {
    id: w.id,
    name: w.name,
    category: w.category,
    description: w.description,
    targetKobo: kn(w.targetKobo),
    balanceKobo: k(balance),
    targetProgressPercent: w.targetKobo && w.targetKobo > 0n ? Math.min(100, Number((balance * 10000n) / w.targetKobo) / 100) : null,
    currency: 'NGN',
    ruleId,
    archived: !!w.archivedAt,
    createdAt: w.createdAt.toISOString(),
  };
}

export const BeneficiaryOut = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  bankCode: z.string(),
  bankName: z.string(),
  accountNumberMasked: z.string(),
  accountName: z.string(),
  narration: z.string().nullable(),
  ruleId: z.string().nullable(),
  archived: z.boolean(),
  createdAt: z.string(),
});
export const beneficiaryOut = (b: Beneficiary, ruleId: string | null): z.infer<typeof BeneficiaryOut> => ({
  id: b.id,
  name: b.name,
  category: b.category,
  bankCode: b.bankCode,
  bankName: b.bankName,
  accountNumberMasked: `******${b.accountNumberLast4}`,
  accountName: b.accountName,
  narration: b.narration,
  ruleId,
  archived: !!b.archivedAt,
  createdAt: b.createdAt.toISOString(),
});

export const RuleOut = z.object({
  id: z.string(),
  name: z.string(),
  destinationType: z.enum(['WALLET', 'BENEFICIARY']),
  destinationId: z.string().nullable(),
  destinationName: z.string().nullable(),
  method: z.enum(['FIXED', 'PERCENTAGE']),
  fixedKobo: z.number().nullable(),
  percentage: z.number().nullable().describe('Percent of the confirmed salary, e.g. 10 or 12.5'),
  priority: z.number(),
  status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED']),
  runnable: z.boolean().describe('False when the rule will not run (draft, paused, destination removed)'),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export function ruleOut(r: SplitRule & { wallet?: Wallet | null; beneficiary?: Beneficiary | null }): z.infer<typeof RuleOut> {
  const dest = r.destinationType === 'WALLET' ? r.wallet : r.beneficiary;
  return {
    id: r.id,
    name: r.name,
    destinationType: r.destinationType,
    destinationId: r.walletId ?? r.beneficiaryId,
    destinationName: dest?.name ?? null,
    method: r.method,
    fixedKobo: kn(r.fixedKobo),
    percentage: r.percentageBps !== null ? bpsToPercent(r.percentageBps) : null,
    priority: r.priority,
    status: r.status,
    runnable: r.status === 'ACTIVE' && !!dest && !dest.archivedAt,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

export const TransactionOut = z.object({
  id: z.string(),
  reference: z.string(),
  type: z.string(),
  status: z.string(),
  amountKobo: z.number(),
  feeKobo: z.number(),
  currency: z.string(),
  description: z.string(),
  source: z.string(),
  destination: z.string(),
  walletId: z.string().nullable(),
  beneficiaryId: z.string().nullable(),
  ruleId: z.string().nullable(),
  executionId: z.string().nullable(),
  providerReference: z.string().nullable(),
  failureReason: z.string().nullable(),
  nextStep: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
});
export function transactionOut(t: Transaction): z.infer<typeof TransactionOut> {
  const nextStep =
    t.status === 'FAILED'
      ? 'The amount was returned to your salary account. Check the beneficiary details, then use Run Now to retry.'
      : t.status === 'RETRYING' || t.status === 'PROCESSING'
        ? 'Awaiting confirmation from the bank. No action needed; you will not be charged twice.'
        : null;
  return {
    id: t.id,
    reference: t.reference,
    type: t.type,
    status: t.status,
    amountKobo: k(t.amountKobo),
    feeKobo: k(t.feeKobo),
    currency: t.currency,
    description: t.description,
    source: t.sourceLabel,
    destination: t.destinationLabel,
    walletId: t.walletId,
    beneficiaryId: t.beneficiaryId,
    ruleId: t.ruleId,
    executionId: t.executionId,
    providerReference: t.providerTransferId ?? t.providerReference,
    failureReason: t.failureReason,
    nextStep,
    createdAt: t.createdAt.toISOString(),
    completedAt: iso(t.completedAt),
  };
}

export const AllocationOut = z.object({
  ruleId: z.string(),
  ruleName: z.string(),
  destinationType: z.string(),
  destination: z.string(),
  method: z.string(),
  priority: z.number(),
  requestedKobo: z.number(),
  allocatedKobo: z.number(),
  status: z.string(),
  skipReason: z.string().nullable(),
  skipLabel: z.string().nullable(),
  transactionId: z.string().nullable(),
  transferStatus: z.string().nullable(),
});

export const ExecutionOut = z.object({
  id: z.string(),
  trigger: z.enum(['AUTO', 'MANUAL']),
  status: z.string(),
  cyclePeriod: z.string(),
  salaryPaymentId: z.string().nullable(),
  baseKobo: z.number(),
  availableKobo: z.number(),
  toWalletsKobo: z.number(),
  toBeneficiariesKobo: z.number(),
  remainingKobo: z.number(),
  failureReason: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  allocations: z.array(AllocationOut).optional(),
});
export function executionOut(
  e: SplitExecution & { allocations?: (SplitAllocation & { transactionStatus?: string | null })[] },
): z.infer<typeof ExecutionOut> {
  return {
    id: e.id,
    trigger: e.trigger,
    status: e.status,
    cyclePeriod: e.cyclePeriod,
    salaryPaymentId: e.salaryPaymentId,
    baseKobo: k(e.baseKobo),
    availableKobo: k(e.availableKobo),
    toWalletsKobo: k(e.toWalletsKobo),
    toBeneficiariesKobo: k(e.toBeneficiariesKobo),
    remainingKobo: k(e.remainingKobo),
    failureReason: e.failureReason,
    createdAt: e.createdAt.toISOString(),
    completedAt: iso(e.completedAt),
    allocations: e.allocations?.map((a) => {
      const s = a.ruleSnapshot as { name: string; destinationType: string; destinationLabel: string; method: string };
      return {
        ruleId: a.ruleId,
        ruleName: s.name,
        destinationType: s.destinationType,
        destination: s.destinationLabel,
        method: s.method,
        priority: a.priority,
        requestedKobo: k(a.requestedKobo),
        allocatedKobo: a.status === 'SKIPPED' ? 0 : k(a.allocatedKobo),
        status: a.status,
        skipReason: a.skipReason,
        skipLabel: skipLabel(a.skipReason),
        transactionId: a.transactionId,
        transferStatus: a.transactionStatus ?? null,
      };
    }),
  };
}

export const NotificationOut = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  body: z.string(),
  mandatory: z.boolean(),
  read: z.boolean(),
  createdAt: z.string(),
});
export const notificationOut = (n: Notification): z.infer<typeof NotificationOut> => ({
  id: n.id,
  type: n.type,
  title: n.title,
  body: n.body,
  mandatory: n.mandatory,
  read: !!n.readAt,
  createdAt: n.createdAt.toISOString(),
});

export function page<T>(items: T[], limit: number, cursorOf: (t: T) => string) {
  const hasMore = items.length > limit;
  const data = hasMore ? items.slice(0, limit) : items;
  return { data, nextCursor: hasMore ? cursorOf(data[data.length - 1]!) : null };
}

export const pageOf = <T extends z.ZodTypeAny>(item: T) => z.object({ data: z.array(item), nextCursor: z.string().nullable() });
