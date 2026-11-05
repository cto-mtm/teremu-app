import { describe, expect, it } from "vitest";
import { taxIdLooksValid } from "@teremu/shared";
import { packFor, profileOf } from "../index.js";
import { toResult } from "../../ocr.js";
import { attributeTaxRates, packRateFor } from "../../taxes.js";

/**
 * Every US assertion lives here (docs/multi-currency.md boundary test (c),
 * docs/us-market-readiness.md A5): how a US restaurant's prices and paper
 * are read. Hermetic — no emulator.
 */
const pack = packFor("US");

const reply = (over: Record<string, unknown>) =>
  JSON.stringify({
    kind: "receipt",
    docType: "invoice",
    confidence: 0.9,
    vendor: "Sysco Chicago, Inc.",
    date: "2026-10-24",
    currency: "USD",
    printedFxRate: null,
    lineItems: [{ name: "Roma Tomatoes", qty: 25, unit: "lb", unitPrice: 1.2, total: 30, category: "produce" }],
    total: 30,
    ...over,
  });

describe("United States pack", () => {
  it("is the US restaurant's pack: USD, pre-tax menu prices, imperial units", () => {
    expect(pack.code).toBe("US");
    expect(pack.defaultCurrency).toBe("USD");
    expect(pack.pricesIncludeTax).toBe(false);
    expect(pack.salesTaxRate).toBeUndefined();
    expect(pack.unitSystem).toBe("imperial");
    expect(pack.dateOrder).toBe("MDY");
    expect(pack.dialCode).toBe("1");
    expect(pack.weekStartsOn).toBe(0);
  });

  it("tells the model about MM/DD dates, can sizes, pack sizes and catch weight", () => {
    expect(pack.ocrHints).toContain("MM/DD/YYYY");
    expect(pack.ocrHints).toContain("#10");
    expect(pack.ocrHints).toContain("4/5 LB");
    expect(pack.ocrHints).toContain("Catch-weight");
  });

  it("treats sales tax and surcharges as non-product lines", () => {
    expect(pack.nonProductLineNames).toEqual(expect.arrayContaining(["Sales Tax", "Fuel Surcharge", "CRV"]));
  });

  it("serializes for the app with the tax default and unit system", () => {
    expect(profileOf(pack)).toMatchObject({ code: "US", pricesIncludeTax: false, salesTaxRate: null, unitSystem: "imperial" });
  });

  it("reads a USD invoice as USD without aliases", () => {
    expect(toResult(reply({}), { pack }).currency).toBe("USD");
  });
});

describe("US pack — tax ids (EIN)", () => {
  const pack = packFor("US");
  const ok = (v: string) => taxIdLooksValid(v, pack.taxIdPattern);

  it("labels them EIN and ships the check to the app", () => {
    expect(pack.taxIdLabel).toBe("EIN");
    expect(profileOf(pack).taxIdPattern).toBe(pack.taxIdPattern);
    expect(ok(pack.taxIdExample!)).toBe(true);
  });

  it("accepts 12-3456789 written either way and flags the rest", () => {
    expect(ok("12-3456789")).toBe(true);
    expect(ok("123456789")).toBe(true);
    for (const v of ["12-345678", "12-34567890", "B12345674"]) expect(ok(v), v).toBe(false);
  });

  it("writes back to Stripe as us_ein, and the hint says size does not decide", () => {
    expect(pack.stripeTaxId?.type).toBe("us_ein");
    expect(pack.stripeTaxId?.format("123456789")).toBe("12-3456789");
    expect(pack.ocrHints).toContain("LARGER");
  });
});

describe("US pack — sales tax on purchases (docs/client-feedback-2026-11-plan.md #7)", () => {
  it("exempts food bought for resale and taxes supplies at the printed rate", () => {
    const rule = pack.purchaseTax!;
    expect(rule.kind).toBe("sales");
    expect(packRateFor(rule, "seafood", "fish")).toBe(0);
    expect(packRateFor(rule, "alcohol", "wine")).toBe(0);
    expect(packRateFor(rule, "cleaning", "chemicals")).toBe("taxed");
    expect(profileOf(pack).purchaseTaxKind).toBe("sales");
    const r = attributeTaxRates(
      [
        { name: "Salmon", qty: 10, unit: "lb", unitPrice: 10, total: 100, category: "seafood" },
        { name: "Degreaser", qty: 1, unit: "each", unitPrice: 20, total: 20, category: "cleaning" },
      ],
      { subtotal: 120, discount: null, taxes: [{ rate: 8.25, base: 20, amount: 1.65, kind: "sales" }], linePricesIncludeTax: false },
      rule,
    );
    expect(r.taxAttribution).toBe("confirmed");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([0, 8.25]);
  });

  it("reads Sales Tax and fees into the totals block", () => {
    expect(pack.ocrHints).toContain('kind "sales"');
    expect(pack.ocrHints).toContain('kind "other"');
  });
});
