import { z } from "zod";

/**
 * Shared vocabulary — the enums and permission shape common to the API
 * (firebase/functions) and the app. Imported by both via the workspace
 * package `@teremu/shared`, so a new unit / category / permission area
 * can never be added to one side only.
 *
 * Scope note: only the *vocabulary* is shared. The entity object schemas
 * (invoice, ingredient, …) deliberately stay per-package because they
 * encode a real asymmetry — the API parses untrusted request bodies
 * strictly, while the app validates responses leniently (and adds `id`).
 * Merging those would erase that safety margin; sharing the enums (which
 * are byte-identical and the thing that actually drifts) does not.
 */

export const UNITS = [
  "kg", "g", "L", "ml", // metric
  "lb", "oz", "gal", "qt", "pt", "floz", // imperial / US
  "each", "dozen", "case", "box", "bunch", "pack", "can", // counts & containers
] as const;
export const unitSchema = z.enum(UNITS);
export type Unit = z.infer<typeof unitSchema>;

// ── Money (see docs/multi-currency.md — "it's timezones") ───────────
// Three currencies, three jobs:
//   document — what the paper says (`invoices/{id}.currency`; absent = base)
//   base     — the restaurant's "UTC" (`restaurants/{rid}.currency`): every
//              aggregated amount (pantry, dishes, margins, Pulse) is in it;
//              foreign documents are converted into it ONCE, at approval
//   display  — a per-viewer render-only lens (Phase 2)
// How a number LOOKS (1,234.56 vs 1.234,56, symbol position) follows the
// UI language; which symbol it carries follows the currency.
export const CURRENCIES = ["USD", "EUR", "GBP", "MXN", "CAD", "VES"] as const;
export const currencySchema = z.enum(CURRENCIES);
export type Currency = z.infer<typeof currencySchema>;
export const DEFAULT_CURRENCY: Currency = "USD";
/** Currencies whose documents write "1,250.50" (comma groups, point decimal);
 * the rest write "1.250,50". A money convention, not a country rule — OCR
 * reads an ambiguous "1,250" by the restaurant's base currency. */
export const DECIMAL_POINT_CURRENCIES: ReadonlySet<Currency> = new Set<Currency>(["USD", "CAD", "GBP", "MXN"]);

// UI languages. The app renders in one of these; each person's choice is
// stored on users/{uid}.locale, and the API writes the emails that person
// triggers (invites, supplier orders) in it.
export const LOCALES = ["es", "en"] as const;
export const localeSchema = z.enum(LOCALES);
export type Locale = z.infer<typeof localeSchema>;
export const DEFAULT_LOCALE: Locale = "es";

// Where the rate that took a foreign document to base came from. A closed
// list both packages validate against; the *behaviour* behind a source
// lives in the API (`fx/` for the generic ones, `countries/<cc>/` for the
// country-specific ones — never anywhere else).
//   printed  — the document itself prints the rate ("Tasa BCV 36,52")
//   manual   — the reviewer typed it
//   vendor   — what this vendor's last document used (learned)
//   ecb      — European Central Bank reference crosses
//   bcv      — Banco Central de Venezuela official rate
//   parallel — a market reference rate (opt-in, country pack)
export const FX_SOURCES = ["printed", "manual", "vendor", "ecb", "bcv", "parallel"] as const;
export const fxSourceSchema = z.enum(FX_SOURCES);
export type FxSource = z.infer<typeof fxSourceSchema>;

/** ISO 3166-1 alpha-2, upper-case ("ES", "VE"). Selects the country pack. */
export const countryCodeSchema = z.string().regex(/^[A-Z]{2}$/);
/** IANA zone id ("Europe/Madrid"). Validated for shape only. */
export const timezoneSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_+\-/]+$/);

// "discarded" is the operator dismissing a scan from Triage (a photo of
// a hand, a duplicate). The document and its image are kept — it just
// leaves the inbox — so a mistaken dismissal is recoverable.
// "deferred" is a batch-imported document the month's scan meter had no
// room for (docs/client-feedback-2026-11-plan.md #14): stored but not
// read and not in Triage; the hourly release reads it once the meter
// allows (next month, or right after an upgrade).
export const invoiceStatusSchema = z.enum([
  "processing", "needs_review", "approved", "failed", "discarded", "deferred",
]);
export type InvoiceStatus = z.infer<typeof invoiceStatusSchema>;

/** Standard ingredient categories — assigned by OCR, editable later. */
export const CATEGORIES = [
  "produce", "meat", "poultry", "seafood", "dairy", "bakery",
  "dry", "beverage", "alcohol", "cleaning", "other",
] as const;
export const categorySchema = z.enum(CATEGORIES);
export type Category = z.infer<typeof categorySchema>;

/**
 * Second taxonomy level: what KIND of thing within a category — meat
 * splits into beef/pork/…, produce into fruit/vegetables/…. Assigned by
 * OCR per line item (best-effort, nullable), editable on the ingredient.
 * Values are globally unique so a subcategory string is unambiguous even
 * without its parent; the pairing rule lives in `isSubcategoryOf`.
 * "other" has no subcategories on purpose — it's already the catch-all.
 */
export const SUBCATEGORIES = {
  produce: ["fruit", "vegetables", "herbs", "mushrooms"],
  meat: ["beef", "pork", "lamb", "cured_meats"],
  poultry: ["chicken", "turkey", "duck"],
  seafood: ["fish", "shellfish", "cephalopods"],
  dairy: ["milk_cream", "cheese", "butter", "eggs", "yogurt"],
  bakery: ["bread", "pastry"],
  dry: ["rice_grains", "pasta", "flour", "legumes", "oil_vinegar", "spices", "sauces", "canned", "sweeteners", "nuts"],
  beverage: ["water", "soft_drinks", "juice", "coffee_tea"],
  alcohol: ["wine", "beer", "spirits"],
  cleaning: ["chemicals", "paper_disposables"],
  other: [],
} as const satisfies Record<Category, readonly string[]>;

export type Subcategory = (typeof SUBCATEGORIES)[Category][number];

const ALL_SUBCATEGORIES = Object.values(SUBCATEGORIES).flat() as [
  Subcategory,
  ...Subcategory[],
];
export const subcategorySchema = z.enum(ALL_SUBCATEGORIES);

/** Whether `sub` belongs under `category` (the only valid pairings). */
export const isSubcategoryOf = (category: Category, sub: string): sub is Subcategory =>
  (SUBCATEGORIES[category] as readonly string[]).includes(sub);

/**
 * The owner's two buckets plus the non-edible rest
 * (docs/client-feedback-2026-11-plan.md #12): a DERIVED grouping over
 * `CATEGORIES`, never stored — an ingredient keeps its category and its
 * group follows it, so recategorising re-buckets past spend.
 *   food      — produce, meat, poultry, seafood, dairy, bakery, dry
 *   beverage  — beverage + alcohol (the Beverage % card, the drilldown)
 *   supplies  — cleaning, and `other`: the OCR catch-all for what is not
 *               a recognisable food (packaging, gas, fees, smallwares), so
 *               it does not dilute the Food slice. A real food filed as
 *               `other` is a miscategorised line, fixed on the ingredient.
 * Food cost % does NOT use this split: it still counts every group
 * (decision 5; the pinned demo numbers depend on it).
 */
export const CATEGORY_GROUPS = ["food", "beverage", "supplies"] as const;
export type CategoryGroup = (typeof CATEGORY_GROUPS)[number];
const GROUP_OF: Record<Category, CategoryGroup> = {
  produce: "food",
  meat: "food",
  poultry: "food",
  seafood: "food",
  dairy: "food",
  bakery: "food",
  dry: "food",
  beverage: "beverage",
  alcohol: "beverage",
  cleaning: "supplies",
  other: "supplies",
};
/** Which bucket a category's spend falls in (unknown → supplies, like `other`). */
export const categoryGroup = (category: Category): CategoryGroup => GROUP_OF[category] ?? "supplies";

/** The category a subcategory belongs to (subcategory values are globally unique). */
export const categoryOf = (sub: Subcategory): Category =>
  CATEGORIES.find((c) => isSubcategoryOf(c, sub)) ?? "other";

/**
 * THE coercion policy for untrusted pairings, in one place: a
 * subcategory only counts when it genuinely belongs under `category`;
 * anything else — null, undefined, or a crossed pair — degrades to
 * null, never an error. Used by OCR sanitizing, approval, and the
 * dashboard's read-time classification.
 */
export const pairSubcategory = (
  category: Category,
  sub: string | null | undefined,
): Subcategory | null => (sub && isSubcategoryOf(category, sub) ? sub : null);

/**
 * Facturas vs albaranes — OCR classifies; reconciliation pairs them. A
 * credit memo (abono / factura rectificativa / credit note) is the
 * vendor giving money back for returned or short goods: approving one
 * SUBTRACTS stock and spend and never rolls a price
 * (docs/us-market-readiness.md A8). Its amounts are stored positive.
 *
 * A payslip (nómina / recibo de salarios / pay stub, or the gestoría's
 * monthly summary sheet — docs/client-feedback-2026-11-plan.md #16) is not
 * a purchase: it carries no lines and no purchase tax, and approving it
 * files ONE expense tagged `STAFF_TAG` for the employer cost. Figures
 * only — never a name, an id or an account number (docs/security.md).
 */
export const docTypeSchema = z.enum(["invoice", "delivery_note", "credit_memo", "payslip"]);
export type DocType = z.infer<typeof docTypeSchema>;

/**
 * The expense tag a payslip is filed under, in the approving person's UI
 * language. Tags are free text (expenses.tag), so Labour % recognises a
 * staff expense by its FOLDED tag against `STAFF_TAG_KEYS` — which also
 * catches the "Personal" / "Staff" / "Nóminas" tags owners already type
 * by hand (seeds, demo profiles).
 */
export const STAFF_TAG: Record<Locale, string> = { es: "Personal", en: "Staff" };
export const STAFF_TAG_KEYS: readonly string[] = [
  "staff", "personal", "payroll", "labor", "labour", "wages", "salaries",
  "nomina", "nominas", "salarios", "sueldos", "sueldos y salarios",
];
// Not "seguridad social" / "seguros sociales": the employer's social
// security is already INSIDE a payslip's employer cost, so a tag for the
// TC1 / RNT payment would count it twice.

// ── Taxes on purchase documents (docs/client-feedback-2026-11-plan.md #7) ──
/**
 * What one row of a document's printed totals block is: VAT / IVA (`vat`),
 * US sales tax (`sales`), a surcharge levied on top (recargo de
 * equivalencia, IGTF: `surcharge`), a withholding the buyer keeps back
 * (retención IRPF: `withholding` — its amount SUBTRACTS from the total),
 * or anything else (`other`). Rates are percent points (10 = 10 %).
 */
export const TAX_KINDS = ["vat", "sales", "surcharge", "withholding", "other"] as const;
export const taxKindSchema = z.enum(TAX_KINDS);
export type TaxKind = z.infer<typeof taxKindSchema>;
/** A VAT / sales-tax row — the rate a line is charged at and what the
 * Pulse tax card counts. A surcharge, a fee or a withholding is not.
 * Absent kind = VAT, the commonest. */
export const isRateTaxKind = (kind: TaxKind | null | undefined): boolean => !kind || kind === "vat" || kind === "sales";

/** The deterministic per-line rate attribution's verdict: every rate
 * group added up to its printed base (`confirmed`, possibly after one
 * line moved — that line is `categorySuspect`), or it could not be
 * reconciled and the per-line rates were dropped (`unresolved`). */
export const TAX_ATTRIBUTIONS = ["confirmed", "unresolved"] as const;
export const taxAttributionSchema = z.enum(TAX_ATTRIBUTIONS);
export type TaxAttribution = z.infer<typeof taxAttributionSchema>;

// ── POS integrations (docs/pos.md) ──────────────────────────────────
// A new provider is one entry here plus its adapter in functions/src/pos/.
export const POS_PROVIDERS = ["square"] as const;
export const posProviderSchema = z.enum(POS_PROVIDERS);
export type PosProvider = z.infer<typeof posProviderSchema>;
/** Why a POS product is ignored without the owner deciding (docs/pos.md
 * §Till keys, §The review page): a till key (no letters, or an open price
 * that never sold — filtered out of every list), an open price nothing
 * on the menu matches ("no son platos"), or its whole category set aside
 * by the owner (restored with it). Absent / null = the owner ignored it. */
export const POS_IGNORE_REASONS = ["auto_not_a_dish", "till_key", "category"] as const;
export type PosIgnoreReason = (typeof POS_IGNORE_REASONS)[number];
/** Who proposed a POS category's menu section (docs/pos.md §Section pairing):
 * its own name, the name rule, the AI, or the owner. */
export const POS_SECTION_SOURCES = ["pos", "rule", "ai", "owner"] as const;
export type PosSectionSource = (typeof POS_SECTION_SOURCES)[number];
/** Who settled a POS decision, as the review page shows it (docs/pos.md
 * §The AI analysis): an exact name / the POS's own category, the AI above
 * its confidence threshold, or the owner. */
export const POS_DECISION_SOURCES = ["exact", "ai", "owner"] as const;
export type PosDecisionSource = (typeof POS_DECISION_SOURCES)[number];
/** How a plan pulls POS sales (PLAN_LIMITS.posSalesSync): every few
 * minutes, or once each morning. */
export const POS_SALES_SYNC = ["live", "daily"] as const;
export type PosSalesSync = (typeof POS_SALES_SYNC)[number];
/** When the AI works on a plan's POS catalog (PLAN_LIMITS.posAiCatalog). */
export const POS_AI_CATALOG = ["every_sync", "first_import"] as const;
export type PosAiCatalog = (typeof POS_AI_CATALOG)[number];
/** Who owns a dish's menu price (docs/pos.md §Price follows the POS):
 * `pos` = the POS price overwrites it on every sync (read-only in the app);
 * `owner` = the owner took it over on a POS-linked dish. Absent = the
 * owner's too, until a POS link with a fixed price claims it. */
export const MENU_PRICE_SOURCES = ["pos", "owner"] as const;
export const menuPriceSourceSchema = z.enum(MENU_PRICE_SOURCES);
export type MenuPriceSource = z.infer<typeof menuPriceSourceSchema>;

// ── Email ingestion (docs/email-ingestion.md) ───────────────────────
// A new mail provider is one entry here plus its adapter in functions/src/email/.
export const MAIL_PROVIDERS = ["gmail"] as const;
export const mailProviderSchema = z.enum(MAIL_PROVIDERS);
export type MailProvider = z.infer<typeof mailProviderSchema>;

/** How an invoice entered Teremu. Absent on a stored invoice = `scan`. */
export const INVOICE_SOURCES = ["scan", "email"] as const;
export const invoiceSourceSchema = z.enum(INVOICE_SOURCES);
export type InvoiceSource = z.infer<typeof invoiceSourceSchema>;

/** How the model read the document: page images (`vision`), a PDF's own
 * text (`text_layer`), or the email body (`body`). Absent = `vision`. */
export const EXTRACTION_PATHS = ["vision", "text_layer", "body"] as const;
export const extractionPathSchema = z.enum(EXTRACTION_PATHS);
export type ExtractionPath = z.infer<typeof extractionPathSchema>;

/** Where a daily revenue entry came from. `pos` entries are owned by the
 * projector (docs/pos.md §Projection): deterministic id, rebuilt from the
 * raw orders, never hand-edited. Absent on a stored entry = `manual`. */
export const REVENUE_SOURCES = ["manual", "pos"] as const;
export const revenueSourceSchema = z.enum(REVENUE_SOURCES);
export type RevenueSource = z.infer<typeof revenueSourceSchema>;

// ── Bank statements (docs/bank-feeds.md) ────────────────────────────
// A statement's file format. Structured files (everything but `pdf` and
// `scan`) are parsed on the device by shared/src/bank/; `xls_html` is a
// bank's ".xls" download that is really an HTML table or SpreadsheetML
// 2003; `scan` is a photographed or scanned statement the scanner's
// classifier routed to the statement reader.
export const BANK_STATEMENT_FORMATS = ["n43", "csv", "xlsx", "xls_html", "ofx", "pdf", "scan"] as const;
export const bankStatementFormatSchema = z.enum(BANK_STATEMENT_FORMATS);
export type BankStatementFormat = z.infer<typeof bankStatementFormatSchema>;

/** What kind of movement a transaction is, when the source says (Norma 43
 * common concept, OFX TRNTYPE, a descriptor such as "BIZUM"). */
export const BANK_SCHEMES = ["direct_debit", "transfer", "card", "atm", "fee", "payroll", "check", "bizum", "other"] as const;
export const bankSchemeSchema = z.enum(BANK_SCHEMES);
export type BankScheme = z.infer<typeof bankSchemeSchema>;

/** Whether a statement's balances check (shared/src/bank/verify.ts):
 * `reconciled` — opening + every row = closing to the cent, and printed
 * running balances chain; `unverified` — the document prints no balances
 * to check against (the preview says so); `mismatch` — they don't add up
 * (the broken rows are flagged; a model-read statement goes to review). */
export const BANK_INTEGRITY = ["reconciled", "unverified", "mismatch"] as const;
export const bankIntegritySchema = z.enum(BANK_INTEGRITY);
export type BankIntegrity = z.infer<typeof bankIntegritySchema>;

/** A transaction's reconciliation state (shared/src/bankMatch.ts):
 * `matched` / `suggested` by the two-pass matcher or a person, `dismissed`
 * by a person with a reason; `unmatched` = paid, no receipt (yet). */
export const BANK_TX_RESOLUTIONS = ["unmatched", "suggested", "matched", "dismissed"] as const;
export const bankTxResolutionSchema = z.enum(BANK_TX_RESOLUTIONS);
export type BankTxResolution = z.infer<typeof bankTxResolutionSchema>;

/** What a transaction links to: an invoice-collection document (a factura,
 * a diverted bill, a payslip) or a typed expense. */
export const BANK_LINK_KINDS = ["invoice", "expense"] as const;
export const bankLinkKindSchema = z.enum(BANK_LINK_KINDS);
export type BankLinkKind = z.infer<typeof bankLinkKindSchema>;

/** Why an outflow is not a business cost needing a document. */
export const BANK_DISMISS_REASONS = ["personal", "own_transfer", "tax", "loan", "other"] as const;
export const bankDismissReasonSchema = z.enum(BANK_DISMISS_REASONS);
export type BankDismissReason = z.infer<typeof bankDismissReasonSchema>;

/** "Paid another way" on an invoice (PUT /invoices/:id/payment): takes it
 * out of "receipt, not paid" without a bank movement. */
export const INVOICE_PAYMENT_METHODS = ["cash", "card_other", "other_account", "not_tracked"] as const;
export const invoicePaymentMethodSchema = z.enum(INVOICE_PAYMENT_METHODS);
export type InvoicePaymentMethod = z.infer<typeof invoicePaymentMethodSchema>;

/** Live bank feeds (docs/bank-feeds.md §Phase 2, not built): the provider
 * behind an account's `connection` pointer, and that connection's state,
 * mirrored onto the pointer so the monthly reminder needs no extra read.
 * `active` / `consent_expiring` still deliver rows; `needs_reauth` /
 * `revoked` do not, so the upload reminder comes back for that account. */
export const BANK_PROVIDERS = ["plaid", "tink"] as const;
export const bankProviderSchema = z.enum(BANK_PROVIDERS);
export type BankProvider = z.infer<typeof bankProviderSchema>;
export const BANK_CONNECTION_STATUSES = ["active", "consent_expiring", "needs_reauth", "revoked"] as const;
export const bankConnectionStatusSchema = z.enum(BANK_CONNECTION_STATUSES);
export type BankConnectionStatus = z.infer<typeof bankConnectionStatusSchema>;

/** "Find your restaurant" first-run step (docs/restaurant-listing.md).
 * `pending` sends a new owner to /setup/restaurant; absent on a stored
 * restaurant = `done`, so every pre-existing location is untouched. */
export const SETUP_LISTING_STATES = ["pending", "done", "skipped"] as const;
export const setupListingSchema = z.enum(SETUP_LISTING_STATES);
export type SetupListing = z.infer<typeof setupListingSchema>;

/** The Settings cards a link may land on (`/settings?card=<name>`): the
 * assistant's openScreen, the email mails, and Stripe Checkout's return
 * (`returnCard`) all name one. Each is `#card-<name>` in SettingsPage. */
export const SETTINGS_CARDS = ["plan", "location", "listing", "language", "units", "region", "currency", "tax", "labor", "integrations", "email", "bank", "team", "export", "notifications"] as const;
export const settingsCardSchema = z.enum(SETTINGS_CARDS);
export type SettingsCard = z.infer<typeof settingsCardSchema>;

/** What the data export can hand over (`GET /exports/:dataset`, docs/assistant-refinement-plan.md §5). */
export const EXPORT_DATASETS = ["invoices", "invoice-lines", "expenses", "revenue", "taxes"] as const;
export const exportDatasetSchema = z.enum(EXPORT_DATASETS);
export type ExportDataset = z.infer<typeof exportDatasetSchema>;

/** What kind of place a restaurant is — from its Google listing, confirmed
 * by the owner. Rendered via i18n `setup.cuisine.<id>`. */
export const CUISINES = [
  "tapas",
  "spanish",
  "seafood",
  "mediterranean",
  "italian",
  "pizza",
  "mexican",
  "asian",
  "japanese",
  "chinese",
  "indian",
  "american",
  "burger",
  "grill",
  "vegetarian",
  "cafe",
  "bakery",
  "bar",
  "fast_food",
] as const;
export const cuisineSchema = z.enum(CUISINES);
export type Cuisine = z.infer<typeof cuisineSchema>;

/** How a dish got onto the menu. Absent on a stored dish = `manual`. */
export const MENU_ITEM_ORIGINS = ["manual", "menu_scan", "listing", "pos"] as const;
export const menuItemOriginSchema = z.enum(MENU_ITEM_ORIGINS);
export type MenuItemOrigin = z.infer<typeof menuItemOriginSchema>;

/** What a menu item is (docs/prep-recipes.md). A `dish` is sold; a `prep`
 * (stock, sauce, dough) is made in batches and used inside other recipes.
 * Absent on a stored item = `dish`. */
export const MENU_ITEM_KINDS = ["dish", "prep"] as const;
export const menuItemKindSchema = z.enum(MENU_ITEM_KINDS);
export type MenuItemKind = z.infer<typeof menuItemKindSchema>;

// ── Granular permissions ────────────────────────────────────────────
// Per-area access levels instead of fixed roles. Owners bypass all
// checks (enforced server-side). Sharing this shape means adding a new
// permission area updates the API and the app in one edit.
export const permLevelSchema = z.enum(["none", "read", "edit"]);
export type PermLevel = z.infer<typeof permLevelSchema>;

export const permsSchema = z.object({
  scan: z.boolean(),
  triage: permLevelSchema,
  menu: permLevelSchema,
  pantry: permLevelSchema,
  finance: permLevelSchema, // Pulse, revenue, expenses
  vendors: z.enum(["none", "read"]), // derived data — read-only by nature
  // POS connections + menu mappings, and email inboxes (read: status;
  // edit: connect/map/disconnect).
  // Defaulted because member docs and invites written before this area
  // existed lack it — a required field would fail them closed.
  integrations: permLevelSchema.default("none"),
});
export type Perms = z.infer<typeof permsSchema>;
