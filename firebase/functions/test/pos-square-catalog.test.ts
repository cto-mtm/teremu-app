import { describe, expect, it } from "vitest";
import { isBeverageCategory } from "../src/pos/categories";
import { menuPriceMinor } from "../src/pos/money";
import { normalizeSquareCatalog, type SquareCatalogObject } from "../src/pos/providers/square";

// The price and category cases of docs/client-feedback-2026-11-plan.md #13,
// pinned with catalog shapes a real Square seller sends (ListCatalog,
// types=ITEM,CATEGORY,TAX). Pure: no emulator reads or writes.

const HERE = "LOC_CENTRO";
const THERE = "LOC_PLAYA";

type Obj = Partial<SquareCatalogObject> & { id: string; type: string };
const eur = (amount: number | string) => ({ amount: amount as number, currency: "EUR" });

/** A small Spanish bar: IVA 10 % included in every price, two categories
 * (one nested), a drinks category, a modifier list, one location override. */
const BAR: Obj[] = [
  { id: "TAX_IVA10", type: "TAX", tax_data: { name: "IVA", inclusion_type: "INCLUSIVE", percentage: "10.0", enabled: true } },
  { id: "TAX_OLD", type: "TAX", tax_data: { name: "IVA antiguo", inclusion_type: "INCLUSIVE", percentage: "8.0", enabled: false } },
  { id: "CAT_TAPAS", type: "CATEGORY", category_data: { name: "Tapas", category_type: "REGULAR_CATEGORY" } },
  { id: "CAT_BEBIDAS", type: "CATEGORY", category_data: { name: "Bebidas", category_type: "REGULAR_CATEGORY" } },
  { id: "CAT_TINTOS", type: "CATEGORY", category_data: { name: "Tintos", parent_category: { id: "CAT_VINOS" } } },
  { id: "CAT_VINOS", type: "CATEGORY", category_data: { name: "Vinos", parent_category: { id: "CAT_BEBIDAS" } } },
  { id: "CAT_ONLINE", type: "CATEGORY", category_data: { name: "Carta online", category_type: "MENU_CATEGORY" } },
  { id: "MODS_SALSAS", type: "MODIFIER_LIST" },
  {
    // Several sizes; the dish maps to one of them.
    id: "ITEM_CROQ",
    type: "ITEM",
    item_data: {
      name: "Croquetas",
      reporting_category: { id: "CAT_TAPAS" },
      categories: [{ id: "CAT_ONLINE" }, { id: "CAT_TAPAS" }],
      tax_ids: ["TAX_IVA10", "TAX_OLD"],
      modifier_list_info: [{ modifier_list_id: "MODS_SALSAS", enabled: true }],
      variations: [
        { id: "VAR_CROQ_RACION", item_variation_data: { name: "Ración", pricing_type: "FIXED_PRICING", price_money: eur(850) } },
        { id: "VAR_CROQ_MEDIA", item_variation_data: { name: "Media", pricing_type: "FIXED_PRICING", price_money: eur(500) } },
      ],
    },
  },
  {
    // The base price is the other location's; this one is overridden.
    id: "ITEM_TORT",
    type: "ITEM",
    item_data: {
      name: "Tortilla",
      categories: [{ id: "CAT_ONLINE" }, { id: "CAT_TAPAS" }],
      tax_ids: ["TAX_IVA10"],
      variations: [
        {
          id: "VAR_TORT",
          item_variation_data: {
            name: "Regular",
            pricing_type: "FIXED_PRICING",
            price_money: eur(900),
            location_overrides: [
              { location_id: THERE, price_money: eur(1100) },
              { location_id: HERE, price_money: eur(950) },
            ],
          },
        },
      ],
    },
  },
  {
    // Priced ONLY at the other location: open price here.
    id: "ITEM_PAELLA",
    type: "ITEM",
    item_data: {
      name: "Paella",
      category_id: "CAT_TAPAS",
      variations: [
        {
          id: "VAR_PAELLA",
          item_variation_data: { pricing_type: "FIXED_PRICING", location_overrides: [{ location_id: THERE, price_money: eur(1600) }] },
        },
      ],
    },
  },
  {
    // Fixed price in general, open price at this location.
    id: "ITEM_PESCADO",
    type: "ITEM",
    item_data: {
      name: "Pescado del día",
      variations: [
        {
          id: "VAR_PESCADO",
          item_variation_data: {
            pricing_type: "FIXED_PRICING",
            price_money: eur(1800),
            location_overrides: [{ location_id: HERE, pricing_type: "VARIABLE_PRICING" }],
          },
        },
      ],
    },
  },
  {
    // Variable price, plus a stock-only variation that is never sold.
    id: "ITEM_VINO",
    type: "ITEM",
    item_data: {
      name: "Rioja crianza",
      reporting_category: { id: "CAT_TINTOS" },
      tax_ids: ["TAX_IVA10"],
      variations: [
        { id: "VAR_VINO_COPA", item_variation_data: { name: "Copa", pricing_type: "FIXED_PRICING", price_money: eur("350") } },
        { id: "VAR_VINO_BOTELLA", item_variation_data: { name: "Botella", pricing_type: "VARIABLE_PRICING" } },
        { id: "VAR_VINO_CAJA", item_variation_data: { name: "Caja", sellable: false, price_money: eur(9000) } },
      ],
    },
  },
  {
    // Absent here: never listed.
    id: "ITEM_HELADO",
    type: "ITEM",
    present_at_all_locations: false,
    present_at_location_ids: [THERE],
    item_data: { name: "Helado", variations: [{ id: "VAR_HELADO", item_variation_data: { price_money: eur(400) } }] },
  },
];

const byId = (objects: Obj[], location = HERE) =>
  new Map(normalizeSquareCatalog(objects as SquareCatalogObject[], location).map((i) => [i.externalId, i]));

describe("Square catalog prices", () => {
  const items = byId(BAR);

  it("lists one item per sellable variation present at the location, sizes named", () => {
    expect([...items.keys()].sort()).toEqual(
      ["VAR_CROQ_MEDIA", "VAR_CROQ_RACION", "VAR_PAELLA", "VAR_PESCADO", "VAR_TORT", "VAR_VINO_BOTELLA", "VAR_VINO_COPA"].sort(),
    );
    expect(items.get("VAR_CROQ_RACION")).toMatchObject({ name: "Croquetas — Ración", groupExternalId: "ITEM_CROQ", priceMinor: 850 });
    expect(items.get("VAR_CROQ_MEDIA")).toMatchObject({ name: "Croquetas — Media", priceMinor: 500 });
    // A single "Regular" variation is just the item.
    expect(items.get("VAR_TORT")!.name).toBe("Tortilla");
    // The stock-only variation is not a size the menu sells, so the item
    // still has two named sizes.
    expect(items.get("VAR_VINO_COPA")!.name).toBe("Rioja crianza — Copa");
  });

  it("uses THIS location's override, never another location's", () => {
    expect(items.get("VAR_TORT")!.priceMinor).toBe(950);
    expect(byId(BAR, THERE).get("VAR_TORT")!.priceMinor).toBe(1100);
    expect(byId(BAR, "LOC_OTRA").get("VAR_TORT")!.priceMinor).toBe(900);
  });

  it("a price that exists only as another location's override is an open price here", () => {
    expect(items.get("VAR_PAELLA")!.priceMinor).toBeNull();
    expect(byId(BAR, THERE).get("VAR_PAELLA")!.priceMinor).toBe(1600);
  });

  it("honours an override's own pricing type, and VARIABLE_PRICING is an open price", () => {
    expect(items.get("VAR_PESCADO")!.priceMinor).toBeNull();
    expect(byId(BAR, THERE).get("VAR_PESCADO")!.priceMinor).toBe(1800);
    expect(items.get("VAR_VINO_BOTELLA")!.priceMinor).toBeNull();
  });

  it("reads an amount sent as a string", () => {
    expect(items.get("VAR_VINO_COPA")).toMatchObject({ priceMinor: 350, currency: "EUR" });
  });

  it("modifier lists never become items nor change the item price", () => {
    expect([...items.values()].some((i) => i.groupExternalId === "MODS_SALSAS")).toBe(false);
    expect(items.get("VAR_CROQ_RACION")!.priceMinor).toBe(850);
  });

  it("reports the item's enabled taxes and how they apply", () => {
    expect(items.get("VAR_CROQ_RACION")!.priceTaxes).toEqual({ inclusive: 0.1, additive: 0 });
    expect(items.get("VAR_PESCADO")!.priceTaxes).toBeUndefined();
    const us: Obj[] = [
      { id: "TAX_STATE", type: "TAX", tax_data: { inclusion_type: "ADDITIVE", percentage: "6.25" } },
      { id: "TAX_CITY", type: "TAX", tax_data: { inclusion_type: "ADDITIVE", percentage: "2.625" } },
      { id: "ITEM_B", type: "ITEM", item_data: { name: "Burger", tax_ids: ["TAX_STATE", "TAX_CITY"], variations: [{ id: "V", item_variation_data: { price_money: { amount: 1400, currency: "USD" } } }] } },
    ];
    expect(byId(us).get("V")!.priceTaxes).toEqual({ inclusive: 0, additive: 0.08875 });
  });

  it("an item marked not taxable has no taxes, whatever tax_ids says", () => {
    const exempt = BAR.map((o) =>
      o.id === "ITEM_CROQ" ? { ...o, item_data: { ...o.item_data!, is_taxable: false } } : o,
    );
    expect(byId(exempt).get("VAR_CROQ_RACION")!.priceTaxes).toBeUndefined();
  });
});

describe("Square catalog categories", () => {
  const items = byId(BAR);

  it("prefers the reporting category, then an owner category over an online-menu one, then the legacy id", () => {
    expect(items.get("VAR_CROQ_RACION")!.category).toEqual({ externalId: "CAT_TAPAS", name: "Tapas", parents: [] });
    expect(items.get("VAR_TORT")!.category!.name).toBe("Tapas");
    expect(items.get("VAR_PAELLA")!.category!.name).toBe("Tapas");
    expect(items.get("VAR_PESCADO")!.category).toBeNull();
  });

  it("carries the parent chain, root first", () => {
    expect(items.get("VAR_VINO_COPA")!.category).toEqual({ externalId: "CAT_TINTOS", name: "Tintos", parents: ["Bebidas", "Vinos"] });
  });

  it("finds categories listed after the items that use them", () => {
    const reordered = [...BAR.filter((o) => o.type === "ITEM"), ...BAR.filter((o) => o.type !== "ITEM")];
    expect(byId(reordered).get("VAR_CROQ_RACION")!.category!.name).toBe("Tapas");
  });

  it("a deleted category falls back to the next one, else uncategorized", () => {
    const gone = BAR.map((o) => (o.id === "CAT_TAPAS" ? { ...o, is_deleted: true } : o));
    expect(byId(gone).get("VAR_TORT")!.category!.name).toBe("Carta online");
    expect(byId(gone).get("VAR_PAELLA")!.category).toBeNull();
  });
});

describe("menu price convention (pricesIncludeTax)", () => {
  it("leaves the price alone when POS and menu agree", () => {
    expect(menuPriceMinor(850, { inclusive: 0.1, additive: 0 }, true)).toBe(850); // Spain, IVA included
    expect(menuPriceMinor(1400, { inclusive: 0, additive: 0.08875 }, false)).toBe(1400); // US, tax at the till
    expect(menuPriceMinor(850, undefined, true)).toBe(850); // provider says nothing
    expect(menuPriceMinor(null, { inclusive: 0.1, additive: 0 }, true)).toBeNull();
  });

  it("adds an additive tax for a restaurant whose menu prints tax-inclusive prices", () => {
    // A Spanish seller who set IVA as "added to the price" in Square.
    expect(menuPriceMinor(1000, { inclusive: 0, additive: 0.1 }, true)).toBe(1100);
  });

  it("takes an inclusive tax out for a restaurant whose menu prints pre-tax prices", () => {
    expect(menuPriceMinor(1100, { inclusive: 0.1, additive: 0 }, false)).toBe(1000);
  });

  it("with both kinds, the additive tax is charged on the net", () => {
    // 11.00 holds 10 % inclusive (net 10.00); a 5 % additive adds 0.50.
    expect(menuPriceMinor(1100, { inclusive: 0.1, additive: 0.05 }, true)).toBe(1150);
    expect(menuPriceMinor(1100, { inclusive: 0.1, additive: 0.05 }, false)).toBe(1000);
  });
});

describe("drinks categories (name rule)", () => {
  it.each(["Bebidas", "Refrescos", "Vinos", "Cócteles", "Cafés e infusiones", "Drinks", "Beer & Wine", "Soft drinks", "Vermú", "Ginebras", "Rones", "Whiskies", "Batidos", "Sin alcohol"])("%s is drinks", (name) => {
    expect(isBeverageCategory({ name, parents: [] })).toBe(true);
  });

  it.each(["Tapas", "Principales", "Postres", "Raw bar", "Extras", "Brunch", "Postres y cafés", "Copas de helado", "Desayunos", "Food & drinks"])("%s is not", (name) => {
    expect(isBeverageCategory({ name, parents: [] })).toBe(false);
  });

  it("a subcategory of a drinks category is drinks; the nearest deciding name wins", () => {
    expect(isBeverageCategory({ name: "Tintos", parents: ["Bebidas", "Vinos"] })).toBe(true);
    expect(isBeverageCategory({ name: "Caseros", parents: ["Bebidas", "Postres"] })).toBe(false);
    expect(isBeverageCategory({ name: "Helados", parents: ["Bebidas"] })).toBe(false);
  });
});
