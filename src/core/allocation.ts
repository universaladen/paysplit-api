/**
 * Pure allocation engine. No I/O. Given a base amount, the funds actually available,
 * and the user's active rules, it decides what each rule receives.
 *
 * Semantics (PRD FR-15 / FR-19 / section 9):
 *  - Rules run in ascending priority (1 = highest). Ties go to the earlier-created rule.
 *  - FIXED requests exactly its amount.
 *  - PERCENTAGE requests a share of the ORIGINAL base (the base never shrinks after
 *    higher-priority rules run). Amounts are floored to the kobo, so rounding can
 *    never over-allocate; the fractional kobo stays in the salary account.
 *  - A rule is funded in full or skipped ("Skipped - Insufficient Funds"); never partially.
 *    Later rules are still evaluated against what remains.
 *  - Whatever is not allocated stays in the salary account (the remainder).
 *  - Total allocated never exceeds `availableKobo`.
 */
import { percentOf } from '../lib/money.js';

export type SkipReason =
  | 'INSUFFICIENT_FUNDS'
  | 'ZERO_AMOUNT'
  | 'DESTINATION_UNAVAILABLE'
  | 'LIMIT_EXCEEDED'
  | 'KYC_NOT_APPROVED';

export interface EngineRule {
  id: string;
  priority: number;
  createdAt: Date;
  method: 'FIXED' | 'PERCENTAGE';
  fixedKobo: bigint | null;
  percentageBps: number | null;
  destinationType: 'WALLET' | 'BENEFICIARY';
  /** False when the wallet/beneficiary was archived. */
  destinationAvailable: boolean;
}

export interface AllocationLine {
  ruleId: string;
  priority: number;
  destinationType: 'WALLET' | 'BENEFICIARY';
  requestedKobo: bigint;
  allocatedKobo: bigint;
  skipped: boolean;
  skipReason: SkipReason | null;
  /** Funds that were available when this rule's turn came. */
  availableBeforeKobo: bigint;
}

export interface AllocationPlan {
  baseKobo: bigint;
  availableKobo: bigint;
  lines: AllocationLine[];
  allocatedKobo: bigint;
  remainingKobo: bigint;
}

/** Extra gate for outbound transfers (tiered limits). Returns remaining allowance in kobo. */
export interface OutboundLimit {
  singleTransferMaxKobo: bigint;
  remainingDailyKobo: bigint;
}

export function sortRules<T extends { priority: number; createdAt: Date; id: string }>(rules: T[]): T[] {
  return [...rules].sort(
    (a, b) =>
      a.priority - b.priority ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
  );
}

export function requestedAmount(rule: Pick<EngineRule, 'method' | 'fixedKobo' | 'percentageBps'>, baseKobo: bigint): bigint {
  if (rule.method === 'FIXED') return rule.fixedKobo ?? 0n;
  return percentOf(baseKobo, rule.percentageBps ?? 0);
}

export function planAllocation(input: {
  baseKobo: bigint;
  availableKobo: bigint;
  rules: EngineRule[];
  outboundLimit?: OutboundLimit;
}): AllocationPlan {
  const { baseKobo, availableKobo } = input;
  if (baseKobo < 0n || availableKobo < 0n) throw new Error('amounts must be non-negative');

  let remaining = availableKobo;
  let dailyLeft = input.outboundLimit?.remainingDailyKobo ?? null;
  const lines: AllocationLine[] = [];

  for (const rule of sortRules(input.rules)) {
    const requested = requestedAmount(rule, baseKobo);
    const line: AllocationLine = {
      ruleId: rule.id,
      priority: rule.priority,
      destinationType: rule.destinationType,
      requestedKobo: requested,
      allocatedKobo: 0n,
      skipped: true,
      skipReason: null,
      availableBeforeKobo: remaining,
    };

    if (!rule.destinationAvailable) line.skipReason = 'DESTINATION_UNAVAILABLE';
    else if (requested <= 0n) line.skipReason = 'ZERO_AMOUNT';
    else if (requested > remaining) line.skipReason = 'INSUFFICIENT_FUNDS';
    else if (
      rule.destinationType === 'BENEFICIARY' &&
      input.outboundLimit &&
      (requested > input.outboundLimit.singleTransferMaxKobo || (dailyLeft !== null && requested > dailyLeft))
    )
      line.skipReason = 'LIMIT_EXCEEDED';
    else {
      line.skipped = false;
      line.allocatedKobo = requested;
      remaining -= requested;
      if (rule.destinationType === 'BENEFICIARY' && dailyLeft !== null) dailyLeft -= requested;
    }
    lines.push(line);
  }

  const allocated = availableKobo - remaining;
  return { baseKobo, availableKobo, lines, allocatedKobo: allocated, remainingKobo: remaining };
}

/**
 * Static validation used when activating a rule: total percentage across active rules
 * must not exceed 100%, and if the user declared an expected salary, the combined
 * requests must fit inside it.
 */
export function validateRuleSet(
  rules: Pick<EngineRule, 'method' | 'fixedKobo' | 'percentageBps'>[],
  expectedSalaryKobo: bigint | null,
): { ok: true } | { ok: false; code: string; message: string } {
  const totalBps = rules.reduce((s, r) => s + (r.method === 'PERCENTAGE' ? r.percentageBps ?? 0 : 0), 0);
  if (totalBps > 10_000) {
    return { ok: false, code: 'OVER_ALLOCATION', message: `Active percentage rules total ${totalBps / 100}% which exceeds 100%` };
  }
  if (expectedSalaryKobo !== null) {
    const total = rules.reduce((s, r) => s + requestedAmount(r, expectedSalaryKobo), 0n);
    if (total > expectedSalaryKobo) {
      return {
        ok: false,
        code: 'OVER_ALLOCATION',
        message: `Active rules request ${total} kobo but expected salary is ${expectedSalaryKobo} kobo`,
      };
    }
  }
  return { ok: true };
}
