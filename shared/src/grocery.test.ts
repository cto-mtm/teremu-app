import { describe, expect, it } from "vitest";
import { groceryList, type GroceryIngredient } from "./grocery.js";

const NOW = Date.UTC(2026, 10, 10, 12);
const ing = (over: Partial<GroceryIngredient> & { id: string }): GroceryIngredient => ({
  unit: "kg",
  lastUnitPrice: 5,
  theoreticalQty: 0,
  ...over,
});
const dish = { id: "d1", price: 20, recipe: [{ ingredientId: "a", qty: 1, unit: "kg" as const }] };
const sale = (date: string, qty: number) => ({ date, itemsSold: [{ menuItemId: "d1", qty }] });
const list = (ingredients: GroceryIngredient[], revenue = [sale("2026-11-09", 14)]) => groceryList(ingredients, [dish], revenue, 7, 14, NOW);

describe("groceryList", () => {
  it("rates usage over the window and suggests enough to cover a week", () => {
    const [row] = list([ing({ id: "a", theoreticalQty: 2 })]);
    // 14 kg sold in 14 days = 1 kg a day: 2 days left, 7 to cover, 2 in stock.
    expect(row).toMatchObject({ usagePerDay: 1, daysLeft: 2, suggestedQty: 5 });
  });

  it("leaves out what already covers the week, and sales older than the window", () => {
    expect(list([ing({ id: "a", theoreticalQty: 50 })])).toEqual([]);
    expect(list([ing({ id: "a", theoreticalQty: 1 })], [sale("2026-10-01", 100)])).toEqual([]);
  });

  it("surfaces a priced ingredient that is flat out with no sales signal, to decide by hand", () => {
    const [row] = list([ing({ id: "b", theoreticalQty: 0 })], []);
    expect(row).toMatchObject({ daysLeft: 0, suggestedQty: 0 });
    expect(list([ing({ id: "b", theoreticalQty: 0, lastUnitPrice: null })], [])).toEqual([]);
  });

  it("sorts the soonest to run out first", () => {
    const rows = list([ing({ id: "a", theoreticalQty: 6 }), ing({ id: "b", theoreticalQty: 0 })]);
    expect(rows.map((r) => r.daysLeft)).toEqual([0, 6]);
  });
});
