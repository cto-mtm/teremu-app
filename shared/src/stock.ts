/**
 * What a stock line is worth: theoretical qty × last unit price. Negative
 * theoretical stock (used more than bought) is worth nothing, not a debt;
 * an unpriced ingredient is worth 0. The ONE rule behind the pantry value
 * card and the assistant's listIngredientsByCategory, so both quote the
 * same number. Unrounded: callers round the total, never each term.
 */
export const stockValue = (qty: number, price: number | null | undefined): number =>
  Math.max(0, qty) * (price ?? 0);
