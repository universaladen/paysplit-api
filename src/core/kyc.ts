/**
 * Identity verification (KYC). One verification model and status set behind a region router;
 * the adapter (Paystack BVN validation for Nigeria) is chosen from the user's country.
 *
 * Outcome mapping (PRD FR-04/FR-05):
 *  - ID found, liveness passed, selfie matches ID photo, name matches  -> APPROVED
 *  - ID found + live + face match, but name differs / provider flags     -> PENDING_REVIEW (admin decides)
 *  - ID not found or liveness failed (retake / re-enter)                 -> ACTION_REQUIRED
 *  - Selfie does not match the ID photo                                   -> REJECTED
 * Raw ID numbers and selfies are never stored: only a keyed hash and a masked value.
 */
import type { KycStatus, User } from '@prisma/client';
import { withTx } from '../db.js';
import { badRequest, conflict, ProviderError, providerUnavailable, unprocessable } from '../lib/errors.js';
import { mask } from '../lib/crypto.js';
import type { IdType, KycCheckResult } from '../ports/index.js';
import { audit } from './audit.js';
import { kycProviderFor, type Deps } from './deps.js';
import { enqueue } from './jobs.js';
import { notify } from './notifications.js';

const norm = (s: string | null | undefined) =>
  (s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z\s-]/g, '')
    .split(/[\s-]+/)
    .filter(Boolean);

export function namesMatch(user: { firstName: string; lastName: string }, r: Pick<KycCheckResult, 'idFirstName' | 'idLastName'>): boolean {
  const idTokens = new Set([...norm(r.idFirstName), ...norm(r.idLastName)]);
  if (idTokens.size === 0) return false;
  const first = norm(user.firstName);
  const last = norm(user.lastName);
  return first.some((t) => idTokens.has(t)) && last.some((t) => idTokens.has(t));
}

export function decide(user: { firstName: string; lastName: string }, r: KycCheckResult): { status: KycStatus; reason: string | null; nameMatch: boolean } {
  const nameMatch = r.idFound && namesMatch(user, r);
  if (!r.idFound) return { status: 'ACTION_REQUIRED', reason: r.reason ?? 'The ID number could not be found. Check it and try again.', nameMatch };
  if (r.livenessPassed === false) return { status: 'ACTION_REQUIRED', reason: 'Liveness check failed. Retake your selfie in good light, facing the camera.', nameMatch };
  if (r.faceMatchPassed === false) return { status: 'REJECTED', reason: 'Your selfie does not match the photo on your ID record.', nameMatch };
  if (r.needsReview) return { status: 'PENDING_REVIEW', reason: r.reason ?? 'Your verification is under manual review.', nameMatch };
  if (!nameMatch) return { status: 'PENDING_REVIEW', reason: 'The name on your ID does not match your profile; a reviewer will check it.', nameMatch };
  return { status: 'APPROVED', reason: null, nameMatch };
}

const ID_PATTERNS: Record<IdType, RegExp> = { BVN: /^\d{11}$/, NIN: /^\d{11}$/ };

export async function submitKyc(
  deps: Deps,
  user: User,
  input: { idType: IdType; idNumber: string; selfieImageBase64?: string; bankAccount?: { accountNumber: string; bankCode: string }; ip: string | null },
) {
  if (!user.country || !user.phone) throw unprocessable('PROFILE_INCOMPLETE', 'Add your country and phone number before verifying your identity');
  if (user.kycStatus === 'APPROVED') throw conflict('ALREADY_VERIFIED', 'Your identity is already verified');
  if (user.kycStatus === 'PENDING_REVIEW') throw conflict('UNDER_REVIEW', 'Your verification is under review');
  if (!ID_PATTERNS[input.idType].test(input.idNumber)) throw badRequest('INVALID_ID_NUMBER', `${input.idType} must be 11 digits`);

  if (deps.kycProviders.length === 0) throw providerUnavailable('kyc', 'identity verification is not configured on this server yet');
  const provider = kycProviderFor(deps, user.country);
  if (!provider) throw unprocessable('UNSUPPORTED_COUNTRY', `Identity verification is not yet available for ${user.country}`);
  if (!provider.requires.idTypes.includes(input.idType)) throw badRequest('UNSUPPORTED_ID_TYPE', `Use one of: ${provider.requires.idTypes.join(', ')}`);
  if (provider.requires.selfie && !input.selfieImageBase64) throw badRequest('SELFIE_REQUIRED', 'A selfie is required for identity verification');
  if (provider.requires.bankAccount && !input.bankAccount) throw badRequest('BANK_ACCOUNT_REQUIRED', 'Your bank account (number and bank code) is required to verify your BVN');

  await deps.db.user.update({ where: { id: user.id }, data: { kycStatus: 'IN_PROGRESS' } });
  let result: KycCheckResult;
  try {
    result = await provider.verify({
      country: user.country,
      idType: input.idType,
      idNumber: input.idNumber,
      selfieImageBase64: input.selfieImageBase64,
      bankAccount: input.bankAccount,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
    });
  } catch (err) {
    await deps.db.user.update({ where: { id: user.id }, data: { kycStatus: user.kycStatus === 'NOT_STARTED' ? 'NOT_STARTED' : user.kycStatus } });
    if (err instanceof ProviderError) throw providerUnavailable(provider.name, 'verification service is unavailable, please try again shortly');
    throw err;
  }

  const d = decide(user, result);
  const verification = await withTx(deps.db, async (tx) => {
    const v = await tx.kycVerification.create({
      data: {
        userId: user.id,
        provider: provider.name,
        idType: input.idType,
        idNumberHash: deps.cipher.hash(`${input.idType}:${input.idNumber}`),
        idNumberMasked: mask(input.idNumber),
        status: d.status,
        idCheckPassed: result.idFound,
        livenessPassed: result.livenessPassed,
        faceMatchPassed: result.faceMatchPassed,
        nameMatchPassed: d.nameMatch,
        providerReference: result.providerReference,
        reason: d.reason,
      },
    });
    await tx.user.update({ where: { id: user.id }, data: { kycStatus: d.status } });
    await audit(tx, {
      actorId: user.id,
      actorRole: 'USER',
      action: 'KYC_SUBMITTED',
      targetType: 'kyc_verification',
      targetId: v.id,
      metadata: { idType: input.idType, result: d.status, provider: provider.name },
      ip: input.ip,
    });
    await afterKycDecision(tx, user.id, d.status, d.reason, v.id);
    return v;
  });
  deps.kickWorker();
  return verification;
}

export async function afterKycDecision(tx: Parameters<typeof notify>[0], userId: string, status: KycStatus, reason: string | null, verificationId: string) {
  const messages: Partial<Record<KycStatus, string>> = {
    APPROVED: 'Your identity has been verified. We are now setting up your dedicated salary account.',
    PENDING_REVIEW: 'Your verification is pending review. You can keep setting up wallets and rules in the meantime.',
    ACTION_REQUIRED: `We need you to retry verification. ${reason ?? ''}`,
    REJECTED: `We could not verify your identity. ${reason ?? ''}`,
  };
  if (messages[status]) {
    await notify(tx, {
      userId,
      type: 'KYC_RESULT',
      title: `Verification ${status === 'APPROVED' ? 'approved' : status.toLowerCase().replace('_', ' ')}`,
      body: messages[status]!,
      dedupeKey: `kyc:${verificationId}:${status}`,
      email: true,
    });
  }
  if (status === 'APPROVED') {
    await enqueue(tx, 'salary_account.provision', { userId }, { dedupeKey: `provision:${userId}:${verificationId}` });
  }
}

/** Manual review decision by an admin for PENDING_REVIEW verifications. */
export async function reviewKyc(deps: Deps, input: { adminId: string; userId: string; decision: 'APPROVE' | 'REJECT'; reason: string | null; ip: string | null }) {
  await withTx(deps.db, async (tx) => {
    const user = await tx.user.findUniqueOrThrow({ where: { id: input.userId } });
    if (user.kycStatus !== 'PENDING_REVIEW') throw conflict('NOT_UNDER_REVIEW', 'User verification is not pending review');
    const latest = await tx.kycVerification.findFirstOrThrow({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
    const status: KycStatus = input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    // Never approve something that failed a mandatory stage.
    // null means the provider does not run that check; false means it ran and failed.
    if (status === 'APPROVED' && (!latest.idCheckPassed || latest.livenessPassed === false || latest.faceMatchPassed === false)) {
      throw conflict('MANDATORY_CHECK_FAILED', 'Cannot approve: a mandatory check (ID, liveness or face match) did not pass');
    }
    const v = await tx.kycVerification.create({
      data: {
        userId: user.id,
        provider: 'manual-review',
        idType: latest.idType,
        idNumberHash: latest.idNumberHash,
        idNumberMasked: latest.idNumberMasked,
        status,
        idCheckPassed: latest.idCheckPassed,
        livenessPassed: latest.livenessPassed,
        faceMatchPassed: latest.faceMatchPassed,
        nameMatchPassed: latest.nameMatchPassed,
        reason: input.reason,
      },
    });
    await tx.user.update({ where: { id: user.id }, data: { kycStatus: status } });
    await audit(tx, { actorId: input.adminId, actorRole: 'ADMIN', action: 'KYC_REVIEWED', targetType: 'user', targetId: user.id, metadata: { decision: input.decision }, ip: input.ip });
    await afterKycDecision(tx, user.id, status, input.reason, v.id);
  });
  deps.kickWorker();
}
