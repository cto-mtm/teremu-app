import { getFirestore } from "firebase-admin/firestore";
import type { AssistantContext } from "@mtmcya/assistant";
import type { TaxSetting } from "@teremu/shared";
import { packFor, taxSettingFor } from "../../countries/index.js";
import { PLAN_LIMITS, type Plan } from "../../plan.js";
import { ingredientDocSchema, menuItemDocSchema, type IngredientDoc, type MenuItemDoc } from "../../models.js";

/**
 * Shared plumbing for the assistant's `code` tools (dishCost, priceChange,
 * invoiceLines, vendors, counts, byCategory, taxSummary, foodBeverage). One
 * place for: the tenant document ref, the plan's history window,
 * the bounded collection load + schema-parse into a Map, and the scalar
 * coercers the `query` tools also use. Keeps every code tool reading the
 * same shapes the same way — a field rename lands here once.
 */

/** Well above any real menu/pantry; keeps a single read bounded. */
export const MAX_DOCS = 500;

/** The tenant's restaurant document ref. Every code tool scopes through this. */
export const tenantRef = (ctx: AssistantContext) => getFirestore().collection("restaurants").doc(ctx.tenantId);

export const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
export const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
export const round2 = (n: number): number => Math.round(n * 100) / 100;
export const round1 = (n: number | null): number | null => (n === null ? null : Math.round(n * 10) / 10);

/** Load a tenant subcollection, parse each doc with `schema`, drop the ones
 *  that fail, and key the survivors by id — the one load pattern the code
 *  tools share. */
async function loadById<T>(
  ctx: AssistantContext,
  collection: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
): Promise<Map<string, T & { id: string }>> {
  const snap = await tenantRef(ctx).collection(collection).limit(MAX_DOCS).get();
  return new Map(
    snap.docs.flatMap((d) => {
      const p = schema.safeParse(d.data());
      return p.success ? [[d.id, { id: d.id, ...p.data }] as const] : [];
    }),
  );
}

export const loadIngredients = (ctx: AssistantContext): Promise<Map<string, IngredientDoc & { id: string }>> =>
  loadById(ctx, "ingredients", ingredientDocSchema);

export const loadMenuItems = (ctx: AssistantContext): Promise<Map<string, MenuItemDoc & { id: string }>> =>
  loadById(ctx, "menuItems", menuItemDocSchema);

/** Days of history the restaurant's plan lets any read reach back
 * (plan.ts PLAN_LIMITS — the same cap GET /taxes and the list routes apply). */
export const historyDays = (ctx: AssistantContext): number =>
  (PLAN_LIMITS[ctx.plan as Plan] ?? PLAN_LIMITS.free).historyDays;

/** The costing settings on the restaurant doc, in ONE read: the kitchen
 * labor rate, the menu-price tax setting (resolved by the same
 * `taxSettingFor` that `GET /me` uses, so the assistant's margin is the
 * one on the ficha de plato — docs/us-market-readiness.md A6) and the
 * country's first weekday (the Pulse range windows). */
export async function costingSettings(ctx: AssistantContext): Promise<{ laborRatePerHour: number; tax: TaxSetting; weekStartsOn: 0 | 1 }> {
  const snap = await tenantRef(ctx).get();
  const rate = snap.get("laborRatePerHour");
  const inclusive = snap.get("pricesIncludeTax");
  const salesTaxRate = snap.get("salesTaxRate");
  const country = (snap.get("country") as string | undefined) ?? null;
  return {
    laborRatePerHour: typeof rate === "number" ? rate : 0,
    weekStartsOn: packFor(country).weekStartsOn,
    tax: taxSettingFor(country, {
      pricesIncludeTax: typeof inclusive === "boolean" ? inclusive : null,
      salesTaxRate: typeof salesTaxRate === "number" ? salesTaxRate : null,
    }),
  };
}
