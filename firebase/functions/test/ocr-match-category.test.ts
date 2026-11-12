import { describe, expect, it } from "vitest";
import { packFor } from "../src/countries/index";
import { toResult } from "../src/ocr";

/**
 * Catalog matching (ocr.ts sanitize): a `match` adopts the pantry's name
 * only when it is the same kind of product. Seen 2026-11-11 on a new
 * owner: the recipe drafts had just created "Harina", and a produce
 * receipt's "Haas Avocados" and "Roma Tomatoes" both came back matched to
 * it — approving would have priced flour from avocados.
 * Canned model JSON, no emulator, no model.
 */
const context = {
  baseCurrency: "USD" as const,
  pack: packFor("US"),
  restaurantName: "Sam's Poke",
  knownIngredients: ["Harina", "Avocado", "Salsa"],
  knownCategories: { Harina: "dry", Avocado: "produce", Salsa: "other" } as const,
};

const reply = (lines: Record<string, unknown>[]) =>
  JSON.stringify({
    kind: "receipt",
    docType: "invoice",
    confidence: 0.9,
    vendor: "Valle Verde Produce",
    date: "2026-10-10",
    currency: "USD",
    printedFxRate: null,
    lineItems: lines,
    total: lines.reduce((s, l) => s + (l.total as number), 0),
  });

const line = (name: string, match: string | null, category: string) => ({
  name,
  match,
  qty: 1,
  unit: "lb",
  unitPrice: 2,
  total: 2,
  category,
});

describe("OCR catalog match vs category", () => {
  it("refuses a match into another category and keeps the line's own name", () => {
    const r = toResult(reply([line("Haas Avocados", "Harina", "produce")]), context);
    expect(r.lineItems[0].name).toBe("Haas Avocados");
  });

  it("adopts a match in the same category", () => {
    const r = toResult(reply([line("Haas Avocados", "Avocado", "produce")]), context);
    expect(r.lineItems[0].name).toBe("Avocado");
  });

  it("treats 'other' on either side as no evidence", () => {
    expect(toResult(reply([line("Salsa roja", "Salsa", "produce")]), context).lineItems[0].name).toBe("Salsa");
    expect(toResult(reply([line("Avocados", "Avocado", "other")]), context).lineItems[0].name).toBe("Avocado");
  });
});
