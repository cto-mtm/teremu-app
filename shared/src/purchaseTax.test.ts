import { describe, expect, it } from "vitest";
import { defaultTaxQuarter, hasTaxBlock, keepsTaxBlock, linesFitTaxIdentity, linesMatchTaxBlock, nearAmount, repairedSubtotal, shiftTaxPeriod, sumTaxesPaid, taxPeriod, withReviewerTaxes, type TaxDocLike } from "./purchaseTax.js";
import { isRateTaxKind } from "./vocab.js";

// docs/client-feedback-2026-11-plan.md #7 — the Pulse tax card's period
// math and THE purchase-tax sum (GET /taxes and the app share it).

const vat = (rate: number, base: number, amount: number) => ({ rate, base, amount, kind: "vat" as const });
const doc = (over: Partial<TaxDocLike>): TaxDocLike => ({ status: "approved", docType: "invoice", invoiceDate: "2026-10-02", createdAt: 0, taxes: [], ...over });

describe("periods", () => {
  it("quarter and year of a day", () => {
    expect(taxPeriod("2026-11-05", "quarter")).toEqual({ range: "quarter", from: "2026-10-01", to: "2026-12-31" });
    expect(taxPeriod("2026-02-14", "quarter")).toEqual({ range: "quarter", from: "2026-01-01", to: "2026-03-31" });
    expect(taxPeriod("2026-05-01", "year")).toEqual({ range: "year", from: "2026-01-01", to: "2026-12-31" });
  });

  it("steps across year ends", () => {
    expect(shiftTaxPeriod(taxPeriod("2026-02-01", "quarter"), -1)).toEqual({ range: "quarter", from: "2025-10-01", to: "2025-12-31" });
    expect(shiftTaxPeriod(taxPeriod("2026-11-01", "quarter"), 1).from).toBe("2027-01-01");
    expect(shiftTaxPeriod(taxPeriod("2026-11-01", "year"), -1).from).toBe("2025-01-01");
  });

  it("opens on the previous quarter during the first 20 days (modelo 303 filing)", () => {
    expect(defaultTaxQuarter("2026-10-05").from).toBe("2026-07-01");
    expect(defaultTaxQuarter("2026-10-20").from).toBe("2026-07-01");
    expect(defaultTaxQuarter("2026-10-21").from).toBe("2026-10-01");
    expect(defaultTaxQuarter("2026-01-03").from).toBe("2025-10-01");
  });
});

describe("sumTaxesPaid", () => {
  it("food + expense bills, minus credit memos, without delivery notes, by rate", () => {
    const docs = [
      doc({ taxes: [vat(10, 120, 12), vat(21, 30, 6.3)] }),
      doc({ invoiceDate: "2026-10-10", taxes: [vat(21, 73.55, 15.45)] }),
      doc({ invoiceDate: "2026-10-12", docType: "credit_memo", taxes: [vat(10, 20, 2)] }),
      doc({ docType: "delivery_note", taxes: [vat(10, 500, 50)] }),
      doc({ status: "needs_review", taxes: [vat(10, 500, 50)] }),
      doc({ invoiceDate: "2026-09-30", taxes: [vat(10, 500, 50)] }),
      doc({ taxes: [{ rate: 5.2, base: 100, amount: 5.2, kind: "surcharge" }, { rate: 19, base: 100, amount: 19, kind: "withholding" }] }),
    ];
    const paid = sumTaxesPaid(docs, "2026-10-01", "2026-12-31");
    expect(paid.amount).toBe(31.75);
    expect(paid.documents).toBe(3);
    expect(paid.byRate).toEqual([
      { rate: 21, base: 103.55, amount: 21.75 },
      { rate: 10, base: 100, amount: 10 },
    ]);
  });

  it("counts purchase types only (invoice, credit memo; absent = invoice) — any other type is out", () => {
    const docs = [
      doc({ docType: undefined, taxes: [vat(10, 100, 10)] }),
      // Not a purchase, whatever it carries (a payslip, or a type added later).
      doc({ docType: "payslip" as TaxDocLike["docType"], taxes: [vat(21, 1000, 210)] }),
    ];
    expect(sumTaxesPaid(docs, "2026-10-01", "2026-12-31")).toMatchObject({ amount: 10, documents: 1 });
  });

  it("counts the period's purchase documents with no tax breakdown apart, by the same rules", () => {
    const docs = [
      doc({ taxes: [vat(10, 100, 10)], total: 110 }),
      doc({ taxes: undefined, total: 121 }), // read before the block existed
      doc({ taxes: null, total: 50, invoiceDate: "2026-11-02" }),
      doc({ taxes: [], total: 30 }), // an empty breakdown is none
      doc({ docType: "credit_memo", taxes: undefined, total: 20 }), // subtracts
      doc({ docType: "delivery_note", taxes: undefined, total: 500 }), // out
      doc({ docType: "payslip" as TaxDocLike["docType"], taxes: undefined, total: 2000 }), // not a purchase
      doc({ status: "needs_review", taxes: undefined, total: 70 }), // not approved
      doc({ invoiceDate: "2026-09-30", taxes: undefined, total: 90 }), // another quarter
      doc({ taxes: undefined, total: undefined }), // no total read
      doc({ taxes: [], subtotal: 80, total: 80 }), // exempt: a subtotal, no tax row, IS a breakdown
    ];
    const paid = sumTaxesPaid(docs, "2026-10-01", "2026-12-31");
    expect(paid).toMatchObject({ amount: 10, documents: 1 });
    expect(paid.missing).toEqual({ documents: 5, total: 181 }); // 121 + 50 + 30 − 20 + 0
    expect(sumTaxesPaid([], "2026-10-01", "2026-12-31").missing).toEqual({ documents: 0, total: 0 });
  });

  it("a dateless document without a breakdown is placed on the restaurant's day too", () => {
    const createdAt = Date.UTC(2026, 9, 1, 3, 0);
    const d = doc({ invoiceDate: null, createdAt, taxes: undefined, total: 40 });
    expect(sumTaxesPaid([d], "2026-10-01", "2026-12-31", "America/Los_Angeles").missing.documents).toBe(0);
    expect(sumTaxesPaid([d], "2026-07-01", "2026-09-30", "America/Los_Angeles").missing).toEqual({ documents: 1, total: 40 });
  });

  it("a dateless document lands on the restaurant's day, not UTC's (quarter boundary)", () => {
    // 2026-10-01 03:00 UTC is still 30 September in Los Angeles.
    const createdAt = Date.UTC(2026, 9, 1, 3, 0);
    const d = doc({ invoiceDate: null, createdAt, taxes: [vat(10, 100, 10)] });
    expect(sumTaxesPaid([d], "2026-10-01", "2026-12-31", "America/Los_Angeles").amount).toBe(0);
    expect(sumTaxesPaid([d], "2026-07-01", "2026-09-30", "America/Los_Angeles").amount).toBe(10);
    expect(sumTaxesPaid([d], "2026-10-01", "2026-12-31", "Europe/Madrid").amount).toBe(10);
  });
});

describe("helpers", () => {
  it("rate kinds, block presence and the money tolerance", () => {
    expect(isRateTaxKind(undefined)).toBe(true);
    expect(isRateTaxKind("sales")).toBe(true);
    expect(isRateTaxKind("withholding")).toBe(false);
    expect(hasTaxBlock({ subtotal: null, taxes: [] })).toBe(false);
    expect(hasTaxBlock({ subtotal: 0 })).toBe(true);
    expect(nearAmount(100, 100.4)).toBe(true);
    expect(nearAmount(100, 100.6)).toBe(false);
    expect(nearAmount(1, 1.04)).toBe(true);
  });
});

// A real ticket: the subtotal was misread (551,70); lines 531,70 + IVA
// 18,32 + 73,19 = 623,21 = the printed total, to the cent.
describe("a misread subtotal (lines + taxes = total)", () => {
  const misread = { total: 623.21, subtotal: 551.7, taxes: [vat(10, 183.2, 18.32), vat(21, 348.5, 73.19)] };

  it("the identity holds for net lines, not for gross ones or a block that really disagrees", () => {
    expect(linesFitTaxIdentity(531.7, misread)).toBe(true);
    expect(linesFitTaxIdentity(531.7, { ...misread, linePricesIncludeTax: true })).toBe(false);
    // A line missing: 500 + 91,51 ≠ 623,21.
    expect(linesFitTaxIdentity(500, misread)).toBe(false);
    // Lines that already add up to the total say nothing about the subtotal.
    expect(linesFitTaxIdentity(623.21, misread)).toBe(false);
    expect(linesFitTaxIdentity(531.7, { ...misread, taxes: [] })).toBe(false);
  });

  it("repairedSubtotal: Σ lines − discount when the printed subtotal is the odd one out, else null", () => {
    expect(repairedSubtotal(531.7, misread)).toBe(531.7);
    expect(repairedSubtotal(531.7, { ...misread, subtotal: 531.7 })).toBeNull(); // printed one fits
    expect(repairedSubtotal(500, misread)).toBeNull(); // the block really disagrees
  });

  it("an old document flagged tax_mismatch keeps the printed total, with the subtotal repaired", () => {
    expect(keepsTaxBlock({ ...misread, warnings: ["tax_mismatch"] }, 531.7)).toEqual({
      keep: true, total: 623.21, subtotal: 531.7, linesMatch: true, repaired: true,
    });
  });

  it("a discount comes off the repaired subtotal", () => {
    const doc = { total: 115.5, subtotal: 120, discount: 5, taxes: [vat(10, 105, 10.5)], warnings: ["tax_mismatch"] };
    expect(keepsTaxBlock(doc, 110)).toMatchObject({ keep: true, total: 115.5, subtotal: 105 });
  });

  it("a withholding subtracts: VAT 210, IRPF −150, total 1060, subtotal misread", () => {
    const doc = {
      total: 1060,
      subtotal: 1100,
      taxes: [vat(21, 1000, 210), { rate: 15, base: 1000, amount: 150, kind: "withholding" as const }],
      warnings: ["tax_mismatch"],
    };
    expect(repairedSubtotal(1000, doc)).toBe(1000);
    expect(keepsTaxBlock(doc, 1000)).toMatchObject({ keep: true, total: 1060, subtotal: 1000 });
  });

  it("a credit memo (positive magnitudes) is repaired the same way", () => {
    expect(keepsTaxBlock({ total: 110, subtotal: 101, taxes: [vat(10, 100, 10)], warnings: ["tax_mismatch"] }, 100)).toMatchObject({
      keep: true, total: 110, subtotal: 100,
    });
  });

  it("a big invoice: exact identity repairs; a missing 50 inside nearAmount's 0,5 % does not", () => {
    const big = { total: 12100, subtotal: 11000, taxes: [vat(21, 10000, 2100)], warnings: ["tax_mismatch"] };
    expect(repairedSubtotal(10000, big)).toBe(10000);
    expect(keepsTaxBlock(big, 10000).keep).toBe(true);
    expect(nearAmount(9950 + 2100, 12100)).toBe(true); // the loose tolerance would let it through
    expect(repairedSubtotal(9950, big)).toBeNull();
    expect(keepsTaxBlock(big, 9950).keep).toBe(false);
  });

  it("no subtotal printed: derived from the lines only when the identity holds", () => {
    const none = { total: 110, subtotal: null, taxes: [vat(10, 100, 10)] };
    expect(keepsTaxBlock(none, 100)).toMatchObject({ keep: true, subtotal: 100, repaired: true });
    expect(keepsTaxBlock(none, 80)).toMatchObject({ keep: false, subtotal: null, linesMatch: false });
  });

  it("is still dropped when the lines do not satisfy the identity either", () => {
    expect(keepsTaxBlock({ ...misread, warnings: ["tax_mismatch"] }, 500).keep).toBe(false);
  });

  it("a subtotal the reviewer typed is never repaired — and the preview flags it", () => {
    const k = keepsTaxBlock({ ...misread, warnings: ["tax_mismatch"] }, 531.7, { subtotal: 551.7 });
    expect(k).toMatchObject({ keep: false, subtotal: 551.7, linesMatch: false, repaired: false });
  });

  it("a good block keeps its printed subtotal", () => {
    expect(keepsTaxBlock({ ...misread, subtotal: 531.7 }, 531.7)).toMatchObject({ keep: true, subtotal: 531.7, repaired: false });
  });

  it("Triage's highlight (!linesMatch) agrees with approval: lines that match the stored subtotal and no doubt ⇒ kept", () => {
    const cases: [Parameters<typeof keepsTaxBlock>[0], number, { total?: number; subtotal?: number }][] = [
      [misread, 531.7, {}],
      [misread, 500, {}],
      [{ ...misread, subtotal: 531.7 }, 531.7, {}],
      [{ ...misread, subtotal: 531.7 }, 531.7, { subtotal: 600 }],
      [{ total: 165, subtotal: 150, taxes: [vat(10, 150, 15)] }, 150, {}],
      [{ total: 165, subtotal: 150, taxes: [vat(10, 150, 15)] }, 100, {}],
    ];
    for (const [doc, sum, reviewer] of cases) {
      const k = keepsTaxBlock(doc, sum, reviewer);
      expect(k.keep).toBe(k.linesMatch);
      expect(linesMatchTaxBlock(sum, { ...doc, subtotal: k.subtotal })).toBe(k.linesMatch);
    }
  });
});

// Triage: the read found no tax, the reviewer types it from the paper.
describe("withReviewerTaxes", () => {
  it("nothing typed changes nothing", () => {
    expect(withReviewerTaxes({ total: 165 }, 150, undefined, "vat")).toBeNull();
    expect(withReviewerTaxes({ total: 165 }, 150, [{ rate: 10, amount: 0 }], "vat")).toBeNull();
  });

  it("net lines + a typed IVA = the printed total: kept, subtotal = lines", () => {
    const r = withReviewerTaxes({ total: 165, warnings: ["total_mismatch"] }, 150, [{ rate: 10, amount: 15 }], "vat")!;
    expect(r).toMatchObject({ total: 165, subtotal: 150, linePricesIncludeTax: false, warnings: [] });
    expect(r.taxes).toEqual([vat(10, 150, 15)]);
    expect(keepsTaxBlock(r, 150).keep).toBe(true);
  });

  it("lines that already add up to the total are a tax-inclusive ticket", () => {
    const r = withReviewerTaxes({ total: 110 }, 110, [{ rate: 10, amount: 10 }], "vat")!;
    expect(r).toMatchObject({ total: 110, subtotal: 100, linePricesIncludeTax: true });
    expect(keepsTaxBlock(r, 110).keep).toBe(true);
  });

  it("no printed total: lines − discount + taxes", () => {
    const r = withReviewerTaxes({ total: null, discount: 10 }, 110, [{ rate: 21, amount: 21 }], "vat")!;
    expect(r).toMatchObject({ total: 121, subtotal: 100, linePricesIncludeTax: false });
  });

  it("a wrong amount does not fit the lines: approval drops it", () => {
    const r = withReviewerTaxes({ total: 165 }, 150, [{ rate: 10, amount: 5 }], "vat")!;
    expect(keepsTaxBlock(r, 150).keep).toBe(false);
  });

  it("replaces rate rows, keeps a withholding, takes the market's kind", () => {
    const r = withReviewerTaxes(
      { total: 101.5, taxes: [{ rate: 15, base: 100, amount: 15, kind: "withholding" }, vat(10, 100, 0)] },
      100,
      [{ rate: 16.5, amount: 16.5 }],
      "sales",
    )!;
    expect(r.taxes.map((t) => t.kind)).toEqual(["withholding", "sales"]);
    expect(r.subtotal).toBe(100);
  });
});
