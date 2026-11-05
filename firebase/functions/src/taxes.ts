import { hasTaxBlock, isRateTaxKind, keepsTaxBlock, nearAmount, repairedSubtotal, roundCents as r2, sumSignedTaxes } from "@teremu/shared";
import type { Category, InvoiceDoc, LineItem, Subcategory, TaxAttribution, TaxLine } from "./models.js";
import type { PurchaseRate, PurchaseTaxRule } from "./countries/types.js";

/**
 * Taxes on purchase documents (docs/client-feedback-2026-11-plan.md #7),
 * pure and country-free: the pack supplies the rate map as data.
 *
 * The document's PRINTED totals block is the fact: `subtotal` (net, after
 * discount), `discount`, one `taxes[]` row per rate, and `total` (gross,
 * the canonical money figure). Rates are percent points (10 = 10 %).
 * Three jobs live here:
 *
 * 1. `checkTaxBlock` — the validation identity (subtotal + Σ taxes =
 *    total) and the line-vs-block checks that replace the old 0.98× /
 *    1.25× heuristic when a block exists.
 * 2. `attributeTaxRates` — deterministic per-line rates (never the LLM's):
 *    the rate printed on the line, else the pack's for the line's
 *    category, reconciled against the printed base of each rate.
 * 3. `approvalTotals` — what an approval stores as the document's money.
 */

/** The printed totals block as it travels between the stages. */
export interface TaxBlock {
  subtotal: number | null;
  discount: number | null;
  taxes: TaxLine[];
  /** Lines are printed gross (tax included): they add up to `total`. */
  linePricesIncludeTax: boolean;
}

export const TAX_MISMATCH = "tax_mismatch";
export const DISCOUNT_UNCLEAR = "discount_unclear";
export const CATEGORY_SUSPECT = "category_suspect";

/** Within 0.5 % of `ref`, or 5 cents — the shared money tolerance
 * (@teremu/shared TAX_TOLERANCE), so Triage's highlight agrees. */
export const near = nearAmount;
export { hasTaxBlock };

/** Σ taxes as they act on the total (withholdings subtract) — shared. */
export const sumTaxes = (taxes: readonly Pick<TaxLine, "amount" | "kind">[]): number => sumSignedTaxes(taxes);

/** Rows that are the market's VAT / sales tax (isRateTaxKind, shared). */
export const isRateTax = (t: Pick<TaxLine, "kind">): boolean => isRateTaxKind(t.kind);

const lineSum = (lines: readonly Pick<LineItem, "total">[]): number => r2(lines.reduce((s, l) => s + l.total, 0));

/**
 * Normalise a model-read block against the printed total: a rate the
 * model wrote as a fraction (0.1 for 10 %) is scaled when the row's own
 * base and amount say so, a missing rate is derived from the row's base
 * and amount (arithmetic on printed figures, never a guess), and a missing
 * subtotal or total is derived from the other through the taxes (the
 * prompt rule, applied deterministically too).
 */
export function completeTaxBlock(block: TaxBlock, total: number): { block: TaxBlock; total: number } {
  const taxes = block.taxes
    .filter((t) => t.amount > 0 || (t.base ?? 0) > 0)
    .map((t) => {
      let pct = t.rate;
      const implied = t.base && t.base > 0 && t.amount > 0 ? (t.amount / t.base) * 100 : null;
      if (pct != null && pct > 0 && pct < 1 && implied != null && Math.abs(100 * pct - implied) < 0.6) pct = r2(100 * pct);
      if (pct == null && implied != null && isRateTax(t)) pct = Math.round(implied * 10) / 10;
      return { ...t, rate: pct };
    });
  // A subtotal read as 0 next to a printed total is no subtotal at all.
  let subtotal = block.subtotal != null && block.subtotal <= 0 && total > 0 ? null : block.subtotal;
  let gross = total;
  if (taxes.length > 0) {
    if (subtotal == null && gross > 0) {
      const derived = r2(gross - sumTaxes(taxes));
      if (derived > 0) subtotal = derived;
    } else if (!(gross > 0) && subtotal != null) {
      gross = r2(subtotal + sumTaxes(taxes));
    }
  } else if (subtotal != null && !(gross > 0)) {
    gross = subtotal;
  }
  return { block: { ...block, taxes, subtotal }, total: gross };
}

export const SUBTOTAL_REPAIRED = "subtotal_repaired";

/**
 * A misread subtotal, repaired at extraction — before the block is checked
 * or attributed (its exempt group is subtotal − printed bases) — by THE
 * rule (@teremu/shared repairedSubtotal): net lines − discount + Σ taxes =
 * total while subtotal + Σ taxes ≠ total → subtotal := Σ lines − discount.
 * `read` = the figure the model read, for the reviewer's notice
 * (`subtotal_repaired`); absent = nothing repaired, the block as it came.
 */
export function repairSubtotal(
  lines: readonly Pick<LineItem, "total">[],
  total: number,
  block: TaxBlock,
): { block: TaxBlock; read?: number | null } {
  const fixed = repairedSubtotal(lineSum(lines), { ...block, total });
  if (fixed == null) return { block };
  return { block: { ...block, subtotal: fixed }, read: block.subtotal };
}

/**
 * Are the lines printed gross? The model's flag, checked against the
 * arithmetic when the block makes it decidable: lines that add up to the
 * printed total and not to the subtotal are gross; the reverse is net.
 */
export function linesAreGross(lines: readonly Pick<LineItem, "total">[], block: TaxBlock, total: number): boolean {
  const sum = lineSum(lines);
  const discount = block.discount ?? 0;
  const taxed = block.taxes.some((t) => isRateTax(t) && t.amount > 0);
  if (!taxed || block.subtotal == null || !(total > 0)) return block.linePricesIncludeTax;
  const toTotal = near(sum - discount, total, total);
  const toSubtotal = near(sum - discount, block.subtotal, block.subtotal);
  if (toTotal && !toSubtotal) return true;
  if (toSubtotal && !toTotal) return false;
  return block.linePricesIncludeTax;
}

/**
 * The validation identity, for a document that prints a totals block:
 * - `tax_mismatch` — subtotal + Σ taxes (withholdings subtract) ≠ total;
 * - `discount_unclear` — a printed discount the lines don't agree with
 *   (Σ lines − discount ≠ subtotal, or ≠ total for gross-printed lines);
 * - `total_mismatch` — the lines sit outside the band the old heuristic
 *   used (0.8× to 1.02×), now measured against the RIGHT figure: the
 *   subtotal before discount for net lines, the total for gross lines.
 *   Lines below it are legitimate (freight, deposits are not lines).
 */
export function checkTaxBlock(lines: readonly Pick<LineItem, "total">[], total: number, block: TaxBlock): string[] {
  const warnings: string[] = [];
  const sum = lineSum(lines);
  const discount = block.discount ?? 0;
  if (block.subtotal != null && block.taxes.length > 0 && total > 0 && !near(block.subtotal + sumTaxes(block.taxes), total, total)) {
    warnings.push(TAX_MISMATCH);
  }
  const basis = block.linePricesIncludeTax ? total : block.subtotal || total;
  if (discount > 0 && basis > 0 && !near(sum - discount, basis, basis)) warnings.push(DISCOUNT_UNCLEAR);
  const before = basis + discount;
  if (before > 0 && sum > 0 && (sum > before * 1.02 + 0.05 || sum < before * 0.8)) warnings.push("total_mismatch");
  return warnings;
}

/** The rate the pack charges a line's category, before any reconciliation. */
export function packRateFor(rule: PurchaseTaxRule, category: Category | undefined, subcategory: Subcategory | null | undefined): PurchaseRate {
  if (subcategory && rule.subcategories?.[subcategory] !== undefined) return rule.subcategories[subcategory]!;
  if (category && rule.categories?.[category] !== undefined) return rule.categories[category]!;
  return rule.default;
}

interface Group {
  rate: number;
  base: number;
}

/**
 * The printed bases by rate. A row that prints only rate and tax gets its
 * base back from them. Whatever the subtotal holds beyond the printed
 * bases is the exempt group (rate 0) — a US invoice prints tax on the
 * taxable lines only. null = not reconcilable (a rate row with no rate).
 */
function printedGroups(block: TaxBlock): Group[] | null {
  const byRate = new Map<number, number>();
  for (const t of block.taxes) {
    if (!isRateTax(t)) continue;
    if (t.rate == null) return null;
    const base = t.base ?? (t.rate > 0 ? r2((t.amount * 100) / t.rate) : null);
    if (base == null) return null;
    const key = r2(t.rate);
    byRate.set(key, r2((byRate.get(key) ?? 0) + base));
  }
  if (byRate.size === 0) return null;
  if (block.subtotal != null) {
    const rest = r2(block.subtotal - [...byRate.values()].reduce((s, b) => s + b, 0));
    if (rest > Math.max(0.05, block.subtotal * 0.005)) byRate.set(0, r2((byRate.get(0) ?? 0) + rest));
  }
  return [...byRate.entries()].map(([rate, base]) => ({ rate, base })).sort((a, b) => a.rate - b.rate);
}

export interface Attribution {
  lineItems: LineItem[];
  /** Absent = nothing to attribute (no rates printed). */
  taxAttribution?: TaxAttribution;
  warnings: string[];
}

/**
 * Per-line rate attribution, deterministic (Decision 1 — the LLM never
 * infers a rate). Each line gets, in order: (1) the rate the document
 * prints on it, (2) the pack's rate for its category ("taxed" = the one
 * rate the document prints), mapped onto the rates the document actually
 * prints. Then the lines are grouped by rate and each group's NET sum is
 * compared with the printed base for that rate (0.5 % or 5 ¢):
 *
 * - every group adds up → `confirmed`, rates kept;
 * - otherwise the single-line move that makes every group add up (one
 *   miscategorised line) is applied, the line marked `categorySuspect` and
 *   the document warned `category_suspect` → still `confirmed`;
 * - otherwise `unresolved`: the guessed rates are dropped (only rates the
 *   document printed on a line stay) — never a guess the paper contradicts.
 *   Gross-printed lines without a confirmed rate also get `tax_mismatch`,
 *   so the reviewer sees that their net cost is unknown.
 *
 * Net line value: a printed document discount is spread over the lines
 * pro rata; gross-printed lines are divided by (1 + rate).
 */
export function attributeTaxRates(lineItems: LineItem[], block: TaxBlock, rule?: PurchaseTaxRule): Attribution {
  const groups = printedGroups(block);
  if (lineItems.length === 0) return { lineItems, warnings: [] };
  // Tax-inclusive lines with no printed rate to take them to net (a ticket
  // that only says "IVA incluido"): their net cost is unknown — say so.
  if (!groups) return { lineItems, warnings: block.linePricesIncludeTax ? [TAX_MISMATCH] : [] };
  const rates = groups.map((g) => g.rate);
  const nonZero = rates.filter((r) => r > 0);
  const snap = (r: number): number | null => rates.find((g) => Math.abs(g - r) < 0.05) ?? null;
  const nearest = (r: number): number => rates.reduce((best, g) => (Math.abs(g - r) < Math.abs(best - r) ? g : best), rates[0]);
  const biggest = groups.reduce((a, b) => (b.base > a.base ? b : a)).rate;

  // (1) printed on the line → fixed; (2) the pack's, mapped onto the printed rates.
  const fixed = lineItems.map((l) => l.taxRate != null && snap(l.taxRate) != null);
  const start = lineItems.map((l, i): number => {
    if (fixed[i]) return snap(l.taxRate!)!;
    if (rates.length === 1) return rates[0];
    const want = rule ? packRateFor(rule, l.category, l.subcategory) : null;
    if (want === "taxed") return nonZero.length === 1 ? nonZero[0] : biggest;
    if (typeof want === "number") return snap(want) ?? nearest(want);
    return biggest;
  });

  const sum = lineSum(lineItems);
  const spread = block.discount && block.discount > 0 && sum > 0 ? (sum - block.discount) / sum : 1;
  const net = (l: LineItem, pct: number): number => (l.total * spread) / (block.linePricesIncludeTax ? 1 + pct / 100 : 1);
  const fits = (assign: number[]): boolean =>
    groups.every((g) => {
      const got = lineItems.reduce((s, l, i) => (assign[i] === g.rate ? s + net(l, g.rate) : s), 0);
      return near(got, g.base, g.base);
    });

  let assign = start;
  let moved = -1;
  if (!fits(assign)) {
    // Every single-line move that reconciles. More than one = the paper
    // cannot tell which line is miscategorised → unresolved, never a pick.
    const fixes: { assign: number[]; line: number }[] = [];
    for (let i = 0; i < lineItems.length; i += 1) {
      if (fixed[i]) continue;
      for (const r of rates) {
        if (r === start[i]) continue;
        const trial = start.slice();
        trial[i] = r;
        if (fits(trial)) fixes.push({ assign: trial, line: i });
      }
    }
    assign = fixes.length === 1 ? fixes[0].assign : [];
    moved = fixes.length === 1 ? fixes[0].line : -1;
  }

  if (assign.length === 0) {
    // Unresolved: keep only what the document printed per line.
    const kept = lineItems.map(({ taxRate: _t, categorySuspect: _c, ...l }, i) => (fixed[i] ? { ...l, taxRate: start[i] } : l));
    return {
      lineItems: kept,
      taxAttribution: "unresolved",
      warnings: block.linePricesIncludeTax ? [TAX_MISMATCH] : [],
    };
  }
  const out = lineItems.map(({ categorySuspect: _c, ...l }, i) => ({
    ...l,
    taxRate: assign[i],
    ...(i === moved ? { categorySuspect: true } : {}),
  }));
  return { lineItems: out, taxAttribution: "confirmed", warnings: moved >= 0 ? [CATEGORY_SUSPECT] : [] };
}

/**
 * A line's unit price net of tax, for the pantry's price roll: a
 * gross-printed line with a confirmed rate is divided by (1 + rate); any
 * other line already is net (or its rate is unknown — then gross stands,
 * and the document carried `tax_mismatch`).
 */
export const netUnitPrice = (unitPrice: number, taxRate: number | null | undefined, gross: boolean | undefined): number =>
  gross && taxRate != null && taxRate > 0 ? +(unitPrice / (1 + taxRate / 100)).toFixed(4) : unitPrice;

type BlockFields = Pick<InvoiceDoc, "total" | "subtotal" | "discount" | "taxes" | "linePricesIncludeTax" | "taxAttribution">;

export interface ApprovedTotals extends Partial<BlockFields> {
  total: number;
  /** false = the document's block was dropped (or it had none): the
   * caller deletes the stored block fields. */
  keptBlock: boolean;
}

/**
 * What an approval stores as the document's money. The PRINTED gross total
 * and its block are kept when the block is trustworthy: OCR raised no doubt
 * about it (tax_mismatch / total_mismatch / discount_unclear) and the
 * reviewed lines still match the subtotal. The reviewer may correct the
 * printed total / subtotal on the detail page (`reviewer`); a corrected
 * block skips the OCR doubts (a human checked it) but must still match
 * the lines. Anything else — no block, a doubtful one, lines removed or
 * edited away from it — is re-summed from the approved lines, as before,
 * and the block is dropped (never a total the lines contradict).
 */
export function approvalTotals(
  ocr: (Partial<BlockFields> & { warnings?: string[] }) | undefined,
  lines: readonly Pick<LineItem, "total">[],
  reviewer: { total?: number; subtotal?: number } = {},
): ApprovedTotals {
  const resum: ApprovedTotals = { total: lineSum(lines), keptBlock: false };
  if (!ocr) return resum;
  // The one rule, shared with Triage's preview (@teremu/shared keepsTaxBlock).
  const { keep, total, subtotal } = keepsTaxBlock(ocr, lineSum(lines), reviewer);
  if (!keep) return resum;
  return {
    total,
    subtotal,
    discount: ocr.discount ?? null,
    taxes: (ocr.taxes ?? []).map(({ baseBase: _b, baseAmount: _a, ...t }) => t),
    ...(ocr.linePricesIncludeTax ? { linePricesIncludeTax: true } : {}),
    ...(ocr.taxAttribution ? { taxAttribution: ocr.taxAttribution } : {}),
    keptBlock: true,
  };
}

/**
 * A totals block for lines a seed or the offline mock makes up, from the
 * pack's rates: net lines, one row per rate, total = subtotal + taxes.
 * "taxed" lines (US) take `taxedRate` (0 = no tax, the resale exemption).
 * Every line gets its rate. No pack rule = no taxes (subtotal = total).
 */
export function blockForLines(
  lineItems: LineItem[],
  rule: PurchaseTaxRule | undefined,
  taxedRate = 0,
): { lineItems: LineItem[]; subtotal: number; taxes: TaxLine[]; total: number } {
  const subtotal = lineSum(lineItems);
  if (!rule) return { lineItems, subtotal, taxes: [], total: subtotal };
  const rated = lineItems.map((l) => {
    const want = packRateFor(rule, l.category, l.subcategory);
    return { ...l, taxRate: want === "taxed" ? taxedRate : want };
  });
  const bases = new Map<number, number>();
  for (const l of rated) bases.set(l.taxRate, r2((bases.get(l.taxRate) ?? 0) + l.total));
  const kind = rule.kind;
  const taxes: TaxLine[] = [...bases.entries()]
    .filter(([rate]) => rate > 0)
    .sort(([a], [b]) => a - b)
    .map(([pct, base]) => ({ rate: pct, base, amount: r2((base * pct) / 100), kind }));
  return { lineItems: rated, subtotal, taxes, total: r2(subtotal + sumTaxes(taxes)) };
}
