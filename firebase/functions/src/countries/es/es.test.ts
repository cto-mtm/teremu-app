import { describe, expect, it } from "vitest";
import { taxIdLooksValid } from "@teremu/shared";
import { packFor, profileOf } from "../index.js";
import { attributeTaxRates, packRateFor } from "../../taxes.js";
import type { LineItem } from "../../models.js";

/**
 * Every Spanish assertion lives here (docs/multi-currency.md boundary
 * test (c), docs/us-market-readiness.md A5/A6). Hermetic — no emulator.
 */
const pack = packFor("ES");

describe("Spain pack", () => {
  it("is the Spanish restaurant's pack: EUR, IVA-inclusive menu prices at 10 %, metric", () => {
    expect(pack.code).toBe("ES");
    expect(pack.defaultCurrency).toBe("EUR");
    expect(pack.pricesIncludeTax).toBe(true);
    expect(pack.salesTaxRate).toBe(0.1);
    expect(pack.unitSystem).toBe("metric");
    expect(pack.dateOrder).toBe("DMY");
    expect(pack.dialCode).toBe("34");
  });

  it("folds IVA and shipping lines into the total", () => {
    expect(pack.nonProductLineNames).toEqual(expect.arrayContaining(["IVA", "Portes"]));
    expect(pack.ocrHints).toContain("BASE IMPONIBLE");
  });

  it("serializes for the app with the inclusive default", () => {
    expect(profileOf(pack)).toMatchObject({ code: "ES", pricesIncludeTax: true, salesTaxRate: 0.1, unitSystem: "metric" });
  });

  it("leaves the world pack alone: no netting, metric", () => {
    const world = packFor("ZZ");
    expect(world.pricesIncludeTax).toBe(false);
    expect(world.salesTaxRate).toBeUndefined();
    expect(world.unitSystem).toBe("metric");
  });
});

describe("Spain pack — tax ids (CIF / NIF / NIE)", () => {
  const ok = (v: string) => taxIdLooksValid(v, pack.taxIdPattern);

  it("labels them CIF/NIF and ships the check to the app", () => {
    expect(pack.taxIdLabel).toBe("CIF/NIF");
    expect(profileOf(pack)).toMatchObject({ taxIdLabel: "CIF/NIF", taxIdPattern: pack.taxIdPattern, taxIdExample: pack.taxIdExample });
    expect(ok(pack.taxIdExample!)).toBe(true);
  });

  it("accepts a company CIF (letter + 7 digits + control), a NIF and a NIE, with or without ES and punctuation", () => {
    for (const v of ["B12345674", "B-1234567-4", "A5868000J", "ESB12345674", "12345678Z", "X1234567L", "y-1234567-x"]) {
      expect(ok(v), v).toBe(true);
    }
  });

  it("flags what is not one", () => {
    for (const v of ["B1234567", "B123456789", "I12345674", "1234567Z", "W12345678Z", "12-3456789"]) {
      expect(ok(v), v).toBe(false);
    }
  });

  it("writes back to Stripe as an EU VAT id with the ES prefix", () => {
    expect(pack.stripeTaxId?.type).toBe("eu_vat");
    expect(pack.stripeTaxId?.format("A1234567Z")).toBe("ESA1234567Z");
    expect(pack.stripeTaxId?.format("ESB12345674")).toBe("ESB12345674");
  });

  it("tells the model the buyer may be printed larger, and to read both CIFs", () => {
    expect(pack.ocrHints).toContain("LARGER");
    expect(pack.ocrHints).toContain('"vendorTaxId"');
    expect(pack.ocrHints).toContain('"buyerTaxId"');
  });
});

describe("Spain pack — IVA on purchases (docs/client-feedback-2026-11-plan.md #7)", () => {
  const line = (name: string, total: number, category: LineItem["category"], subcategory: LineItem["subcategory"] = null): LineItem => ({
    name, qty: 1, unit: "each", unitPrice: total, total, category, subcategory,
  });
  const vat = (rate: number, base: number, amount: number) => ({ rate, base, amount, kind: "vat" as const });

  it("maps categories to 4 / 10 / 21 %, with the superreducido subcategories", () => {
    const rule = pack.purchaseTax!;
    expect(rule.kind).toBe("vat");
    expect(packRateFor(rule, "produce", "vegetables")).toBe(4);
    expect(packRateFor(rule, "bakery", "bread")).toBe(4);
    expect(packRateFor(rule, "bakery", "pastry")).toBe(10);
    expect(packRateFor(rule, "dairy", "eggs")).toBe(4);
    expect(packRateFor(rule, "dairy", "butter")).toBe(10);
    expect(packRateFor(rule, "seafood", "fish")).toBe(10);
    expect(packRateFor(rule, "beverage", "water")).toBe(10);
    expect(packRateFor(rule, "alcohol", "wine")).toBe(21);
    expect(packRateFor(rule, "cleaning", null)).toBe(21);
    expect(profileOf(pack).purchaseTaxKind).toBe("vat");
  });

  it("confirms a mixed factura: vegetables 4 %, fish 10 %, wine 21 %", () => {
    const block = { subtotal: 175, discount: null, taxes: [vat(4, 25, 1), vat(10, 100, 10), vat(21, 50, 10.5)], linePricesIncludeTax: false };
    const r = attributeTaxRates(
      [line("Tomate", 25, "produce", "vegetables"), line("Bacalao", 100, "seafood", "fish"), line("Albariño", 50, "alcohol", "wine")],
      block,
      pack.purchaseTax,
    );
    expect(r.taxAttribution).toBe("confirmed");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([4, 10, 21]);
  });

  it("tells the model to read the totals block, recargo and IRPF", () => {
    expect(pack.ocrHints).toContain('"taxes"');
    expect(pack.ocrHints).toContain('kind "withholding"');
    expect(pack.ocrHints).toContain('"linePricesIncludeTax": true');
  });
});

describe("Spain pack — the 2025 IVA map (olive oil 4 %, cream 10 %)", () => {
  const vat = (rate: number, base: number, amount: number) => ({ rate, base, amount, kind: "vat" as const });
  const line = (name: string, total: number, category: LineItem["category"], subcategory: LineItem["subcategory"]): LineItem => ({
    name, qty: 1, unit: "each", unitPrice: total, total, category, subcategory,
  });

  it("files olive oil at 4 % and cream at 10 % on a fictional factura", () => {
    const rule = pack.purchaseTax!;
    expect(rule.validFrom).toBe("2025-01-01");
    expect(packRateFor(rule, "dry", "oil_vinegar")).toBe(4);
    expect(packRateFor(rule, "dairy", "milk_cream")).toBe(10);
    const block = { subtotal: 100, discount: null, taxes: [vat(4, 60, 2.4), vat(10, 40, 4)], linePricesIncludeTax: false };
    const r = attributeTaxRates(
      [line("Aceite de oliva virgen extra 5 L", 60, "dry", "oil_vinegar"), line("Nata para cocinar", 40, "dairy", "milk_cream")],
      block,
      rule,
    );
    expect(r.taxAttribution).toBe("confirmed");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([4, 10]);
  });

  it("a carton of milk (4 %) in the shared milk_cream bucket is the one-line move", () => {
    const block = { subtotal: 100, discount: null, taxes: [vat(4, 30, 1.2), vat(10, 70, 7)], linePricesIncludeTax: false };
    const r = attributeTaxRates(
      [line("Leche entera", 30, "dairy", "milk_cream"), line("Nata", 45, "dairy", "milk_cream"), line("Mantequilla", 25, "dairy", "butter")],
      block,
      pack.purchaseTax,
    );
    expect(r.taxAttribution).toBe("confirmed");
    expect(r.lineItems.map((l) => l.taxRate)).toEqual([4, 10, 10]);
    expect(r.warnings).toEqual(["category_suspect"]);
  });
});
