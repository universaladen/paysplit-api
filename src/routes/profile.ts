import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { salaryLedgerAccountId } from '../core/accounts.js';
import { audit } from '../core/audit.js';
import { kycProviderFor, type Deps } from '../core/deps.js';
import { enqueue } from '../core/jobs.js';
import { submitKyc } from '../core/kyc.js';
import { balanceOf } from '../core/ledger.js';
import { withTx } from '../db.js';
import { badRequest, conflict, forbidden } from '../lib/errors.js';
import { toJsonKobo } from '../lib/money.js';
import { authenticate, requireVerifiedEmail } from '../http/auth-guard.js';
import { KycOut, kycOut, SalaryAccountOut, salaryAccountOut, UserOut, userOut } from '../http/presenters.js';
import { errorResponses, Ok, PositiveKobo, trimmed } from '../http/schemas.js';

const PHONE_RULES: Record<string, RegExp> = {
  NG: /^(\+234|0)[789][01]\d{8}$/,
};
const sec = [{ bearerAuth: [] }];

export const profileRoutes =
  (deps: Deps): FastifyPluginAsyncZod =>
  async (app) => {
    const verified = requireVerifiedEmail(deps);

    app.get('/me', { preHandler: authenticate(deps), schema: { tags: ['Profile'], summary: 'Current user, KYC status, tier limits and setup progress', security: sec, response: { 200: UserOut, ...errorResponses } } }, async (req) =>
      userOut(req.user!, deps.config),
    );

    app.patch(
      '/me',
      {
        preHandler: verified,
        schema: {
          tags: ['Profile'],
          summary: 'Update profile, country/phone and expected salary day',
          description:
            'Changing your legal name after KYC approval sets KYC to REVERIFICATION_REQUIRED. expectedSalaryDay (1-31) is an estimate only and never triggers a split; if the day does not exist in a month, the last day is used.',
          security: sec,
          body: z.object({
            firstName: trimmed(1, 60).optional(),
            lastName: trimmed(1, 60).optional(),
            country: z.string().length(2).toUpperCase().optional().describe('ISO 3166-1 alpha-2, e.g. NG'),
            phone: z.string().trim().optional(),
            expectedSalaryDay: z.number().int().min(1).max(31).nullable().optional(),
            expectedSalaryKobo: PositiveKobo.nullable().optional().describe('Optional: used to validate that active rules fit your income'),
            timezone: z.string().optional(),
          }),
          response: { 200: UserOut, ...errorResponses },
        },
      },
      async (req) => {
        const u = req.user!;
        const b = req.body;
        const country = b.country ?? u.country;
        const phone = b.phone ?? u.phone;
        if (b.phone !== undefined) {
          if (!country) throw badRequest('COUNTRY_REQUIRED', 'Set your country before your phone number');
          const rule = PHONE_RULES[country];
          if (rule && !rule.test(b.phone.replace(/\s/g, ''))) throw badRequest('INVALID_PHONE', `Phone number is not a valid ${country} number`);
        }
        if (b.timezone) {
          try {
            new Intl.DateTimeFormat('en', { timeZone: b.timezone });
          } catch {
            throw badRequest('INVALID_TIMEZONE', 'Unknown timezone');
          }
        }
        if (b.country && u.kycStatus === 'APPROVED' && b.country !== u.country) throw conflict('COUNTRY_LOCKED', 'Country cannot change after identity verification');
        const nameChanged = (b.firstName && b.firstName !== u.firstName) || (b.lastName && b.lastName !== u.lastName);
        const updated = await deps.db.user.update({
          where: { id: u.id },
          data: {
            firstName: b.firstName,
            lastName: b.lastName,
            country,
            phone: phone?.replace(/\s/g, '') ?? null,
            expectedSalaryDay: b.expectedSalaryDay === undefined ? undefined : b.expectedSalaryDay,
            expectedSalaryKobo: b.expectedSalaryKobo === undefined ? undefined : b.expectedSalaryKobo === null ? null : BigInt(b.expectedSalaryKobo),
            timezone: b.timezone,
            kycStatus: nameChanged && u.kycStatus === 'APPROVED' ? 'REVERIFICATION_REQUIRED' : undefined,
          },
        });
        await audit(deps.db, { actorId: u.id, actorRole: u.role, action: 'PROFILE_UPDATED', targetType: 'user', targetId: u.id, metadata: { fields: Object.keys(b) }, ip: req.ip });
        return userOut(updated, deps.config);
      },
    );

    app.get(
      '/me/export',
      { preHandler: verified, schema: { tags: ['Profile'], summary: 'Export all of my data (JSON)', security: sec } },
      async (req, reply) => {
        const id = req.user!.id;
        const [user, wallets, beneficiaries, rules, transactions, executions, kyc, notifications] = await Promise.all([
          deps.db.user.findUniqueOrThrow({ where: { id } }),
          deps.db.wallet.findMany({ where: { userId: id } }),
          deps.db.beneficiary.findMany({ where: { userId: id } }),
          deps.db.splitRule.findMany({ where: { userId: id } }),
          deps.db.transaction.findMany({ where: { userId: id } }),
          deps.db.splitExecution.findMany({ where: { userId: id }, include: { allocations: true } }),
          deps.db.kycVerification.findMany({ where: { userId: id } }),
          deps.db.notification.findMany({ where: { userId: id } }),
        ]);
        const safe = JSON.parse(
          JSON.stringify(
            {
              user: { ...user, authId: undefined },
              wallets,
              beneficiaries: beneficiaries.map((b) => ({ ...b, accountNumberEnc: undefined })),
              rules,
              transactions,
              executions,
              kyc: kyc.map((k) => ({ ...k, idNumberHash: undefined })),
              notifications,
            },
            (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
          ),
        );
        await audit(deps.db, { actorId: id, actorRole: 'USER', action: 'DATA_EXPORTED', ip: req.ip });
        reply.header('Content-Disposition', 'attachment; filename="paysplit-export.json"');
        return safe;
      },
    );

    app.delete(
      '/me',
      {
        preHandler: verified,
        schema: {
          tags: ['Profile'],
          summary: 'Close my account',
          description: 'Requires zero balances and no pending transfers. Financial records are kept as required by policy.',
          security: sec,
          body: z.object({ password: z.string().min(1) }),
          response: { 200: Ok, ...errorResponses },
        },
      },
      async (req) => {
        const u = req.user!;
        await deps.auth.signIn({ email: u.email, password: req.body.password });
        await withTx(deps.db, async (tx) => {
          const accounts = await tx.ledgerAccount.findMany({ where: { userId: u.id } });
          for (const a of accounts) if ((await balanceOf(tx, a.id)) !== 0n) throw conflict('NON_ZERO_BALANCE', 'Move or withdraw all funds before closing your account');
          const pending = await tx.transaction.count({ where: { userId: u.id, status: { in: ['PENDING', 'PROCESSING', 'RETRYING'] } } });
          if (pending) throw conflict('PENDING_TRANSACTIONS', 'Wait for pending transfers to complete');
          await tx.splitRule.updateMany({ where: { userId: u.id, deletedAt: null }, data: { status: 'PAUSED' } });
          await tx.user.update({ where: { id: u.id }, data: { closedAt: new Date() } });
          await audit(tx, { actorId: u.id, actorRole: 'USER', action: 'ACCOUNT_CLOSED', ip: req.ip });
        });
        await deps.auth.signOut(req.accessToken!).catch(() => undefined);
        return { ok: true as const };
      },
    );

    // ---------- KYC ----------
    app.get(
      '/kyc',
      {
        preHandler: verified,
        schema: {
          tags: ['KYC'],
          summary: 'Verification status, next step and history',
          security: sec,
          response: {
            200: z.object({
              status: z.string(),
              nextStep: z.string().nullable(),
              provider: z.string().nullable(),
              supportedIdTypes: z.array(z.string()),
              requirements: z.object({ selfie: z.boolean(), bankAccount: z.boolean() }).nullable(),
              history: z.array(KycOut),
            }),
            ...errorResponses,
          },
        },
      },
      async (req) => {
        const u = req.user!;
        const history = await deps.db.kycVerification.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'desc' }, take: 20 });
        const provider = kycProviderFor(deps, u.country ?? 'NG');
        const what = provider ? `${provider.requires.idTypes.join(' or ')}${provider.requires.selfie ? ' with a selfie' : ''}${provider.requires.bankAccount ? ' with your bank account' : ''}` : 'your ID';
        const next: Record<string, string | null> = {
          NOT_STARTED: !u.country || !u.phone ? `Add your country and phone number, then submit your ${what}.` : `Submit your ${what}.`,
          IN_PROGRESS: 'Verification is in progress.',
          PENDING_REVIEW: 'Your verification is pending manual review. Pending review is not approval: money movement stays locked until approved.',
          ACTION_REQUIRED: history[0]?.reason ?? 'Please retry verification.',
          APPROVED: null,
          REJECTED: 'Verification was rejected. Contact support if you believe this is a mistake.',
          REVERIFICATION_REQUIRED: 'Your profile changed. Verify your identity again to resume money movement.',
        };
        return {
          status: u.kycStatus,
          nextStep: next[u.kycStatus] ?? null,
          provider: provider?.name ?? null,
          supportedIdTypes: provider?.requires.idTypes ?? [],
          requirements: provider ? { selfie: provider.requires.selfie, bankAccount: provider.requires.bankAccount } : null,
          history: history.map(kycOut),
        };
      },
    );

    app.post(
      '/kyc/verifications',
      {
        preHandler: verified,
        bodyLimit: 8 * 1024 * 1024,
        config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
        schema: {
          tags: ['KYC'],
          summary: 'Submit your BVN (or NIN) for identity verification',
          description:
            'What is required depends on the active provider (see GET /kyc → requirements). Paystack: BVN plus your bank account, validated against the account holder (no selfie; test mode: bank code 001, account 0000000000, any 11-digit BVN). The raw ID number and selfie are never stored.',
          security: sec,
          body: z.object({
            idType: z.enum(['BVN', 'NIN']),
            idNumber: z.string().regex(/^\d{11}$/, 'must be 11 digits'),
            selfieImage: z.string().min(100).optional().describe('Base64-encoded JPEG/PNG selfie (data URL prefix allowed). Required only by providers that run a face match.'),
            bankAccount: z
              .object({ accountNumber: z.string().regex(/^\d{10}$/, 'must be 10 digits'), bankCode: z.string().min(2).max(10) })
              .optional()
              .describe('Your own bank account. Required by Paystack BVN validation.'),
          }),
          response: { 201: KycOut, ...errorResponses },
        },
      },
      async (req, reply) => {
        const v = await submitKyc(deps, req.user!, { idType: req.body.idType, idNumber: req.body.idNumber, selfieImageBase64: req.body.selfieImage, bankAccount: req.body.bankAccount, ip: req.ip });
        reply.status(201);
        return kycOut(v);
      },
    );

    // ---------- Salary account ----------
    app.get(
      '/salary-account',
      { preHandler: verified, schema: { tags: ['Salary account'], summary: 'Dedicated salary account details and unallocated balance', security: sec, response: { 200: SalaryAccountOut, ...errorResponses } } },
      async (req) => {
        const u = req.user!;
        const acc = await deps.db.salaryAccount.findUnique({ where: { userId: u.id } });
        const bal = await withTx(deps.db, async (tx) => balanceOf(tx, await salaryLedgerAccountId(tx, u.id)));
        return salaryAccountOut(acc, bal, u.kycStatus === 'APPROVED');
      },
    );

    app.post(
      '/salary-account/retry',
      { preHandler: verified, config: { rateLimit: { max: 3, timeWindow: '10 minutes' } }, schema: { tags: ['Salary account'], summary: 'Retry salary account provisioning', security: sec, response: { 202: Ok, ...errorResponses } } },
      async (req, reply) => {
        if (req.user!.kycStatus !== 'APPROVED') throw forbidden('KYC_REQUIRED', 'Complete identity verification first');
        await enqueue(deps.db, 'salary_account.provision', { userId: req.user!.id }, { dedupeKey: `provision:${req.user!.id}:manual:${Math.floor(Date.now() / 60_000)}` });
        deps.kickWorker();
        reply.status(202);
        return { ok: true as const };
      },
    );

    let bankCache: { at: number; banks: { name: string; code: string }[] } | null = null;
    app.get(
      '/banks',
      {
        preHandler: verified,
        schema: { tags: ['Beneficiaries'], summary: 'Supported banks for beneficiaries', security: sec, response: { 200: z.object({ data: z.array(z.object({ name: z.string(), code: z.string() })) }), ...errorResponses } },
      },
      async () => {
        if (!bankCache || Date.now() - bankCache.at > 6 * 3_600_000) bankCache = { at: Date.now(), banks: await deps.payments.listBanks() };
        return { data: bankCache.banks };
      },
    );

    void toJsonKobo;
  };
