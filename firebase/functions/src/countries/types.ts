import type { Category, Currency, FxSource, Subcategory } from "../models.js";
import type { RateProvider } from "../fx/types.js";

/**
 * Country pack — everything about a market that is NOT universal
 * (docs/multi-currency.md — Principle 5). The core asks the pack for
 * these and branches on nothing else; `countries/<cc>/` is the only
 * place a country literal may appear (test/boundaries.test.ts enforces
 * it). Deleting a pack folder must leave the core suite green.
 */
export interface CountryPack {
  /** ISO 3166-1 alpha-2, or "" for the default (world) pack. */
  code: string;
  /** Prefills `restaurants/{rid}.currency` when the restaurant is created. */
  defaultCurrency: Currency;
  /** Ordered rate sources Triage offers between `printed` and `manual`.
   * Empty = the default pack (ECB crosses + manual, Phase 2). */
  rateProviders: RateProvider[];
  /** Preselected candidate when the document prints no rate. */
  defaultSource: FxSource;
  /** Sources the owner must enable in Settings before they appear. */
  optInSources?: FxSource[];
  /** Extra paragraph appended to the OCR extraction prompt. */
  ocrHints?: string;
  /** Tax/fee line names OCR must fold into `total` (IGTF, …). */
  nonProductLineNames?: string[];
  /** Names printed on receipts that are never the seller (a tax
   * authority's fiscal mark) — the OCR vendor is dropped if it is one. */
  notVendorNames?: string[];
  /** Currency spellings → ISO code ("Bs.D" → "VES"), applied in sanitize(). */
  currencyAliases?: Record<string, Currency>;
  /** Pulse cards the pack contributes (Phase 3). */
  pulseCards?: PulseCardSpec[];
  /** When the pack's providers publish — drives the daily job (Phase 2). */
  publishSchedule?: { cron: string; tz: string };
  /** Menu prices as printed include tax (docs/us-market-readiness.md A6):
   * true where the till charges what the menu says (Spain, Venezuela…),
   * false where tax is added at the till (US). Margins net an inclusive
   * price by `salesTaxRate`; the restaurant may override both. */
  pricesIncludeTax: boolean;
  /** Fraction (0.10 = 10 %) used to net inclusive prices; omit when unknown. */
  salesTaxRate?: number;
  /** Units the app offers first (dropdowns only — nothing is converted). */
  unitSystem: "metric" | "imperial";
  /** How a numeric date is written on paper and in exports: 03/04 is 3 April
   * (DMY) or March 4 (MDY). Drives the CSV import and the OCR date hint (B2). */
  dateOrder: "DMY" | "MDY";
  /** International dialling code ("34", "1") — a vendor phone typed without
   * one gets the restaurant's for WhatsApp links (B5). Omit when unknown. */
  dialCode?: string;
  /** First day of the week on charts: 0 = Sunday (US), 1 = Monday (B7). */
  weekStartsOn: 0 | 1;
  /** What the market calls a business tax id ("CIF/NIF", "EIN", "RIF") — an
   * acronym, the same in every UI language. Omit = the app's generic label. */
  taxIdLabel?: string;
  /** Light format check for a tax id: a regex source matched against the
   * normalized id (`normalizeTaxId` in @teremu/shared — upper case, letters
   * and digits only). Drives a "looks wrong" hint only, never a refusal. */
  taxIdPattern?: string;
  /** A well-formed example: the Settings placeholder, and the shape the
   * offline OCR mock varies so local dev shows plausible vendor ids. */
  taxIdExample?: string;
  /** How the restaurant's tax id is written to its Stripe customer when the
   * owner changes it in Settings (billing.ts) — the same id Checkout's
   * tax_id_collection gathers, never a second one. `format` turns the
   * normalized id (normalizeTaxId) into the shape Stripe documents for that
   * type. Omit = not written back. Server-only: never on countryProfile. */
  stripeTaxId?: { type: string; format: (normalized: string) => string };
  /** How purchase documents are taxed (docs/client-feedback-2026-11-plan.md
   * #7): the rate each category is charged at, used ONLY by the
   * deterministic per-line attribution (taxes.ts), which reconciles it
   * against the bases the document prints and drops it when they disagree.
   * The model never infers a rate. Omit = no attribution (the printed
   * totals block is still read and shown). */
  purchaseTax?: PurchaseTaxRule;
}

/** A category's purchase tax: a rate in percent points (10 = 10 %), or
 * `"taxed"` — charged at the one rate the document itself prints (US sales
 * tax varies by locality, so the pack cannot know it). 0 = exempt. */
export type PurchaseRate = number | "taxed";

export interface PurchaseTaxRule {
  /** What the market's purchase tax is: VAT / IVA, or US sales tax — the
   * Pulse card and the triage hint are named by it. */
  kind: "vat" | "sales";
  /** First document date (YYYY-MM-DD) this map is right for — rates change
   * by law. An older document gets no per-line attribution (its printed
   * block is still read and shown). Absent = always. */
  validFrom?: string;
  /** Rate for a line whose category and subcategory have no entry. */
  default: PurchaseRate;
  categories?: Partial<Record<Category, PurchaseRate>>;
  /** Wins over the category (Spain: bread, milk, eggs, fruit and
   * vegetables at 4 % inside 10 % categories). */
  subcategories?: Partial<Record<Subcategory, PurchaseRate>>;
}

export interface PulseCardSpec {
  /** Stable id the client renders by ("tasa_bcv_hoy"). */
  id: string;
  /** i18n key of the card title. Packs contribute KEYS, never strings. */
  titleKey: string;
}

/**
 * What the client gets on GET /me — a serialized, DATA-ONLY view of the
 * pack, so the app renders Settings/Triage/Pulse from data and carries
 * no per-country code at all.
 */
export interface CountryProfile {
  code: string;
  defaultCurrency: Currency;
  /** Source ids Triage offers (between `printed` and `manual`), in order. */
  sources: { id: FxSource; legalLabelKey?: string }[];
  defaultSource: FxSource;
  optInSources: FxSource[];
  pulseCards: PulseCardSpec[];
  pricesIncludeTax: boolean;
  salesTaxRate: number | null;
  unitSystem: "metric" | "imperial";
  dateOrder: "DMY" | "MDY";
  dialCode: string | null;
  weekStartsOn: 0 | 1;
  taxIdLabel: string | null;
  taxIdPattern: string | null;
  taxIdExample: string | null;
  /** The market's purchase tax (purchaseTax.kind): "vat" names the Pulse
   * card "IVA soportado" / "VAT paid", "sales" "Sales tax paid"; null =
   * the generic "Tax paid". */
  purchaseTaxKind: "vat" | "sales" | null;
}
