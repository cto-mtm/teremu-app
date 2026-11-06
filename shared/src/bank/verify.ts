import type { BankIntegrity } from "../vocab.js";
import type { StatementWarning } from "./types.js";

/**
 * The deterministic balance checks every statement goes through
 * (docs/bank-feeds.md §Reading statements). The model never does
 * arithmetic: it copies the rows and the printed balances, and this code
 * decides whether they add up — exact to the cent, in integer minor units.
 *
 * - opening + Σ rows = closing, when both balances are printed;
 * - each printed running balance = the previous one + the rows since it,
 *   which locates the exact row where a reading went wrong (a statement
 *   that prints a balance only at the end of each day narrows it to that
 *   day's rows);
 * - a break that one row's sign explains is the commonest model slip
 *   (a credit read as a debit): `flipSigns` corrects exactly those, and
 *   only when the printed balances prove it — everything else is flagged,
 *   never corrected.
 */

/** What the checks need of a row. */
export interface BalanceRow {
  amountMinor: number;
  balanceAfterMinor?: number;
}

/** A run of rows ending on a printed running balance that does not chain. */
export interface BalanceBreak {
  /** The rows (0-based, as given) between the previous balance and this one. */
  rows: number[];
  /** printed balance − (previous balance + the rows' sum). */
  gapMinor: number;
}

export interface Verification {
  integrity: BankIntegrity;
  /** closing − (opening + Σ rows), when both are known. */
  gapMinor?: number;
  breaks: BalanceBreak[];
  /** The rows are listed newest first (the chain was walked backwards). */
  newestFirst: boolean;
  /** As given, else derived from the running balances (when they chain). */
  openingMinor?: number;
  closingMinor?: number;
}

const sum = (rows: BalanceRow[], idx: number[]): number => idx.reduce((s, i) => s + rows[i].amountMinor, 0);

/** Walk the rows in chronological order and check every printed balance. */
function walk(rows: BalanceRow[], opening: number | undefined, newestFirst: boolean) {
  const order = rows.map((_, i) => (newestFirst ? rows.length - 1 - i : i));
  const breaks: BalanceBreak[] = [];
  let prev = opening;
  let pending: number[] = [];
  let checks = 0;
  let firstAnchor: { at: number; before: number[] } | null = null;
  let lastAnchor: number | null = null;
  for (const i of order) {
    pending.push(i);
    const balance = rows[i].balanceAfterMinor;
    if (balance === undefined) continue;
    if (prev !== undefined) {
      checks += 1;
      const gap = balance - (prev + sum(rows, pending));
      if (gap !== 0) breaks.push({ rows: [...pending].sort((a, b) => a - b), gapMinor: gap });
    }
    if (!firstAnchor) firstAnchor = { at: i, before: [...pending] };
    lastAnchor = i;
    prev = balance;
    pending = [];
  }
  return { breaks, checks, firstAnchor, lastAnchor, tail: pending };
}

/** Check a statement's balances. Rows in the order the document lists them. */
export function verifyBalances(rows: BalanceRow[], openingMinor?: number | null, closingMinor?: number | null): Verification {
  const opening = openingMinor ?? undefined;
  const closing = closingMinor ?? undefined;
  const forward = walk(rows, opening, false);
  const backward = walk(rows, opening, true);
  // Newest-first listings (many banks) chain backwards; ties read as printed.
  const newestFirst = backward.breaks.length < forward.breaks.length;
  const w = newestFirst ? backward : forward;

  let derivedOpening = opening;
  let derivedClosing = closing;
  if (w.firstAnchor && w.breaks.length === 0) {
    const anchor = rows[w.firstAnchor.at].balanceAfterMinor!;
    derivedOpening ??= anchor - sum(rows, w.firstAnchor.before);
    derivedClosing ??= rows[w.lastAnchor!].balanceAfterMinor! + sum(rows, w.tail);
  }

  const gapMinor = opening !== undefined && closing !== undefined ? closing - (opening + sum(rows, rows.map((_, i) => i))) : undefined;
  const checked = gapMinor !== undefined || w.checks > 0;
  const integrity: BankIntegrity = w.breaks.length > 0 || (gapMinor ?? 0) !== 0 ? "mismatch" : checked ? "reconciled" : "unverified";
  return {
    integrity,
    ...(gapMinor !== undefined ? { gapMinor } : {}),
    breaks: w.breaks,
    newestFirst,
    ...(derivedOpening !== undefined ? { openingMinor: derivedOpening } : {}),
    ...(derivedClosing !== undefined ? { closingMinor: derivedClosing } : {}),
  };
}

/** The one row of `candidates` whose sign, flipped, closes `gap` — if exactly one does. */
function soleFlip(rows: BalanceRow[], candidates: number[], gap: number): number | null {
  const hits = candidates.filter((i) => rows[i].amountMinor !== 0 && -2 * rows[i].amountMinor === gap);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Correct the rows whose sign the printed balances prove wrong: within a
 * broken run, the one row whose flip closes the run's gap exactly; without
 * running balances, the one row whose flip closes opening + Σ = closing.
 * Ambiguous runs (two rows could explain it) are left alone. Returns new
 * rows; `flipped` lists the corrected indices for the preview to show.
 */
export function flipSigns<T extends BalanceRow>(rows: T[], openingMinor?: number | null, closingMinor?: number | null): { rows: T[]; flipped: number[] } {
  const v = verifyBalances(rows, openingMinor, closingMinor);
  if (v.integrity !== "mismatch") return { rows, flipped: [] };
  const flipped: number[] = [];
  for (const b of v.breaks) {
    const i = soleFlip(rows, b.rows, b.gapMinor);
    if (i !== null) flipped.push(i);
  }
  const hasAnchors = rows.some((r) => r.balanceAfterMinor !== undefined);
  if (!hasAnchors && v.gapMinor) {
    const i = soleFlip(rows, rows.map((_, k) => k), v.gapMinor);
    if (i !== null) flipped.push(i);
  }
  if (!flipped.length) return { rows, flipped };
  const out = rows.map((r, i) => (flipped.includes(i) ? { ...r, amountMinor: -r.amountMinor } : r));
  return { rows: out, flipped: flipped.sort((a, b) => a - b) };
}

/** The preview's notes for a verification: the gap, and every row of a broken run (1-based). */
export function verificationWarnings(v: Verification, flipped: number[] = []): StatementWarning[] {
  const warnings: StatementWarning[] = [];
  if (v.gapMinor) warnings.push({ code: "footer_mismatch", gapMinor: v.gapMinor });
  const broken = new Set(v.breaks.flatMap((b) => b.rows));
  for (const i of [...broken].sort((a, b) => a - b)) warnings.push({ code: "balance_break", row: i + 1 });
  for (const i of flipped) warnings.push({ code: "sign_flipped", row: i + 1 });
  return warnings;
}
