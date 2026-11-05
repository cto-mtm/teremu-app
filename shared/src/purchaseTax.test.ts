import { describe, expect, it } from "vitest";
import { defaultTaxQuarter, hasTaxBlock, nearAmount, shiftTaxPeriod, sumTaxesPaid, taxPeriod, type TaxDocLike } from "./purchaseTax.js";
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
