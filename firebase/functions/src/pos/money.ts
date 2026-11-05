/**
 * Minor units → the app's float amounts (docs/pos.md, Principle 4). The
 * POS layer keeps integer minor units; this is the boundary where they
 * become the base-currency floats every other module uses. The exponent
 * comes from Intl, not a table, so any ISO currency is right by default.
 */
const digitsCache = new Map<string, number>();

function minorDigits(currency: string): number {
  let digits = digitsCache.get(currency);
  if (digits === undefined) {
    try {
      digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
    } catch {
      digits = 2; // unknown/empty code — the common case
    }
    digitsCache.set(currency, digits);
  }
  return digits;
}

export const toMajor = (minor: number, currency: string): number => minor / 10 ** minorDigits(currency);

/** How a POS taxes a catalog price, as fractions (0.10 = 10 %). */
export type PriceTaxes = { inclusive: number; additive: number };

/**
 * A POS catalog price → the restaurant's menu convention (docs/pos.md
 * §Money & tax). The dish price is what the menu prints: tax-inclusive
 * where `pricesIncludeTax` (Spain: IVA inside), pre-tax where tax is
 * added at the till (US). The POS states how ITS price is taxed
 * (`priceTaxes`); when the two conventions differ the price is moved
 * across, here, so drift lines, "apply POS price" and the matcher's
 * price tiebreaker compare like with like.
 *
 *   restaurant inclusive → what the customer pays: the price already holds
 *     the inclusive taxes; additive ones are charged on its net,
 *     price × (1 + additive / (1 + inclusive))
 *   restaurant pre-tax   → the net: price ÷ (1 + inclusive)
 *   no tax info          → price as is
 */
export function menuPriceMinor(
  priceMinor: number | null,
  priceTaxes: PriceTaxes | null | undefined,
  pricesIncludeTax: boolean,
): number | null {
  if (priceMinor === null || !priceTaxes) return priceMinor;
  const { inclusive, additive } = priceTaxes;
  if (pricesIncludeTax) return Math.round(priceMinor * (1 + additive / (1 + inclusive)));
  return Math.round(priceMinor / (1 + inclusive));
}
