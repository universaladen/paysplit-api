import type { Prisma } from '@prisma/client';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { audit } from '../core/audit.js';
import type { Deps } from '../core/deps.js';
import { reviewKyc } from '../core/kyc.js';
import { balancesOf, trialBalance } from '../core/ledger.js';
import { SYSTEM_ACCOUNTS } from '../core/ledger.js';
import { createAdminPayin } from '../core/salary.js';
import { withTx } from '../db.js';
import { notFound } from '../lib/errors.js';
import { toJsonKobo } from '../lib/money.js';
import { requireAdmin } from '../http/auth-guard.js';
import { withIdempotency } from '../http/idempotency.js';
import { beneficiaryOut, executionOut, kycOut, page, ruleOut, transactionOut, userOut, walletOut } from '../http/presenters.js';
import { errorResponses, IdempotencyHeader, IdParams, Ok, PageQuery, PositiveKobo, trimmed } from '../http/schemas.js';

const sec = [{ bearerAuth: [] }];
const tag = ['Admin'];
const k = (v: bigint | null | undefined) => toJsonKobo(v ?? 0n)!;

export const adminRoutes =
  (deps: Deps): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook('preHandler', requireAdmin(deps));

    app.get(
      '/admin/stats',
      {
        schema: {
          tags: tag,
          summary: 'Platform totals',
          security: sec,
          response: { 200: z.object({ registeredUsers: z.number(), verifiedUsers: z.number(), unverifiedUsers: z.number(), totalSalaryPaidKobo: z.number(), splitsByStatus: z.record(z.number()) }), ...errorResponses },
        },
      },
      async () => {
        const [registered, verified, salary, byStatus] = await Promise.all([
          deps.db.user.count({ where: { role: 'USER' } }),
          deps.db.user.count({ where: { role: 'USER', kycStatus: 'APPROVED' } }),
          deps.db.salaryPayment.aggregate({ _sum: { amountKobo: true } }),
          deps.db.splitExecution.groupBy({ by: ['status'], _count: { _all: true } }),
        ]);
        return {
          registeredUsers: registered,
          verifiedUsers: verified,
          unverifiedUsers: registered - verified,
          totalSalaryPaidKobo: k(salary._sum.amountKobo),
          splitsByStatus: Object.fromEntries(byStatus.map((s) => [s.status, s._count._all])),
        };
      },
    );

    app.get(
      '/admin/users',
      {
        schema: {
          tags: tag,
          summary: 'Search users',
          security: sec,
          querystring: PageQuery.extend({
            q: z.string().max(100).optional().describe('Name or email'),
            kycStatus: z.enum(['NOT_STARTED', 'IN_PROGRESS', 'PENDING_REVIEW', 'ACTION_REQUIRED', 'APPROVED', 'REJECTED', 'REVERIFICATION_REQUIRED']).optional(),
          }),
        },
      },
      async (req) => {
        const q = req.query;
        const where: Prisma.UserWhereInput = {
          kycStatus: q.kycStatus,
          ...(q.q ? { OR: [{ email: { contains: q.q, mode: 'insensitive' } }, { firstName: { contains: q.q, mode: 'insensitive' } }, { lastName: { contains: q.q, mode: 'insensitive' } }] } : {}),
        };
        const rows = await deps.db.user.findMany({ where, include: { salaryAccount: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
        const p = page(rows, q.limit, (r) => r.id);
        return {
          data: p.data.map((u) => ({
            ...userOut(u, deps.config),
            salaryAccountStatus: u.salaryAccount?.status ?? null,
            payinEligible: u.kycStatus === 'APPROVED' && u.salaryAccount?.status === 'ACTIVE',
          })),
          nextCursor: p.nextCursor,
        };
      },
    );

    app.get('/admin/users/:id', { schema: { tags: tag, summary: 'Full user detail', security: sec, params: IdParams } }, async (req) => {
      const u = await deps.db.user.findUnique({
        where: { id: req.params.id },
        include: {
          salaryAccount: true,
          wallets: true,
          beneficiaries: { include: { rules: { where: { deletedAt: null }, select: { id: true } } } },
          rules: { where: { deletedAt: null }, include: { wallet: true, beneficiary: true } },
          kycVerifications: { orderBy: { createdAt: 'desc' }, take: 10 },
        },
      });
      if (!u) throw notFound('User');
      const [salaryTxns, executions] = await Promise.all([
        deps.db.transaction.findMany({ where: { userId: u.id, type: 'SALARY_RECEIVED' }, orderBy: { createdAt: 'desc' }, take: 50 }),
        deps.db.splitExecution.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'desc' }, take: 20 }),
      ]);
      const bals = await withTx(deps.db, (tx) => balancesOf(tx, [u.salaryAccount?.ledgerAccountId, ...u.wallets.map((w) => w.ledgerAccountId)].filter((x): x is string => !!x)));
      await audit(deps.db, { actorId: req.user!.id, actorRole: 'ADMIN', action: 'ADMIN_VIEWED_USER', targetType: 'user', targetId: u.id, ip: req.ip });
      return {
        user: userOut(u, deps.config),
        salaryAccount: u.salaryAccount
          ? { status: u.salaryAccount.status, accountNumber: u.salaryAccount.accountNumber, bankName: u.salaryAccount.bankName, balanceKobo: k(bals.get(u.salaryAccount.ledgerAccountId)) }
          : null,
        kyc: u.kycVerifications.map(kycOut),
        wallets: u.wallets.map((w) => walletOut(w, bals.get(w.ledgerAccountId) ?? 0n, null)),
        beneficiaries: u.beneficiaries.map((b) => beneficiaryOut(b, b.rules[0]?.id ?? null)),
        rules: u.rules.map(ruleOut),
        salaryTransactions: salaryTxns.map(transactionOut),
        executions: executions.map((e) => executionOut(e)),
      };
    });

    app.post(
      '/admin/users/:id/kyc-review',
      {
        schema: {
          tags: tag,
          summary: 'Approve or reject a verification that is PENDING_REVIEW',
          description: 'Approval is refused if any mandatory check (ID, liveness, face match) did not pass.',
          security: sec,
          params: IdParams,
          body: z.object({ decision: z.enum(['APPROVE', 'REJECT']), reason: trimmed(1, 300).optional() }),
          response: { 200: Ok, ...errorResponses },
        },
      },
      async (req) => {
        await reviewKyc(deps, { adminId: req.user!.id, userId: req.params.id, decision: req.body.decision, reason: req.body.reason ?? null, ip: req.ip });
        return { ok: true as const };
      },
    );

    app.post(
      '/admin/users/:id/payins',
      {
        config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
        schema: {
          tags: tag,
          summary: 'Send a test salary pay-in to a verified user (test mode only)',
          description:
            'Charges the payment provider in test mode with the user tagged in metadata. Confirmation comes back through the same provider event (webhook, or status verification as fallback) as a real salary credit, then the same split logic runs. Requires an Idempotency-Key.',
          security: sec,
          params: IdParams,
          headers: IdempotencyHeader,
          body: z.object({ amountKobo: PositiveKobo }),
        },
      },
      async (req, reply) =>
        withIdempotency(deps, req, reply, `admin-payin:${req.params.id}`, async () => {
          const p = await createAdminPayin(deps, { adminId: req.user!.id, userId: req.params.id, amountKobo: BigInt(req.body.amountKobo), ip: req.ip });
          return { status: 202, body: { id: p.id, reference: p.providerReference, status: p.status, amountKobo: k(p.amountKobo), message: 'Submitted to the provider. It is confirmed only after the provider reports success.' } };
        }),
    );

    app.get(
      '/admin/payins',
      { schema: { tags: tag, summary: 'Admin test pay-ins with their split results', security: sec, querystring: PageQuery.extend({ userId: z.string().uuid().optional() }) } },
      async (req) => {
        const q = req.query;
        const rows = await deps.db.adminPayin.findMany({
          where: { userId: q.userId },
          include: { salaryPayment: { include: { executions: { include: { allocations: true } } } } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: q.limit + 1,
          ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        });
        const p = page(rows, q.limit, (r) => r.id);
        return {
          data: p.data.map((r) => ({
            id: r.id,
            userId: r.userId,
            adminId: r.adminId,
            reference: r.providerReference,
            submittedKobo: k(r.amountKobo),
            confirmedKobo: r.salaryPayment ? k(r.salaryPayment.amountKobo) : null,
            status: r.status,
            failureReason: r.failureReason,
            createdAt: r.createdAt.toISOString(),
            split: r.salaryPayment?.executions[0] ? executionOut(r.salaryPayment.executions[0]) : null,
          })),
          nextCursor: p.nextCursor,
        };
      },
    );

    app.get(
      '/admin/salary-payments',
      {
        schema: {
          tags: tag,
          summary: 'Platform-wide salary payments',
          security: sec,
          querystring: PageQuery.extend({ userId: z.string().uuid().optional(), from: z.coerce.date().optional(), to: z.coerce.date().optional(), splitStatus: z.enum(['PENDING', 'SUCCESSFUL', 'PARTIALLY_COMPLETED', 'FAILED']).optional() }),
        },
      },
      async (req) => {
        const q = req.query;
        const rows = await deps.db.salaryPayment.findMany({
          where: {
            userId: q.userId,
            receivedAt: q.from || q.to ? { gte: q.from, lte: q.to } : undefined,
            ...(q.splitStatus ? { executions: { some: { status: q.splitStatus } } } : {}),
          },
          include: { user: { select: { email: true, firstName: true, lastName: true } }, executions: { include: { allocations: true } } },
          orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
          take: q.limit + 1,
          ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        });
        const p = page(rows, q.limit, (r) => r.id);
        return {
          data: p.data.map((s) => ({
            id: s.id,
            user: { id: s.userId, email: s.user.email, name: `${s.user.firstName} ${s.user.lastName}` },
            amountKobo: k(s.amountKobo),
            source: s.source,
            providerReference: s.providerReference,
            cyclePeriod: s.cyclePeriod,
            receivedAt: s.receivedAt.toISOString(),
            splits: s.executions.map((e) => executionOut(e)),
          })),
          nextCursor: p.nextCursor,
        };
      },
    );

    app.get(
      '/admin/reconciliation',
      {
        schema: {
          tags: tag,
          summary: 'Ledger health and internal reconciliation',
          description:
            'Checks that the ledger balances to zero, that payout clearing equals the sum of in-flight transfers, that settled payouts equal successful transfers, and lists unresolved provider mismatches.',
          security: sec,
        },
      },
      async () => {
        const result = await withTx(deps.db, async (tx) => {
          const tb = await trialBalance(tx);
          const sys = await tx.ledgerAccount.findMany({ where: { code: { in: Object.values(SYSTEM_ACCOUNTS) } } });
          const bals = await balancesOf(tx, sys.map((s) => s.id));
          const byCode = (c: string) => bals.get(sys.find((s) => s.code === c)?.id ?? '') ?? 0n;
          const inflight = (await tx.transaction.aggregate({ where: { type: 'BENEFICIARY_TRANSFER', status: { in: ['PENDING', 'PROCESSING', 'RETRYING'] } }, _sum: { amountKobo: true } }))._sum.amountKobo ?? 0n;
          const settled = (await tx.transaction.aggregate({ where: { type: 'BENEFICIARY_TRANSFER', status: 'SUCCESS' }, _sum: { amountKobo: true } }))._sum.amountKobo ?? 0n;
          const payins = (await tx.salaryPayment.aggregate({ _sum: { amountKobo: true } }))._sum.amountKobo ?? 0n;
          const mismatches = await tx.auditLog.findMany({ where: { action: { in: ['RECONCILIATION_MISMATCH', 'PAYIN_UNMATCHED'] } }, orderBy: { createdAt: 'desc' }, take: 50 });
          return {
            ledgerBalanced: tb.balanced,
            ledgerSumKobo: k(tb.totalKobo),
            payoutClearing: { ledgerKobo: k(byCode(SYSTEM_ACCOUNTS.PAYOUT_CLEARING)), inFlightTransfersKobo: k(inflight), matches: byCode(SYSTEM_ACCOUNTS.PAYOUT_CLEARING) === inflight },
            payoutsSettled: { ledgerKobo: k(byCode(SYSTEM_ACCOUNTS.PAYOUTS_SETTLED)), successfulTransfersKobo: k(settled), matches: byCode(SYSTEM_ACCOUNTS.PAYOUTS_SETTLED) === settled },
            payins: { ledgerKobo: k(-byCode(SYSTEM_ACCOUNTS.PROVIDER_SETTLEMENT)), salaryPaymentsKobo: k(payins), matches: -byCode(SYSTEM_ACCOUNTS.PROVIDER_SETTLEMENT) === payins },
            openIssues: mismatches.map((m) => ({ id: m.id, action: m.action, targetId: m.targetId, metadata: m.metadata, createdAt: m.createdAt.toISOString() })),
          };
        });
        return result;
      },
    );

    app.get(
      '/admin/audit-logs',
      { schema: { tags: tag, summary: 'Audit trail', security: sec, querystring: PageQuery.extend({ actorId: z.string().uuid().optional(), action: z.string().optional() }) } },
      async (req) => {
        const q = req.query;
        const rows = await deps.db.auditLog.findMany({ where: { actorId: q.actorId, action: q.action }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
        const p = page(rows, q.limit, (r) => r.id);
        return { data: p.data.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })), nextCursor: p.nextCursor };
      },
    );
  };
