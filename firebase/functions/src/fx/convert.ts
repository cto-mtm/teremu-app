import type { LineItem, TaxLine } from "../models.js";

/**
 * Printed → base conversion. THE ONLY PLACE base amounts are computed
 * (docs/multi-currency.md — Principle 1). Runs once, at approval, in
 * the same write as the `fx` decision; everything downstream (pantry
 * roll, serializer, app) COPIES what this wrote and never recomputes.
 *
 * Rounding is decided here and nowhere else: totals to 2 dp, unit
 * prices to 4 dp (matching the pantry's per-stock-unit precision), so
 * cents can never drift between two views of the same invoice.
 *
 * `rate` follows fx/types.ts: document units per ONE base unit, so
 * base = printed / rate.
 */

export const toBaseTotal = (printed: number, rate: number): number => +(printed / rate).toFixed(2);
export const toBaseUnitPrice = (printed: number, rate: number): number => +(printed / rate).toFixed(4);

/** A line with its base amounts filled in from its printed ones. */
export function convertLineItem(li: LineItem, rate: number): LineItem {
  return {
    ...li,
    baseUnitPrice: toBaseUnitPrice(li.unitPrice, rate),
    baseTotal: toBaseTotal(li.total, rate),
  };
}

/**
 * Lines in base, plus the document's base total as the SUM of the
 * converted lines — not printedTotal / rate — so the invariant approval
 * already keeps in printed figures (`total` = Σ line totals) holds in
 * base too, and a per-invoice view and a per-ingredient view of the
 * same money can never disagree by a rounding cent.
 */
export function convertInvoice(
  lineItems: LineItem[],
  rate: number,
): { lineItems: LineItem[]; baseTotal: number } {
  if (!(rate > 0) || !Number.isFinite(rate)) throw new RangeError("fx rate must be a positive number");
  const converted = lineItems.map((li) => convertLineItem(li, rate));
  return {
    lineItems: converted,
    baseTotal: +converted.reduce((s, l) => s + (l.baseTotal ?? 0), 0).toFixed(2),
  };
}

/**
 * A base PRICE derived at an old rate, restated at a new one (the
 * reviewer corrected an approved document's rate). Linear in 1/rate, so
 * no printed figure is needed — used for the pantry's rolling price,
 * which was derived from this invoice's base line. 4 dp like unit prices.
 */
export const rerateBasePrice = (base: number, oldRate: number, newRate: number): number =>
  +((base * oldRate) / newRate).toFixed(4);

/** Whether a document carries any money at all (a priced line). An
 * unpriced foreign delivery note needs no rate — there is nothing to
 * convert. */
export const hasPricedLines = (lineItems: LineItem[]): boolean =>
  lineItems.some((l) => l.unitPrice > 0 || l.total > 0);

/**
 * The printed totals block in base (docs/client-feedback-2026-11-plan.md
 * #7): the gross total, the subtotal, the discount and every tax row's
 * base and amount, each converted on its own at 2 dp. For a document with
 * a block, `baseTotal` is the printed GROSS total in base — not the line
 * sum — because the block is what the document charges; the lines stay
 * converted line by line (convertInvoice), so a per-ingredient view still
 * adds up. The Pulse tax card sums `taxes[].baseAmount`.
 */
export function convertTotals(
  doc: { total?: number | null; subtotal?: number | null; discount?: number | null; taxes?: TaxLine[] },
  rate: number,
): { baseTotal: number; baseSubtotal?: number; baseDiscount?: number; taxes: TaxLine[] } {
  if (!(rate > 0) || !Number.isFinite(rate)) throw new RangeError("fx rate must be a positive number");
  return {
    baseTotal: toBaseTotal(doc.total ?? 0, rate),
    ...(doc.subtotal != null ? { baseSubtotal: toBaseTotal(doc.subtotal, rate) } : {}),
    ...(doc.discount != null && doc.discount > 0 ? { baseDiscount: toBaseTotal(doc.discount, rate) } : {}),
    taxes: (doc.taxes ?? []).map((t) => ({
      ...t,
      baseAmount: toBaseTotal(t.amount, rate),
      ...(t.base != null ? { baseBase: toBaseTotal(t.base, rate) } : {}),
    })),
  };
}
