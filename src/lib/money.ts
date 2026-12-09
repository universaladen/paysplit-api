/**
 * Money helpers. All amounts are integer minor units (kobo) held as BigInt.
 * Floats are never used for money.
 */
export const CURRENCY = 'NGN';
export const BPS_DENOMINATOR = 10_000n; // 100.00%

/** Percentage of a base, floored to the kobo so a rule can never over-allocate. */
export function percentOf(baseKobo: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error('bps out of range');
  return (baseKobo * BigInt(bps)) / BPS_DENOMINATOR;
}

/** Convert a percentage like 12.5 into basis points (1250). Max 2 decimals. */
export function percentToBps(percent: number): number {
  const bps = Math.round(percent * 100);
  if (Math.abs(bps / 100 - percent) > 1e-9) throw new Error('percentage supports at most 2 decimals');
  return bps;
}

export function bpsToPercent(bps: number): number {
  return bps / 100;
}

/** Serialize kobo for JSON. Throws rather than silently losing precision. */
export function toJsonKobo(v: bigint | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('amount exceeds safe integer range');
  return n;
}

export function formatNaira(kobo: bigint): string {
  const neg = kobo < 0n;
  const abs = neg ? -kobo : kobo;
  const naira = abs / 100n;
  const k = (abs % 100n).toString().padStart(2, '0');
  const withCommas = naira.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}NGN ${withCommas}.${k}`;
}
