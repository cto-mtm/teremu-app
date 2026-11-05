import { DEFAULT_LIMITS, type AssistantContext } from "@mtmcya/assistant";
import { categoryOf, pairSubcategory, stockValue, type Category, type Subcategory } from "@teremu/shared";
import type { CategoryIngredientRowT } from "../tools.js";
import { loadIngredients, round2 } from "./shared.js";

/**
 * "How many wines do we have?" — the pantry filtered by category and/or
 * subcategory (the @teremu/shared vocab), with the matching count and the
 * stock value of the whole match. `code`, not `query`: the count and the
 * value are aggregates over every match (not just the rows shown), and
 * documents written before categories existed parse as "other"
 * (ingredientDocSchema's .catch), which a Firestore `where` cannot see.
 * Scoped by `ctx.tenantId` via the shared loader; archived ingredients
 * are left out, like the pantry screen does.
 *
 * The aggregates ride on the FIRST row as hidden fields, so the card stays
 * a plain table and the model still gets the true count past the rows shown.
 */
export interface ByCategoryInput {
  category?: Category | undefined;
  subcategory?: Subcategory | undefined;
  inStockOnly?: boolean | undefined;
}

/** Rows shown at most; long names can trim further (OUTPUT_BUDGET). */
const MAX_ROWS = 50;
/** Stay under the engine's tool output cap with room to spare. */
const OUTPUT_BUDGET = Math.floor(DEFAULT_LIMITS.maxToolOutputChars * 0.95);

export async function ingredientsByCategory(input: ByCategoryInput, ctx: AssistantContext): Promise<CategoryIngredientRowT[]> {
  // A subcategory decides its own category; a crossed pair (wine + beverage)
  // follows the subcategory rather than returning nothing.
  const category = input.subcategory ? categoryOf(input.subcategory) : input.category;
  const ingredients = await loadIngredients(ctx);

  const matches = [...ingredients.values()].filter(
    (ing) =>
      !ing.archived &&
      (!category || ing.category === category) &&
      (!input.subcategory || ing.subcategory === input.subcategory) &&
      (!input.inStockOnly || ing.theoreticalQty > 0),
  );

  // Rounded once, on the total — never per row before summing.
  const totalValue = round2(matches.reduce((s, ing) => s + stockValue(ing.theoreticalQty, ing.lastUnitPrice), 0));
  const rows: CategoryIngredientRowT[] = matches
    .map((ing) => ({
      id: ing.id,
      name: ing.name.slice(0, 60),
      // Same pairing rule as searchIngredients' rows.
      subcategory: pairSubcategory(ing.category, ing.subcategory),
      stock: round2(ing.theoreticalQty),
      unit: ing.unit,
      price: ing.lastUnitPrice == null ? null : round2(ing.lastUnitPrice),
      value: ing.lastUnitPrice == null ? null : round2(stockValue(ing.theoreticalQty, ing.lastUnitPrice)),
      vendor: ing.lastVendorName?.slice(0, 40) ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "es"))
    .slice(0, MAX_ROWS);

  if (!rows.length) return [];
  rows[0] = { ...rows[0]!, matchCount: matches.length, totalValue };
  // Long names and vendors can tip 50 rows over the engine's output cap:
  // drop rows from the end (the count and value still cover every match).
  while (rows.length > 1 && JSON.stringify(rows).length > OUTPUT_BUDGET) rows.pop();
  return rows;
}
