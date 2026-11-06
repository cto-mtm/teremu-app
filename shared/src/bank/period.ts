/**
 * Which month the "upload last month's statement" banner asks for, and
 * whether an account's statements already cover it (docs/bank-feeds.md
 * §The monthly loop, step 1). Dates are the restaurant's (todayIn).
 */

/** The month before `today`'s, as YYYY-MM. */
export function previousMonth(today: string): string {
  const [y, m] = today.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** The last day of a YYYY-MM month, as YYYY-MM-DD. */
export function lastDayOf(period: string): string {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/**
 * A month counts as covered once an account's statements reach within
 * this many days of its end: a CSV or Excel export states no period, only
 * movements, and the last days of a month are often a weekend with none.
 */
export const COVERAGE_SLACK_DAYS = 4;

/** Whether statements covering through `coveredThrough` cover `period`. */
export function periodCovered(coveredThrough: string | null | undefined, period: string): boolean {
  if (!coveredThrough) return false;
  const end = new Date(`${lastDayOf(period)}T00:00:00Z`).getTime() - COVERAGE_SLACK_DAYS * 86_400_000;
  return coveredThrough >= new Date(end).toISOString().slice(0, 10);
}
