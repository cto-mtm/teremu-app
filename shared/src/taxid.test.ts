import { describe, expect, it } from "vitest";
import { normalizeTaxId, sameTaxId, taxIdFromModel, taxIdLooksValid } from "./taxid.js";

describe("normalizeTaxId", () => {
  it("keeps letters and digits, upper-cased", () => {
    expect(normalizeTaxId("b-12.345.678")).toBe("B12345678");
    expect(normalizeTaxId(" J-12345678-9 ")).toBe("J123456789");
    expect(normalizeTaxId("12-3456789")).toBe("123456789");
    expect(normalizeTaxId(null)).toBe("");
  });
});

describe("sameTaxId", () => {
  it("ignores punctuation and case", () => {
    expect(sameTaxId("B-12345678", "b12345678")).toBe(true);
    expect(sameTaxId("12-3456789", "123456789")).toBe(true);
  });

  it("matches a VAT-prefixed id against the bare one", () => {
    expect(sameTaxId("ESB12345678", "B-12345678")).toBe(true);
    expect(sameTaxId("B12345678", "ES B12345678")).toBe(true);
  });

  it("does not match different ids, a non-letter prefix, or ids too short to mean anything", () => {
    expect(sameTaxId("B12345678", "B12345679")).toBe(false);
    expect(sameTaxId("99B12345678", "B12345678")).toBe(false);
    expect(sameTaxId("1234", "1234")).toBe(false);
    expect(sameTaxId(null, "B12345678")).toBe(false);
  });
});

describe("taxIdLooksValid", () => {
  const pattern = "^\\d{9}$";
  it("checks the normalized value against the pattern", () => {
    expect(taxIdLooksValid("12-3456789", pattern)).toBe(true);
    expect(taxIdLooksValid("12-345678", pattern)).toBe(false);
  });

  it("never flags an empty value, a missing pattern or a broken one", () => {
    expect(taxIdLooksValid("", pattern)).toBe(true);
    expect(taxIdLooksValid("whatever", null)).toBe(true);
    expect(taxIdLooksValid("whatever", "([")).toBe(true);
  });
});

describe("taxIdFromModel", () => {
  it("trims and collapses whitespace", () => {
    expect(taxIdFromModel("  B 12345678 ")).toBe("B 12345678");
  });

  it("drops what cannot be a tax id", () => {
    expect(taxIdFromModel(null)).toBeNull();
    expect(taxIdFromModel(12345678)).toBeNull();
    expect(taxIdFromModel("null")).toBeNull();
    expect(taxIdFromModel("CIF")).toBeNull();
    expect(taxIdFromModel("1234")).toBeNull();
    expect(taxIdFromModel("B".repeat(20) + "1".repeat(20))).toBeNull();
  });
});
