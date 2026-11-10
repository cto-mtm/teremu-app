import type { AssistantContext } from "@mtmcya/assistant";
import { groceryList, todayIn, vendorKey, type GrocerySale } from "@teremu/shared";
import type { LowStockRowT } from "../tools.js";
import { findVendorContact } from "../../pipeline.js";
import { loadIngredients, loadMenuItems, MAX_DOCS, round1, tenantRef } from "./shared.js";

/**
 * What is about to run out, and what to order from one vendor: the Pantry
 * grocery sheet's own rows (`groceryList`, @teremu/shared), because the
 * assistant has to say the same thing the screen does. `code`, not
 * `query`: the rows are stock against the usage rate of the last 14 days
 * of sales, a join across ingredients, recipes and revenue.
 *
 * Only what the answer needs leaves the server: days of stock and a
 * quantity to order, never the sales behind them (so `pantry:read` is
 * enough, no `finance:read`). The owner's "Ya lo pedí" is an answer kept
 * in the browser (docs/assistant-refinement-plan.md §3a), which the
 * assistant cannot see: these rows say "running low", never "you have not
 * ordered". Teremu does not send orders: the vendor's lines are what the
 * Pantry sheet prefills for the owner's own mail app or WhatsApp.
 */

const USAGE_DAYS = 14;

async function groceryRows(ctx: AssistantContext) {
  const cutoff = todayIn(ctx.timezone, ctx.now.getTime() - USAGE_DAYS * 86_400_000);
  const [ingredients, menuItems, sales] = await Promise.all([
    loadIngredients(ctx),
    loadMenuItems(ctx),
    tenantRef(ctx).collection("revenue").where("date", ">=", cutoff).limit(MAX_DOCS).get(),
  ]);
  const revenue: GrocerySale[] = sales.docs.flatMap((d) => {
    const date = d.get("date");
    const itemsSold = d.get("itemsSold");
    return typeof date === "string" && Array.isArray(itemsSold) ? [{ date, itemsSold }] : [];
  });
  return groceryList([...ingredients.values()], [...menuItems.values()], revenue, undefined, USAGE_DAYS, ctx.now.getTime());
}

export interface LowStockInput {
  withinDays: number;
  limit: number;
  vendor?: string | undefined;
}

/**
 * Without `vendor`: ingredients with real sales usage and fewer than
 * `withinDays` days of stock, soonest first. With it: the lines the grocery
 * sheet groups under that vendor (what to order now), the first row saying
 * whether an email / phone is saved for them (the address itself stays on
 * the server: the owner's mail app gets it from the screen).
 */
export async function lowStock(input: LowStockInput, ctx: AssistantContext): Promise<LowStockRowT[]> {
  const all = await groceryRows(ctx);
  const key = input.vendor ? vendorKey(input.vendor) : null;
  const rows = key
    ? all.filter((r) => r.suggestedQty > 0 && r.ingredient.lastVendorName && vendorKey(r.ingredient.lastVendorName) === key)
    : all.filter((r) => r.usagePerDay > 0 && r.daysLeft < input.withinDays);
  const out: LowStockRowT[] = rows.slice(0, input.limit).map((r) => ({
    id: r.ingredient.id,
    name: r.ingredient.name,
    unit: r.ingredient.unit,
    stock: round1(Math.max(0, r.ingredient.theoreticalQty)) ?? 0,
    daysLeft: round1(r.daysLeft) ?? 0,
    suggestedQty: r.suggestedQty,
    vendor: r.ingredient.lastVendorName ?? null,
  }));
  if (key && out[0]) {
    const contact = await findVendorContact(ctx.tenantId, out[0].vendor ?? input.vendor ?? "");
    const saved = (field: string) => typeof contact.get(field) === "string" && contact.get(field) !== "";
    out[0] = { ...out[0], hasEmail: saved("email"), hasPhone: saved("phone") };
  }
  return out;
}
