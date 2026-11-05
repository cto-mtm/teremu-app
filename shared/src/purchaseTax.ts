import { todayIn } from "./dates.js";
import { isPurchaseDoc } from "./spend.js";
import { isRateTaxKind, type DocType, type TaxKind } from "./vocab.js";

/**
 * Taxes on purchase documents (docs/client-feedback-2026-11-plan.md #7) —
 * the pieces BOTH sides need, so the API's GET /taxes and the app's
 * Triage/Pulse agree to the cent: the money tolerance, which tax rows are
 * a rate (VAT / sales tax), whether a document carries a printed totals
 * block, the quarter arithmetic of the Pulse card and THE sum of purchase
 * tax in a period. Rates are percent points (10 = 10 %).
 */

/** Printed money agrees within 0.5 % of the reference, or 5 cents. */
export const TAX_TOLERANCE = { abs: 0.05, rel: 0.005 } as const;
export const nearAmount = (a: number, b: number, ref: number = Math.max(Math.abs(a), Math.abs(b))): boolean =>
  Math.abs(a - b) <= Math.max(TAX_TOLERANCE.abs, Math.abs(ref) * TAX_TOLERANCE.rel);

/** Whether a document carries a printed totals block (subtotal or a tax row). */
export const hasTaxBlock = (doc: { subtotal?: number | null; taxes?: readonly unknown[] | null }): boolean =>
  doc.subtotal != null || (doc.taxes?.length ?? 0) > 0;

// ── Periods (the Pulse card) ────────────────────────────────────────

export type TaxRange = "quarter" | "year";
export interface TaxPeriod {
  range: TaxRange;
  /** Inclusive ISO dates. */
  from: string;
  to: string;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The calendar quarter / year containing `day` (YYYY-MM-DD). */
export function taxPeriod(day: string, range: TaxRange): TaxPeriod {
  const [y, m] = day.split("-").map(Number);
  if (range === "year") return { range, from: `${y}-01-01`, to: `${y}-12-31` };
  const q = Math.floor((m - 1) / 3);
  const endMonth = q * 3 + 3;
  const lastDay = new Date(Date.UTC(y, endMonth, 0)).getUTCDate();
  return { range, from: `${y}-${pad(q * 3 + 1)}-01`, to: `${y}-${pad(endMonth)}-${pad(lastDay)}` };
}

/** The period `steps` quarters (or years) away from `period`. */
export function shiftTaxPeriod(period: TaxPeriod, steps: number): TaxPeriod {
  const [y, m] = period.from.split("-").map(Number);
  if (period.range === "year") return taxPeriod(`${y + steps}-01-01`, "year");
  const index = y * 4 + Math.floor((m - 1) / 3) + steps;
  return taxPeriod(`${Math.floor(index / 4)}-${pad((index % 4) * 3 + 1)}-01`, "quarter");
}

/** Days into a quarter during which the card opens on the PREVIOUS one:
 * the Spanish modelo 303 for a quarter is filed in the first 20 days of
 * the next. */
export const FILING_DAYS = 20;

/** The quarter the Pulse card opens on, for the restaurant's today. */
export function defaultTaxQuarter(today: string): TaxPeriod {
  const current = taxPeriod(today, "quarter");
  const day = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${current.from}T00:00:00Z`)) / 86_400_000;
  return day < FILING_DAYS ? shiftTaxPeriod(current, -1) : current;
}

// ── THE sum ─────────────────────────────────────────────────────────

export interface TaxRowLike {
  rate: number | null;
  base: number | null;
  amount: number;
  kind?: TaxKind;
}
export interface TaxDocLike {
  status: string;
  docType?: DocType;
  invoiceDate: string | null;
  createdAt: number;
  /** Canonical amounts: base currency for a converted document. */
  taxes?: readonly TaxRowLike[] | null;
}
export interface TaxPaidRate {
  /** null = a row that printed no rate. */
  rate: number | null;
  base: number;
  amount: number;
}
export interface TaxPaid {
  amount: number;
  byRate: TaxPaidRate[];
  /** Documents that contributed a tax row. */
  documents: number;
}

/**
 * Purchase tax (IVA soportado / sales tax paid) in [from, to], by rate —
 * the number a Spanish owner hands the gestor for modelo 303. Every
 * APPROVED document dated in the period counts, food AND bills approved
 * as an expense (their invoice keeps its printed block — manual expenses
 * carry no tax and are never guessed); a credit memo subtracts its tax; a
 * delivery note is excluded (the matching factura carries the money), and
 * so is every other non-purchase type (`isPurchaseDoc` lists the purchase
 * types — invoice, credit memo — rather than excluding a list). Only
 * VAT / sales-tax rows count. A document with no date is placed on the
 * restaurant's day it was created (`timezone`).
 */
export function sumTaxesPaid(docs: Iterable<TaxDocLike>, from: string, to: string, timezone?: string | null): TaxPaid {
  const byRate = new Map<string, TaxPaidRate>();
  let amount = 0;
  let documents = 0;
  for (const doc of docs) {
    if (doc.status !== "approved" || !isPurchaseDoc(doc) || !doc.taxes?.length) continue;
    const date = doc.invoiceDate ?? todayIn(timezone, doc.createdAt);
    if (date < from || date > to) continue;
    const sign = doc.docType === "credit_memo" ? -1 : 1;
    let counted = false;
    for (const t of doc.taxes) {
      if (!isRateTaxKind(t.kind) || !(t.amount > 0)) continue;
      const key = t.rate == null ? "none" : String(t.rate);
      const row = byRate.get(key) ?? { rate: t.rate, base: 0, amount: 0 };
      row.amount += sign * t.amount;
      row.base += sign * (t.base ?? 0);
      byRate.set(key, row);
      amount += sign * t.amount;
      counted = true;
    }
    if (counted) documents += 1;
  }
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    amount: round(amount),
    byRate: [...byRate.values()]
      .map((r) => ({ ...r, amount: round(r.amount), base: round(r.base) }))
      .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1)),
    documents,
  };
}

// ── What approval keeps (the API decides; Triage previews the same) ──

/** Validation findings that make a printed block untrustworthy as the
 * document's money: approval re-sums the lines instead. */
export const TAX_BLOCK_DOUBTS: readonly string[] = ["tax_mismatch", "total_mismatch", "discount_unclear"];

export interface TaxBlockDoc {
  total?: number | null;
  subtotal?: number | null;
  discount?: number | null;
  linePricesIncludeTax?: boolean;
  taxes?: readonly unknown[] | null;
  warnings?: readonly string[];
}

/**
 * Do the lines (their sum) still add up to what the block says they
 * should — the subtotal before discount for net lines, the total for
 * gross-printed ones? Triage highlights the opposite ("linesDiffer").
 */
export function linesMatchTaxBlock(lineSum: number, doc: Omit<TaxBlockDoc, "taxes" | "warnings">): boolean {
  const basis = doc.linePricesIncludeTax ? (doc.total ?? 0) : (doc.subtotal ?? doc.total ?? 0);
  const expected = basis + (doc.discount ?? 0);
  return nearAmount(lineSum, expected, expected);
}

/**
 * Whether an approval keeps the PRINTED total and block (#7): the document
 * has one, OCR raised no doubt about it — unless the reviewer corrected the
 * printed total / subtotal, a human check — and the reviewed lines still
 * match it. Otherwise approval re-sums the lines and drops the block.
 */
export function keepsTaxBlock(
  doc: TaxBlockDoc,
  lineSum: number,
  reviewer: { total?: number; subtotal?: number } = {},
): { keep: boolean; total: number; subtotal: number | null } {
  const total = reviewer.total ?? doc.total ?? 0;
  const subtotal = reviewer.subtotal ?? doc.subtotal ?? null;
  const corrected = reviewer.total !== undefined || reviewer.subtotal !== undefined;
  const keep =
    hasTaxBlock(doc) &&
    total > 0 &&
    (corrected || !(doc.warnings ?? []).some((w) => TAX_BLOCK_DOUBTS.includes(w))) &&
    linesMatchTaxBlock(lineSum, { total, subtotal, discount: doc.discount, linePricesIncludeTax: doc.linePricesIncludeTax });
  return { keep, total, subtotal };
}
