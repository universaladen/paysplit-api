import type { Prisma } from '@prisma/client';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { salaryLedgerAccountId } from '../core/accounts.js';
import type { Deps } from '../core/deps.js';
import { balanceOf, balancesOf } from '../core/ledger.js';
import { executeSplit, previewSplit, skipLabel } from '../core/splits.js';
import { buildStatement, receiptPdf, statementCsv, statementPdf } from '../core/statements.js';
import { withTx } from '../db.js';
import { badRequest, notFound } from '../lib/errors.js';
import { cyclePeriod, nextExpectedSalaryDate } from '../lib/dates.js';
import { toJsonKobo } from '../lib/money.js';
import { requireVerifiedEmail } from '../http/auth-guard.js';
import { withIdempotency } from '../http/idempotency.js';
import {
  AllocationOut,
  ExecutionOut,
  executionOut,
  NotificationOut,
  notificationOut,
  page,
  pageOf,
  TransactionOut,
  transactionOut,
  walletOut,
  WalletOut,
} from '../http/presenters.js';
import { errorResponses, IdempotencyHeader, IdParams, Ok, PageQuery } from '../http/schemas.js';

const sec = [{ bearerAuth: [] }];
const k = (v: bigint) => toJsonKobo(v)!;

export const activityRoutes =
  (deps: Deps): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook('preHandler', requireVerifiedEmail(deps));

    // ================= Splits =================
    app.get(
      '/splits/preview',
      {
        schema: {
          tags: ['Splits'],
          summary: 'Review what Run Now would do (no money moves)',
          description: 'Uses only unallocated funds currently in the salary account. Shows each rule in priority order with the requested amount and whether it would be funded or skipped.',
          security: sec,
          response: {
            200: z.object({
              availableKobo: z.number(),
              allocatedKobo: z.number(),
              remainingKobo: z.number(),
              canRun: z.boolean(),
              blockers: z.array(z.string()),
              lines: z.array(AllocationOut.pick({ ruleId: true, ruleName: true, destinationType: true, destination: true, method: true, priority: true, requestedKobo: true, allocatedKobo: true, status: true, skipReason: true, skipLabel: true })),
            }),
            ...errorResponses,
          },
        },
      },
      async (req) => {
        const u = req.user!;
        const { plan, rules } = await previewSplit(deps, u.id);
        const byId = new Map(rules.map((r) => [r.id, r]));
        const blockers: string[] = [];
        if (u.kycStatus !== 'APPROVED') blockers.push('KYC_REQUIRED');
        if (plan.availableKobo <= 0n) blockers.push('NO_FUNDS');
        if (rules.length === 0) blockers.push('NO_ACTIVE_RULES');
        return {
          availableKobo: k(plan.availableKobo),
          allocatedKobo: k(plan.allocatedKobo),
          remainingKobo: k(plan.remainingKobo),
          canRun: blockers.length === 0 && plan.allocatedKobo > 0n,
          blockers,
          lines: plan.lines.map((l) => {
            const r = byId.get(l.ruleId)!;
            return {
              ruleId: l.ruleId,
              ruleName: r.name,
              destinationType: r.destinationType,
              destination: r.destinationType === 'WALLET' ? `Wallet: ${r.wallet?.name}` : `${r.beneficiary?.name} (${r.beneficiary?.bankName} ****${r.beneficiary?.accountNumberLast4})`,
              method: r.method,
              priority: r.priority,
              requestedKobo: k(l.requestedKobo),
              allocatedKobo: k(l.allocatedKobo),
              status: l.skipped ? 'WOULD_SKIP' : 'WOULD_ALLOCATE',
              skipReason: l.skipReason,
              skipLabel: skipLabel(l.skipReason),
            };
          }),
        };
      },
    );

    app.post(
      '/splits/run-now',
      {
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
        schema: {
          tags: ['Splits'],
          summary: 'Run Now: split the unallocated funds in the salary account',
          description:
            'Requires an Idempotency-Key header: retrying with the same key returns the original execution and never splits the same funds twice. Beneficiary transfers complete asynchronously; poll GET /splits/{id} or wait for notifications.',
          security: sec,
          headers: IdempotencyHeader,
          body: z.object({ confirm: z.literal(true).describe('Must be true: the user reviewed GET /splits/preview') }),
          response: { 201: ExecutionOut, ...errorResponses },
        },
      },
      async (req, reply) =>
        withIdempotency(deps, req, reply, 'run-now', async (key) => {
          const e = await executeSplit(deps, { userId: req.user!.id, trigger: 'MANUAL', idempotencyKey: `manual:${req.user!.id}:${key}`, initiatedBy: req.user!.id });
          return { status: 201, body: await loadExecution(e.id, req.user!.id) };
        }),
    );

    const loadExecution = async (id: string, userId?: string) => {
      const e = await deps.db.splitExecution.findFirst({ where: { id, ...(userId ? { userId } : {}) }, include: { allocations: { orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] } } });
      if (!e) throw notFound('Split');
      const txIds = e.allocations.map((a) => a.transactionId).filter((x): x is string => !!x);
      const txns = await deps.db.transaction.findMany({ where: { id: { in: txIds } }, select: { id: true, status: true } });
      const st = new Map(txns.map((t) => [t.id, t.status]));
      return executionOut({ ...e, allocations: e.allocations.map((a) => ({ ...a, transactionStatus: a.transactionId ? st.get(a.transactionId) ?? null : null })) });
    };

    app.get(
      '/splits',
      {
        schema: {
          tags: ['Splits'],
          summary: 'Split history',
          security: sec,
          querystring: PageQuery.extend({ status: z.enum(['PENDING', 'SUCCESSFUL', 'PARTIALLY_COMPLETED', 'FAILED']).optional(), trigger: z.enum(['AUTO', 'MANUAL']).optional() }),
          response: { 200: pageOf(ExecutionOut), ...errorResponses },
        },
      },
      async (req) => {
        const q = req.query;
        const rows = await deps.db.splitExecution.findMany({
          where: { userId: req.user!.id, status: q.status, trigger: q.trigger },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: q.limit + 1,
          ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        });
        const p = page(rows, q.limit, (r) => r.id);
        return { data: p.data.map((e) => executionOut(e)), nextCursor: p.nextCursor };
      },
    );

    app.get('/splits/:id', { schema: { tags: ['Splits'], summary: 'Split detail with per-rule results', security: sec, params: IdParams, response: { 200: ExecutionOut, ...errorResponses } } }, async (req) =>
      loadExecution(req.params.id, req.user!.id),
    );

    // ================= Transactions =================
    const TxType = z.enum(['SALARY_RECEIVED', 'WALLET_ALLOCATION', 'BENEFICIARY_TRANSFER', 'WALLET_TO_SALARY', 'REVERSAL']);
    const TxStatus = z.enum(['PENDING', 'PROCESSING', 'RETRYING', 'SUCCESS', 'FAILED', 'REVERSED']);

    app.get(
      '/transactions',
      {
        schema: {
          tags: ['Transactions'],
          summary: 'Transaction history (filter, search, paginate)',
          security: sec,
          querystring: PageQuery.extend({
            type: TxType.optional(),
            status: TxStatus.optional(),
            walletId: z.string().uuid().optional(),
            beneficiaryId: z.string().uuid().optional(),
            from: z.coerce.date().optional(),
            to: z.coerce.date().optional(),
            q: z.string().max(100).optional().describe('Search description or reference'),
          }),
          response: { 200: pageOf(TransactionOut), ...errorResponses },
        },
      },
      async (req) => {
        const q = req.query;
        const where: Prisma.TransactionWhereInput = {
          userId: req.user!.id,
          type: q.type,
          status: q.status,
          walletId: q.walletId,
          beneficiaryId: q.beneficiaryId,
          createdAt: q.from || q.to ? { gte: q.from, lte: q.to } : undefined,
          ...(q.q ? { OR: [{ description: { contains: q.q, mode: 'insensitive' } }, { reference: { contains: q.q, mode: 'insensitive' } }] } : {}),
        };
        const rows = await deps.db.transaction.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
        const p = page(rows, q.limit, (r) => r.id);
        return { data: p.data.map(transactionOut), nextCursor: p.nextCursor };
      },
    );

    const ownTxn = async (userId: string, id: string) => {
      const t = await deps.db.transaction.findFirst({ where: { id, userId } });
      if (!t) throw notFound('Transaction');
      return t;
    };

    app.get('/transactions/:id', { schema: { tags: ['Transactions'], summary: 'Transaction detail', security: sec, params: IdParams, response: { 200: TransactionOut, ...errorResponses } } }, async (req) =>
      transactionOut(await ownTxn(req.user!.id, req.params.id)),
    );

    app.get(
      '/transactions/:id/receipt',
      {
        schema: {
          tags: ['Transactions'],
          summary: 'Receipt for a successful transaction (JSON or PDF)',
          security: sec,
          params: IdParams,
          querystring: z.object({ format: z.enum(['json', 'pdf']).default('json') }),
        },
      },
      async (req, reply) => {
        const t = await ownTxn(req.user!.id, req.params.id);
        if (t.status !== 'SUCCESS') throw badRequest('NO_RECEIPT', 'Receipts are only available for successful transactions');
        const receipt = {
          reference: t.reference,
          type: t.type,
          amountKobo: k(t.amountKobo),
          feeKobo: k(t.feeKobo),
          currency: t.currency,
          date: (t.completedAt ?? t.createdAt).toISOString(),
          source: t.sourceLabel,
          destination: t.destinationLabel,
          status: t.status,
          providerReference: t.providerTransferId ?? t.providerReference,
        };
        if (req.query.format === 'pdf') {
          reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="receipt-${t.reference}.pdf"`);
          return reply.send(await receiptPdf(receipt, req.user!));
        }
        return receipt;
      },
    );

    app.get(
      '/statements',
      {
        schema: {
          tags: ['Transactions'],
          summary: 'Account statement for a period (JSON, CSV or PDF)',
          description: 'Opening balance + credits - debits = closing balance, computed from the ledger, for the salary account and every wallet.',
          security: sec,
          querystring: z.object({ from: z.coerce.date(), to: z.coerce.date(), format: z.enum(['json', 'csv', 'pdf']).default('json') }),
        },
      },
      async (req, reply) => {
        const { from, to, format } = req.query;
        if (from > to) throw badRequest('INVALID_RANGE', '`from` must be before `to`');
        if (to.getTime() - from.getTime() > 366 * 86_400_000) throw badRequest('RANGE_TOO_LONG', 'Statements cover at most one year');
        const st = await buildStatement(deps.db, req.user!, from, to);
        const name = `paysplit-statement-${from.toISOString().slice(0, 10)}-${to.toISOString().slice(0, 10)}`;
        if (format === 'csv') {
          reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}.csv"`);
          return statementCsv(st);
        }
        if (format === 'pdf') {
          reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="${name}.pdf"`);
          return reply.send(await statementPdf(st));
        }
        return JSON.parse(JSON.stringify(st, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
      },
    );

    // ================= Dashboard =================
    app.get(
      '/dashboard',
      {
        schema: {
          tags: ['Dashboard'],
          summary: 'Everything the home screen needs in one call',
          security: sec,
          response: {
            200: z.object({
              kycStatus: z.string(),
              salaryAccount: z.object({ status: z.string(), accountNumber: z.string().nullable(), bankName: z.string().nullable(), balanceKobo: z.number() }),
              currentPeriod: z.string(),
              salaryReceivedThisPeriodKobo: z.number(),
              allocatedThisPeriodKobo: z.number(),
              totalWalletBalanceKobo: z.number(),
              remainingSalaryKobo: z.number(),
              nextExpectedSalaryDate: z.string().nullable(),
              salaryAwaited: z.boolean(),
              canRunNow: z.boolean(),
              wallets: z.array(WalletOut),
              recentSplits: z.array(ExecutionOut),
              recentTransactions: z.array(TransactionOut),
              unreadNotifications: z.number(),
              setupPrompts: z.array(z.object({ code: z.string(), message: z.string() })),
            }),
            ...errorResponses,
          },
        },
      },
      async (req) => {
        const u = req.user!;
        const now = new Date();
        const period = cyclePeriod(now, u.timezone);
        const [acc, wallets, splits, txns, unread, payments, execs, ruleCount, benCount] = await Promise.all([
          deps.db.salaryAccount.findUnique({ where: { userId: u.id } }),
          deps.db.wallet.findMany({ where: { userId: u.id, archivedAt: null }, include: { rules: { where: { deletedAt: null }, select: { id: true } } } }),
          deps.db.splitExecution.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'desc' }, take: 5 }),
          deps.db.transaction.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'desc' }, take: 10 }),
          deps.db.notification.count({ where: { userId: u.id, readAt: null } }),
          deps.db.salaryPayment.aggregate({ where: { userId: u.id, cyclePeriod: period }, _sum: { amountKobo: true } }),
          deps.db.splitExecution.findMany({ where: { userId: u.id, cyclePeriod: period }, select: { toWalletsKobo: true, toBeneficiariesKobo: true } }),
          deps.db.splitRule.count({ where: { userId: u.id, deletedAt: null, status: 'ACTIVE' } }),
          deps.db.beneficiary.count({ where: { userId: u.id, archivedAt: null } }),
        ]);
        const { salaryBal, bals } = await withTx(deps.db, async (tx) => ({
          salaryBal: await balanceOf(tx, await salaryLedgerAccountId(tx, u.id)),
          bals: await balancesOf(tx, wallets.map((w) => w.ledgerAccountId)),
        }));
        const walletList = wallets.map((w) => walletOut(w, bals.get(w.ledgerAccountId) ?? 0n, w.rules[0]?.id ?? null));
        const received = payments._sum.amountKobo ?? 0n;
        const allocated = execs.reduce((s, e) => s + e.toWalletsKobo + e.toBeneficiariesKobo, 0n);
        const next = u.expectedSalaryDay ? nextExpectedSalaryDate(now, u.timezone, u.expectedSalaryDay) : null;

        const prompts: { code: string; message: string }[] = [];
        if (!u.country || !u.phone) prompts.push({ code: 'COMPLETE_PROFILE', message: 'Add your country and phone number.' });
        if (u.kycStatus !== 'APPROVED') prompts.push({ code: 'VERIFY_IDENTITY', message: 'Verify your identity to receive salary and move money.' });
        if (wallets.length === 0) prompts.push({ code: 'CREATE_WALLET', message: 'Create a savings wallet.' });
        if (benCount === 0) prompts.push({ code: 'ADD_BENEFICIARY', message: 'Add the people you send money to.' });
        if (ruleCount === 0) prompts.push({ code: 'CREATE_RULE', message: 'Create and activate your split rules.' });
        if (!u.expectedSalaryDay) prompts.push({ code: 'SET_SALARY_DAY', message: 'Tell us which day your salary usually arrives.' });

        return {
          kycStatus: u.kycStatus,
          salaryAccount: { status: acc?.status ?? (u.kycStatus === 'APPROVED' ? 'PENDING' : 'NOT_ELIGIBLE'), accountNumber: acc?.accountNumber ?? null, bankName: acc?.bankName ?? null, balanceKobo: k(salaryBal) },
          currentPeriod: period,
          salaryReceivedThisPeriodKobo: k(received),
          allocatedThisPeriodKobo: k(allocated),
          totalWalletBalanceKobo: walletList.reduce((s, w) => s + w.balanceKobo, 0),
          remainingSalaryKobo: k(salaryBal),
          nextExpectedSalaryDate: next,
          salaryAwaited: !!u.expectedSalaryDay && received === 0n,
          canRunNow: u.kycStatus === 'APPROVED' && salaryBal > 0n && ruleCount > 0,
          wallets: walletList,
          recentSplits: splits.map((e) => executionOut(e)),
          recentTransactions: txns.map(transactionOut),
          unreadNotifications: unread,
          setupPrompts: prompts,
        };
      },
    );

    // ================= Notifications =================
    app.get(
      '/notifications',
      { schema: { tags: ['Notifications'], summary: 'In-app notifications', security: sec, querystring: PageQuery.extend({ unreadOnly: z.coerce.boolean().default(false) }), response: { 200: pageOf(NotificationOut), ...errorResponses } } },
      async (req) => {
        const q = req.query;
        const rows = await deps.db.notification.findMany({
          where: { userId: req.user!.id, ...(q.unreadOnly ? { readAt: null } : {}) },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: q.limit + 1,
          ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        });
        const p = page(rows, q.limit, (r) => r.id);
        return { data: p.data.map(notificationOut), nextCursor: p.nextCursor };
      },
    );

    app.post('/notifications/:id/read', { schema: { tags: ['Notifications'], summary: 'Mark one notification read', security: sec, params: IdParams, response: { 200: Ok, ...errorResponses } } }, async (req) => {
      const r = await deps.db.notification.updateMany({ where: { id: req.params.id, userId: req.user!.id }, data: { readAt: new Date() } });
      if (!r.count) throw notFound('Notification');
      return { ok: true as const };
    });

    app.post('/notifications/read-all', { schema: { tags: ['Notifications'], summary: 'Mark all notifications read', security: sec, response: { 200: Ok, ...errorResponses } } }, async (req) => {
      await deps.db.notification.updateMany({ where: { userId: req.user!.id, readAt: null }, data: { readAt: new Date() } });
      return { ok: true as const };
    });
  };
