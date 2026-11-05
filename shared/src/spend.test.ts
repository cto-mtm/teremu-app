import { describe, expect, it } from "vitest";
import { bucketIndex, datesWindow } from "./range.js";
import { beverageSpend, foodSpend, isFoodInvoice, isPurchaseDoc, type SpendDoc } from "./spend.js";
import type { DocType } from "./vocab.js";

// shared/src/spend.ts — the purchase-spend pieces the app's Pulse and the
// API's assistant share (the full food-vs-beverage suite is
// app/src/lib/beverage.test.ts, through domain.ts's re-exports).

const doc = (over: Partial<SpendDoc>): SpendDoc => ({
  status: "approved",
  docType: "invoice",
  invoiceDate: "2026-11-02",
  createdAt: 0,
  total: 0,
  lineItems: [],
  ...over,
});

describe("purchase documents", () => {
  it("lists the purchase types instead of excluding some", () => {
    expect(isPurchaseDoc({})).toBe(true);
    expect(isPurchaseDoc({ docType: "credit_memo" })).toBe(true);
    expect(isPurchaseDoc({ docType: "delivery_note" })).toBe(false);
    // A type that is not a purchase (a payslip, or one added later) is out.
    expect(isPurchaseDoc({ docType: "payslip" as DocType })).toBe(false);
    expect(isFoodInvoice(doc({ docType: "payslip" as DocType, total: 2000 }))).toBe(false);
    expect(isFoodInvoice(doc({ expenseTag: "Web" }))).toBe(false);
  });

  it("foodSpend is net of the printed block and signed", () => {
    expect(foodSpend(doc({ lineItems: [{ total: 20 }], subtotal: 18, discount: 2, total: 19.8 }))).toBeCloseTo(18);
    expect(foodSpend(doc({ docType: "credit_memo", lineItems: [{ total: 10 }], total: 10 }))).toBe(-10);
  });
});

describe("datesWindow", () => {
  it("covers any inclusive dates with monthly buckets", () => {
    const win = datesWindow("2026-10-15", "2026-12-03", "Europe/Madrid");
    expect(win.starts).toEqual(["2026-10-01", "2026-11-01", "2026-12-01"]);
    expect(bucketIndex(win, "2026-10-14")).toBe(-1);
    expect(bucketIndex(win, "2026-10-15")).toBe(0);
    expect(bucketIndex(win, "2026-12-03")).toBe(2);
    expect(bucketIndex(win, "2026-12-04")).toBe(-1);
  });

  it("feeds the shared beverage walk", () => {
    const win = datesWindow("2026-11-01", "2026-11-30");
    const docs = [doc({ lineItems: [{ total: 30, category: "alcohol" }, { total: 70, category: "meat" }], total: 100 })];
    expect(beverageSpend(win, docs, new Map())).toBe(30);
  });
});
