import type { PosAdapter, PosCatalogItem, PosCategory, PosLocation } from "../../types.js";
import { callAs } from "./client.js";
import type { Presence, SquareCatalogObject, SquareItem, SquareLocation, SquareMoney } from "./types.js";

/** Locations and the sellable catalog. */

/** Square's default is "everywhere" unless told otherwise. */
const presentAt = (o: Presence, locationId: string): boolean =>
  o.present_at_all_locations !== false
    ? !(o.absent_at_location_ids ?? []).includes(locationId)
    : (o.present_at_location_ids ?? []).includes(locationId);

/** Money arrives as a JSON integer, occasionally as a string. */
const amountOf = (m: SquareMoney | undefined): number | null => {
  if (m?.amount === undefined || m.amount === "") return null;
  const n = Number(m.amount);
  return Number.isFinite(n) ? Math.round(n) : null;
};

/** What the rest of the catalog page tells us about one item: its
 * categories (for the name and the parent chain) and taxes. */
interface CatalogContext {
  categories: Map<string, SquareCatalogObject>;
  taxes: Map<string, SquareCatalogObject>;
}

const MAX_CATEGORY_DEPTH = 8;

function categoryOf(item: SquareItem, ctx: CatalogContext): PosCategory | null {
  const data = item.item_data ?? {};
  const known = (id: string | undefined) => {
    const c = id ? ctx.categories.get(id) : undefined;
    return c && !c.is_deleted && c.category_data?.name?.trim() ? c : undefined;
  };
  // The reporting category is the one Square's own sales reports use;
  // then the first owner category (Square Online menu categories last);
  // then the pre-2023 single category.
  const refs = data.categories ?? [];
  const cat =
    known(data.reporting_category?.id) ??
    refs.map((r) => known(r.id)).find((c) => c && c.category_data?.category_type !== "MENU_CATEGORY") ??
    refs.map((r) => known(r.id)).find(Boolean) ??
    known(data.category_id);
  if (!cat) return null;
  const parents: string[] = [];
  let parent = known(cat.category_data?.parent_category?.id);
  while (parent && parents.length < MAX_CATEGORY_DEPTH && parent.id !== cat.id) {
    parents.unshift(parent.category_data!.name!.trim());
    parent = known(parent.category_data?.parent_category?.id);
  }
  return { externalId: cat.id, name: cat.category_data!.name!.trim(), parents };
}

/** The item's enabled taxes at this location, summed by how they apply. */
function taxesOf(item: SquareItem, ctx: CatalogContext, locationId: string): { inclusive: number; additive: number } | undefined {
  let inclusive = 0;
  let additive = 0;
  let any = false;
  if (item.item_data?.is_taxable === false) return undefined;
  for (const id of item.item_data?.tax_ids ?? []) {
    const tax = ctx.taxes.get(id);
    const data = tax?.tax_data;
    if (!tax || tax.is_deleted || !data || data.enabled === false || !presentAt(tax, locationId)) continue;
    const pct = Number(data.percentage);
    if (!Number.isFinite(pct) || pct <= 0) continue;
    any = true;
    if (data.inclusion_type === "INCLUSIVE") inclusive += pct / 100;
    else additive += pct / 100; // Square's default inclusion type is ADDITIVE
  }
  return any ? { inclusive: round6(inclusive), additive: round6(additive) } : undefined;
}

const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;

function toCatalogItems(item: SquareItem, locationId: string, ctx: CatalogContext): PosCatalogItem[] {
  const data = item.item_data;
  if (item.is_deleted || !data || data.is_archived || !presentAt(item, locationId)) return [];
  const variations = (data.variations ?? []).filter(
    (v) => !v.is_deleted && v.item_variation_data?.sellable !== false && presentAt(v, locationId),
  );
  const itemName = data.name?.trim() || item.id;
  const category = categoryOf(item, ctx);
  const priceTaxes = taxesOf(item, ctx, locationId);
  return variations.map((v) => {
    const vd = v.item_variation_data ?? {};
    // A location override carries its own price AND its own pricing type;
    // an override for another location says nothing about this one.
    const override = vd.location_overrides?.find((o) => o.location_id === locationId);
    const pricingType = override?.pricing_type ?? vd.pricing_type;
    const money = override?.price_money ?? vd.price_money;
    const amount = pricingType === "VARIABLE_PRICING" ? null : amountOf(money);
    const size = variations.length > 1 ? vd.name?.trim() : undefined;
    return {
      externalId: v.id,
      groupExternalId: item.id,
      name: size ? `${itemName} — ${size}` : itemName,
      ...(size ? { itemName, variationName: size } : {}),
      priceMinor: amount,
      currency: money?.currency ?? "",
      ...(priceTaxes ? { priceTaxes } : {}),
      category,
    };
  });
}

/**
 * ListCatalog objects (all pages) → the sellable catalog at one location.
 * Pure, so the tests can pin it with realistic catalog shapes. Modifier
 * lists never enter: a modifier is priced at sale time and its money is
 * folded into the parent line by order normalization.
 */
export function normalizeSquareCatalog(objects: SquareCatalogObject[], locationId: string): PosCatalogItem[] {
  const ctx: CatalogContext = { categories: new Map(), taxes: new Map() };
  for (const o of objects) {
    if (o.type === "CATEGORY") ctx.categories.set(o.id, o);
    else if (o.type === "TAX") ctx.taxes.set(o.id, o);
  }
  return objects.filter((o) => o.type === "ITEM").flatMap((o) => toCatalogItems(o, locationId, ctx));
}

export const catalog: Pick<PosAdapter, "listLocations" | "fetchCatalog"> = {
  async listLocations(credentials) {
    const r = await callAs<{ locations?: SquareLocation[] }>(credentials, "/v2/locations");
    return (r.locations ?? []).map(
      (l): PosLocation => ({
        externalId: l.id,
        name: l.name ?? l.id,
        timezone: l.timezone ?? null,
        currency: l.currency ?? "",
        active: l.status !== "INACTIVE",
      }),
    );
  },

  async fetchCatalog(credentials, locationExternalId) {
    // Categories and taxes can arrive on any page, after the items that
    // point at them: collect everything, then normalize once.
    const objects: SquareCatalogObject[] = [];
    let cursor: string | undefined;
    do {
      const q = new URLSearchParams({ types: "ITEM,CATEGORY,TAX", ...(cursor ? { cursor } : {}) });
      const page = await callAs<{ objects?: SquareCatalogObject[]; cursor?: string }>(credentials, `/v2/catalog/list?${q}`);
      objects.push(...(page.objects ?? []));
      cursor = page.cursor || undefined;
    } while (cursor);
    return normalizeSquareCatalog(objects, locationExternalId);
  },
};
