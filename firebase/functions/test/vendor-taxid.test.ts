import { beforeAll, describe, expect, it } from "vitest";
import { packFor } from "../src/countries/index";
import { sameTaxId, taxIdLooksValid } from "../src/models";
import { extractInvoiceFromText, looksLikeRestaurant, resolveVendor, toResult, VENDOR_UNSURE } from "../src/ocr";
import { invoicePatchFromOcr, taxIdToFile, vendorTaxIdPatch } from "../src/pipeline";

/**
 * Hermetic: the vendor ≠ restaurant backstop in ocr.ts sanitize() and the
 * vendor tax id's first-wins rule at approval (docs/client-feedback-2026-
 * 11-plan.md #4 and #8). Canned model JSON, no emulator, no model.
 */
const es = { baseCurrency: "EUR" as const, pack: packFor("ES") };
const restaurant = { ...es, restaurantName: "La Brasa", restaurantTaxId: "B12345674" };

const reply = (over: Record<string, unknown>) =>
  JSON.stringify({
    kind: "receipt",
    docType: "invoice",
    confidence: 0.9,
    vendor: "Frutas Selectas S.L.",
    vendorTaxId: "B-87654321",
    buyer: "La Brasa",
    buyerTaxId: "B12345674",
    date: "2026-10-24",
    currency: "EUR",
    printedFxRate: null,
    lineItems: [{ name: "Tomate", qty: 2, unit: "kg", unitPrice: 1.5, total: 3, category: "produce" }],
    total: 3,
    ...over,
  });

describe("looksLikeRestaurant", () => {
  it("matches the same name through case, accents and legal suffixes", () => {
    expect(looksLikeRestaurant("LA BRASA, S.L.", "La Brasa")).toBe(true);
    expect(looksLikeRestaurant("Café Núria", "CAFE NURIA SLU")).toBe(true);
  });

  it("matches the legal name a factura prints against the trade name (containment)", () => {
    expect(looksLikeRestaurant("LABRASABCN SL", "La Brasa")).toBe(true);
    expect(looksLikeRestaurant("Labrasabcn, S.L", "La Brasa")).toBe(true);
  });

  it("matches on token overlap (Jaccard ≥ 0.6)", () => {
    // {casa, pepe, madrid} vs {casa, pepe}: 2/3
    expect(looksLikeRestaurant("Casa Pepe Madrid", "Casa Pepe")).toBe(true);
    // {bar, la, plaza, mayor} vs {bar, la, plaza}: 3/4 and containment
    expect(looksLikeRestaurant("Bar La Plaza", "Bar la Plaza Mayor")).toBe(true);
  });

  it("leaves a real supplier alone", () => {
    expect(looksLikeRestaurant("Frutas Selectas S.L.", "La Brasa")).toBe(false);
    expect(looksLikeRestaurant("Distribuciones Pepe", "Casa Pepe Grill")).toBe(false);
    // Too short to count as "contained": a restaurant called Bar.
    expect(looksLikeRestaurant("Bar Distribuciones", "Bar")).toBe(false);
    // Containment needs a one-word longer side and a short side that covers most of it.
    expect(looksLikeRestaurant("Bodegas Torres", "Bodega")).toBe(false);
    expect(looksLikeRestaurant("Cafés Candelas", "Café")).toBe(false);
    expect(looksLikeRestaurant("Distribuciones El Marqués", "El Mar")).toBe(false);
    expect(looksLikeRestaurant("La Tasca de Juan", "La Tasca")).toBe(false);
    expect(looksLikeRestaurant("LABRASABCNGRUPOHOSTELERIA", "La Brasa")).toBe(false);
    expect(looksLikeRestaurant(null, "La Brasa")).toBe(false);
    expect(looksLikeRestaurant("Frutas", null)).toBe(false);
  });
});

describe("sanitize — vendor vs restaurant (toResult)", () => {
  it("keeps a normal document as read, with the seller's tax id", () => {
    const r = toResult(reply({}), restaurant);
    expect(r.vendor).toBe("Frutas Selectas S.L.");
    expect(r.vendorTaxId).toBe("B-87654321");
    expect(r.warnings).toBeUndefined();
  });

  it("swaps the parties when the 'vendor' tax id is the restaurant's", () => {
    const r = toResult(
      reply({ vendor: "Frutas Selectas S.L.", vendorTaxId: "ES-B12345674", buyer: "Frutas Selectas", buyerTaxId: "B87654321" }),
      restaurant,
    );
    expect(r.vendor).toBe("Frutas Selectas");
    expect(r.vendorTaxId).toBe("B87654321");
    expect(r.warnings).toEqual([VENDOR_UNSURE]);
  });

  it("nulls the vendor when its tax id is the restaurant's and the other party is the restaurant too", () => {
    const r = toResult(reply({ vendor: "Gestoría López", vendorTaxId: "B12345674", buyer: "La Brasa", buyerTaxId: "B12345674" }), restaurant);
    expect(r.vendor).toBeNull();
    expect(r.vendorTaxId).toBeNull();
    expect(r.warnings).toEqual([VENDOR_UNSURE]);
  });

  it("nulls a vendor whose name fuzzy-matches the restaurant, and drops the id read beside it", () => {
    const r = toResult(reply({ vendor: "LABRASABCN SL", vendorTaxId: "B99999999", buyer: null, buyerTaxId: null }), {
      ...es,
      restaurantName: "La Brasa",
    });
    expect(r.vendor).toBeNull();
    expect(r.vendorTaxId).toBeNull();
    expect(r.warnings).toEqual([VENDOR_UNSURE]);
  });

  it("an exact-name match is asked about too (it used to be dropped silently)", () => {
    const r = toResult(reply({ vendor: "La Brasa", buyer: null }), { ...es, restaurantName: "La Brasa" });
    expect(r.vendor).toBeNull();
    expect(r.warnings).toEqual([VENDOR_UNSURE]);
  });

  it("takes the other party when the model swapped names", () => {
    const r = toResult(reply({ vendor: "La Brasa", vendorTaxId: "B12345674", buyer: "Vius Al Ras", buyerTaxId: "B11223344" }), restaurant);
    expect(r.vendor).toBe("Vius Al Ras");
    expect(r.vendorTaxId).toBe("B11223344");
    expect(r.warnings).toEqual([VENDOR_UNSURE]);
  });

  it("never swaps to an unmatched legal name printed with the id it rejected", () => {
    // No restaurant id known: the name matched, and the "buyer" carries the
    // same CIF as the rejected vendor, so it is the restaurant's legal name.
    const r = toResult(
      reply({ vendor: "La Brasa", vendorTaxId: "B55555555", buyer: "Restauració Integral BCN SL", buyerTaxId: "B-55555555" }),
      { ...es, restaurantName: "La Brasa" },
    );
    expect(r.vendor).toBeNull();
    expect(r.vendorTaxId).toBeNull();
    expect(r.warnings).toEqual([VENDOR_UNSURE]);
  });

  it("never swaps to an unmatched legal name that prints the restaurant's CIF", () => {
    const r = toResult(
      reply({ vendor: "La Brasa", vendorTaxId: null, buyer: "Restauració Integral BCN SL", buyerTaxId: "ES B12345674" }),
      restaurant,
    );
    expect(r.vendor).toBeNull();
    expect(r.vendorTaxId).toBeNull();
  });

  it("a swap to the other party without an id carries none (never the restaurant's)", () => {
    const r = toResult(reply({ vendor: "Frutas Selectas", vendorTaxId: "B12345674", buyer: "Vius Al Ras", buyerTaxId: null }), restaurant);
    expect(r.vendor).toBe("Vius Al Ras");
    expect(r.vendorTaxId).toBeNull();
  });

  it("a pack's never-a-seller name is still dropped silently", () => {
    const r = toResult(reply({ vendor: "SENIAT", currency: "VES" }), { baseCurrency: "USD", pack: packFor("VE") });
    expect(r.vendor).toBeNull();
    expect(r.warnings).toBeUndefined();
  });

  it("reads a reply recorded before the tax-id fields as 'not printed'", () => {
    const r = toResult(
      JSON.stringify({ kind: "receipt", docType: "invoice", confidence: 0.9, vendor: "Frutas", date: null, lineItems: [{ name: "Tomate", qty: 1, unit: "kg", unitPrice: 2, total: 2, category: "produce" }], total: 2 }),
      restaurant,
    );
    expect(r.vendor).toBe("Frutas");
    expect(r.vendorTaxId).toBeNull();
  });

  it("drops a tax id that cannot be one", () => {
    expect(toResult(reply({ vendorTaxId: "CIF" }), restaurant).vendorTaxId).toBeNull();
    expect(toResult(reply({ vendorTaxId: "null" }), restaurant).vendorTaxId).toBeNull();
  });
});

describe("resolveVendor without a restaurant tax id", () => {
  it("never matches on tax id alone", () => {
    const r = resolveVendor({ vendor: "Frutas", vendorTaxId: "B12345674", buyer: null, buyerTaxId: null }, { name: "La Brasa", taxId: null });
    expect(r).toEqual({ vendor: "Frutas", vendorTaxId: "B12345674", warnings: [] });
  });
});

describe("invoicePatchFromOcr carries the extraction-stage warning and the tax id", () => {
  it("merges vendor_unsure with the validation warnings", () => {
    const patch = invoicePatchFromOcr(toResult(reply({ vendor: "La Brasa", buyer: null }), restaurant), "2026-10-24");
    expect(patch.status).toBe("needs_review");
    if (patch.status !== "needs_review") return;
    expect(patch.vendorName).toBeNull();
    expect(patch.vendorTaxId).toBeNull();
    expect(patch.warnings).toContain(VENDOR_UNSURE);
  });

  it("stores the seller's tax id", () => {
    const patch = invoicePatchFromOcr(toResult(reply({}), restaurant), "2026-10-24");
    expect(patch.status === "needs_review" && patch.vendorTaxId).toBe("B-87654321");
  });
});

describe("offline mock (text path) emits the tax ids", () => {
  // The mock is what runs without Vertex; force it even on a machine whose
  // shell has GOOGLE_VERTEX_PROJECT set (this file must never call a model).
  beforeAll(() => {
    process.env.TEREMU_TEST_MOCKS = "1";
    delete process.env.LLM_CASSETTE_MODE;
  });

  it("gives the mock vendor an id shaped like the pack's", async () => {
    const r = await extractInvoiceFromText("FACTURA 12 · Total 49,00 €", restaurant);
    expect(r.vendorTaxId).not.toBeNull();
    expect(taxIdLooksValid(r.vendorTaxId, es.pack.taxIdPattern)).toBe(true);
    expect(sameTaxId(r.vendorTaxId, es.pack.taxIdExample)).toBe(false);
    // Deterministic per text.
    expect((await extractInvoiceFromText("FACTURA 12 · Total 49,00 €", restaurant)).vendorTaxId).toBe(r.vendorTaxId);
  });

  it("has no vendor id under a pack without an example", async () => {
    const r = await extractInvoiceFromText("Invoice 12 · Total 49.00", { baseCurrency: "EUR", pack: packFor(null) });
    expect(r.vendorTaxId).toBeNull();
  });
});

describe("vendorTaxIdPatch — first wins, a different one is a note", () => {
  it("files the first id on a contact without one", () => {
    expect(vendorTaxIdPatch(undefined, "B87654321", "inv1")).toEqual({ taxId: "B87654321" });
    expect(vendorTaxIdPatch({ taxId: null }, "B87654321", "inv1")).toEqual({ taxId: "B87654321" });
  });

  it("changes nothing for no id or the same id written differently", () => {
    expect(vendorTaxIdPatch({ taxId: "B87654321" }, null, "inv1")).toBeNull();
    expect(vendorTaxIdPatch({ taxId: "B87654321" }, "ES-B87654321", "inv1")).toBeNull();
  });

  it("records a conflicting id as a note, once", () => {
    const first = vendorTaxIdPatch({ taxId: "B87654321" }, "A11111111", "inv2");
    expect(first).toEqual({ taxIdConflicts: [{ taxId: "A11111111", invoiceId: "inv2" }] });
    expect(vendorTaxIdPatch({ taxId: "B87654321", taxIdConflicts: first!.taxIdConflicts }, "A-11111111", "inv3")).toBeNull();
  });
});

describe("taxIdToFile — which OCR-read id an approval may file", () => {
  const ocr = { vendorName: "Frutas Selectas S.L.", vendorTaxId: "B87654321", warnings: [] as string[] };

  it("files the seller's id for the vendor OCR read (legal suffix aside)", () => {
    expect(taxIdToFile(ocr, "Frutas Selectas", "B12345674")).toBe("B87654321");
  });

  it("never files the restaurant's own id", () => {
    expect(taxIdToFile({ ...ocr, vendorTaxId: "ES-B12345674" }, "Frutas Selectas", "B12345674")).toBeNull();
  });

  it("not when OCR was unsure of the vendor", () => {
    expect(taxIdToFile({ ...ocr, warnings: [VENDOR_UNSURE] }, "Frutas Selectas", null)).toBeNull();
  });

  it("not when the reviewer renamed the vendor away from what OCR read", () => {
    expect(taxIdToFile(ocr, "Vius Al Ras", null)).toBeNull();
    expect(taxIdToFile({ ...ocr, vendorName: null }, "Frutas Selectas", null)).toBeNull();
  });
});
