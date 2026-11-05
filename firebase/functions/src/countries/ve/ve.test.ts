import { describe, expect, it } from "vitest";
import { taxIdLooksValid } from "@teremu/shared";
import { packFor, profileOf } from "../index.js";
import { toResult } from "../../ocr.js";
import { packRateFor } from "../../taxes.js";

/**
 * Every Venezuelan assertion lives here (docs/multi-currency.md, boundary
 * test (c)): how a Venezuelan receipt is read. Hermetic — no emulator.
 */
const pack = packFor("VE");

const reply = (over: Record<string, unknown>) =>
  JSON.stringify({
    kind: "receipt",
    docType: "invoice",
    confidence: 0.9,
    vendor: "Distribuidora El Llano",
    date: "2026-10-20",
    currency: "VES",
    printedFxRate: null,
    lineItems: [{ name: "Harina PAN", qty: 2, unit: "each", unitPrice: 50, total: 100, category: "dry" }],
    total: 116,
    ...over,
  });

describe("Venezuela pack", () => {
  it("is the VE restaurant's pack: USD base, IVA and IGTF folded into the total", () => {
    expect(pack.code).toBe("VE");
    expect(pack.defaultCurrency).toBe("USD");
    expect(pack.nonProductLineNames).toEqual(["IVA", "IGTF"]);
    expect(pack.ocrHints).toContain("SENIAT");
  });

  it('reads "Bs." and its variants as VES', () => {
    for (const spelling of ["Bs.", "Bs", "BS", "Bs.S", "Bs.D", "Bolívares"]) {
      expect(toResult(reply({ currency: spelling }), { pack }).currency).toBe("VES");
    }
  });

  it("never takes SENIAT for the vendor", () => {
    expect(toResult(reply({ vendor: "SENIAT" }), { pack }).vendor).toBeNull();
    expect(toResult(reply({ vendor: "Seniat" }), { pack }).vendor).toBeNull();
    expect(toResult(reply({}), { pack }).vendor).toBe("Distribuidora El Llano");
  });

  it("leaves other countries alone", () => {
    expect(toResult(reply({ vendor: "SENIAT" }), { pack: packFor("ES") }).vendor).toBe("SENIAT");
  });
});

describe("Venezuela pack — tax ids (RIF)", () => {
  const pack = packFor("VE");
  const ok = (v: string) => taxIdLooksValid(v, pack.taxIdPattern);

  it("labels them RIF and ships the check to the app", () => {
    expect(pack.taxIdLabel).toBe("RIF");
    expect(profileOf(pack).taxIdPattern).toBe(pack.taxIdPattern);
    expect(ok(pack.taxIdExample!)).toBe(true);
  });

  it("accepts J-12345678-9 (and the older form without the check digit) and flags the rest", () => {
    for (const v of ["J-12345678-9", "J123456789", "V-12345678", "G-20000001-0"]) expect(ok(v), v).toBe(true);
    for (const v of ["X-12345678-9", "J-1234567", "12-3456789"]) expect(ok(v), v).toBe(false);
  });

  it("writes back to Stripe as ve_rif, and the hint says size does not decide", () => {
    expect(pack.stripeTaxId?.type).toBe("ve_rif");
    expect(pack.stripeTaxId?.format("J123456789")).toBe("J-12345678-9");
    expect(pack.ocrHints).toContain("LARGER");
  });
});

describe("Venezuela pack — IVA on purchases (docs/client-feedback-2026-11-plan.md #7)", () => {
  it("charges 16 % with the basic-food exemptions, and IGTF is a surcharge", () => {
    const rule = pack.purchaseTax!;
    expect(rule.kind).toBe("vat");
    expect(packRateFor(rule, "meat", "beef")).toBe(16);
    expect(packRateFor(rule, "produce", "fruit")).toBe(0);
    expect(packRateFor(rule, "dry", "rice_grains")).toBe(0);
    expect(packRateFor(rule, "dairy", "cheese")).toBe(16);
    expect(pack.ocrHints).toContain('IGTF kind "surcharge"');
  });
});
