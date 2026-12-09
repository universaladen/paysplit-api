import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { advisoryLock, salaryLedgerAccountId, walletLedgerCode } from '../core/accounts.js';
import { audit } from '../core/audit.js';
import type { Deps } from '../core/deps.js';
import { balanceOf, balancesOf, createUserAccount, lockAccount, move, postJournal } from '../core/ledger.js';
import { withTx } from '../db.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { toJsonKobo } from '../lib/money.js';
import { requireVerifiedEmail } from '../http/auth-guard.js';
import { withIdempotency } from '../http/idempotency.js';
import { BeneficiaryOut, beneficiaryOut, TransactionOut, transactionOut, WalletOut, walletOut } from '../http/presenters.js';
import { errorResponses, IdempotencyHeader, IdParams, Ok, PositiveKobo, trimmed } from '../http/schemas.js';

const WalletCategory = z.enum(['SAVINGS', 'EMERGENCY', 'RENT', 'BILLS', 'EDUCATION', 'TRAVEL', 'INVESTMENT', 'OTHER']);
const BeneficiaryCategory = z.enum(['FAMILY', 'PERSONAL', 'RENT', 'UTILITIES', 'EDUCATION', 'BILLS', 'OTHER']);
const AccountNumber = z.string().regex(/^\d{10}$/, 'Account number must be 10 digits (NUBAN)');
const sec = [{ bearerAuth: [] }];

export const destinationRoutes =
  (deps: Deps): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook('preHandler', requireVerifiedEmail(deps));

    const activeRuleFor = async (where: { walletId?: string; beneficiaryId?: string }) =>
      (await deps.db.splitRule.findFirst({ where: { ...where, deletedAt: null }, select: { id: true } }))?.id ?? null;

    // ================= Wallets =================
    app.get(
      '/wallets',
      { schema: { tags: ['Wallets'], summary: 'List wallets with balances', security: sec, querystring: z.object({ includeArchived: z.coerce.boolean().default(false) }), response: { 200: z.object({ data: z.array(WalletOut), totalBalanceKobo: z.number() }), ...errorResponses } } },
      async (req) => {
        const wallets = await deps.db.wallet.findMany({
          where: { userId: req.user!.id, ...(req.query.includeArchived ? {} : { archivedAt: null }) },
          include: { rules: { where: { deletedAt: null }, select: { id: true } } },
          orderBy: { createdAt: 'asc' },
        });
        const bals = await withTx(deps.db, (tx) => balancesOf(tx, wallets.map((w) => w.ledgerAccountId)));
        const data = wallets.map((w) => walletOut(w, bals.get(w.ledgerAccountId) ?? 0n, w.rules[0]?.id ?? null));
        return { data, totalBalanceKobo: data.reduce((s, w) => s + w.balanceKobo, 0) };
      },
    );

    app.post(
      '/wallets',
      {
        schema: {
          tags: ['Wallets'],
          summary: 'Create a wallet',
          description: 'Wallets start at zero and only receive automatic allocations from split rules. The target is informational and never locks funds.',
          security: sec,
          body: z.object({ name: trimmed(1, 60), category: WalletCategory, targetKobo: PositiveKobo.optional(), description: z.string().trim().max(280).optional() }),
          response: { 201: WalletOut, ...errorResponses },
        },
      },
      async (req, reply) => {
        const u = req.user!;
        const w = await withTx(deps.db, async (tx) => {
          const count = await tx.wallet.count({ where: { userId: u.id, archivedAt: null } });
          if (count >= 20) throw unprocessable('WALLET_LIMIT', 'You can have at most 20 wallets');
          const id = crypto.randomUUID();
          const ledgerAccountId = await createUserAccount(tx, { userId: u.id, type: 'USER_WALLET', code: walletLedgerCode(id), name: `Wallet ${req.body.name}` });
          const wallet = await tx.wallet.create({
            data: { id, userId: u.id, name: req.body.name, category: req.body.category, targetKobo: req.body.targetKobo ? BigInt(req.body.targetKobo) : null, description: req.body.description ?? null, ledgerAccountId },
          });
          await audit(tx, { actorId: u.id, actorRole: 'USER', action: 'WALLET_CREATED', targetType: 'wallet', targetId: wallet.id, ip: req.ip });
          return wallet;
        });
        reply.status(201);
        return walletOut(w, 0n, null);
      },
    );

    const ownWallet = async (userId: string, id: string) => {
      const w = await deps.db.wallet.findFirst({ where: { id, userId } });
      if (!w) throw notFound('Wallet');
      return w;
    };

    app.get(
      '/wallets/:id',
      {
        schema: {
          tags: ['Wallets'],
          summary: 'Wallet detail: balance, target progress, totals and activity',
          security: sec,
          params: IdParams,
          response: {
            200: WalletOut.extend({ totalAllocatedKobo: z.number(), totalMovedBackKobo: z.number(), pendingKobo: z.number(), activity: z.array(TransactionOut) }),
            ...errorResponses,
          },
        },
      },
      async (req) => {
        const w = await ownWallet(req.user!.id, req.params.id);
        const [bal, alloc, moved, activity, ruleId] = await Promise.all([
          withTx(deps.db, (tx) => balanceOf(tx, w.ledgerAccountId)),
          deps.db.transaction.aggregate({ where: { walletId: w.id, type: 'WALLET_ALLOCATION', status: 'SUCCESS' }, _sum: { amountKobo: true } }),
          deps.db.transaction.aggregate({ where: { walletId: w.id, type: 'WALLET_TO_SALARY', status: 'SUCCESS' }, _sum: { amountKobo: true } }),
          deps.db.transaction.findMany({ where: { walletId: w.id }, orderBy: { createdAt: 'desc' }, take: 20 }),
          activeRuleFor({ walletId: w.id }),
        ]);
        return {
          ...walletOut(w, bal, ruleId),
          totalAllocatedKobo: toJsonKobo(alloc._sum.amountKobo ?? 0n)!,
          totalMovedBackKobo: toJsonKobo(moved._sum.amountKobo ?? 0n)!,
          pendingKobo: 0,
          activity: activity.map(transactionOut),
        };
      },
    );

    app.patch(
      '/wallets/:id',
      {
        schema: {
          tags: ['Wallets'],
          summary: 'Update wallet details',
          security: sec,
          params: IdParams,
          body: z.object({ name: trimmed(1, 60).optional(), category: WalletCategory.optional(), targetKobo: PositiveKobo.nullable().optional(), description: z.string().trim().max(280).nullable().optional() }),
          response: { 200: WalletOut, ...errorResponses },
        },
      },
      async (req) => {
        const w = await ownWallet(req.user!.id, req.params.id);
        if (w.archivedAt) throw conflict('WALLET_ARCHIVED', 'This wallet was removed');
        const b = req.body;
        const updated = await deps.db.wallet.update({
          where: { id: w.id },
          data: { name: b.name, category: b.category, description: b.description, targetKobo: b.targetKobo === undefined ? undefined : b.targetKobo === null ? null : BigInt(b.targetKobo) },
        });
        await audit(deps.db, { actorId: req.user!.id, actorRole: 'USER', action: 'WALLET_UPDATED', targetType: 'wallet', targetId: w.id, ip: req.ip });
        return walletOut(updated, await withTx(deps.db, (tx) => balanceOf(tx, w.ledgerAccountId)), await activeRuleFor({ walletId: w.id }));
      },
    );

    app.delete(
      '/wallets/:id',
      {
        schema: {
          tags: ['Wallets'],
          summary: 'Remove a wallet',
          description: 'Blocked while the wallet holds money. History is kept; the linked rule is removed so it never looks operational.',
          security: sec,
          params: IdParams,
          response: { 200: Ok, ...errorResponses },
        },
      },
      async (req) => {
        const w = await ownWallet(req.user!.id, req.params.id);
        await withTx(deps.db, async (tx) => {
          await lockAccount(tx, w.ledgerAccountId);
          if ((await balanceOf(tx, w.ledgerAccountId)) !== 0n) throw conflict('WALLET_NOT_EMPTY', 'Move the balance back to your salary account before removing this wallet');
          await tx.wallet.update({ where: { id: w.id }, data: { archivedAt: new Date() } });
          await tx.splitRule.updateMany({ where: { walletId: w.id, deletedAt: null }, data: { deletedAt: new Date(), status: 'PAUSED' } });
          await audit(tx, { actorId: req.user!.id, actorRole: 'USER', action: 'WALLET_REMOVED', targetType: 'wallet', targetId: w.id, ip: req.ip });
        });
        return { ok: true as const };
      },
    );

    app.post(
      '/wallets/:id/move-to-salary',
      {
        config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
        schema: {
          tags: ['Wallets'],
          summary: 'Move money from a wallet back to the salary account',
          description: 'Internal ledger movement (no fee). Requires KYC approval and an Idempotency-Key header.',
          security: sec,
          params: IdParams,
          headers: IdempotencyHeader,
          body: z.object({ amountKobo: PositiveKobo }),
          response: { 201: TransactionOut, ...errorResponses },
        },
      },
      async (req, reply) =>
        withIdempotency(deps, req, reply, `wallet-move:${req.params.id}`, async (key) => {
          const u = req.user!;
          if (u.kycStatus !== 'APPROVED') throw forbidden('KYC_REQUIRED', 'Complete identity verification to move funds');
          const w = await ownWallet(u.id, req.params.id);
          const amount = BigInt(req.body.amountKobo);
          const txn = await withTx(deps.db, async (tx) => {
            await advisoryLock(tx, `wallet-move:${u.id}:${key}`);
            await lockAccount(tx, w.ledgerAccountId);
            const bal = await balanceOf(tx, w.ledgerAccountId);
            if (amount > bal) throw unprocessable('INSUFFICIENT_WALLET_BALANCE', 'Amount exceeds the wallet balance', { availableKobo: toJsonKobo(bal) });
            const salary = await salaryLedgerAccountId(tx, u.id);
            const ref = `PS-MOV-${crypto.randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`;
            await postJournal(tx, { reference: ref, type: 'WALLET_TO_SALARY', userId: u.id, description: `Move from wallet ${w.name}`, postings: move(w.ledgerAccountId, salary, amount) });
            const t = await tx.transaction.create({
              data: {
                userId: u.id,
                reference: ref,
                type: 'WALLET_TO_SALARY',
                status: 'SUCCESS',
                amountKobo: amount,
                description: `Moved from ${w.name} to salary account`,
                sourceLabel: `Wallet: ${w.name}`,
                destinationLabel: 'Salary account',
                walletId: w.id,
                completedAt: new Date(),
              },
            });
            await audit(tx, { actorId: u.id, actorRole: 'USER', action: 'WALLET_MOVED_TO_SALARY', targetType: 'wallet', targetId: w.id, metadata: { amountKobo: amount.toString() }, ip: req.ip });
            return t;
          });
          return { status: 201, body: transactionOut(txn) };
        }),
    );

    // ================= Beneficiaries =================
    app.post(
      '/beneficiaries/resolve',
      {
        config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
        schema: {
          tags: ['Beneficiaries'],
          summary: 'Look up the account name for a bank account (confirm before saving)',
          security: sec,
          body: z.object({ bankCode: z.string().min(2).max(10), accountNumber: AccountNumber }),
          response: { 200: z.object({ accountName: z.string(), bankCode: z.string(), accountNumber: z.string() }), ...errorResponses },
        },
      },
      async (req) => {
        const r = await deps.payments.resolveAccount(req.body).catch((e: Error) => {
          throw unprocessable('ACCOUNT_LOOKUP_FAILED', `Could not verify this account: ${e.message}`);
        });
        return { accountName: r.accountName, ...req.body };
      },
    );

    const BenInput = z.object({
      name: trimmed(1, 80),
      category: BeneficiaryCategory,
      bankCode: z.string().min(2).max(10),
      accountNumber: AccountNumber,
      accountName: trimmed(1, 120).describe('The name returned by /beneficiaries/resolve, confirmed by the user'),
      narration: z.string().trim().max(100).optional(),
    });

    const verifyAccount = async (bankCode: string, accountNumber: string, confirmedName: string) => {
      const banks = await deps.payments.listBanks();
      const bank = banks.find((b) => b.code === bankCode);
      if (!bank) throw badRequest('UNKNOWN_BANK', 'Unknown bank code');
      const r = await deps.payments.resolveAccount({ bankCode, accountNumber }).catch((e: Error) => {
        throw unprocessable('ACCOUNT_LOOKUP_FAILED', `Could not verify this account: ${e.message}`);
      });
      const n = (s: string) => s.toUpperCase().replace(/[^A-Z]/g, '');
      if (n(r.accountName) !== n(confirmedName)) throw unprocessable('ACCOUNT_NAME_MISMATCH', 'The confirmed account name does not match the bank record', { accountName: r.accountName });
      return { bankName: bank.name, accountName: r.accountName };
    };

    app.get(
      '/beneficiaries',
      { schema: { tags: ['Beneficiaries'], summary: 'List beneficiaries', security: sec, querystring: z.object({ includeArchived: z.coerce.boolean().default(false) }), response: { 200: z.object({ data: z.array(BeneficiaryOut) }), ...errorResponses } } },
      async (req) => {
        const bens = await deps.db.beneficiary.findMany({
          where: { userId: req.user!.id, ...(req.query.includeArchived ? {} : { archivedAt: null }) },
          include: { rules: { where: { deletedAt: null }, select: { id: true } } },
          orderBy: { createdAt: 'asc' },
        });
        return { data: bens.map((b) => beneficiaryOut(b, b.rules[0]?.id ?? null)) };
      },
    );

    app.post(
      '/beneficiaries',
      {
        schema: {
          tags: ['Beneficiaries'],
          summary: 'Save a beneficiary',
          description: 'Re-verifies the account with the bank before saving. Creating a beneficiary never moves money.',
          security: sec,
          body: BenInput,
          response: { 201: BeneficiaryOut, ...errorResponses },
        },
      },
      async (req, reply) => {
        const u = req.user!;
        const b = req.body;
        const dup = await deps.db.beneficiary.findFirst({ where: { userId: u.id, bankCode: b.bankCode, accountNumberLast4: b.accountNumber.slice(-4), archivedAt: null } });
        if (dup && deps.cipher.decrypt(dup.accountNumberEnc) === b.accountNumber) throw conflict('BENEFICIARY_EXISTS', 'This account is already saved as a beneficiary');
        const v = await verifyAccount(b.bankCode, b.accountNumber, b.accountName);
        const ben = await deps.db.beneficiary.create({
          data: {
            userId: u.id,
            name: b.name,
            category: b.category,
            bankCode: b.bankCode,
            bankName: v.bankName,
            accountNumberEnc: deps.cipher.encrypt(b.accountNumber),
            accountNumberLast4: b.accountNumber.slice(-4),
            accountName: v.accountName,
            narration: b.narration ?? null,
          },
        });
        await audit(deps.db, { actorId: u.id, actorRole: 'USER', action: 'BENEFICIARY_CREATED', targetType: 'beneficiary', targetId: ben.id, ip: req.ip });
        reply.status(201);
        return beneficiaryOut(ben, null);
      },
    );

    const ownBen = async (userId: string, id: string) => {
      const b = await deps.db.beneficiary.findFirst({ where: { id, userId } });
      if (!b) throw notFound('Beneficiary');
      return b;
    };

    app.get(
      '/beneficiaries/:id',
      {
        schema: {
          tags: ['Beneficiaries'],
          summary: 'Beneficiary detail with recent transfers',
          security: sec,
          params: IdParams,
          response: { 200: BeneficiaryOut.extend({ recentTransfers: z.array(TransactionOut) }), ...errorResponses },
        },
      },
      async (req) => {
        const b = await ownBen(req.user!.id, req.params.id);
        const recent = await deps.db.transaction.findMany({ where: { beneficiaryId: b.id }, orderBy: { createdAt: 'desc' }, take: 20 });
        return { ...beneficiaryOut(b, await activeRuleFor({ beneficiaryId: b.id })), recentTransfers: recent.map(transactionOut) };
      },
    );

    app.patch(
      '/beneficiaries/:id',
      {
        schema: {
          tags: ['Beneficiaries'],
          summary: 'Update a beneficiary',
          description: 'Changing bank or account number requires accountName and re-validates with the bank.',
          security: sec,
          params: IdParams,
          body: BenInput.partial(),
          response: { 200: BeneficiaryOut, ...errorResponses },
        },
      },
      async (req) => {
        const b = await ownBen(req.user!.id, req.params.id);
        if (b.archivedAt) throw conflict('BENEFICIARY_ARCHIVED', 'This beneficiary was removed');
        const body = req.body;
        const accountChanged = (body.bankCode && body.bankCode !== b.bankCode) || (body.accountNumber && body.accountNumber !== deps.cipher.decrypt(b.accountNumberEnc));
        const data: Record<string, unknown> = { name: body.name, category: body.category, narration: body.narration };
        if (accountChanged) {
          const bankCode = body.bankCode ?? b.bankCode;
          const accountNumber = body.accountNumber ?? deps.cipher.decrypt(b.accountNumberEnc);
          if (!body.accountName) throw badRequest('ACCOUNT_NAME_REQUIRED', 'Confirm the account name when changing account details');
          const v = await verifyAccount(bankCode, accountNumber, body.accountName);
          Object.assign(data, {
            bankCode,
            bankName: v.bankName,
            accountName: v.accountName,
            accountNumberEnc: deps.cipher.encrypt(accountNumber),
            accountNumberLast4: accountNumber.slice(-4),
            providerRecipientId: null,
          });
        }
        const updated = await deps.db.beneficiary.update({ where: { id: b.id }, data });
        await audit(deps.db, { actorId: req.user!.id, actorRole: 'USER', action: 'BENEFICIARY_UPDATED', targetType: 'beneficiary', targetId: b.id, metadata: { accountChanged: !!accountChanged }, ip: req.ip });
        return beneficiaryOut(updated, await activeRuleFor({ beneficiaryId: b.id }));
      },
    );

    app.delete(
      '/beneficiaries/:id',
      { schema: { tags: ['Beneficiaries'], summary: 'Remove a beneficiary (history is kept)', security: sec, params: IdParams, response: { 200: Ok, ...errorResponses } } },
      async (req) => {
        const b = await ownBen(req.user!.id, req.params.id);
        const pending = await deps.db.transaction.count({ where: { beneficiaryId: b.id, status: { in: ['PENDING', 'PROCESSING', 'RETRYING'] } } });
        if (pending) throw conflict('PENDING_TRANSFERS', 'Wait for pending transfers to this beneficiary to complete');
        await withTx(deps.db, async (tx) => {
          await tx.beneficiary.update({ where: { id: b.id }, data: { archivedAt: new Date() } });
          await tx.splitRule.updateMany({ where: { beneficiaryId: b.id, deletedAt: null }, data: { deletedAt: new Date(), status: 'PAUSED' } });
          await audit(tx, { actorId: req.user!.id, actorRole: 'USER', action: 'BENEFICIARY_REMOVED', targetType: 'beneficiary', targetId: b.id, ip: req.ip });
        });
        return { ok: true as const };
      },
    );
  };
