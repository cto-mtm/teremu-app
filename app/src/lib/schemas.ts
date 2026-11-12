import { z } from 'zod'
import {
  bankConnectionStatusSchema,
  bankDismissReasonSchema,
  bankIntegritySchema,
  bankLinkKindSchema,
  bankProviderSchema,
  bankSchemeSchema,
  bankStatementFormatSchema,
  bankTxResolutionSchema,
  categorySchema,
  cuisineSchema,
  currencySchema,
  DEFAULT_CURRENCY,
  docTypeSchema,
  extractionPathSchema,
  fxSourceSchema,
  invoicePaymentMethodSchema,
  invoiceSourceSchema,
  invoiceStatusSchema,
  localeSchema,
  menuItemKindSchema,
  menuItemOriginSchema,
  menuPriceSourceSchema,
  permsSchema,
  POS_AI_CATALOG,
  POS_DECISION_SOURCES,
  POS_IGNORE_REASONS,
  POS_SALES_SYNC,
  POS_SECTION_SOURCES,
  setupListingSchema,
  subcategorySchema,
  taxAttributionSchema,
  taxKindSchema,
  unitSchema,
} from '@teremu/shared'

/**
 * Zod schemas — the single source of truth for every domain type in the
 * app (types.ts derives them all with z.infer) AND the runtime guard at
 * the API boundary (apiFetch validates responses against them).
 *
 * The shared VOCABULARY (units, categories, doc type, permissions) comes
 * from @teremu/shared and is re-exported below so it can never drift
 * from the API. The entity schemas here are app-specific on purpose:
 * they validate API *responses* leniently (and carry `id`), whereas the
 * API parses request bodies strictly (firebase/functions/src/models.ts).
 */
export * from '@teremu/shared'

export const lineItemSchema = z.object({
  name: z.string(),
  qty: z.number(),
  unit: unitSchema,
  unitPrice: z.number(),
  total: z.number(),
  // Present on approved invoices (resolved server-side at approval).
  ingredientId: z.string().nullable().optional(),
  // Set by the server's arithmetic validation when qty × price ≠ total.
  flagged: z.boolean().optional(),
  // Set at approval when the unit did not convert to the ingredient's
  // stock unit: nothing was applied for this line.
  unitMismatch: z.boolean().optional(),
  // OCR-assigned category, copied onto new ingredients at approval.
  category: categorySchema.optional(),
  // Second taxonomy level (meat → beef) — .catch(null) so an off-vocab
  // value from an older/newer API degrades instead of failing the list.
  subcategory: subcategorySchema.nullable().optional().catch(null),
  // Contents of ONE container for case/box/bunch lines (OCR-extracted).
  packQty: z.number().positive().nullable().optional(),
  packUnit: unitSchema.nullable().optional(),
  // The line's tax rate in percent points (docs/client-feedback-2026-11-
  // plan.md #7): printed on the line, or the pack's, kept only when the
  // printed bases confirmed it. Sent back on approve unchanged.
  taxRate: z.number().nullable().optional().catch(undefined),
  // The rate reconciliation had to move this line: its category looks wrong.
  categorySuspect: z.boolean().optional().catch(undefined),
})

/** One row of the printed totals block ("Base 10 %: 120,00 · IVA 12,00").
 * Amounts are canonical like `total` (base when `fx` is present). */
export const taxLineSchema = z.object({
  rate: z.number().nullable().catch(null),
  base: z.number().nullable().catch(null),
  amount: z.number().catch(0),
  kind: taxKindSchema.optional().catch(undefined),
})

/** The frozen rate that took a foreign document to base (document units
 * per ONE base unit — see docs/multi-currency.md). Read-only on the app. */
export const fxDecisionSchema = z.object({
  rate: z.number(),
  source: fxSourceSchema,
  asOf: z.string(),
  pickedBy: z.string().optional(),
})

/** A payslip's figures (#16) — lenient, like every response schema. */
export const payslipFiguresSchema = z.object({
  period: z.string().nullable().catch(null),
  employeeCount: z.number().nullable().catch(null),
  gross: z.number().nullable().catch(null),
  netPaid: z.number().nullable().catch(null),
  employerCost: z.number().nullable().catch(null),
})

export const invoiceSchema = z.object({
  id: z.string(),
  status: invoiceStatusSchema,
  // .catch so pre-docType documents read as regular invoices.
  docType: docTypeSchema.catch('invoice'),
  vendorName: z.string().nullable(),
  // The seller's tax id OCR read. Absent = not read.
  vendorTaxId: z.string().nullable().optional().catch(null),
  // The vendor name as printed, when the tax id matched a vendor contact and
  // vendorName became that contact's name. Absent = vendorName is as read.
  vendorNamePrinted: z.string().nullable().optional().catch(null),
  invoiceDate: z.string().nullable(), // YYYY-MM-DD
  imagePath: z.string(),
  // Multi-page scans: every page path in order (absent = one page at
  // imagePath). pagesPending = the capture is still uploading pages.
  imagePaths: z.array(z.string()).optional(),
  pagesPending: z.boolean().optional(),
  // Triage thumbnail (GET /invoices/:id/thumb): true = stored, false = the
  // page does not decode (don't ask). Absent does not mean "none": the
  // route renders older documents on first miss.
  thumbReady: z.boolean().optional().catch(undefined),
  // Email ingestion (docs/email-ingestion.md): how the document arrived
  // and how it was read. Absent = a scan read from its page images.
  source: invoiceSourceSchema.catch('scan'),
  extraction: extractionPathSchema.catch('vision'),
  email: z
    .object({
      from: z.string(),
      subject: z.string(),
      receivedAt: z.number(),
      textPath: z.string().optional(),
    })
    .optional()
    .catch(undefined),
  // ── Money (docs/multi-currency.md — "it's timezones") ─────────────
  // The server shapes the wire: `total` and the line amounts are BASE
  // whenever `fx` is present (the printed figures then sit under
  // `printed`), otherwise they are in `currency` (absent = base). So every
  // store, page and domain function consumes ONE single-currency shape;
  // only Triage (pre-approval documents) formats with `currency`.
  currency: currencySchema.optional().catch(undefined),
  printedFxRate: z.number().nullable().optional().catch(null),
  fx: fxDecisionSchema.optional().catch(undefined),
  printed: z
    .object({
      total: z.number().nullable(),
      lineItems: z.array(z.object({ unitPrice: z.number(), total: z.number() })),
      subtotal: z.number().nullable().optional().catch(undefined),
      discount: z.number().nullable().optional().catch(undefined),
      taxes: z.array(taxLineSchema).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  lineItems: z.array(lineItemSchema),
  // The PRINTED gross total — the big number on every screen (#7).
  total: z.number().nullable(),
  // ── The printed totals block (#7). Absent = not read (pre-#7
  // documents): net falls back to the line sum.
  subtotal: z.number().nullable().optional().catch(undefined),
  // The subtotal the model read when extraction repaired it (warning
  // "subtotal_repaired"); gone once approved.
  subtotalRead: z.number().nullable().optional().catch(undefined),
  discount: z.number().nullable().optional().catch(undefined),
  taxes: z.array(taxLineSchema).optional().catch(undefined),
  linePricesIncludeTax: z.boolean().optional().catch(undefined),
  taxAttribution: taxAttributionSchema.optional().catch(undefined),
  // Server validation codes ("total_mismatch", "line_math", "vendor_unsure"
  // — rendered as triage.detail.warn.<code>). Optional so
  // invoices created before this stage still validate.
  warnings: z.array(z.string()).optional(),
  // Set when the bill was approved as a non-food expense — the invoice
  // stays for the record but is excluded from all food math.
  expenseTag: z.string().nullable().optional(),
  // docType "payslip" (#16): the figures — and nothing else; no lines.
  payslip: payslipFiguresSchema.optional().catch(undefined),
  // Reconciliation resolution (delivery notes): manual link + handled.
  reconInvoiceId: z.string().nullable().optional(),
  reconHandled: z.boolean().optional(),
  // Batch import (#14): the batch this document came in, and its file name.
  batchId: z.string().optional().catch(undefined),
  fileName: z.string().optional().catch(undefined),
  // Bank reconciliation (docs/bank-feeds.md): the statement a document the
  // classifier routed became, and "paid another way".
  bankStatementId: z.string().optional().catch(undefined),
  notBankStatement: z.boolean().optional().catch(undefined),
  payment: z.object({ method: invoicePaymentMethodSchema }).optional().catch(undefined),
  error: z.string().nullable(),
  createdAt: z.number(), // ms epoch — plain JSON over the API
  approvedAt: z.number().nullable(),
})

export const ingredientSchema = z.object({
  id: z.string(),
  name: z.string(),
  nameKey: z.string(),
  unit: unitSchema,
  // .catch so pre-category documents still validate (they read as "other")
  category: categorySchema.catch('other'),
  // .catch so pre-subcategory documents still validate (null = unknown)
  subcategory: subcategorySchema.nullable().catch(null),
  lastUnitPrice: z.number().nullable(),
  prevUnitPrice: z.number().nullable(),
  lastPriceAt: z.number().nullable(),
  // AI estimate per stock unit, used for costing only while there is no
  // real price (shared/src/cost.ts costPrice). Absent = none.
  estUnitPrice: z.number().nullable().optional().catch(undefined),
  lastVendorName: z.string().nullable(),
  theoreticalQty: z.number(),
  lastCountQty: z.number().nullable(),
  lastCountAt: z.number().nullable(),
  // The owner said it never goes in a recipe: not flagged as unused.
  notInRecipes: z.boolean().optional().catch(undefined),
  // Hidden from the pantry and recipe pickers; kept for history.
  archived: z.boolean().optional().catch(undefined),
  // Other spellings it answers to (foldName keys, never shown as names).
  aliases: z.array(z.string()).optional().catch(undefined),
})

export const recipeLineSchema = z.object({
  // Exactly one: a raw ingredient, or another menu item as a sub-recipe.
  ingredientId: z.string().optional(),
  subItemId: z.string().optional(),
  qty: z.number(),
  // Optional recipe unit (grams while stock is in kg, etc.) — converted
  // via lib/units.ts. Absent = qty is in the ingredient's stock unit.
  // On a sub-recipe line, a unit is an amount of the prep's yield; no
  // unit = qty is batches / portions (docs/prep-recipes.md).
  unit: unitSchema.optional(),
})

export const menuItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  price: z.number(),
  targetMarginPct: z.number(),
  // Kitchen labor per plate (minutes) — costed against the restaurant's
  // labor rate. Absent on pre-existing dishes.
  prepMinutes: z.number().optional(),
  recipe: z.array(recipeLineSchema),
  active: z.boolean(),
  // Imported menus keep their printed section and provenance. Carried
  // through edits — PUT /menu-items/:id replaces the whole dish doc.
  section: z.string().nullable().optional().catch(undefined),
  // A drink (from a POS drinks category, docs/pos.md §Categories).
  beverage: z.boolean().optional().catch(undefined),
  origin: menuItemOriginSchema.optional().catch(undefined),
  // Who owns the price (docs/pos.md §Price follows the POS): "pos" = the
  // POS sync writes it (read-only here), "owner" = taken over on a
  // POS-linked dish. Carried through edits like section and origin.
  priceSource: menuPriceSourceSchema.optional().catch(undefined),
  // The owner's price from before the POS claimed the dish — given back
  // if the POS lets it go (server-owned).
  ownerPrice: z.number().optional().catch(undefined),
  // The last price change the POS made (server-owned).
  posPrice: z
    .object({ provider: z.string(), at: z.number(), previous: z.number().nullable() })
    .optional()
    .catch(undefined),
  // dish (absent) or prep — a prep has a yield instead of a price.
  kind: menuItemKindSchema.optional().catch(undefined),
  yield: z.object({ qty: z.number(), unit: unitSchema }).optional().catch(undefined),
})

export const revenueEntrySchema = z.object({
  id: z.string(),
  date: z.string(), // YYYY-MM-DD
  amount: z.number(),
  itemsSold: z.array(z.object({ menuItemId: z.string(), qty: z.number() })),
  createdAt: z.number(),
  // POS entries only (the projector writes them; absent = a manual entry).
  // Lenient on purpose, like the rest of this file: an unknown future
  // source must not blank the whole list.
  source: z.string().optional(),
  provider: z.string().optional(),
  /** Net sales that reached no dish, so the day still ties out with the POS. */
  unattributed: z.object({ amount: z.number(), count: z.number() }).optional(),
  refunded: z.number().optional(),
  /** POS entries: net sales per mapped dish (menuItemId → base amount), for
   * Pulse's drinks revenue (#12). Absent on manual and older POS entries. */
  itemsNet: z.record(z.string(), z.number()).optional().catch(undefined),
})

export const expenseSchema = z.object({
  id: z.string(),
  date: z.string(), // YYYY-MM-DD
  amount: z.number(),
  tag: z.string(),
  tagKey: z.string(),
  vendorName: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  createdAt: z.number(),
  // The scanned document it was approved from (PUT /invoices/:id/expense):
  // its rows open that document. Absent = a manual entry.
  invoiceId: z.string().optional().catch(undefined),
  // A payslip's expense (#16): the month it covers — Labour % spreads it.
  period: z.string().optional().catch(undefined),
})

export const vendorContactSchema = z.object({
  vendorKey: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  // The vendor's tax id: typed in the contact card, or filed by the first
  // approved invoice that printed one (first wins).
  taxId: z.string().nullable().optional().catch(null),
  // Later invoices that printed a DIFFERENT id: a note on the vendor page,
  // never applied. Cleared when the owner saves a tax id.
  taxIdConflicts: z
    .array(z.object({ taxId: z.string(), invoiceId: z.string() }))
    .optional()
    .catch(undefined),
})
export const vendorContactListSchema = z.array(vendorContactSchema)

/** POST /billing/checkout | /billing/portal — Stripe-hosted URL to redirect to. */
export const billingUrlSchema = z.object({
  url: z.string().url(),
})

/** GET /integrations — one row per POS provider (docs/pos.md). `provider`
 * stays a plain string so a provider newer than this app can't fail the list. */
export const posIntegrationSchema = z.object({
  provider: z.string(),
  available: z.boolean().catch(false),
  status: z
    .enum(['not_connected', 'disconnected', 'pending_location', 'active', 'needs_reauth'])
    .catch('not_connected'),
  locationExternalId: z.string().nullable().catch(null),
  locationName: z.string().nullable().catch(null),
  connectedAt: z.number().nullable().catch(null),
  catalogSyncedAt: z.number().nullable().catch(null),
  // When the last complete sales pass finished (null: never).
  lastSyncAt: z.number().nullable().catch(null),
  // The initial sales import is still running.
  backfilling: z.boolean().catch(false),
  // "Sync now" is held by the plan's daily allowance for this long (Free: 1 a business day); relative, so clock skew can't matter.
  syncAvailableInMs: z.number().nullable().catch(null),
  // How the plan pulls sales: live (every 5 min) or daily (each morning).
  salesSync: z.enum(POS_SALES_SYNC).catch('live'),
  // When the scheduler pulls sales next (relative); null = not scheduled / due now.
  nextSyncInMs: z.number().nullable().catch(null),
  // The AI on the catalog: every sync (paid), still to come at the first import (Free), or used.
  aiCatalog: z.enum([...POS_AI_CATALOG, 'used']).catch('every_sync'),
  // Catalog items waiting in the review queue.
  pendingLinks: z.number().catch(0),
})
export const posIntegrationListSchema = z.array(posIntegrationSchema)

/** POST …/catalog/sync and …/links/match — what the run left behind. */
export const posMatchSummarySchema = z.object({
  items: z.number(),
  linked: z.number(),
  pending: z.number(),
  // Ignored: till keys, "no son platos", the owner's.
  ignored: z.number().catch(0),
  // Distinct dishes the live products sell as, and the ones this run created.
  dishes: z.number().catch(0),
  created: z.number().catch(0),
})

/** POST /integrations/oauth — outcome of finishing a connect flow.
 * `catalog` is there when the connect also bound the only location. */
export const posOAuthResultSchema = z.object({
  result: z.string(),
  rid: z.string().optional(),
  catalog: posMatchSummarySchema.nullable().catch(null).optional(),
})

/** PUT /integrations/:provider — the bound integration, plus what the
 * first catalog pull left in the queue (null if that pull failed). */
export const posSelectLocationSchema = posIntegrationSchema.extend({
  catalog: posMatchSummarySchema.nullable().catch(null),
})

/** GET /integrations/:provider/links — POS catalog item <-> dish mappings.
 * `price` is already in the restaurant's base currency (major units). */
export const posLinkSchema = z.object({
  id: z.string(),
  externalId: z.string(),
  groupExternalId: z.string(),
  name: z.string(),
  price: z.number().nullable(),
  // The POS category (`posCategorySchema.id`, or the AI's group for a
  // catalog without categories); null = uncategorized.
  categoryId: z.string().nullable().catch(null),
  status: z.enum(['unmapped', 'auto', 'confirmed', 'ignored']).catch('unmapped'),
  menuItemId: z.string().nullable(),
  matchedBy: z.enum(['exact', 'fuzzy', 'llm', 'manual', 'import']).nullable().catch(null),
  candidates: z
    .array(z.object({ menuItemId: z.string(), score: z.number(), by: z.string() }))
    .catch([]),
  removed: z.boolean().catch(false),
  // Ignored without the owner deciding (a till key, "no son platos"); null otherwise.
  ignoredReason: z.enum(POS_IGNORE_REASONS).nullable().catch(null),
  // The AI's confidence in its answer about this product (0–1).
  confidence: z.number().nullable().catch(null),
  // Who settled the link: exact name, the AI alone, the owner; null = the import.
  source: z.enum(POS_DECISION_SOURCES).nullable().catch(null),
})
/** A POS category: its drinks tag (by the name rule, the AI or the owner)
 * and the menu section it pairs with (docs/pos.md §Section pairing). */
export const posCategorySchema = z.object({
  id: z.string(),
  name: z.string(),
  beverage: z.boolean().catch(false),
  beverageBy: z.enum(['rule', 'ai', 'owner']).catch('rule'),
  // Ignored as a whole: new products in it are ignored on arrival.
  ignored: z.boolean().catch(false),
  // The menu section its dishes go in; null = not proposed yet.
  section: z.string().nullable().catch(null),
  sectionBy: z.enum(POS_SECTION_SOURCES).nullable().catch(null),
  // Settled: by the owner, or applied without asking (by name, or the AI above its threshold).
  confirmed: z.boolean().catch(false),
  confidence: z.number().nullable().catch(null),
  source: z.enum(POS_DECISION_SOURCES).nullable().catch(null),
  // Not a POS category: a group the AI made for a catalog without any.
  synthetic: z.boolean().catch(false),
})
export const posLinksResponseSchema = z.object({
  links: z.array(posLinkSchema),
  // Active dishes to map onto (the page may not be able to read /menu-items).
  dishes: z.array(z.object({ id: z.string(), name: z.string(), price: z.number(), hasRecipe: z.boolean().catch(true) })),
  categories: z.array(posCategorySchema).catch([]),
  // The menu's sections, to pair a category with.
  sections: z.array(z.string()).catch([]),
})
/** POST /integrations/:provider/categories/confirm — pairings confirmed, dishes whose section changed. */
export const posConfirmSectionsSchema = z.object({ confirmed: z.number().catch(0), dishes: z.number().catch(0) })
/** POST (ignore) / DELETE (restore) /integrations/:provider/categories/:id/ignore. */
export const posIgnoreCategorySchema = z.object({ ignored: z.number().catch(0), restored: z.number().catch(0) })

/** POST /integrations/:provider/orders/sync — "sync sales now". */
export const posOrderSyncSchema = z.object({
  stored: z.number().catch(0),
  caughtUp: z.boolean().catch(true),
  projected: z.number().catch(0),
})

/** GET /integrations/:provider/locations — the merchant's POS locations. */
export const posLocationListSchema = z.array(
  z.object({
    externalId: z.string(),
    name: z.string(),
    timezone: z.string().nullable(),
    currency: z.string(),
  }),
)

/** POST /integrations/:provider/connect — the provider consent URL. */
export const posConnectSchema = z.object({ url: z.string().url() })

/** GET /email — connected inboxes and what the plan allows
 * (docs/email-ingestion.md). Connect answers with posConnectSchema. */
export const emailStatusSchema = z.object({
  providers: z.array(z.object({ provider: z.string(), available: z.boolean(), testing: z.boolean().catch(false) })),
  inboxes: z.array(
    z.object({
      id: z.string(),
      provider: z.string(),
      accountEmail: z.string(),
      status: z.string(),
      connectedAt: z.number(),
      lastSyncAt: z.number().nullable(),
      working: z.boolean().catch(false),
      checked: z.number().catch(0),
      found: z.number().catch(0),
      waiting: z.number().catch(0),
      // Held by the meter past 31 days and let go.
      expired: z.number().catch(0),
      paused: z.boolean().catch(false),
      nextCheckAt: z.number().catch(0),
    }),
  ),
  limits: z.object({ inboxes: z.number(), syncHours: z.number() }),
})

/** An amount a mail quoted — a hint in its own currency, never converted. */
const amountHintSchema = z.object({ value: z.number(), currency: currencySchema }).nullable().catch(null)

/** GET /email/waiting — what the scan meter holds, for the paywall's
 * teaser: newest messages by sender, the senders by frequency, and the
 * hints added up when they are all in the base currency. */
export const emailWaitingSchema = z.object({
  waiting: z.number().catch(0),
  senders: z.array(z.string()).catch([]),
  items: z
    .array(
      z.object({
        id: z.string(),
        from: z.string().catch(''),
        subject: z.string().catch(''),
        receivedAt: z.number().catch(0),
        attachment: z.string().nullable().catch(null),
        kind: z.string().nullable().catch(null),
        vendorHint: z.string().nullable().catch(null),
        amountHint: amountHintSchema,
      }),
    )
    .catch([]),
  amountTotal: amountHintSchema,
})

/** GET /invoices/:id/text — the text an emailed invoice was read from. */
export const invoiceTextSchema = z.object({ text: z.string() })

/** GET /taxes?from&to — purchase tax in a period (#7), summed server-side
 * by @teremu/shared sumTaxesPaid, in base currency. `cappedFrom` = the
 * plan's history window cut the period there; `missing` = approved
 * documents of the period with no tax breakdown (not in `amount`). */
export const taxesPaidSchema = z.object({
  from: z.string(),
  to: z.string(),
  cappedFrom: z.string().nullable().catch(null),
  amount: z.number(),
  byRate: z.array(z.object({ rate: z.number().nullable(), base: z.number(), amount: z.number() })),
  documents: z.number(),
  missing: z.object({ documents: z.number(), total: z.number() }).catch({ documents: 0, total: 0 }),
})

/** POST /email/inboxes/:id/sync — what one check did. 429 carries retryAt. */
export const emailSyncResultSchema = z.object({
  listed: z.number(),
  accepted: z.number(),
  backfillDone: z.boolean(),
  // Invoices this round created — the card tells the invoices store.
  ingested: z.number().catch(0),
  // Candidates still waiting for the classifier.
  waiting: z.number().catch(0),
  // The meter holds this inbox's invoices after the round.
  paused: z.boolean().catch(false),
  // Held messages let go this round (waited past 31 days).
  expired: z.number().catch(0),
  // The mail provider said "not now" (a rate limit) and the round stopped
  // early — progress is kept; wait and check again.
  interrupted: z.boolean().catch(false),
})

/** POST /email/oauth — outcome of finishing a connect flow. */
export const emailOAuthResultSchema = z.object({
  result: z.string(),
  rid: z.string().optional(),
  accountEmail: z.string().optional(),
})

/** POST /menu/scan — dishes extracted from a menu photo. */
export const menuScanResponseSchema = z.object({
  dishes: z.array(
    z.object({
      name: z.string(),
      price: z.number().nullable(),
      section: z.string().nullable(),
    }),
  ),
})

/** POST /menu/draft-recipes — AI-estimated recipes from the pantry
 * catalog. ingredientId null = the AI proposed a new ingredient. */
export const recipeDraftsResponseSchema = z.object({
  drafts: z.array(
    z.object({
      dish: z.string(),
      lines: z.array(
        z.object({
          ingredientId: z.string().nullable(),
          name: z.string(),
          qty: z.number(),
          unit: unitSchema,
          category: categorySchema,
          // AI estimate per estPriceUnit, base currency (null = none).
          estPrice: z.number().nullable().optional().catch(null),
          estPriceUnit: unitSchema.nullable().optional().catch(null),
        }),
      ),
    }),
  ),
})

export const healthSchema = z.object({
  ok: z.boolean(),
  ts: z.string(),
})

// ── Membership & granular permissions ───────────────────────────────
// permLevelSchema / permsSchema come from @teremu/shared (re-exported).

/** One restaurant the caller belongs to — feeds the location switcher. */
export const locationSchema = z.object({
  rid: z.string(),
  name: z.string(),
  role: z.enum(['owner', 'member']),
  plan: z.enum(['free', 'pro', 'max']),
  // Billing is per location — each is its own subscription, monthly or
  // yearly (the "Grupo" tier is just paid plans × N locations, not a
  // distinct SKU). Null on the free plan.
  interval: z.enum(['month', 'year']).nullable(),
})

/** Data-only view of the restaurant's country pack (docs/multi-currency.md):
 * the app renders Settings/Triage from this and has no per-country code. */
export const countryProfileSchema = z.object({
  code: z.string(),
  defaultCurrency: currencySchema,
  sources: z.array(z.object({ id: fxSourceSchema, legalLabelKey: z.string().optional() })),
  defaultSource: fxSourceSchema,
  optInSources: z.array(fxSourceSchema),
  pulseCards: z.array(z.object({ id: z.string(), titleKey: z.string() })),
  // Menu-price tax default and preferred units (docs/us-market-readiness.md
  // A5/A6). Lenient: an older API reads as "no adjustment, metric".
  pricesIncludeTax: z.boolean().optional().catch(false),
  salesTaxRate: z.number().nullable().optional().catch(null),
  unitSystem: z.enum(['metric', 'imperial']).optional().catch('metric'),
  dateOrder: z.enum(['DMY', 'MDY']).optional().catch('DMY'),
  dialCode: z.string().nullable().optional().catch(null),
  weekStartsOn: z.union([z.literal(0), z.literal(1)]).optional().catch(1),
  // What the market calls a tax id ("CIF/NIF", "EIN", "RIF"), a regex over
  // the normalized id for the "looks wrong" hint (taxIdLooksValid in
  // @teremu/shared) and a well-formed example. null = generic label, no check.
  taxIdLabel: z.string().nullable().optional().catch(null),
  taxIdPattern: z.string().nullable().optional().catch(null),
  taxIdExample: z.string().nullable().optional().catch(null),
  // The market's purchase tax (#7): names the Pulse tax card and the
  // triage card's "tax incl." hint. null = the generic "tax".
  purchaseTaxKind: z.enum(['vat', 'sales']).nullable().optional().catch(null),
})

/** GET /me — resolves (and on first sign-in bootstraps) membership for
 * the active location (X-Restaurant-Id, validated server-side). */
export const meSchema = z.object({
  restaurantId: z.string(),
  role: z.enum(['owner', 'member']),
  perms: permsSchema,
  email: z.string(),
  // The person's UI language (users/{uid}.locale); null until first synced.
  locale: localeSchema.nullable().optional().catch(null),
  plan: z.enum(['free', 'pro', 'max']),
  usage: z.object({ scans: z.number(), scanLimit: z.number() }),
  // Emailed invoices the scan meter holds this month (every paywall surface).
  emailWaiting: z.number().catch(0),
  // Stripe's subscription status; 'past_due' = paid, but the card is failing.
  billing: z.object({ status: z.string().nullable().catch(null) }).catch({ status: null }),
  // Kitchen labor per hour (restaurant setting, in its currency) — feeds
  // prep-time plate costing. Optional so older API responses still validate.
  laborRatePerHour: z.number().nullable().optional(),
  // BASE currency of every aggregated amount; a pre-currency API reads as default.
  currency: currencySchema.catch(DEFAULT_CURRENCY),
  // True once any invoice is approved — Settings locks the base currency.
  currencyLocked: z.boolean().optional().catch(false),
  // The owner picked/confirmed it (vs inferred from the country). Absent
  // (an older API) = true, so nothing new is asked of anyone.
  currencyChosen: z.boolean().optional().catch(true),
  // Country pack selector + rate preferences (docs/multi-currency.md).
  country: z.string().nullable().optional().catch(null),
  timezone: z.string().nullable().optional().catch(null),
  fxDefaultSource: fxSourceSchema.nullable().optional().catch(null),
  fxOptIns: z.array(fxSourceSchema).optional().catch([]),
  countryProfile: countryProfileSchema.optional().catch(undefined),
  // Owner overrides of the pack's tax setting; null = the pack's value.
  pricesIncludeTax: z.boolean().nullable().optional().catch(null),
  salesTaxRate: z.number().nullable().optional().catch(null),
  // The EFFECTIVE setting, resolved server-side (override, else pack): what
  // every margin uses. Absent on an older API → no adjustment.
  tax: z.object({ pricesIncludeTax: z.boolean(), rate: z.number() }).optional().catch(undefined),
  // "Find your restaurant" first-run step (docs/restaurant-listing.md);
  // an API from before it reads as done, so nobody gets redirected.
  setupListing: setupListingSchema.catch('done'),
  listingAvailable: z.boolean().catch(false),
  // What the app may advertise. emailImport: the onboarding prompts to
  // connect an inbox (off while the Gmail OAuth app is unverified).
  features: z.object({ emailImport: z.boolean().catch(false) }).catch({ emailImport: false }),
  // The monthly "upload last month's statement" reminder (docs/bank-feeds.md):
  // finance editors only, null when nothing is due. `first`: no account yet
  // but last month had activity (the discovery prompt); `missing`: these
  // accounts lack last month (an older API sent no kind). An older API reads as null.
  bankStatementDue: z
    .object({
      period: z.string(),
      kind: z.enum(['missing', 'first']).catch('missing'),
      accounts: z.array(z.object({ id: z.string(), label: z.string() })),
    })
    .nullable()
    .optional()
    .catch(null),
  // What the POS review page asks (docs/pos.md §The notice): members who can
  // answer it, after their own "Más tarde"; null otherwise (an older API too).
  posPending: z
    .object({ provider: z.string(), questions: z.number(), sections: z.number() })
    .nullable()
    .optional()
    .catch(null),
  locations: z.array(locationSchema),
})

/** POST /restaurants response — the newly created location. */
export const createdRestaurantSchema = locationSchema

// ── Restaurant listing import (docs/restaurant-listing.md) ──────────

export const listingSearchSchema = z.object({
  results: z.array(z.object({ placeId: z.string(), name: z.string(), address: z.string().catch('') })),
})

const listingStepSchema = z.object({
  state: z.enum(['pending', 'done', 'not_found', 'failed']).catch('not_found'),
  count: z.number().optional(),
})

export const listingCandidateSchema = z.object({
  key: z.string(),
  name: z.string(),
  price: z.number().nullable().catch(null),
  section: z.string().nullable().catch(null),
  source: z.enum(['website', 'website_image']).catch('website'),
  altPrice: z.number().optional().catch(undefined),
  match: z
    .object({ menuItemId: z.string(), kind: z.enum(['exact', 'fuzzy']), name: z.string(), price: z.number() })
    .optional()
    .catch(undefined),
})

export const listingImportSchema = z.object({
  id: z.string(),
  // The currency the place's own prices are in (its country's); null = unknown.
  currency: currencySchema.nullable().optional().catch(null),
  status: z.enum(['open', 'committed']).catch('open'),
  placeId: z.string().nullable(),
  manualName: z.string().nullable().catch(null),
  place: z
    .object({
      placeId: z.string(),
      name: z.string(),
      address: z.string().catch(''),
      city: z.string().nullable().catch(null),
      country: z.string().nullable().catch(null),
      phone: z.string().nullable().catch(null),
      website: z.string().nullable().catch(null),
      weekHours: z.array(z.string()).catch([]),
      openNow: z.boolean().nullable().catch(null),
      rating: z.number().nullable().catch(null),
      reviewCount: z.number().nullable().catch(null),
      priceLevel: z.number().int().min(1).max(4).nullable().catch(null),
      cuisines: z.array(cuisineSchema).catch([]),
      photoCount: z.number().catch(0),
      googleMapsUri: z.string().nullable().catch(null),
    })
    .nullable(),
  steps: z.object({
    profile: listingStepSchema,
    photos: listingStepSchema,
    website: listingStepSchema,
    menu: listingStepSchema,
    reviews: listingStepSchema,
  }),
  website: z.string().nullable().catch(null),
  websiteTried: z.array(z.string()).catch([]),
  menuNote: z.enum(['pdf']).nullable().catch(null),
  candidates: z.array(listingCandidateSchema).catch([]),
})

const attributionSchema = z.object({ name: z.string().catch(''), uri: z.string().nullable().catch(null), photoUri: z.string().nullable().catch(null) })

export const listingMediaSchema = z.object({
  photos: z.array(z.object({ url: z.string(), attributions: z.array(attributionSchema).catch([]) })).catch([]),
  reviews: z
    .array(
      z.object({
        author: attributionSchema,
        rating: z.number().catch(0),
        text: z.string().catch(''),
        relativeTime: z.string().nullable().catch(null),
        googleMapsUri: z.string().nullable().catch(null),
      }),
    )
    .catch([]),
  rating: z.number().nullable().catch(null),
  reviewCount: z.number().nullable().catch(null),
  openNow: z.boolean().nullable().catch(null),
  googleMapsUri: z.string().nullable().catch(null),
})

/** GET/PUT /listing — the Settings card "Tu restaurante". */
export const listingStatusSchema = z.object({
  setupListing: z.string().catch('done'),
  listing: z
    .object({
      placeId: z.string().nullable(),
      contestedPlaceId: z.string().nullable().catch(null),
      website: z.string().nullable().catch(null),
      cuisines: z.array(cuisineSchema).catch([]),
      priceLevel: z.number().nullable().catch(null),
      // Owner-confirmed contact details (editable on the card; the assistant reads them).
      address: z.string().nullable().catch(null),
      phone: z.string().nullable().catch(null),
      hours: z.string().nullable().catch(null),
      confirmedAt: z.number().catch(0),
      mapsUrl: z.string().nullable().catch(null),
    })
    .nullable(),
  claim: z.enum(['verified', 'unverified', 'contested', 'none']).catch('none'),
  reviewOpen: z.boolean().catch(false),
  notes: z.array(z.object({ id: z.string(), text: z.string(), origin: z.enum(['suggested', 'owner']).catch('owner') })).catch([]),
})

export const listingCommitResponseSchema = z.object({
  link: z.enum(['linked', 'unchanged', 'contested', 'none']),
  contestedPlaceId: z.string().nullable().catch(null),
  created: z.array(z.string()),
  updated: z.number(),
})

export const membersResponseSchema = z.object({
  members: z.array(
    z.object({
      uid: z.string(),
      email: z.string(),
      role: z.enum(['owner', 'member']),
      perms: permsSchema,
    }),
  ),
  invites: z.array(
    z.object({ emailKey: z.string(), email: z.string(), perms: permsSchema }),
  ),
})

// ── Batch import (#14, firebase/functions/src/imports.ts) ───────────
/** POST /imports — the up-front pre-check. */
export const importPrecheckSchema = z.object({
  id: z.string(),
  files: z.number(),
  duplicates: z.array(z.object({ index: z.number(), name: z.string(), invoiceId: z.string().nullable() })),
  needed: z.number(),
  remaining: z.number(),
  limit: z.number(),
  fits: z.number(),
  later: z.number(),
  // Months the deferred queue takes to read; files that don't fit at all.
  months: z.number().catch(0),
  over: z.number().catch(0),
  plan: z.enum(['free', 'pro', 'max']).catch('free'),
  upgradeTo: z.enum(['pro', 'max']).nullable().catch(null),
})

/** GET / PUT /imports/:id — the batch, its documents and the summary. */
export const importViewSchema = z.object({
  id: z.string(),
  createdAt: z.number(),
  status: z.enum(['open', 'finished']).catch('finished'),
  files: z.number(),
  rows: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      pages: z.number(),
      status: invoiceStatusSchema,
      error: z.string().nullable(),
      warnings: z.array(z.string()),
      vendorName: z.string().nullable(),
      total: z.number().nullable(),
      createdAt: z.number(),
    }),
  ),
  duplicateFiles: z.array(z.object({ name: z.string(), invoiceId: z.string().nullable() })),
  failedFiles: z.array(z.object({ name: z.string(), reason: z.string() })),
  // The batch's counters; the row-derived counts are null on an ?ids= poll.
  summary: z.object({
    files: z.number(),
    imported: z.number().catch(0),
    deferred: z.number(),
    duplicates: z.number(),
    failed: z.number(),
    reading: z.number().nullable(),
    ready: z.number().nullable(),
    review: z.number().nullable(),
    approved: z.number().nullable(),
  }),
})

/** GET /imports — the location's recent batches. */
export const importListSchema = z.array(
  z.object({ id: z.string(), createdAt: z.number(), status: z.enum(['open', 'finished']).catch('finished'), files: z.number() }),
)

// List shapes for collection endpoints.
export const invoiceListSchema = z.array(invoiceSchema)
export const ingredientListSchema = z.array(ingredientSchema)
export const menuItemListSchema = z.array(menuItemSchema)
export const revenueListSchema = z.array(revenueEntrySchema)
export const expenseListSchema = z.array(expenseSchema)

// ── Bank statements (docs/bank-feeds.md) ────────────────────────────
// Mirrors of firebase/functions/src/models.ts bankAccountDocSchema /
// bankStatementDocSchema and the reconciliation view, validated leniently.
// Amounts are integer minor units in the ACCOUNT's currency (the
// statement currency).

export const bankAccountSchema = z.object({
  id: z.string(),
  label: z.string(),
  bankName: z.string().nullable().catch(null),
  last4: z.string().nullable().catch(null),
  kind: z.enum(['checking', 'card', 'other']).catch('checking'),
  currency: currencySchema.catch(DEFAULT_CURRENCY),
  mappings: z.record(z.string(), z.any()).catch({}),
  coveredFrom: z.string().nullable().catch(null),
  coveredThrough: z.string().nullable().catch(null),
  status: z.enum(['active', 'archived']).catch('active'),
  // Phase 2 (not built): a live feed linked to this account (docs/bank-feeds.md
  // §Phase 2). Absent = statement upload only.
  connection: z
    .object({ provider: bankProviderSchema, id: z.string(), status: bankConnectionStatusSchema })
    .nullable()
    .optional()
    .catch(undefined),
})
export const bankAccountListSchema = z.array(bankAccountSchema)

export const bankRowSchema = z.object({
  bookedOn: z.string(),
  valueOn: z.string().optional(),
  amountMinor: z.number(),
  description: z.string().catch(''),
  counterparty: z.string().optional(),
  balanceAfterMinor: z.number().optional(),
  scheme: bankSchemeSchema.optional().catch(undefined),
})

const bankWarningSchema = z.object({ code: z.string(), row: z.number().optional(), gapMinor: z.number().optional(), count: z.number().optional() })

export const bankStatementSchema = z.object({
  id: z.string(),
  accountId: z.string().nullable().catch(null),
  format: bankStatementFormatSchema,
  fileName: z.string().catch(''),
  currency: currencySchema.nullable().catch(null),
  periodFrom: z.string().nullable().catch(null),
  periodTo: z.string().nullable().catch(null),
  openingMinor: z.number().nullable().catch(null),
  closingMinor: z.number().nullable().catch(null),
  integrity: bankIntegritySchema.catch('unverified'),
  warnings: z.array(bankWarningSchema).catch([]),
  counts: z.object({ rows: z.number(), added: z.number(), merged: z.number(), inflows: z.number(), outflows: z.number() }),
  // reading: queued, read in the background; preview: read, awaiting the
  // owner; review: its balances break; failed: the read could not finish.
  status: z.enum(['reading', 'preview', 'review', 'confirmed', 'failed']).catch('preview'),
  // Why a read failed (`failed` only), as an API error code.
  error: z.string().nullable().optional().catch(null),
  pages: z.number().nullable().catch(null),
  pendingRows: z.number().catch(0),
  // A photo or scan the classifier routed here (no file name of its own).
  invoiceId: z.string().optional().catch(undefined),
  // A read statement awaiting confirmation (GET /bank/statements/:id, and the upload's answer).
  pending: z
    .object({ rows: z.array(bankRowSchema), last4: z.string().nullable().catch(null), bankName: z.string().nullable().catch(null) })
    .optional(),
  createdAt: z.number(),
})
export const bankStatementListSchema = z.array(bankStatementSchema)
export const bankNoticeResponseSchema = meSchema.pick({ bankStatementDue: true })
export const posNoticeResponseSchema = meSchema.pick({ posPending: true })

/** POST /bank/mappings — how a CSV / Excel table reads (shared ColumnMapping). */
export const bankMappingSchema = z.object({
  headerRow: z.number(),
  mapping: z.object({
    date: z.number(),
    description: z.array(z.number()),
    amount: z.number().optional(),
    debit: z.number().optional(),
    credit: z.number().optional(),
    valueDate: z.number().optional(),
    balance: z.number().optional(),
    dateOrder: z.enum(['DMY', 'MDY']).optional(),
    decimal: z.enum([',', '.']).optional(),
    invertSign: z.boolean().optional(),
  }),
})

/** A document a movement links to, or may (firebase/functions/src/bank/reconcile.ts DocInfo). */
export const bankDocSchema = z.object({
  kind: bankLinkKindSchema,
  id: z.string(),
  label: z.enum(['invoice', 'payslip', 'expense']).catch('invoice'),
  date: z.string().nullable().catch(null),
  vendorName: z.string().nullable().catch(null),
  amountMinor: z.number().nullable().catch(null),
  currency: currencySchema.nullable().catch(null),
})

export const bankTxSchema = z.object({
  key: z.string(),
  accountId: z.string(),
  bookedOn: z.string(),
  amountMinor: z.number(),
  currency: currencySchema.catch(DEFAULT_CURRENCY),
  description: z.string().catch(''),
  counterparty: z.string().nullable().catch(null),
  status: bankTxResolutionSchema,
  by: z.enum(['auto', 'manual']).nullable().catch(null),
  dismissReason: bankDismissReasonSchema.nullable().catch(null),
  links: z.array(bankDocSchema).catch([]),
  candidates: z.array(bankDocSchema).catch([]),
})

/** GET /bank/reconciliation — null when the restaurant has no bank account yet. */
export const bankReconciliationSchema = z
  .object({
    month: z.string(),
    // The restaurant's base currency: the counts' amounts are in it.
    base: currencySchema.catch(DEFAULT_CURRENCY),
    months: z.array(z.string()).catch([]),
    accounts: z.array(z.object({ id: z.string(), label: z.string(), currency: currencySchema.catch(DEFAULT_CURRENCY), coveredThrough: z.string().nullable().catch(null) })).catch([]),
    counts: z.object({
      outflows: z.number(),
      matched: z.number(),
      suggested: z.number(),
      paidNoReceipt: z.number(),
      paidNoReceiptMinor: z.number(),
      receiptNotPaid: z.number(),
      receiptNotPaidMinor: z.number(),
      dismissed: z.number(),
    }),
    paidNoReceipt: z.array(bankTxSchema),
    receiptNotPaid: z.array(bankDocSchema),
    matched: z.array(bankTxSchema),
    dismissed: z.array(bankTxSchema).catch([]),
    linkable: z.array(bankDocSchema).catch([]),
  })
  .nullable()
