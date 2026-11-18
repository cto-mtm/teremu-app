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
  /** The gross total, canonical (base currency for a converted document). */
  total?: number | null;
  subtotal?: number | null;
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
  /**
   * Purchase documents of the period that carry NO tax breakdown (no
   * totals block at all, `hasTaxBlock`), so they are not in `amount`:
   * read before the totals block existed, a receipt that printed none, or
   * an approval that dropped a block its reviewed lines no longer matched.
   * A printed subtotal with no tax row (exempt food for resale) IS a
   * breakdown: it says the tax was zero. `total` = their gross (credit memos
   * subtract), so the card can say how much money it cannot see into.
   */
  missing: { documents: number; total: number };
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
 * restaurant's day it was created (`timezone`) — the date rule of every
 * Pulse chart (range.ts docDay). A purchase document with no totals
 * block is counted in `missing`, never guessed.
 */
export function sumTaxesPaid(docs: Iterable<TaxDocLike>, from: string, to: string, timezone?: string | null): TaxPaid {
  const byRate = new Map<string, TaxPaidRate>();
  let amount = 0;
  let documents = 0;
  const missing = { documents: 0, total: 0 };
  for (const doc of docs) {
    if (doc.status !== "approved" || !isPurchaseDoc(doc)) continue;
    const date = doc.invoiceDate ?? todayIn(timezone, doc.createdAt);
    if (date < from || date > to) continue;
    const sign = doc.docType === "credit_memo" ? -1 : 1;
    if (!hasTaxBlock(doc)) {
      missing.documents += 1;
      missing.total += sign * (doc.total ?? 0);
      continue;
    }
    if (!doc.taxes?.length) continue;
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
    missing: { documents: missing.documents, total: round(missing.total) },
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
  taxes?: readonly { amount: number; kind?: TaxKind }[] | null;
  warnings?: readonly string[];
}

/** The tax identity's relative tolerance (linesFitTaxIdentity). */
const IDENTITY_REL = 0.001;

/** Money to the cent. */
export const roundCents = (x: number): number => Math.round(x * 100) / 100;

/** Σ taxes as they act on the total: a withholding is kept back by the buyer. */
export const sumSignedTaxes = (taxes: readonly { amount: number; kind?: TaxKind }[]): number =>
  roundCents(taxes.reduce((s, t) => s + (t.kind === "withholding" ? -t.amount : t.amount), 0));

/**
 * The identity that does not need the subtotal: net lines (less the
 * printed discount) + Σ taxes = the printed total. Only for net lines with
 * taxes that move the total: lines that already add up to the total are
 * gross (or the taxes are ~0), and then the identity tells nothing.
 */
export function linesFitTaxIdentity(lineSum: number, doc: Omit<TaxBlockDoc, "subtotal" | "warnings">): boolean {
  const total = doc.total ?? 0;
  if (doc.linePricesIncludeTax || !doc.taxes?.length || !(total > 0) || !(lineSum > 0)) return false;
  const net = lineSum - (doc.discount ?? 0);
  if (nearAmount(net, total, total)) return false;
  // Tighter than nearAmount's 0.5 %: the identity overrides a printed
  // figure, so on a big invoice a missing line (50 on 12.100) must not
  // pass as cent rounding. 0.1 % still absorbs per-line rounding.
  return Math.abs(net + sumSignedTaxes(doc.taxes) - total) <= Math.max(TAX_TOLERANCE.abs, total * IDENTITY_REL);
}

/**
 * THE subtotal repair (docs/client-feedback-2026-11-plan.md #7), one rule
 * for extraction (functions taxes.ts repairSubtotal) and approval / the
 * Triage preview (keepsTaxBlock): when the net lines − discount + Σ taxes
 * add up to the printed total but the printed subtotal + Σ taxes do not,
 * every figure but the subtotal agrees, and the subtotal is Σ lines −
 * discount. A real ticket: subtotal read 551,70, lines 531,70, IVA 18,32 +
 * 73,19, total 623,21. A missing subtotal is derived the same way when
 * the identity holds. null = no repair (the printed subtotal stands, or
 * the block really disagrees and stays flagged). Gross-printed lines are
 * never repaired.
 */
export function repairedSubtotal(lineSum: number, doc: Omit<TaxBlockDoc, "warnings">): number | null {
  if (!linesFitTaxIdentity(lineSum, doc)) return null;
  const total = doc.total ?? 0;
  if (doc.subtotal != null && nearAmount(doc.subtotal + sumSignedTaxes(doc.taxes ?? []), total, total)) return null;
  return roundCents(lineSum - (doc.discount ?? 0));
}

/**
 * Do the lines (their sum) still add up to what the block says they
 * should — the subtotal before discount for net lines, the total for
 * gross-printed ones?
 */
export function linesMatchTaxBlock(lineSum: number, doc: Omit<TaxBlockDoc, "taxes" | "warnings">): boolean {
  const basis = doc.linePricesIncludeTax ? (doc.total ?? 0) : (doc.subtotal ?? doc.total ?? 0);
  const expected = basis + (doc.discount ?? 0);
  return nearAmount(lineSum, expected, expected);
}

export interface KeptBlock {
  /** Approval stores the printed total and block (else re-sums the lines). */
  keep: boolean;
  total: number;
  /** The subtotal approval stores: the reviewer's, the repaired one, or the printed one. */
  subtotal: number | null;
  /** The lines match that subtotal — Triage highlights `!linesMatch`. */
  linesMatch: boolean;
  /** The subtotal was repaired (repairedSubtotal). */
  repaired: boolean;
}

/**
 * Whether an approval keeps the PRINTED total and block (#7): the document
 * has one, OCR raised no doubt about it — unless the reviewer corrected the
 * printed total / subtotal (a human check), or the doubt was a subtotal
 * repairedSubtotal fixes (a document extracted before the repair moved to
 * extraction gets the same outcome) — and the reviewed lines still match
 * it. Otherwise approval re-sums the lines and drops the block. A subtotal
 * the reviewer typed is never repaired. Triage's preview reads the same
 * result, so its highlight and the approval agree.
 */
export function keepsTaxBlock(
  doc: TaxBlockDoc,
  lineSum: number,
  reviewer: { total?: number; subtotal?: number } = {},
): KeptBlock {
  const total = reviewer.total ?? doc.total ?? 0;
  const corrected = reviewer.total !== undefined || reviewer.subtotal !== undefined;
  const block = {
    total,
    subtotal: reviewer.subtotal ?? doc.subtotal ?? null,
    discount: doc.discount,
    linePricesIncludeTax: doc.linePricesIncludeTax,
    taxes: doc.taxes,
  };
  const fixed = reviewer.subtotal === undefined ? repairedSubtotal(lineSum, block) : null;
  const subtotal = fixed ?? block.subtotal;
  const linesMatch = linesMatchTaxBlock(lineSum, { ...block, subtotal });
  const trusted = fixed != null || corrected || !(doc.warnings ?? []).some((w) => TAX_BLOCK_DOUBTS.includes(w));
  const keep = hasTaxBlock(doc) && total > 0 && trusted && linesMatch;
  return { keep, total, subtotal, linesMatch, repaired: fixed != null };
}

// ── A tax the reviewer types (OCR read none) ────────────────────────

/** A VAT / sales-tax row the reviewer typed in Triage because the read
 * missed it: the rate and the amount, as printed on the paper. */
export interface ReviewerTax {
  rate: number;
  amount: number;
}

/** The typed rows as stored tax rows, in the market's kind (the country
 * pack's purchaseTax.kind, "vat" when it has none). A row with no amount
 * is dropped; the base is derived from rate and amount, never asked. */
export function reviewerTaxRows(typed: readonly ReviewerTax[] | undefined, kind: TaxKind): TaxRowLike[] {
  return (typed ?? [])
    .filter((t) => t.amount > 0 && t.rate >= 0 && t.rate <= 100)
    .map((t) => ({
      rate: t.rate,
      base: t.rate > 0 ? roundCents((t.amount * 100) / t.rate) : null,
      amount: roundCents(t.amount),
      kind,
    }));
}

export interface ReviewedBlock {
  total: number;
  subtotal: number;
  discount: number | null;
  taxes: TaxRowLike[];
  linePricesIncludeTax: boolean;
  /** The doc's warnings without the block doubts: a human typed the taxes. */
  warnings: string[];
}

/**
 * The totals block a document gets when the reviewer types the tax OCR
 * missed — one rule for the Triage preview and the approval, so both
 * agree (then keepsTaxBlock decides, as for a printed block). The typed
 * rows replace any VAT / sales-tax rows; a withholding or surcharge the
 * read found stays. The total is the printed one (the reviewer's
 * correction first); none read = net lines − discount + Σ taxes. Lines
 * that already add up to that total are gross (a ticket, "IVA incluido"),
 * otherwise net; the subtotal is total − Σ taxes. null = nothing typed.
 */
export function withReviewerTaxes(
  doc: Omit<TaxBlockDoc, "taxes"> & { taxes?: readonly TaxRowLike[] | null },
  lineSum: number,
  typed: readonly ReviewerTax[] | undefined,
  kind: TaxKind,
  reviewerTotal?: number,
): ReviewedBlock | null {
  const rows = reviewerTaxRows(typed, kind);
  if (rows.length === 0) return null;
  const taxes = [...(doc.taxes ?? []).filter((t) => !isRateTaxKind(t.kind)), ...rows];
  const sigma = sumSignedTaxes(taxes);
  const net = roundCents(lineSum - (doc.discount ?? 0));
  const printed = reviewerTotal ?? doc.total ?? 0;
  const total = printed > 0 ? printed : roundCents(net + sigma);
  return {
    total,
    subtotal: Math.max(0, roundCents(total - sigma)),
    discount: doc.discount ?? null,
    taxes,
    linePricesIncludeTax: printed > 0 && nearAmount(net, printed, printed),
    warnings: (doc.warnings ?? []).filter((w) => !TAX_BLOCK_DOUBTS.includes(w)),
  };
}
