import { beforeAll, describe, expect, it } from "vitest";
import { packFor } from "../src/countries/index";
import { sameTaxId, taxIdLooksValid } from "../src/models";
import { extractInvoiceFromText, looksLikeRestaurant, resolveVendor, toResult, VENDOR_UNSURE } from "../src/ocr";
import {
  invoicePatchFromOcr,
  isBuyerTaxId,
  isTwin,
  learnBuyerTaxId,
  MAX_BUYER_TAX_IDS,
  MAX_PENDING_BUYER_TAX_IDS,
  taxIdToFile,
  vendorByTaxId,
  vendorTaxIdPatch,
} from "../src/pipeline";

/**
 * Hermetic: the vendor ≠ restaurant backstop in ocr.ts sanitize(), the
 * vendor tax id's first-wins rule at approval and the match of a printed id
 * to a vendor contact (docs/client-feedback-2026-11-plan.md #4 and #8). The
 * restaurant's own tax id is nothing the owner enters or sees: the backstop
 * works by name and by what the model read for both parties. Canned model JSON, no emulator, no model.
 */
const es = { baseCurrency: "EUR" as const, pack: packFor("ES") };
const restaurant = { ...es, restaurantName: "La Brasa" };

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
    // The name matched, and the "buyer" carries the same CIF as the
    // rejected vendor, so it is the restaurant's legal name.
    const r = toResult(
      reply({ vendor: "La Brasa", vendorTaxId: "B55555555", buyer: "Restauració Integral BCN SL", buyerTaxId: "B-55555555" }),
      { ...es, restaurantName: "La Brasa" },
    );
    expect(r.vendor).toBeNull();
    expect(r.vendorTaxId).toBeNull();
    expect(r.warnings).toEqual([VENDOR_UNSURE]);
  });

  it("a swap to the other party without an id carries none (never the id read beside the restaurant)", () => {
    const r = toResult(reply({ vendor: "La Brasa", vendorTaxId: "B12345674", buyer: "Vius Al Ras", buyerTaxId: null }), restaurant);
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

describe("resolveVendor — no restaurant tax id, ever", () => {
  it("keeps a vendor whose name is not the restaurant's, with its id", () => {
    const r = resolveVendor({ vendor: "Frutas", vendorTaxId: "B12345674", buyer: null, buyerTaxId: null }, "La Brasa");
    expect(r).toEqual({ vendor: "Frutas", vendorTaxId: "B12345674", ownTaxId: null, warnings: [] });
  });

  it("an id read for both parties is never the vendor's (it would rename other vendors' scans)", () => {
    const r = resolveVendor({ vendor: "Gestoría López", vendorTaxId: "B12345674", buyer: "La Brasa", buyerTaxId: "ES-B12345674" }, "La Brasa");
    // Whose it is is unknown, so it is not learned as the restaurant's either.
    expect(r).toEqual({ vendor: "Gestoría López", vendorTaxId: null, ownTaxId: null, warnings: [] });
  });

  it("a swap carries the other party's own id", () => {
    const r = resolveVendor({ vendor: "LA BRASA SL", vendorTaxId: "B12345674", buyer: "Vius Al Ras", buyerTaxId: "B11223344" }, "La Brasa");
    // The id beside the restaurant's own name is the restaurant's.
    expect(r).toEqual({ vendor: "Vius Al Ras", vendorTaxId: "B11223344", ownTaxId: "B12345674", warnings: [VENDOR_UNSURE] });
  });

  it("the buyer block's id is the restaurant's own", () => {
    const r = resolveVendor({ vendor: "Frutas", vendorTaxId: "B87654321", buyer: "La Brasa", buyerTaxId: "B12345674" }, "La Brasa");
    expect(r.ownTaxId).toBe("B12345674");
    expect(toResult(reply({}), restaurant).buyerTaxId).toBe("B12345674");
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
    expect(taxIdToFile(ocr, "Frutas Selectas")).toBe("B87654321");
  });

  it("not when OCR was unsure of the vendor", () => {
    expect(taxIdToFile({ ...ocr, warnings: [VENDOR_UNSURE] }, "Frutas Selectas")).toBeNull();
  });

  it("not when the reviewer renamed the vendor away from what OCR read", () => {
    expect(taxIdToFile(ocr, "Vius Al Ras")).toBeNull();
    expect(taxIdToFile({ ...ocr, vendorName: null }, "Frutas Selectas")).toBeNull();
  });
});

describe("vendorByTaxId — a printed id names a known vendor", () => {
  const paco = { key: "frutas paco", name: "Frutas Paco", taxId: "B87654321" };
  const vius = { key: "vius al ras", name: "Vius Al Ras", taxId: "B11223344" };
  const contacts = [paco, vius, { key: "bodega sin cif", name: "Bodega Sin CIF", taxId: null }];

  it("picks the contact's name when the read name differs (\"FRUTAS PACO S.L.\" → \"Frutas Paco\")", () => {
    expect(vendorByTaxId(contacts, { vendorName: "FRUTAS PACO S.L.", vendorTaxId: "ES-B87654321" })).toBe("Frutas Paco");
    // A different legal name entirely: the id is what identifies the vendor.
    expect(vendorByTaxId(contacts, { vendorName: "Distribuciones Hortofrutícolas Paco", vendorTaxId: "B-87654321" })).toBe("Frutas Paco");
  });

  it("names a document whose vendor OCR could not read", () => {
    expect(vendorByTaxId(contacts, { vendorName: null, vendorTaxId: "B87654321" })).toBe("Frutas Paco");
  });

  it("changes nothing without an id, without a holder, or when the name is already the contact's", () => {
    expect(vendorByTaxId(contacts, { vendorName: "FRUTAS PACO S.L.", vendorTaxId: null })).toBeNull();
    expect(vendorByTaxId(contacts, { vendorName: "FRUTAS PACO S.L.", vendorTaxId: "A99999999" })).toBeNull();
    expect(vendorByTaxId(contacts, { vendorName: "Frutas Paco", vendorTaxId: "B87654321" })).toBeNull();
    expect(vendorByTaxId([], { vendorName: "Frutas Paco", vendorTaxId: "B87654321" })).toBeNull();
  });

  it("leaves the name when two contacts hold the id (the owner decides)", () => {
    const twin = { key: "paco frutas", name: "Paco Frutas", taxId: "ESB87654321" };
    expect(vendorByTaxId([...contacts, twin], { vendorName: "FRUTAS PACO S.L.", vendorTaxId: "B87654321" })).toBeNull();
  });

  it("leaves the name when its own contact holds a different id (conflict → note at approval)", () => {
    expect(vendorByTaxId(contacts, { vendorName: "Vius Al Ras", vendorTaxId: "B87654321" })).toBeNull();
    // Under the pre-B1 legacy key (legal suffix kept) too.
    const legacy = { key: "vius al ras sl", name: "Vius Al Ras SL", taxId: "B11223344" };
    expect(vendorByTaxId([paco, legacy], { vendorName: "Vius Al Ras SL", vendorTaxId: "B87654321" })).toBeNull();
  });

  it("never moves a known vendor: the printed name's own contact, even without an id", () => {
    expect(vendorByTaxId(contacts, { vendorName: "Bodega Sin CIF", vendorTaxId: "B87654321" })).toBeNull();
  });

  it("never moves a vendor with approved documents under the printed name", () => {
    const read = { vendorName: "Distribuciones Paco", vendorTaxId: "B87654321" };
    expect(vendorByTaxId(contacts, read, [], new Set(["distribuciones paco"]))).toBeNull();
    // Unknown name → the id decides.
    expect(vendorByTaxId(contacts, read, [], new Set(["metro foods"]))).toBe("Frutas Paco");
    // History under the CONTACT's own key is the same vendor: still renamed.
    expect(vendorByTaxId(contacts, { vendorName: "FRUTAS PACO S.L.", vendorTaxId: "B87654321" }, [], new Set(["frutas paco"]))).toBe("Frutas Paco");
  });
});

describe("buyer tax ids — the restaurant's own, never a vendor's", () => {
  const empty = { ids: [] as string[], seen: {} as Record<string, string[]> };

  it("learns an id only once documents from two vendors printed it on the buyer side", () => {
    const one = learnBuyerTaxId(empty, "B-12345674", "frutas paco", []);
    expect(one).toEqual({ ids: [], seen: { B12345674: ["frutas paco"] } });
    // The same vendor again (any spelling of the id): nothing new.
    expect(learnBuyerTaxId(one!, "ES B12345674", "frutas paco", [])).toBeNull();
    const two = learnBuyerTaxId(one!, "ESB12345674", "vius al ras", []);
    expect(two).toEqual({ ids: ["ESB12345674"], seen: {} });
    expect(learnBuyerTaxId(two!, "B12345674", "metro foods", [])).toBeNull();
  });

  it("never learns the vendor's id from a swapped-ids reply (vendor right, ids crossed)", () => {
    // Frutas Selectas's factura: the model put the restaurant's CIF in
    // vendorTaxId and the vendor's own in buyerTaxId.
    const r = toResult(
      reply({ vendor: "Frutas Selectas S.L.", vendorTaxId: "B12345674", buyer: "La Brasa", buyerTaxId: "B87654321" }),
      restaurant,
    );
    expect(r.buyerTaxId).toBe("B87654321");
    // Every document from that vendor counts once: never two vendors.
    let state = learnBuyerTaxId(empty, r.buyerTaxId, "frutas selectas", [])!;
    for (let i = 0; i < 5; i++) expect(learnBuyerTaxId(state, r.buyerTaxId, "frutas selectas", [])).toBeNull();
    expect(state.ids).toEqual([]);
    // And once a contact holds it, it is that vendor's — never learned.
    state = { ids: [], seen: { B87654321: ["frutas selectas"] } };
    expect(learnBuyerTaxId(state, "B87654321", "vius al ras", ["B-87654321"])).toBeNull();
  });

  it("caps the learned and the pending ids, and needs a vendor to count", () => {
    const full = { ids: Array.from({ length: MAX_BUYER_TAX_IDS }, (_, i) => `B0000000${i}`), seen: { A11111111: ["a"] } };
    expect(learnBuyerTaxId(full, "A11111111", "b", [])).toBeNull();
    const pending = { ids: [], seen: Object.fromEntries(Array.from({ length: MAX_PENDING_BUYER_TAX_IDS }, (_, i) => [`B1000000${i}`, ["a"]])) };
    expect(learnBuyerTaxId(pending, "A11111111", "b", [])).toBeNull();
    expect(learnBuyerTaxId(empty, "B12345674", "", [])).toBeNull();
    expect(learnBuyerTaxId(empty, null, "a", [])).toBeNull();
  });

  it("recognizes one in any spelling", () => {
    expect(isBuyerTaxId("ES B-12345674", ["B12345674"])).toBe(true);
    expect(isBuyerTaxId("B87654321", ["B12345674"])).toBe(false);
    expect(isBuyerTaxId(null, ["B12345674"])).toBe(false);
  });

  it("is never matched to a vendor contact, even one that holds it", () => {
    const misfiled = [{ key: "frutas paco", name: "Frutas Paco", taxId: "B12345674" }];
    expect(vendorByTaxId(misfiled, { vendorName: "Metro Foods", vendorTaxId: "B12345674" }, ["ES-B12345674"])).toBeNull();
    expect(vendorByTaxId(misfiled, { vendorName: "Metro Foods", vendorTaxId: "B12345674" })).toBe("Frutas Paco");
  });
});

describe("isTwin — a renamed copy still meets its twin", () => {
  it("compares the printed name as well as the filed one", () => {
    const doc = { vendorName: "Frutas Paco", vendorNamePrinted: "FRUTAS PACO DISTRIBUCIONES S.L.", total: 100, docType: "invoice" as const };
    const older = { status: "needs_review" as const, vendorName: "Frutas Paco Distribuciones", vendorNamePrinted: null, total: 100, docType: "invoice" as const };
    expect(isTwin(doc, older)).toBe(true);
    expect(isTwin({ ...doc, vendorNamePrinted: null }, older)).toBe(false);
  });
});
