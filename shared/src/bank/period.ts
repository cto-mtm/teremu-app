import type { BankConnectionStatus, BankProvider } from "../vocab.js";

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

// ── The monthly reminder's rules (docs/bank-feeds.md §The monthly loop) ──

/** An account's live-feed pointer (Phase 2): `bankAccounts/{id}.connection`. */
export interface BankFeedPointer {
  provider: BankProvider;
  id: string;
  /** The connection's state, mirrored from `bankConnections/{…}`. */
  status: BankConnectionStatus;
}

/**
 * Whether an account's rows arrive by themselves (a live Plaid / Tink
 * feed): such an account never asks for a statement. A feed that stopped
 * (`needs_reauth`, `revoked`) asks again, so its month never goes stale.
 */
export const feedLive = (connection: BankFeedPointer | null | undefined): boolean =>
  !!connection && (connection.status === "active" || connection.status === "consent_expiring");

/** The minimum of an account the reminder reads. */
export interface ReminderAccount {
  id: string;
  label: string;
  status: "active" | "archived";
  coveredThrough: string | null;
  connection?: BankFeedPointer | null;
}

/**
 * The accounts that still owe `period`'s statement: active, not fed by a
 * live connection, and not covered yet. Empty when every account is
 * covered, archived or feed-linked: nothing to ask.
 */
export function accountsMissing(accounts: ReminderAccount[], period: string): { id: string; label: string }[] {
  return accounts
    .filter((a) => a.status === "active" && !feedLive(a.connection) && !periodCovered(a.coveredThrough, period))
    .map((a) => ({ id: a.id, label: a.label }));
}

/** A member's "Recordarme en 3 días" / "Este mes no" (`memberNotices/{uid}.bankStatement`). */
export interface StatementNotice {
  period: string;
  snoozedUntil?: string;
  dismissed?: boolean;
}

/** Whether this member put `period`'s reminder away (until after `today`, or for the month). */
export const statementNoticeHidden = (notice: StatementNotice | null | undefined, period: string, today: string): boolean =>
  notice?.period === period && (!!notice.dismissed || (!!notice.snoozedUntil && notice.snoozedUntil > today));
