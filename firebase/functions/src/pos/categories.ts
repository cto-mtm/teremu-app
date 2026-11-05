import { tokens } from "@teremu/shared";
import type { PosCategory } from "./types.js";

/**
 * Which POS categories are drinks (docs/pos.md §Categories). The rule is
 * deliberately simple and explainable:
 *
 *   1. A name with a drinks word ("Bebidas", "Vinos", "Drinks") and no
 *      food word is drinks; a name with a food word ("Postres y cafés",
 *      "Copas de helado", "Desayunos") is not, even if it also has a
 *      drinks word — mixed categories hold food.
 *   2. A name with neither ("Tintos", "Ribera") inherits the decision of
 *      its nearest parent that has one, so "Tintos" under "Vinos" is drinks.
 *
 * Accents and case are folded; whole words only — "Bar" is out (a "Raw
 * bar" is seafood). The owner can always flip it on the review page;
 * their choice wins over the rule forever.
 *
 * Words, not a country pack: a Spanish bar names categories in Spanish
 * or English ("Drinks"), so both languages the app speaks apply
 * everywhere.
 */
const BEVERAGE_WORDS = new Set([
  // es
  "bebida", "bebidas", "refresco", "refrescos", "vino", "vinos", "cerveza", "cervezas",
  "coctel", "cocteles", "coctail", "copa", "copas", "licor", "licores", "cafe", "cafes",
  "infusion", "infusiones", "zumo", "zumos", "agua", "aguas", "cava", "cavas", "bodega",
  "combinado", "combinados", "destilado", "destilados", "vermut", "vermu", "vermus", "sangria",
  "ginebra", "ginebras", "ron", "rones", "whisky", "whiskies", "whiskys", "batido", "batidos",
  "alcohol", // "Sin alcohol", "Bebidas sin alcohol"
  // en
  "drink", "drinks", "beverage", "beverages", "wine", "wines", "beer", "beers",
  "cocktail", "cocktails", "spirit", "spirits", "liquor", "liquors", "coffee", "coffees",
  "tea", "teas", "juice", "juices", "soda", "sodas", "smoothie", "smoothies", "gin", "rum", "whiskey",
]);

/** Words that make a name food, whatever drinks words it also has. */
const FOOD_WORDS = new Set([
  "postre", "postres", "helado", "helados", "dulce", "dulces", "desayuno", "desayunos",
  "comida", "comidas", "dessert", "desserts", "food", "foods",
]);

/** true / false when this one name decides, null when it says nothing. */
function verdict(name: string): boolean | null {
  const words = tokens(name);
  if (words.some((w) => FOOD_WORDS.has(w))) return false;
  if (words.some((w) => BEVERAGE_WORDS.has(w))) return true;
  return null;
}

export function isBeverageCategory(category: Pick<PosCategory, "name" | "parents">): boolean {
  // Own name first, then parents from the nearest up to the root.
  for (const name of [category.name, ...[...category.parents].reverse()]) {
    const v = verdict(name);
    if (v !== null) return v;
  }
  return false;
}
