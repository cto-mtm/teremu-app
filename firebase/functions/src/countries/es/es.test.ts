import { describe, expect, it } from "vitest";
import { taxIdLooksValid } from "@teremu/shared";
import { packFor, profileOf } from "../index.js";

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
