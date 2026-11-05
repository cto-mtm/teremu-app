import { NO_TAX, netPrice, type TaxSetting } from "./cost.js";
import { bucketIndex, docDay, type RangeWindow } from "./range.js";
import { categoryGroup, type Category, type DocType } from "./vocab.js";

/**
 * Purchase spend — the pure pieces the app's Pulse (app/src/lib/domain.ts
 * re-exports them) and the API's assistant (getFoodBeverageCost) share,
 * so "what's my beverage cost" in the chat is the Pulse card's number
 * (docs/client-feedback-2026-11-plan.md #12 and §5 follow-up rows).
 * Structural types: each side passes its own invoice / ingredient /
 * menu / revenue shapes, already in BASE currency (docs/multi-currency.md).
 */

export interface SpendLine {
  total: number;
  ingredientId?: string | null;
  category?: Category | null;
}
export interface SpendDoc {
  status: string;
  docType?: DocType;
  expenseTag?: string | null;
  invoiceDate: string | null;
  createdAt: number;
  total: number | null;
  subtotal?: number | null;
  discount?: number | null;
  linePricesIncludeTax?: boolean;
  lineItems: readonly SpendLine[];
}

/** The document types that are purchases (money out, or back for a credit
 * memo). Listed, not "everything but delivery notes": a new document type
 * (a payslip, say) is NOT a purchase until it is added here. */
const PURCHASE_DOC_TYPES: readonly DocType[] = ["invoice", "credit_memo"];
/** Whether a document is a purchase (PURCHASE_DOC_TYPES). Absent docType =
 * a pre-docType document, a regular invoice. */
export const isPurchaseDoc = (doc: { docType?: DocType }): boolean => PURCHASE_DOC_TYPES.includes(doc.docType ?? "invoice");

/**
 * A FOOD invoice: approved, not diverted to a tagged expense, and a
 * purchase document — a delivery note is out (the matching factura
 * carries the money — counting both would double everything). Every
 * pantry / food-cost / vendor-spend aggregation filters on this.
 */
export const isFoodInvoice = (inv: Pick<SpendDoc, "status" | "expenseTag" | "docType">): boolean =>
  inv.status === "approved" && !inv.expenseTag && isPurchaseDoc(inv);

/** +1 for a purchase, −1 for a credit memo: its amounts are stored as
 * positive magnitudes and every spend sum applies the sign here
 * (docs/us-market-readiness.md A8). */
export const invoiceSign = (inv: { docType?: DocType }): 1 | -1 => (inv.docType === "credit_memo" ? -1 : 1);
/** A document's total as money in or out of the restaurant (null total = 0). */
export const signedTotal = (inv: { docType?: DocType; total: number | null }): number => (inv.total ?? 0) * invoiceSign(inv);
/** A line's total with its document's sign. */
export const signedLineTotal = (inv: { docType?: DocType }, line: { total: number }): number => line.total * invoiceSign(inv);

/**
 * The share of a document's line amounts that is net of tax and
 * discount, from its printed totals block (unitless, so it holds in base
 * and in printed figures alike): subtotal ÷ (subtotal + discount) for net
 * lines, subtotal ÷ (total + discount) for lines printed gross. 1 when the
 * document carries no subtotal (pre-#7: the line sum, as before).
 */
export function netFactor(inv: Pick<SpendDoc, "subtotal" | "discount" | "total" | "linePricesIncludeTax">): number {
  const subtotal = inv.subtotal;
  if (subtotal == null || !(subtotal > 0)) return 1;
  const discount = inv.discount && inv.discount > 0 ? inv.discount : 0;
  const lines = inv.linePricesIncludeTax ? (inv.total ?? 0) + discount : subtotal + discount;
  return lines > 0 ? Math.min(1, subtotal / lines) : 1;
}

/**
 * What a food invoice spent on FOOD: the sum of its lines, which is what
 * ingredientSpend and the vendor pages add up too. The printed `total`
 * also carries tax, delivery and deposits (docs/us-market-readiness.md
 * A7) — dividing that by net revenue overstated food cost % in every
 * market. A document with no priced lines falls back to its total.
 *
 * NET, always (docs/client-feedback-2026-11-plan.md #7): a document with a
 * printed totals block contributes its lines scaled to the printed
 * subtotal — a document discount spread pro rata, gross-printed ticket
 * lines brought to net (netFactor) — so it equals `subtotal` when the
 * reviewer kept every line and stays proportional when they removed one.
 * Pre-#7 documents (no block) are the line sum, unchanged.
 */
export function foodSpend(inv: Omit<SpendDoc, "status" | "invoiceDate" | "createdAt" | "expenseTag">): number {
  const lines = inv.lineItems.reduce((s, l) => s + (l.total > 0 ? l.total : 0), 0);
  if (lines > 0) return lines * netFactor(inv) * invoiceSign(inv);
  if (inv.subtotal != null && inv.subtotal > 0) return inv.subtotal * invoiceSign(inv);
  return signedTotal(inv);
}

// ── Food vs beverage (docs/client-feedback-2026-11-plan.md #12) ─────

/**
 * The category a purchase line counts under: the pantry ingredient's
 * CURRENT category when the line is linked (a correction re-buckets past
 * spend), else OCR's guess on the line, else `other`. The one rule the
 * spend drilldown and the Beverage % card share.
 */
export function lineCategory(
  line: Pick<SpendLine, "ingredientId" | "category">,
  ingredientsById: ReadonlyMap<string, { category?: Category | null }>,
): Category {
  const ing = line.ingredientId ? ingredientsById.get(line.ingredientId) : undefined;
  return ing?.category ?? line.category ?? "other";
}

/**
 * The ONE walk over purchase lines the category breakdowns share (the
 * spend drilldown, the Beverage % card, the assistant): every positive
 * line of every food invoice whose restaurant day falls in `win`, with
 * its signed NET amount (credit memos negative, netFactor applied — #7)
 * and its category (`lineCategory`). `onDoc` sees each counted document once.
 */
export function eachSpendLine<D extends SpendDoc>(
  win: RangeWindow,
  invoices: readonly D[],
  ingredientsById: ReadonlyMap<string, { category?: Category | null }>,
  onLine: (line: D["lineItems"][number], amount: number, category: Category, inv: D) => void,
  onDoc?: (inv: D) => void,
): void {
  for (const inv of invoices) {
    if (!isFoodInvoice(inv)) continue;
    if (bucketIndex(win, docDay(win, inv.invoiceDate, inv.createdAt)) < 0) continue;
    onDoc?.(inv);
    const net = netFactor(inv);
    for (const line of inv.lineItems) {
      if (line.total <= 0) continue;
      onLine(line, signedLineTotal(inv, line) * net, lineCategory(line, ingredientsById), inv);
    }
  }
}

/**
 * NET spend on drinks (beverage + alcohol, `categoryGroup`) over `win`:
 * the same walk the spend drilldown sums (eachSpendLine), so the card
 * equals the drilldown's Beverage slice. A lineless document has no
 * category and counts in no group. Each CATEGORY is clamped at 0 before
 * summing, exactly as the drilldown drops a non-positive slice: a period
 * whose credit memos outweigh its wine purchases shows no wine spend,
 * never a negative one, and the card still equals the slice.
 */
export function beverageSpend(
  win: RangeWindow,
  invoices: readonly SpendDoc[],
  ingredientsById: ReadonlyMap<string, { category?: Category | null }>,
): number {
  const byCategory = new Map<Category, number>();
  eachSpendLine(win, invoices, ingredientsById, (_line, amount, category) => {
    if (categoryGroup(category) === "beverage") byCategory.set(category, (byCategory.get(category) ?? 0) + amount);
  });
  return [...byCategory.values()].reduce((s, v) => s + Math.max(0, v), 0);
}

export interface DrinkMenuItem {
  id: string;
  price: number;
  beverage?: boolean;
}
export interface SalesDay {
  date: string;
  itemsSold: readonly { menuItemId: string; qty: number }[];
  itemsNet?: Record<string, number>;
}

/**
 * Drinks sales over `win`, or null when no dish is tagged as a drink.
 * The tag is server-owned (`menuItems.beverage`, set from the POS drinks
 * categories — docs/pos.md §Categories); revenue lines name dishes
 * (`itemsSold[].menuItemId`). A POS entry carries each dish's real net
 * sales (`itemsNet`, the projector) and that is used; a manual or older
 * POS entry has units only, so each drink is ESTIMATED at its NET menu
 * price (the restaurant's tax setting, like every margin). A tagged menu
 * with no drinks sold in the range is 0, not null.
 */
export function drinksRevenue(
  win: RangeWindow,
  revenue: readonly SalesDay[],
  menuItems: readonly DrinkMenuItem[],
  tax: TaxSetting = NO_TAX,
): number | null {
  const drinks = new Map(menuItems.filter((m) => m.beverage === true).map((m) => [m.id, m]));
  if (drinks.size === 0) return null;
  let total = 0;
  for (const r of revenue) {
    if (bucketIndex(win, r.date) < 0) continue;
    if (r.itemsNet) {
      for (const [id, amount] of Object.entries(r.itemsNet)) if (drinks.has(id)) total += amount;
      continue;
    }
    for (const s of r.itemsSold) {
      const m = drinks.get(s.menuItemId);
      if (m && s.qty > 0) total += s.qty * netPrice(m.price, tax);
    }
  }
  return Math.max(0, total);
}

export interface BeverageCost {
  /** Beverage spend ÷ the revenue below, as a percent; null without revenue. */
  pct: number | null;
  /** `drinks`: dishes carry the POS drinks tag, so the ratio is over drinks
   * sales; `total`: no tag yet, so it is over ALL revenue (the card says so). */
  basis: "drinks" | "total";
  spend: number;
  revenue: number;
}

/**
 * The Pulse Beverage % card over a range: net drinks spend ÷ drinks
 * revenue when the menu is drinks-tagged, else ÷ `totalRevenue` (the
 * range's revenue). Food cost % is untouched by this (decision 5: it
 * still includes drinks).
 */
export function beverageCost(
  win: RangeWindow,
  breakdownDocs: readonly SpendDoc[],
  revenue: readonly SalesDay[],
  totalRevenue: number,
  ingredientsById: ReadonlyMap<string, { category?: Category | null }>,
  menuItems: readonly DrinkMenuItem[],
  tax: TaxSetting = NO_TAX,
): BeverageCost {
  const spend = beverageSpend(win, breakdownDocs, ingredientsById);
  const drinks = drinksRevenue(win, revenue, menuItems, tax);
  const rev = drinks ?? totalRevenue;
  return {
    pct: rev > 0 ? (spend / rev) * 100 : null,
    basis: drinks == null ? "total" : "drinks",
    spend,
    revenue: rev,
  };
}
