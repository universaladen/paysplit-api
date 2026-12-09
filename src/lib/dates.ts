/** Timezone-aware calendar helpers (no external deps; uses Intl). */

export function zonedParts(date: Date, timeZone: string): { year: number; month: number; day: number } {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

/** Pay-cycle label, e.g. "2026-12", computed in the user's timezone. */
export function cyclePeriod(date: Date, timeZone: string): string {
  const { year, month } = zonedParts(date, timeZone);
  return `${year}-${String(month).padStart(2, '0')}`;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Expected salary date for a given month. If the configured day does not exist in that
 * month (e.g. 31 in February), the last calendar day is used (PRD FR-08).
 */
export function expectedSalaryDate(year: number, month: number, day: number): { year: number; month: number; day: number } {
  return { year, month, day: Math.min(day, daysInMonth(year, month)) };
}

/** Next expected salary date (inclusive of today) in the user's timezone, as YYYY-MM-DD. */
export function nextExpectedSalaryDate(now: Date, timeZone: string, day: number): string {
  const today = zonedParts(now, timeZone);
  let { year, month } = today;
  let d = expectedSalaryDate(year, month, day);
  if (d.day < today.day) {
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
    d = expectedSalaryDate(year, month, day);
  }
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

export function todayIso(now: Date, timeZone: string): string {
  const t = zonedParts(now, timeZone);
  return `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`;
}
