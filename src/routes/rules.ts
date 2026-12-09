import type { SplitRule } from '@prisma/client';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { validateRuleSet } from '../core/allocation.js';
import { advisoryLock } from '../core/accounts.js';
import { audit } from '../core/audit.js';
import type { Deps } from '../core/deps.js';
import { withTx, type Tx } from '../db.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { percentToBps } from '../lib/money.js';
import { requireVerifiedEmail } from '../http/auth-guard.js';
import { RuleOut, ruleOut } from '../http/presenters.js';
import { errorResponses, Id, IdParams, Ok, PositiveKobo, trimmed } from '../http/schemas.js';

const sec = [{ bearerAuth: [] }];
const tag = ['Split rules'];

const RuleBase = z.object({
  name: trimmed(1, 60),
  destinationType: z.enum(['WALLET', 'BENEFICIARY']),
  destinationId: Id,
  method: z.enum(['FIXED', 'PERCENTAGE']),
  fixedKobo: PositiveKobo.optional().describe('Required when method = FIXED'),
  percentage: z.number().gt(0).max(100).optional().describe('Required when method = PERCENTAGE. Up to 2 decimals, e.g. 12.5'),
  priority: z.number().int().min(1).max(10).describe('1 = runs first, 10 = runs last. Ties run in creation order.'),
});

function methodValue(b: { method?: 'FIXED' | 'PERCENTAGE'; fixedKobo?: number; percentage?: number }) {
  if (b.method === 'FIXED') {
    if (b.fixedKobo === undefined) throw badRequest('FIXED_AMOUNT_REQUIRED', 'fixedKobo is required for a fixed rule');
    return { fixedKobo: BigInt(b.fixedKobo), percentageBps: null };
  }
  if (b.percentage === undefined) throw badRequest('PERCENTAGE_REQUIRED', 'percentage is required for a percentage rule');
  let bps: number;
  try {
    bps = percentToBps(b.percentage);
  } catch {
    throw badRequest('INVALID_PERCENTAGE', 'Percentage supports at most 2 decimal places');
  }
  return { fixedKobo: null, percentageBps: bps };
}

export const ruleRoutes =
  (deps: Deps): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook('preHandler', requireVerifiedEmail(deps));

    const loadOwn = async (tx: Tx | Deps['db'], userId: string, id: string) => {
      const r = await tx.splitRule.findFirst({ where: { id, userId, deletedAt: null }, include: { wallet: true, beneficiary: true } });
      if (!r) throw notFound('Rule');
      return r;
    };

    const assertDestination = async (tx: Tx, userId: string, type: 'WALLET' | 'BENEFICIARY', id: string, excludeRuleId?: string) => {
      if (type === 'WALLET') {
        const w = await tx.wallet.findFirst({ where: { id, userId, archivedAt: null } });
        if (!w) throw notFound('Wallet');
      } else {
        const b = await tx.beneficiary.findFirst({ where: { id, userId, archivedAt: null } });
        if (!b) throw notFound('Beneficiary');
      }
      // One rule per destination (also enforced by a partial unique index).
      const other = await tx.splitRule.findFirst({
        where: { userId, deletedAt: null, ...(type === 'WALLET' ? { walletId: id } : { beneficiaryId: id }), ...(excludeRuleId ? { id: { not: excludeRuleId } } : {}) },
      });
      if (other) throw conflict('DESTINATION_HAS_RULE', 'This destination already has a split rule. Edit that rule instead.', { ruleId: other.id });
    };

    /** Activation checks (PRD FR-16): KYC, valid fields, no over-allocation across active rules. */
    const assertActivatable = async (tx: Tx, userId: string, rule: Pick<SplitRule, 'id' | 'method' | 'fixedKobo' | 'percentageBps'>) => {
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      if (user.kycStatus !== 'APPROVED') throw forbidden('KYC_REQUIRED', 'Rules can be saved as drafts, but activating them requires identity verification');
      const active = await tx.splitRule.findMany({ where: { userId, status: 'ACTIVE', deletedAt: null, id: { not: rule.id } } });
      const v = validateRuleSet([...active, rule], user.expectedSalaryKobo);
      if (!v.ok) throw unprocessable(v.code, v.message);
    };

    app.get(
      '/rules',
      {
        schema: {
          tags: tag,
          summary: 'List split rules',
          security: sec,
          querystring: z.object({ status: z.enum(['ALL', 'ACTIVE', 'PAUSED', 'DRAFT']).default('ALL') }),
          response: { 200: z.object({ data: z.array(RuleOut), totals: z.object({ activePercentage: z.number(), activeFixedKobo: z.number() }) }), ...errorResponses },
        },
      },
      async (req) => {
        const rules = await deps.db.splitRule.findMany({
          where: { userId: req.user!.id, deletedAt: null, ...(req.query.status === 'ALL' ? {} : { status: req.query.status }) },
          include: { wallet: true, beneficiary: true },
          orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
        });
        const active = rules.filter((r) => r.status === 'ACTIVE');
        return {
          data: rules.map(ruleOut),
          totals: {
            activePercentage: active.reduce((s, r) => s + (r.percentageBps ?? 0), 0) / 100,
            activeFixedKobo: Number(active.reduce((s, r) => s + (r.fixedKobo ?? 0n), 0n)),
          },
        };
      },
    );

    app.post(
      '/rules',
      {
        schema: {
          tags: tag,
          summary: 'Create a split rule',
          description:
            'Rules are created as DRAFT (no money moves). Set activate=true to activate immediately after review, or call POST /rules/{id}/activate. One rule per destination; one method and value per rule.',
          security: sec,
          body: RuleBase.extend({ activate: z.boolean().default(false) }),
          response: { 201: RuleOut, ...errorResponses },
        },
      },
      async (req, reply) => {
        const u = req.user!;
        const b = req.body;
        const mv = methodValue(b);
        const rule = await withTx(deps.db, async (tx) => {
          await advisoryLock(tx, `rules:${u.id}`);
          await assertDestination(tx, u.id, b.destinationType, b.destinationId);
          const candidate = { id: '00000000-0000-0000-0000-000000000000', method: b.method, ...mv };
          if (b.activate) await assertActivatable(tx, u.id, candidate);
          const r = await tx.splitRule.create({
            data: {
              userId: u.id,
              name: b.name,
              destinationType: b.destinationType,
              walletId: b.destinationType === 'WALLET' ? b.destinationId : null,
              beneficiaryId: b.destinationType === 'BENEFICIARY' ? b.destinationId : null,
              method: b.method,
              ...mv,
              priority: b.priority,
              status: b.activate ? 'ACTIVE' : 'DRAFT',
            },
            include: { wallet: true, beneficiary: true },
          });
          await audit(tx, { actorId: u.id, actorRole: 'USER', action: b.activate ? 'RULE_CREATED_ACTIVE' : 'RULE_CREATED_DRAFT', targetType: 'rule', targetId: r.id, metadata: { method: b.method, priority: b.priority }, ip: req.ip });
          return r;
        });
        reply.status(201);
        return ruleOut(rule);
      },
    );

    app.get('/rules/:id', { schema: { tags: tag, summary: 'Get a rule', security: sec, params: IdParams, response: { 200: RuleOut, ...errorResponses } } }, async (req) =>
      ruleOut(await loadOwn(deps.db, req.user!.id, req.params.id)),
    );

    app.patch(
      '/rules/:id',
      {
        schema: {
          tags: tag,
          summary: 'Edit a rule',
          description: 'Editing an ACTIVE rule re-runs activation checks. Past executions keep a snapshot of the rule as it was.',
          security: sec,
          params: IdParams,
          body: RuleBase.partial(),
          response: { 200: RuleOut, ...errorResponses },
        },
      },
      async (req) => {
        const u = req.user!;
        const b = req.body;
        const rule = await withTx(deps.db, async (tx) => {
          await advisoryLock(tx, `rules:${u.id}`);
          const r = await loadOwn(tx, u.id, req.params.id);
          const destinationType = b.destinationType ?? r.destinationType;
          const destinationId = b.destinationId ?? (destinationType === r.destinationType ? r.walletId ?? r.beneficiaryId : undefined);
          if (!destinationId) throw badRequest('DESTINATION_REQUIRED', 'destinationId is required when changing destination type');
          if (b.destinationType || b.destinationId) await assertDestination(tx, u.id, destinationType, destinationId, r.id);
          const method = b.method ?? r.method;
          const mv =
            b.method || b.fixedKobo !== undefined || b.percentage !== undefined
              ? methodValue({ method, fixedKobo: b.fixedKobo ?? (r.fixedKobo !== null ? Number(r.fixedKobo) : undefined), percentage: b.percentage ?? (r.percentageBps !== null ? r.percentageBps / 100 : undefined) })
              : { fixedKobo: r.fixedKobo, percentageBps: r.percentageBps };
          if (r.status === 'ACTIVE') await assertActivatable(tx, u.id, { id: r.id, method, ...mv });
          const updated = await tx.splitRule.update({
            where: { id: r.id },
            data: {
              name: b.name,
              priority: b.priority,
              destinationType,
              walletId: destinationType === 'WALLET' ? destinationId : null,
              beneficiaryId: destinationType === 'BENEFICIARY' ? destinationId : null,
              method,
              ...mv,
            },
            include: { wallet: true, beneficiary: true },
          });
          await audit(tx, { actorId: u.id, actorRole: 'USER', action: 'RULE_UPDATED', targetType: 'rule', targetId: r.id, metadata: { fields: Object.keys(b) }, ip: req.ip });
          return updated;
        });
        return ruleOut(rule);
      },
    );

    const transition = (action: 'activate' | 'pause' | 'resume', summary: string) =>
      app.post(
        `/rules/:id/${action}`,
        { schema: { tags: tag, summary, security: sec, params: IdParams, response: { 200: RuleOut, ...errorResponses } } },
        async (req) => {
          const u = req.user!;
          const rule = await withTx(deps.db, async (tx) => {
            await advisoryLock(tx, `rules:${u.id}`);
            const r = await loadOwn(tx, u.id, req.params.id);
            const dest = r.destinationType === 'WALLET' ? r.wallet : r.beneficiary;
            if (action === 'pause') {
              if (r.status !== 'ACTIVE') throw conflict('INVALID_STATE', 'Only active rules can be paused');
            } else {
              if (action === 'activate' && r.status !== 'DRAFT') throw conflict('INVALID_STATE', 'Only draft rules can be activated');
              if (action === 'resume' && r.status !== 'PAUSED') throw conflict('INVALID_STATE', 'Only paused rules can be resumed');
              if (!dest || dest.archivedAt) throw conflict('DESTINATION_REMOVED', 'The destination of this rule was removed');
              await assertActivatable(tx, u.id, r);
            }
            const updated = await tx.splitRule.update({
              where: { id: r.id },
              data: { status: action === 'pause' ? 'PAUSED' : 'ACTIVE' },
              include: { wallet: true, beneficiary: true },
            });
            await audit(tx, { actorId: u.id, actorRole: 'USER', action: `RULE_${action.toUpperCase()}D`.replace('PAUSED', 'PAUSED'), targetType: 'rule', targetId: r.id, ip: req.ip });
            return updated;
          });
          return ruleOut(rule);
        },
      );
    transition('activate', 'Activate a draft rule (after the user reviewed it)');
    transition('pause', 'Pause an active rule (stops future runs)');
    transition('resume', 'Resume a paused rule');

    app.delete(
      '/rules/:id',
      { schema: { tags: tag, summary: 'Delete a rule (history is kept)', security: sec, params: IdParams, response: { 200: Ok, ...errorResponses } } },
      async (req) => {
        const r = await loadOwn(deps.db, req.user!.id, req.params.id);
        await deps.db.splitRule.update({ where: { id: r.id }, data: { deletedAt: new Date(), status: 'PAUSED' } });
        await audit(deps.db, { actorId: req.user!.id, actorRole: 'USER', action: 'RULE_DELETED', targetType: 'rule', targetId: r.id, ip: req.ip });
        return { ok: true as const };
      },
    );
  };
