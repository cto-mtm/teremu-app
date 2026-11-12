import type { Unit } from "./vocab.js";
import { convertQty } from "./utils.js";

/**
 * Plate costing — ONE implementation for the app (menu page, pulse,
 * drilldowns) and the API (the assistant's dish-cost tool), so a margin
 * quoted in chat is the margin shown on the ficha de plato. Structural
 * types: the app's `MenuItem`/`Ingredient` and the API's doc shapes (plus
 * an id) both satisfy them.
 */
export interface CostIngredient {
  unit: Unit;
  lastUnitPrice: number | null;
  /** AI estimate of the typical price per stock unit, in base currency,
   * set when the recipe drafts created the ingredient. Used ONLY while
   * there is no real price (the first receipt replaces it for costing),
   * and every cost it touches says so (`estimated`). */
  estUnitPrice?: number | null;
}

/** The price costing uses: the real one, else the estimate (flagged). */
export function costPrice(ing: CostIngredient): { price: number; estimated: boolean } | null {
  if (ing.lastUnitPrice != null) return { price: ing.lastUnitPrice, estimated: false };
  if (ing.estUnitPrice != null && ing.estUnitPrice > 0) return { price: ing.estUnitPrice, estimated: true };
  return null;
}

export interface CostRecipeLine {
  ingredientId?: string;
  subItemId?: string;
  qty: number;
  unit?: Unit;
}

export interface CostMenuItem {
  id: string;
  price: number;
  prepMinutes?: number;
  recipe: CostRecipeLine[];
  /** Preps only: what one batch makes (docs/prep-recipes.md). */
  yield?: { qty: number; unit: Unit };
}

/** Sold on the menu (has a price and a margin), as opposed to a prep. */
export const isDish = (item: { kind?: "dish" | "prep" }): boolean => item.kind !== "prep";

/**
 * How many batches / portions of `sub` one line uses. A line with a unit
 * on a sub with a yield is an amount of that yield (50 ml of a 2 L
 * demi-glace = 0.025); a unit-less line is batches, as sub-recipe lines
 * always were. null = the units don't convert (g of something sold in L):
 * the line can't be costed or depleted.
 */
export function subMultiplier(line: CostRecipeLine, sub: CostMenuItem): number | null {
  if (!line.unit || !sub.yield) return line.qty;
  const inYieldUnit = convertQty(line.qty, line.unit, sub.yield.unit);
  return inYieldUnit == null || sub.yield.qty <= 0 ? null : inYieldUnit / sub.yield.qty;
}

export interface PlateCost {
  cost: number;
  foodCost: number;
  laborCost: number;
  /** Some line could not be costed (unknown ingredient, no price, bad sub-recipe). */
  missing: boolean;
  /** Some line was costed from an AI estimate, not a receipt price. */
  estimated: boolean;
  /** No ingredient line could be priced at all: the cost is unknown, not
   * zero — callers show "needs prices", never a 100 % margin. */
  unknown: boolean;
}

/** Recipe qty expressed in the ingredient's stock unit (price basis), or
 * null when the units do not convert (150 g of an ingredient stocked by
 * the case): the caller marks the cost incomplete instead of pricing
 * 150 cases (docs/us-market-readiness.md A9). */
export const qtyInStockUnit = (line: CostRecipeLine, ing: CostIngredient): number | null => {
  if (!line.unit) return line.qty; // legacy: qty already in stock units
  return convertQty(line.qty, line.unit, ing.unit);
};

/** Labor cost of one plate's prep time at the restaurant's rate. */
export const prepLaborCost = (item: CostMenuItem, laborRatePerHour: number): number =>
  ((item.prepMinutes ?? 0) / 60) * laborRatePerHour;

/**
 * Current plate cost of a dish from live (rolling) ingredient prices,
 * plus prep-time labor when the restaurant has a labor rate set
 * (cost = foodCost + laborCost). Sub-recipe lines ("side of rice"
 * inside "salmon with rice") expand recursively — their prep time
 * counts too — cycle-guarded per branch, depth-capped.
 */
export function plateCost<I extends CostIngredient, M extends CostMenuItem>(
  item: M,
  ingredients: Map<string, I>,
  menuItems: Map<string, M> = new Map(),
  laborRatePerHour = 0,
  path: Set<string> = new Set([item.id]),
): PlateCost {
  let foodCost = 0;
  let laborCost = prepLaborCost(item, laborRatePerHour);
  let missing = false;
  let estimated = false;
  let priced = 0; // lines (or subs) that contributed a price
  for (const line of item.recipe) {
    if (line.subItemId) {
      const sub = menuItems.get(line.subItemId);
      const mult = sub ? subMultiplier(line, sub) : null;
      if (!sub || mult == null || path.has(sub.id) || path.size > 4) {
        missing = true;
        continue;
      }
      const rec = plateCost(sub, ingredients, menuItems, laborRatePerHour, new Set([...path, sub.id]));
      foodCost += rec.foodCost * mult;
      laborCost += rec.laborCost * mult;
      missing = missing || rec.missing;
      estimated = estimated || rec.estimated;
      if (!rec.unknown) priced += 1;
      continue;
    }
    const ing = line.ingredientId ? ingredients.get(line.ingredientId) : undefined;
    const qty = ing ? qtyInStockUnit(line, ing) : null;
    const p = ing ? costPrice(ing) : null;
    if (!p || qty == null) {
      missing = true;
      continue;
    }
    foodCost += p.price * qty;
    estimated = estimated || p.estimated;
    priced += 1;
  }
  return { cost: foodCost + laborCost, foodCost, laborCost, missing, estimated, unknown: priced === 0 };
}

/**
 * How the restaurant's menu prices relate to tax (docs/us-market-
 * readiness.md A6). Spain prints IVA-inclusive prices (10 % hostelería),
 * the US prints pre-tax prices and adds sales tax at the till. Margin is
 * revenue the restaurant keeps against plate cost, so an inclusive price
 * is netted first — otherwise a Spanish margin is overstated by the tax.
 * The country pack supplies the default; the restaurant may override.
 */
export interface TaxSetting {
  pricesIncludeTax: boolean;
  /** Fraction, e.g. 0.10. Ignored when prices are not inclusive. */
  rate: number;
}

/** No adjustment: pre-tax prices, or a market whose rate we do not know. */
export const NO_TAX: TaxSetting = { pricesIncludeTax: false, rate: 0 };

/** The price net of tax when the menu price includes it; else as printed. */
export function netPrice(price: number, tax: TaxSetting = NO_TAX): number {
  if (!tax.pricesIncludeTax || !(tax.rate > 0)) return price;
  return price / (1 + tax.rate);
}

/** Margin % over the NET price, or null when the dish has no price. The
 * one formula (app, assistant, demo seed): price in, tax setting in. */
export function marginPct(price: number, cost: number, tax: TaxSetting = NO_TAX): number | null {
  const net = netPrice(price, tax);
  return net > 0 ? ((net - cost) / net) * 100 : null;
}

/**
 * Expand what was made or sold (sub-recipes and preps included,
 * cycle-guarded, depth-capped) into raw ingredient usage entries in the
 * recipe's own units — ONE walk for the app's pantry math, the production
 * planner and the API's depletion on revenue. Callers convert each entry
 * to the ingredient's stock unit.
 */
export function expandUsage<M extends CostMenuItem>(
  selections: { menuItemId: string; qty: number }[],
  menuItems: Map<string, M>,
): Map<string, { qty: number; unit?: Unit }[]> {
  const raw = new Map<string, { qty: number; unit?: Unit }[]>();
  const walk = (menuItemId: string, multiplier: number, path: Set<string>, depth: number): void => {
    if (depth > 4) return;
    const item = menuItems.get(menuItemId);
    if (!item) return;
    for (const line of item.recipe) {
      if (line.subItemId) {
        const sub = menuItems.get(line.subItemId);
        const mult = sub ? subMultiplier(line, sub) : null;
        if (mult != null && !path.has(line.subItemId)) {
          walk(line.subItemId, multiplier * mult, new Set([...path, line.subItemId]), depth + 1);
        }
        continue;
      }
      if (!line.ingredientId) continue;
      raw.set(line.ingredientId, [
        ...(raw.get(line.ingredientId) ?? []),
        { qty: line.qty * multiplier, unit: line.unit },
      ]);
    }
  };
  for (const s of selections) {
    if (s.qty > 0) walk(s.menuItemId, s.qty, new Set([s.menuItemId]), 0);
  }
  return raw;
}
