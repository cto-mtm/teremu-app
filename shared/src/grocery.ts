import { expandUsage, qtyInStockUnit, type CostIngredient, type CostMenuItem } from "./cost.js";
import type { Unit } from "./vocab.js";

/**
 * "What to order": theoretical stock against the usage rate implied by the
 * dishes sold lately. Shared so the Pantry's grocery sheet, the low-stock
 * banner and the assistant's tools all read the SAME rows (the assistant
 * runs on the server, the screens in the browser). Pure: structural
 * types, so the app's entities and the server's docs both fit.
 */

/** Days of service the grocery list (and its sheet) plans to cover. */
export const GROCERY_COVER_DAYS = 7;

const DAY_MS = 86_400_000;

export interface GroceryIngredient extends CostIngredient {
  id: string;
  theoreticalQty: number;
}

export interface GrocerySale {
  date: string;
  itemsSold: { menuItemId: string; qty: number }[];
}

export interface GroceryRow<I extends GroceryIngredient = GroceryIngredient> {
  ingredient: I;
  usagePerDay: number;
  daysLeft: number; // Infinity when there's stock but no usage data
  suggestedQty: number;
}

/**
 * Theoretical stock vs the usage rate of the last `usageWindow` days of
 * sales; suggests enough of each ingredient to cover `coverDays`. A
 * reference list to walk into negotiations with, not a purchase order.
 * Archived ingredients count too: an active recipe may still use one.
 */
export function groceryList<I extends GroceryIngredient, M extends CostMenuItem>(
  ingredients: I[],
  menuItems: M[],
  revenue: GrocerySale[],
  coverDays: number = GROCERY_COVER_DAYS,
  usageWindow = 14,
  now: number = Date.now(),
): GroceryRow<I>[] {
  const cutoff = new Date(now - usageWindow * DAY_MS).toISOString().slice(0, 10);
  // Accumulate raw usage entries (sub-recipes expand); converted
  // per-ingredient below — recipe lines may be authored in a different
  // compatible unit than the stock.
  const menuMap = new Map(menuItems.map((m) => [m.id, m]));
  const used = new Map<string, { qty: number; unit?: Unit }[]>();
  for (const r of revenue) {
    if (r.date < cutoff) continue;
    for (const [ingredientId, entries] of expandUsage(r.itemsSold, menuMap)) {
      used.set(ingredientId, [...(used.get(ingredientId) ?? []), ...entries]);
    }
  }

  const rows: GroceryRow<I>[] = [];
  for (const ing of ingredients) {
    const totalUsed = (used.get(ing.id) ?? []).reduce((s, e) => s + (qtyInStockUnit(e, ing) ?? 0), 0);
    const usagePerDay = totalUsed / usageWindow;
    const stock = Math.max(0, ing.theoreticalQty);
    const daysLeft = usagePerDay > 0 ? stock / usagePerDay : Infinity;
    // Needs buying if it won't cover the window — or it's flat out.
    if (usagePerDay > 0 && daysLeft < coverDays) {
      rows.push({
        ingredient: ing,
        usagePerDay,
        daysLeft,
        suggestedQty: Math.max(0.5, +(usagePerDay * coverDays - stock).toFixed(1)),
      });
    } else if (usagePerDay === 0 && ing.theoreticalQty <= 0 && ing.lastUnitPrice != null) {
      // Out of stock with no sales signal — surface it, let the chef decide.
      rows.push({ ingredient: ing, usagePerDay: 0, daysLeft: 0, suggestedQty: 0 });
    }
  }
  return rows.sort((a, b) => a.daysLeft - b.daysLeft);
}
