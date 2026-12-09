import { describe, expect, it } from 'vitest';
import { planAllocation, validateRuleSet, type EngineRule } from '../src/core/allocation.js';
import { expectedSalaryDate, nextExpectedSalaryDate } from '../src/lib/dates.js';
import { formatNaira, percentOf, percentToBps } from '../src/lib/money.js';

const N = (naira: number) => BigInt(naira) * 100n;
let n = 0;
const rule = (p: Partial<EngineRule>): EngineRule => ({
  id: `r${++n}`,
  priority: 5,
  createdAt: new Date(2026, 0, 1, 0, 0, n),
  method: 'FIXED',
  fixedKobo: null,
  percentageBps: null,
  destinationType: 'WALLET',
  destinationAvailable: true,
  ...p,
});

describe('allocation engine', () => {
  it('splits the brief example exactly and leaves the remainder in the salary account', () => {
    const plan = planAllocation({
      baseKobo: N(600_000),
      availableKobo: N(600_000),
      rules: [
        rule({ priority: 1, method: 'PERCENTAGE', percentageBps: 1000 }), // 10% -> 60,000
        rule({ priority: 2, fixedKobo: N(100_000), destinationType: 'BENEFICIARY' }), // mother
        rule({ priority: 3, fixedKobo: N(50_000), destinationType: 'BENEFICIARY' }), // brother
        rule({ priority: 4, fixedKobo: N(200_000) }), // savings
      ],
    });
    expect(plan.lines.map((l) => l.allocatedKobo)).toEqual([N(60_000), N(100_000), N(50_000), N(200_000)]);
    expect(plan.allocatedKobo).toBe(N(410_000));
    expect(plan.remainingKobo).toBe(N(190_000));
    expect(plan.allocatedKobo + plan.remainingKobo).toBe(plan.availableKobo);
  });

  it('runs in ascending priority, ties broken by creation time', () => {
    const a = rule({ priority: 3, fixedKobo: 100n, createdAt: new Date(2026, 0, 2) });
    const b = rule({ priority: 1, fixedKobo: 100n });
    const c = rule({ priority: 3, fixedKobo: 100n, createdAt: new Date(2026, 0, 1) });
    const plan = planAllocation({ baseKobo: 1000n, availableKobo: 1000n, rules: [a, b, c] });
    expect(plan.lines.map((l) => l.ruleId)).toEqual([b.id, c.id, a.id]);
  });

  it('computes percentages on the original salary, not on what is left', () => {
    const plan = planAllocation({
      baseKobo: N(100_000),
      availableKobo: N(100_000),
      rules: [rule({ priority: 1, fixedKobo: N(50_000) }), rule({ priority: 2, method: 'PERCENTAGE', percentageBps: 2000 })],
    });
    expect(plan.lines[1]!.allocatedKobo).toBe(N(20_000)); // 20% of 100k, not of 50k
  });

  it('skips a rule it cannot fully fund (never partial) and keeps funding later rules', () => {
    const plan = planAllocation({
      baseKobo: N(100_000),
      availableKobo: N(100_000),
      rules: [rule({ priority: 1, fixedKobo: N(80_000) }), rule({ priority: 2, fixedKobo: N(30_000) }), rule({ priority: 3, fixedKobo: N(15_000) })],
    });
    expect(plan.lines.map((l) => [l.skipped, l.skipReason])).toEqual([
      [false, null],
      [true, 'INSUFFICIENT_FUNDS'],
      [false, null],
    ]);
    expect(plan.lines[1]!.allocatedKobo).toBe(0n);
    expect(plan.remainingKobo).toBe(N(5_000));
  });

  it('floors percentage rounding to the kobo so it can never over-allocate', () => {
    // 33.33% of 1.00 NGN (100 kobo) = 33.33 kobo -> 33
    expect(percentOf(100n, 3333)).toBe(33n);
    const plan = planAllocation({
      baseKobo: 100n,
      availableKobo: 100n,
      rules: [1, 2, 3].map((p) => rule({ priority: p, method: 'PERCENTAGE', percentageBps: 3333 })),
    });
    expect(plan.allocatedKobo).toBe(99n);
    expect(plan.remainingKobo).toBe(1n);
  });

  it('never allocates more than the available funds whatever the rules say (property check)', () => {
    for (let i = 0; i < 500; i++) {
      const available = BigInt(Math.floor(Math.random() * 1_000_000_00));
      const rules = Array.from({ length: 1 + Math.floor(Math.random() * 8) }, () =>
        Math.random() < 0.5
          ? rule({ priority: 1 + Math.floor(Math.random() * 10), fixedKobo: BigInt(1 + Math.floor(Math.random() * 50_000_000)) })
          : rule({ priority: 1 + Math.floor(Math.random() * 10), method: 'PERCENTAGE', percentageBps: 1 + Math.floor(Math.random() * 10_000) }),
      );
      const plan = planAllocation({ baseKobo: available, availableKobo: available, rules });
      const sum = plan.lines.reduce((s, l) => s + l.allocatedKobo, 0n);
      expect(sum).toBe(plan.allocatedKobo);
      expect(sum <= available).toBe(true);
      expect(plan.allocatedKobo + plan.remainingKobo).toBe(available);
      for (const l of plan.lines) expect(l.allocatedKobo === 0n || l.allocatedKobo === l.requestedKobo).toBe(true);
    }
  });

  it('skips beneficiary transfers above tier limits but still funds wallets', () => {
    const plan = planAllocation({
      baseKobo: N(1_000_000),
      availableKobo: N(1_000_000),
      rules: [rule({ priority: 1, fixedKobo: N(600_000), destinationType: 'BENEFICIARY' }), rule({ priority: 2, fixedKobo: N(600_000) })],
      outboundLimit: { singleTransferMaxKobo: N(500_000), remainingDailyKobo: N(5_000_000) },
    });
    expect(plan.lines[0]!.skipReason).toBe('LIMIT_EXCEEDED');
    expect(plan.lines[1]!.allocatedKobo).toBe(N(600_000));
  });

  it('skips rules whose destination was removed', () => {
    const plan = planAllocation({ baseKobo: 100n, availableKobo: 100n, rules: [rule({ fixedKobo: 10n, destinationAvailable: false })] });
    expect(plan.lines[0]!.skipReason).toBe('DESTINATION_UNAVAILABLE');
  });

  it('rejects rule sets whose percentages exceed 100% or exceed the declared salary', () => {
    expect(validateRuleSet([rule({ method: 'PERCENTAGE', percentageBps: 6000 }), rule({ method: 'PERCENTAGE', percentageBps: 5000 })], null).ok).toBe(false);
    expect(validateRuleSet([rule({ fixedKobo: N(500_000) }), rule({ method: 'PERCENTAGE', percentageBps: 2000 })], N(600_000)).ok).toBe(false);
    expect(validateRuleSet([rule({ fixedKobo: N(400_000) }), rule({ method: 'PERCENTAGE', percentageBps: 2000 })], N(600_000)).ok).toBe(true);
  });
});

describe('money and dates', () => {
  it('converts percentages to basis points and rejects >2 decimals', () => {
    expect(percentToBps(12.5)).toBe(1250);
    expect(percentToBps(10)).toBe(1000);
    expect(() => percentToBps(10.123)).toThrow();
  });
  it('formats naira', () => {
    expect(formatNaira(60_000_000n)).toBe('NGN 600,000.00');
    expect(formatNaira(5n)).toBe('NGN 0.05');
  });
  it('uses the last day of the month when the salary day does not exist', () => {
    expect(expectedSalaryDate(2026, 2, 31).day).toBe(28);
    expect(expectedSalaryDate(2028, 2, 30).day).toBe(29);
    expect(nextExpectedSalaryDate(new Date('2026-02-27T12:00:00Z'), 'Africa/Lagos', 31)).toBe('2026-02-28');
    expect(nextExpectedSalaryDate(new Date('2026-12-28T12:00:00Z'), 'Africa/Lagos', 25)).toBe('2027-01-25');
  });
});
