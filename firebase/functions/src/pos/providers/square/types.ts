/**
 * Square's wire shapes — only the fields we read. Money arrives as JSON
 * integers in minor units (occasionally as a string, hence the union).
 * These never leave this folder except `SquareOrder`, which the tests use
 * to build fixtures.
 */

export type SquareMoney = { amount?: number | string; currency?: string };

// ── OAuth ────────────────────────────────────────────────────────────
export type TokenResponse = {
  access_token: string;
  refresh_token?: string;
  expires_at: string; // ISO 8601
  merchant_id: string;
};

// ── Locations ────────────────────────────────────────────────────────
export type SquareLocation = { id: string; name?: string; timezone?: string; currency?: string; status?: string };

// ── Catalog ──────────────────────────────────────────────────────────
export type Presence = {
  present_at_all_locations?: boolean;
  present_at_location_ids?: string[];
  absent_at_location_ids?: string[];
};
export type SquarePricingType = "FIXED_PRICING" | "VARIABLE_PRICING";
export type SquareVariation = Presence & {
  id: string;
  is_deleted?: boolean;
  item_variation_data?: {
    name?: string;
    pricing_type?: SquarePricingType;
    price_money?: SquareMoney;
    /** false = not sold on its own (a stock-only variation). Absent = sellable. */
    sellable?: boolean;
    /** Per-location price AND pricing type: an override may turn a fixed
     * price into an open one at one location, or the other way round. */
    location_overrides?: { location_id?: string; price_money?: SquareMoney; pricing_type?: SquarePricingType }[];
  };
};
/** `{ id, ordinal }` — a reference to a CATEGORY object. */
export type SquareCategoryRef = { id?: string; ordinal?: number };
export type SquareItem = Presence & {
  id: string;
  type: string;
  is_deleted?: boolean;
  item_data?: {
    name?: string;
    is_archived?: boolean;
    variations?: SquareVariation[];
    /** Every category the item is in (2023+ catalogs). */
    categories?: SquareCategoryRef[];
    /** The category Square reports sales under — preferred. */
    reporting_category?: SquareCategoryRef;
    /** Pre-2023 single category, still sent on older catalogs. */
    category_id?: string;
    /** CatalogTax ids that apply to this item's price. */
    tax_ids?: string[];
    /** false = no tax applies, whatever `tax_ids` says. */
    is_taxable?: boolean;
    /** Modifier lists — priced at sale time, never part of the item price. */
    modifier_list_info?: { modifier_list_id?: string; enabled?: boolean }[];
  };
};
export type SquareCategory = Presence & {
  id: string;
  type: string; // "CATEGORY"
  is_deleted?: boolean;
  category_data?: {
    name?: string;
    /** REGULAR_CATEGORY (the owner's) vs MENU_CATEGORY (Square Online menus). */
    category_type?: string;
    parent_category?: SquareCategoryRef;
  };
};
export type SquareTax = Presence & {
  id: string;
  type: string; // "TAX"
  is_deleted?: boolean;
  tax_data?: {
    name?: string;
    /** INCLUSIVE: already inside the item price (IVA in Spain); ADDITIVE:
     * added at the till (US sales tax). */
    inclusion_type?: "ADDITIVE" | "INCLUSIVE";
    /** Decimal string, percent: "10.0", "8.875". */
    percentage?: string;
    enabled?: boolean;
  };
};
/** One ListCatalog object. Only ITEM, CATEGORY and TAX are read; anything
 * else on the page (a MODIFIER_LIST, an IMAGE) is skipped. */
export type SquareCatalogObject = SquareItem & SquareCategory & SquareTax;

// ── Orders ───────────────────────────────────────────────────────────
export interface SquareOrderLine {
  uid?: string;
  name?: string;
  variation_name?: string;
  quantity?: string;
  item_type?: string;
  catalog_object_id?: string;
  base_price_money?: SquareMoney;
  gross_sales_money?: SquareMoney;
  gross_return_money?: SquareMoney;
  total_discount_money?: SquareMoney;
  total_tax_money?: SquareMoney;
  total_service_charge_money?: SquareMoney;
  total_money?: SquareMoney;
  modifiers?: { name?: string; catalog_object_id?: string; total_price_money?: SquareMoney }[];
}

export interface SquareOrder {
  id: string;
  location_id: string;
  state?: string;
  version?: number;
  created_at?: string;
  updated_at?: string;
  closed_at?: string;
  line_items?: SquareOrderLine[];
  returns?: { return_line_items?: SquareOrderLine[] }[];
  return_amounts?: {
    total_money?: SquareMoney;
    tax_money?: SquareMoney;
    tip_money?: SquareMoney;
    service_charge_money?: SquareMoney;
  };
  total_money?: SquareMoney;
}
