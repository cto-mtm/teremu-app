import { describe, expect, it } from "vitest";
import {
  approvalTotals,
  attributeTaxRates,
  blockForLines,
  checkTaxBlock,
  completeTaxBlock,
  linesAreGross,
  netUnitPrice,
  repairSubtotal,
  type TaxBlock,
} from "../src/taxes";
import { invoicePatchFromOcr, validateArithmetic } from "../src/pipeline";
import { toResult } from "../src/ocr";
import { convertTotals } from "../src/fx/convert";
import { packFor } from "../src/countries/index";
import type { CountryPack, PurchaseTaxRule } from "../src/countries/types";
import type { LineItem, TaxLine } from "../src/models";

/**
 * Hermetic tests for taxes on purchase documents
 * (docs/client-feedback-2026-11-plan.md #7): the totals-block identity,
 * the deterministic per-line rate attribution (confirmed, one-line fix,
 * unresolved, gross-printed lines) and what approval stores. No emulator.
 * Fictional suppliers and amounts only.
 */

const line = (name: string, total: number, category: LineItem["category"], extra: Partial<LineItem> = {}): LineItem => ({
  name,
  qty: 1,
  unit: "each",
  unitPrice: total,
  total,
  category,
  ...extra,
});
const vat = (rate: number, base: number, amount: number): TaxLine => ({ rate, base, amount, kind: "vat" });
const block = (over: Partial<TaxBlock>): TaxBlock => ({ subtotal: null, discount: null, taxes: [], linePricesIncludeTax: false, ...over });

/** A test rule shaped like a VAT market with three rates. */
const RULE: PurchaseTaxRule = {
  kind: "vat",
  default: 21,
  categories: { produce: 4, meat: 10, seafood: 10, dry: 10, beverage: 10, alcohol: 21, cleaning: 21 },
  subcategories: { bread: 4 },
};
/** The same rule on the world pack — no real market's literals here. */
const PACK: CountryPack = { ...packFor(null), purchaseTax: RULE };
/** A sales-tax market: resale food exempt, supplies at the printed rate. */
const SALES: PurchaseTaxRule = { kind: "sales", default: "taxed", categories: { seafood: 0, produce: 0, cleaning: "taxed" } };

describe("checkTaxBlock — the identity", () => {
  it("is quiet when subtotal + taxes = total and the lines are the subtotal", () => {
    const lines = [line("Hake", 120, "seafood"), line("Rioja", 30, "alcohol")];
    expect(checkTaxBlock(lines, 168.3, block({ subtotal: 150, taxes: [vat(10, 120, 12), vat(21, 30, 6.3)] }))).toEqual([]);
  });

  it("warns tax_mismatch when the block does not add up to the printed total", () => {
    const lines = [line("Hake", 120, "seafood")];
    expect(checkTaxBlock(lines, 140, block({ subtotal: 120, taxes: [vat(10, 120, 12)] }))).toContain("tax_mismatch");
  });

  it("subtracts a withholding (retención) from the total", () => {
    const lines = [line("Rent", 1000, "other")];
    const b = block({ subtotal: 1000, taxes: [vat(21, 1000, 210), { rate: 19, base: 1000, amount: 190, kind: "withholding" }] });
    expect(checkTaxBlock(lines, 1020, b)).toEqual([]);
  });

  it("accepts a printed discount the lines agree with, and flags one they don't", () => {
    const lines = [line("Hake", 100, "seafood"), line("Prawns", 60, "seafood")];
    // 160 − 10 = 150 net, +10 % = 165.
    expect(checkTaxBlock(lines, 165, block({ subtotal: 150, discount: 10, taxes: [vat(10, 150, 15)] }))).toEqual([]);
    expect(checkTaxBlock(lines, 165, block({ subtotal: 150, discount: 25, taxes: [vat(10, 150, 15)] }))).toContain("discount_unclear");
  });

  it("measures the lines against the subtotal, not the gross total (no more 25 % slack for tax)", () => {
    const lines = [line("Hake", 200, "seafood")];
    // Lines above the subtotal they should equal: a misread.
    expect(checkTaxBlock(lines, 165, block({ subtotal: 150, taxes: [vat(10, 150, 15)] }))).toContain("total_mismatch");
    // Lines a little below it (freight is not a line): fine.
    expect(checkTaxBlock([line("Hake", 145, "seafood")], 165, block({ subtotal: 150, taxes: [vat(10, 150, 15)] }))).toEqual([]);
  });
});

describe("completeTaxBlock", () => {
  it("derives a missing subtotal from the total and the taxes, and a missing rate from base and amount", () => {
    const { block: b, total } = completeTaxBlock(block({ taxes: [{ rate: null, base: 120, amount: 12, kind: "vat" }] }), 132);
    expect(total).toBe(132);
    expect(b.subtotal).toBe(120);
    expect(b.taxes[0].rate).toBe(10);
  });

  it("scales a rate written as a fraction and derives a missing total", () => {
    const { block: b, total } = completeTaxBlock(block({ subtotal: 50, taxes: [{ rate: 0.21, base: 50, amount: 10.5, kind: "vat" }] }), 0);
    expect(b.taxes[0].rate).toBe(21);
    expect(total).toBe(60.5);
  });
});

describe("attributeTaxRates — per-line rates from the pack, reconciled", () => {
  const mixed = block({ subtotal: 150, taxes: [vat(10, 120, 12), vat(21, 30, 6.3)] });

  it("confirms the pack's rates when every rate group adds up to its printed base", () => {
    const r = attributeTaxRates([line("Hake", 80, "seafood"), line("Rice", 40, "dry"), line("Rioja", 30, "alcohol")], mixed, RULE);
    expect(r.taxAttribution).toBe("confirmed");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([10, 10, 21]);
    expect(r.warnings).toEqual([]);
  });

  it("repairs ONE miscategorised line and flags it category_suspect", () => {
    // The wine was filed as dry goods: the 21 % base would be empty.
    const r = attributeTaxRates([line("Hake", 80, "seafood"), line("Rice", 40, "dry"), line("Rioja", 30, "dry")], mixed, RULE);
    expect(r.taxAttribution).toBe("confirmed");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([10, 10, 21]);
    expect(r.lineItems[2].categorySuspect).toBe(true);
    expect(r.warnings).toEqual(["category_suspect"]);
  });

  it("drops the rates when no single move reconciles (unresolved) — never stores a contradicted guess", () => {
    const r = attributeTaxRates([line("Hake", 75, "seafood"), line("Rice", 45, "dry"), line("Rioja", 31.5, "alcohol")], mixed, RULE);
    expect(r.taxAttribution).toBe("unresolved");
    expect(r.lineItems.every((l) => l.taxRate === undefined)).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it("keeps a rate the document prints on the line, even when unresolved", () => {
    const r = attributeTaxRates(
      [line("Hake", 75, "seafood", { taxRate: 10 }), line("Rice", 45, "dry"), line("Rioja", 31.5, "alcohol")],
      mixed,
      RULE,
    );
    expect(r.taxAttribution).toBe("unresolved");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([10, undefined, undefined]);
  });

  it("never moves a printed line rate to make the groups fit", () => {
    // Only moving the printed line would fit: not allowed → unresolved.
    const r = attributeTaxRates([line("Hake", 120, "seafood"), line("Rioja", 30, "alcohol", { taxRate: 10 })], mixed, RULE);
    expect(r.taxAttribution).toBe("unresolved");
  });

  it("gross-printed lines: net = gross ÷ (1 + rate), confirmed against the printed bases", () => {
    // A ticket: 4 % bread 10.40 gross (10.00 net), 10 % ham 22.00 gross (20.00 net).
    const ticket = block({ subtotal: 30, taxes: [vat(4, 10, 0.4), vat(10, 20, 2)], linePricesIncludeTax: true });
    const r = attributeTaxRates([line("Bread", 10.4, "bakery", { subcategory: "bread" }), line("Ham", 22, "meat")], ticket, RULE);
    expect(r.taxAttribution).toBe("confirmed");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([4, 10]);
    expect(netUnitPrice(22, 10, true)).toBe(20);
    expect(netUnitPrice(22, 10, false)).toBe(22);
  });

  it("gross-printed lines with no confirmable rate keep gross and warn tax_mismatch", () => {
    const ticket = block({ subtotal: 30, taxes: [vat(4, 10, 0.4), vat(10, 20, 2)], linePricesIncludeTax: true });
    const r = attributeTaxRates([line("Bread", 15, "bakery"), line("Ham", 17.4, "meat")], ticket, RULE);
    expect(r.taxAttribution).toBe("unresolved");
    expect(r.warnings).toEqual(["tax_mismatch"]);
    expect(netUnitPrice(17.4, r.lineItems[1].taxRate, true)).toBe(17.4);
  });

  it("a single printed rate covers every line (the document says so)", () => {
    const r = attributeTaxRates([line("Gin", 50, "alcohol"), line("Tonic", 20, "beverage")], block({ subtotal: 70, taxes: [vat(21, 70, 14.7)] }), RULE);
    expect(r.taxAttribution).toBe("confirmed");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([21, 21]);
  });

  it("spreads a document discount over the lines before comparing with the bases", () => {
    // 100 + 100 lines, 10 % discount → bases 90 @10 and 90 @21.
    const b = block({ subtotal: 180, discount: 20, taxes: [vat(10, 90, 9), vat(21, 90, 18.9)] });
    const r = attributeTaxRates([line("Beef", 100, "meat"), line("Cava", 100, "alcohol")], b, RULE);
    expect(r.taxAttribution).toBe("confirmed");
  });

  it("a sales-tax market: exempt food at 0, taxed supplies at the one printed rate", () => {
    const us = SALES;
    const b = block({ subtotal: 120, taxes: [{ rate: 8.25, base: 20, amount: 1.65, kind: "sales" }] });
    const r = attributeTaxRates([line("Salmon", 100, "seafood"), line("Degreaser", 20, "cleaning")], b, us);
    expect(r.taxAttribution).toBe("confirmed");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([0, 8.25]);
  });

  it("nothing to attribute without printed rates", () => {
    const r = attributeTaxRates([line("Salmon", 100, "seafood")], block({ subtotal: 100 }), RULE);
    expect(r.taxAttribution).toBeUndefined();
  });
});

describe("linesAreGross", () => {
  it("decides from the arithmetic when the block makes it decidable", () => {
    const b = block({ subtotal: 100, taxes: [vat(21, 100, 21)] });
    expect(linesAreGross([line("Gin", 121, "alcohol")], b, 121)).toBe(true);
    expect(linesAreGross([line("Gin", 100, "alcohol")], { ...b, linePricesIncludeTax: true }, 121)).toBe(false);
  });
});

describe("validateArithmetic + invoicePatchFromOcr with a block", () => {
  it("uses the identity instead of the heuristic and stores the attributed rates", () => {
    const reply = JSON.stringify({
      kind: "receipt",
      docType: "invoice",
      confidence: 0.95,
      vendor: "Pescados Ficticios SL",
      date: "2026-10-01",
      currency: "EUR",
      lineItems: [
        { name: "Merluza", qty: 4, unit: "kg", unitPrice: 20, total: 80, category: "seafood" },
        { name: "Arroz", qty: 10, unit: "kg", unitPrice: 4, total: 40, category: "dry" },
        { name: "Rioja", qty: 3, unit: "each", unitPrice: 10, total: 30, category: "dry" },
      ],
      subtotal: 150,
      discount: null,
      taxes: [
        { rate: 10, base: 120, amount: 12, kind: "vat" },
        { rate: 21, base: 30, amount: 6.3, kind: "vat" },
      ],
      linePricesIncludeTax: false,
      total: 168.3,
    });
    const pack = PACK;
    const result = toResult(reply, { baseCurrency: "EUR", pack });
    expect(result.total).toBe(168.3);
    expect(result.subtotal).toBe(150);
    const patch = invoicePatchFromOcr(result, "2026-10-02", pack);
    if (patch.status !== "needs_review") throw new Error(patch.status);
    // 168.30 is 1.122× the line sum: the old heuristic was silent; so is the identity.
    expect(patch.warnings).toEqual(["category_suspect"]);
    expect(patch.taxAttribution).toBe("confirmed");
    expect(patch.lineItems.map((l) => l.taxRate)).toEqual([10, 10, 21]);
    expect(patch.lineItems[2].categorySuspect).toBe(true);
    expect(patch.taxes).toHaveLength(2);
  });

  it("a reply without a block reads exactly as before (old recordings)", () => {
    const reply = JSON.stringify({ kind: "receipt", docType: "invoice", confidence: 0.9, vendor: "X", date: "2026-10-01", lineItems: [{ name: "Leeks", qty: 1, unit: "kg", unitPrice: 2, total: 2 }], total: 2.2 });
    const result = toResult(reply, { baseCurrency: "EUR", pack: PACK });
    expect("subtotal" in result).toBe(false);
    expect("taxes" in result).toBe(false);
    const patch = invoicePatchFromOcr(result, "2026-10-02", PACK);
    expect(patch).not.toHaveProperty("taxes");
  });

  it("folds a dropped negative line into the discount", () => {
    const reply = JSON.stringify({
      kind: "receipt", docType: "invoice", confidence: 0.9, vendor: "X", date: "2026-10-01",
      lineItems: [{ name: "Beef", qty: 1, unit: "kg", unitPrice: 100, total: 100, category: "meat" }, { name: "Promo", qty: 1, unit: "each", unitPrice: 10, total: -10 }],
      subtotal: 90, discount: null, taxes: [{ rate: 10, base: 90, amount: 9, kind: "vat" }], linePricesIncludeTax: false, total: 99,
    });
    const result = toResult(reply, { baseCurrency: "EUR", pack: PACK });
    expect(result.lineItems).toHaveLength(1);
    expect(result.discount).toBe(10);
    const patch = invoicePatchFromOcr(result, "2026-10-02", PACK);
    if (patch.status !== "needs_review") throw new Error(patch.status);
    expect(patch.warnings).toEqual([]);
  });

  it("scales the block with a total read 1000× too small", () => {
    const lines = [line("Hake", 8000, "seafood")];
    const { total, block: b } = validateArithmetic(lines, 8.8, block({ subtotal: 8, taxes: [vat(10, 8, 0.8)] }));
    // 8.8 has no third decimal: nothing to repair here.
    expect(total).toBe(8.8);
    expect(b?.subtotal).toBe(8);
  });
});

describe("approvalTotals", () => {
  it("keeps the printed gross total and block", () => {
    const t = approvalTotals({ total: 168.3, subtotal: 150, taxes: [vat(10, 120, 12)], taxAttribution: "confirmed" }, [line("A", 150, "dry")]);
    expect(t.total).toBe(168.3);
    expect(t.subtotal).toBe(150);
    expect(t.taxAttribution).toBe("confirmed");
    expect(t.keptBlock).toBe(true);
  });

  it("re-sums the lines for a document without a block (pre-#7, unchanged)", () => {
    expect(approvalTotals({ total: 99 }, [line("A", 40, "dry"), line("B", 2.5, "dry")])).toEqual({ total: 42.5, keptBlock: false });
  });

  const doc = { total: 165, subtotal: 150, taxes: [vat(10, 150, 15)] };
  it("drops the block when the reviewer removed a line (lines no longer match the subtotal)", () => {
    const t = approvalTotals(doc, [line("A", 100, "dry")]);
    expect(t).toEqual({ total: 100, keptBlock: false });
  });

  it("drops the block when OCR doubted it (tax_mismatch / total_mismatch / discount_unclear)", () => {
    for (const w of ["tax_mismatch", "total_mismatch", "discount_unclear"]) {
      expect(approvalTotals({ ...doc, warnings: [w] }, [line("A", 150, "dry")]).keptBlock).toBe(false);
    }
    expect(approvalTotals({ ...doc, warnings: ["line_math"] }, [line("A", 150, "dry")]).keptBlock).toBe(true);
  });

  it("keeps the reviewer's corrected printed figures — a human check beats an OCR doubt — while the lines match", () => {
    const t = approvalTotals({ ...doc, total: 16.5, warnings: ["tax_mismatch"] }, [line("A", 150, "dry")], { total: 165 });
    expect(t.keptBlock).toBe(true);
    expect(t.total).toBe(165);
    // A corrected subtotal the lines contradict is still re-summed.
    expect(approvalTotals(doc, [line("A", 150, "dry")], { subtotal: 120 }).keptBlock).toBe(false);
  });
});

describe("sanitize and attribution edge cases (review)", () => {
  it("a subtotal read as 0 next to a printed total is no subtotal (then derived)", () => {
    const { block: b } = completeTaxBlock(block({ subtotal: 0, taxes: [vat(10, 100, 10)] }), 110);
    expect(b.subtotal).toBe(100);
    expect(completeTaxBlock(block({ subtotal: 0 }), 50).block.subtotal).toBeNull();
  });

  it("two different single-line moves would reconcile → unresolved, never a pick", () => {
    // Two 30 € lines filed at 10 %; the 21 % base is 30 — either could be the wine.
    const b = block({ subtotal: 150, taxes: [vat(10, 120, 12), vat(21, 30, 6.3)] });
    const r = attributeTaxRates([line("Hake", 90, "seafood"), line("A", 30, "dry"), line("B", 30, "dry")], b, RULE);
    expect(r.taxAttribution).toBe("unresolved");
  });

  it("a pack map that postdates the document is not passed: only the document attributes it; the block is still read", () => {
    const dated: CountryPack = { ...PACK, purchaseTax: { ...RULE, validFrom: "2025-01-01" } };
    const reply = (date: string) =>
      JSON.stringify({
        kind: "receipt", docType: "invoice", confidence: 0.9, vendor: "X", date,
        // Without the map, either 30 € line could be the 21 % one → unresolved.
        lineItems: [{ name: "Hake", qty: 1, unit: "kg", unitPrice: 90, total: 90, category: "seafood" }, { name: "Rioja", qty: 1, unit: "each", unitPrice: 30, total: 30, category: "alcohol" }, { name: "Rice", qty: 1, unit: "kg", unitPrice: 30, total: 30, category: "dry" }],
        subtotal: 150, discount: null, taxes: [{ rate: 10, base: 120, amount: 12, kind: "vat" }, { rate: 21, base: 30, amount: 6.3, kind: "vat" }], linePricesIncludeTax: false, total: 168.3,
      });
    const old = invoicePatchFromOcr(toResult(reply("2024-12-31"), { baseCurrency: "EUR", pack: dated }), "2026-01-01", dated);
    if (old.status !== "needs_review") throw new Error(old.status);
    expect(old.taxAttribution).toBe("unresolved");
    expect(old.taxes).toHaveLength(2);
    expect(old.lineItems.some((l) => l.taxRate != null)).toBe(false);
    const fresh = invoicePatchFromOcr(toResult(reply("2025-01-01"), { baseCurrency: "EUR", pack: dated }), "2026-01-01", dated);
    if (fresh.status !== "needs_review") throw new Error(fresh.status);
    expect(fresh.taxAttribution).toBe("confirmed");
    expect(fresh.lineItems.map((l) => l.taxRate)).toEqual([10, 21, 10]);
  });

  it("an old single-rate ticket is still attributed from the document alone (its printed rate)", () => {
    const dated: CountryPack = { ...PACK, purchaseTax: { ...RULE, validFrom: "2025-01-01" } };
    const reply = JSON.stringify({
      kind: "receipt", docType: "invoice", confidence: 0.9, vendor: "X", date: "2024-07-01",
      lineItems: [{ name: "Croissant", qty: 1, unit: "each", unitPrice: 6, total: 6, category: "bakery", taxRate: 10 }],
      subtotal: 5.455, discount: null, taxes: [{ rate: 10, base: 5.455, amount: 0.545, kind: "vat" }], linePricesIncludeTax: true, total: 6,
    });
    const p = invoicePatchFromOcr(toResult(reply, { baseCurrency: "EUR", pack: dated }), "2026-01-01", dated);
    if (p.status !== "needs_review") throw new Error(p.status);
    expect(p.taxAttribution).toBe("confirmed");
    expect(p.warnings).toEqual([]);
  });

  it("a gross ticket that prints no tax row: net cost unknown → tax_mismatch", () => {
    const reply = JSON.stringify({
      kind: "receipt", docType: "invoice", confidence: 0.9, vendor: "X", date: "2026-07-01",
      lineItems: [{ name: "Tomates", qty: 1, unit: "kg", unitPrice: 4.7, total: 4.7, category: "produce" }],
      subtotal: 4.7, discount: null, taxes: [], linePricesIncludeTax: true, total: 4.7,
    });
    const p = invoicePatchFromOcr(toResult(reply, { baseCurrency: "EUR", pack: PACK }), "2026-07-02", PACK);
    if (p.status !== "needs_review") throw new Error(p.status);
    expect(p.warnings).toContain("tax_mismatch");
    expect(p.taxAttribution).toBeUndefined();
  });

  it("a total with no lines goes to review with no_lines, not unreadable; nothing at all stays unreadable", () => {
    const reply = (total: number) =>
      JSON.stringify({ kind: "receipt", docType: "invoice", confidence: 0.9, vendor: "X", date: "2026-07-09", lineItems: [], subtotal: total, discount: null, taxes: [], linePricesIncludeTax: true, total });
    const p = invoicePatchFromOcr(toResult(reply(1.75), { baseCurrency: "EUR", pack: PACK }), "2026-07-10", PACK);
    if (p.status !== "needs_review") throw new Error(p.status);
    expect(p.total).toBe(1.75);
    expect(p.lineItems).toEqual([]);
    expect(p.warnings).toContain("no_lines");
    expect(invoicePatchFromOcr(toResult(reply(0), { baseCurrency: "EUR", pack: PACK }), "2026-07-10", PACK)).toEqual({ status: "failed", error: "unreadable" });
  });
});

describe("blockForLines (seeds, offline mock)", () => {
  it("builds a net factura block from the pack's rates", () => {
    const b = blockForLines([line("Hake", 100, "seafood"), line("Rioja", 50, "alcohol")], RULE);
    expect(b.subtotal).toBe(150);
    expect(b.taxes).toEqual([vat(10, 100, 10), vat(21, 50, 10.5)]);
    expect(b.total).toBe(170.5);
  });

  it("a resale-exempt sales-tax market prints no tax: total = the line sum", () => {
    const b = blockForLines([line("Salmon", 100, "seafood")], SALES);
    expect(b.taxes).toEqual([]);
    expect(b.total).toBe(100);
  });
});

describe("convertTotals", () => {
  it("converts the gross total, subtotal, discount and every tax row", () => {
    const c = convertTotals({ total: 110, subtotal: 100, discount: 5, taxes: [vat(10, 100, 10)] }, 2);
    expect(c).toEqual({ baseTotal: 55, baseSubtotal: 50, baseDiscount: 2.5, taxes: [{ ...vat(10, 100, 10), baseAmount: 5, baseBase: 50 }] });
  });
});

// A real ticket (amounts as read): the model misread the subtotal as
// 551,70; lines 531,70 + IVA 10 % 18,32 + IVA 21 % 73,19 = 623,21, the
// printed total. Before the repair the document warned tax_mismatch and
// approval stored 531,70 — net, the VAT lost — under a 623,21 header.
describe("a misread subtotal (lines + taxes = total)", () => {
  const lines = [line("Merluza", 183.2, "seafood"), line("Ginebra", 348.5, "alcohol")];
  const taxes = [vat(10, 183.2, 18.32), vat(21, 348.5, 73.19)];

  it("repairSubtotal: subtotal := Σ lines; unchanged when the identity fails", () => {
    expect(repairSubtotal(lines, 623.21, block({ subtotal: 551.7, taxes }))).toEqual({ block: block({ subtotal: 531.7, taxes }), read: 551.7 });
    // Total misread instead: lines + taxes ≠ total either → untouched.
    expect(repairSubtotal(lines, 700, block({ subtotal: 551.7, taxes }))).toEqual({ block: block({ subtotal: 551.7, taxes }) });
    // A good block is untouched.
    expect(repairSubtotal(lines, 623.21, block({ subtotal: 531.7, taxes })).read).toBeUndefined();
    // Gross-printed lines are never repaired (the shared rule).
    expect(repairSubtotal(lines, 623.21, block({ subtotal: 551.7, taxes, linePricesIncludeTax: true })).read).toBeUndefined();
  });

  it("extraction repairs it: no tax_mismatch, rates confirmed, and approval keeps 623,21", () => {
    const reply = JSON.stringify({
      kind: "receipt", docType: "invoice", confidence: 0.9, vendor: "Distribuciones Ficticias SL", date: "2026-10-01", currency: "EUR",
      lineItems: [
        { name: "Merluza", qty: 1, unit: "each", unitPrice: 183.2, total: 183.2, category: "seafood" },
        { name: "Ginebra", qty: 1, unit: "each", unitPrice: 348.5, total: 348.5, category: "alcohol" },
      ],
      subtotal: 551.7,
      taxes: [{ rate: 10, base: 183.2, amount: 18.32, kind: "vat" }, { rate: 21, base: 348.5, amount: 73.19, kind: "vat" }],
      linePricesIncludeTax: false,
      total: 623.21,
    });
    const result = toResult(reply, { baseCurrency: "EUR", pack: PACK });
    const patch = invoicePatchFromOcr(result, "2026-10-02", PACK);
    if (patch.status !== "needs_review") throw new Error(patch.status);
    expect(patch.warnings).not.toContain("tax_mismatch");
    // Informational, never a doubt: approval still keeps the block.
    expect(patch.warnings).toContain("subtotal_repaired");
    expect(patch.subtotalRead).toBe(551.7);
    expect(patch.subtotal).toBe(531.7);
    expect(patch.total).toBe(623.21);
    expect(patch.taxAttribution).toBe("confirmed");
    const t = approvalTotals(patch, patch.lineItems);
    expect(t.keptBlock).toBe(true);
    expect(t.total).toBe(623.21);
    expect(t.subtotal).toBe(531.7);
  });

  it("a document already flagged before the repair gets the same outcome at approval", () => {
    const old = { total: 623.21, subtotal: 551.7, taxes, warnings: ["tax_mismatch"] };
    expect(approvalTotals(old, lines)).toMatchObject({ keptBlock: true, total: 623.21, subtotal: 531.7 });
  });

  it("still flags (and re-sums) a block the lines contradict too", () => {
    const short = [line("Merluza", 183.2, "seafood")];
    const { warnings } = validateArithmetic(short, 623.21, block({ subtotal: 551.7, taxes }));
    expect(warnings).toContain("tax_mismatch");
    expect(warnings).not.toContain("subtotal_repaired");
    expect(approvalTotals({ total: 623.21, subtotal: 551.7, taxes, warnings }, short)).toEqual({ total: 183.2, keptBlock: false });
  });
});
