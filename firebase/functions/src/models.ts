import { z } from "zod";
import {
  bankConnectionStatusSchema,
  bankDismissReasonSchema,
  bankIntegritySchema,
  bankLinkKindSchema,
  bankProviderSchema,
  bankSchemeSchema,
  bankStatementFormatSchema,
  bankTxResolutionSchema,
  invoicePaymentMethodSchema,
  SAMPLE_CELL,
  SAMPLE_COLS,
  SAMPLE_ROWS,
  categorySchema,
  countryCodeSchema,
  cuisineSchema,
  currencySchema,
  docTypeSchema,
  extractionPathSchema,
  PAYSLIP_PERIOD,
  fxSourceSchema,
  invoiceSourceSchema,
  invoiceStatusSchema,
  isSubcategoryOf,
  localeSchema,
  menuItemKindSchema,
  menuItemOriginSchema,
  menuPriceSourceSchema,
  permsSchema,
  posProviderSchema,
  settingsCardSchema,
  setupListingSchema,
  subcategorySchema,
  TAX_ID_MAX,
  taxAttributionSchema,
  taxKindSchema,
  timezoneSchema,
  unitSchema,
  type Perms,
} from "@teremu/shared";

/**
 * Zod schemas — the single source of truth for the API's domain types:
 * request bodies are parsed with them (400 + z.flattenError on failure,
 * see api.ts) and document/entity types are derived with z.infer.
 *
 * The shared VOCABULARY (units, categories, doc type, permissions) lives
 * in @teremu/shared and is re-exported below, so it stays identical in
 * the app and the API. The entity/request schemas defined here are
 * API-specific on purpose: they parse untrusted input strictly, whereas
 * the app's mirror (app/src/lib/schemas.ts) validates responses
 * leniently and adds `id`.
 */
export * from "@teremu/shared";

export const lineItemSchema = z.object({
  name: z.string().min(1),
  qty: z.number().positive(),
  unit: unitSchema,
  unitPrice: z.number().min(0),
  total: z.number().min(0),
  // Resolved at approval time (see pipeline.approveInvoice) so receipts
  // can be grouped by ingredient without re-matching names.
  ingredientId: z.string().nullable().optional(),
  // Set by the arithmetic validation stage when qty × unitPrice diverges
  // from the line total — Triage highlights these rows.
  flagged: z.boolean().optional(),
  // Set at approval when the line's unit does not convert to its
  // ingredient's stock unit: nothing was applied for it (A9).
  unitMismatch: z.boolean().optional(),
  // Assigned by OCR; copied onto newly created ingredients at approval.
  category: categorySchema.optional(),
  // Second taxonomy level (meat → beef, produce → fruit…). Best-effort
  // from OCR; approval drops a value that doesn't pair with `category`.
  subcategory: subcategorySchema.nullable().optional(),
  // For case/box/bunch lines: contents of ONE container, extracted by
  // OCR ("24 × 400 g" → packQty 9.6, packUnit kg). Lets container
  // purchases convert into stock math at approval.
  packQty: z.number().positive().nullable().optional(),
  packUnit: unitSchema.nullable().optional(),
  // Base-currency figures, written ONCE at approval by fx/convert.ts when
  // the document's currency differs from the restaurant's base. Absent =
  // the printed figures already are base (docs/multi-currency.md).
  baseUnitPrice: z.number().min(0).optional(),
  baseTotal: z.number().min(0).optional(),
  // The tax rate (percent points, 10 = 10 %) this line is charged at: the
  // one the document prints on the line, else the country pack's rate for
  // its category — kept only when the reconciliation against the printed
  // per-rate bases confirmed it (ocr taxes.ts attributeTaxRates). Absent =
  // unknown; never a guess the document contradicts.
  taxRate: z.number().min(0).max(100).nullable().optional(),
  // The reconciliation had to move this line to another rate to make the
  // printed bases add up: its category is probably wrong (a drink filed
  // as dry goods). Validation flag like `flagged`; cleared on approval.
  categorySuspect: z.boolean().optional(),
});
export type LineItem = z.infer<typeof lineItemSchema>;

/**
 * One row of a document's printed totals block ("Base 10 %: 120,00 · IVA
 * 12,00"). `rate` in percent points; `base` the taxable base it applies
 * to (null when the document prints only the tax); `amount` the tax, ≥ 0
 * — a `withholding` subtracts from the total. `baseBase` / `baseAmount`
 * are the base-currency twins, written once by fx/convert.ts at approval
 * (docs/multi-currency.md) — absent = the printed figures already are base.
 */
export const taxLineSchema = z.object({
  rate: z.number().min(0).max(100).nullable(),
  base: z.number().min(0).nullable(),
  amount: z.number().min(0),
  kind: taxKindSchema.optional(),
  baseBase: z.number().min(0).optional(),
  baseAmount: z.number().min(0).optional(),
});
export type TaxLine = z.infer<typeof taxLineSchema>;

/** The frozen rate that took a foreign document to base. Convention in
 * fx/types.ts: document-currency units per ONE base unit. */
export const fxDecisionSchema = z.object({
  rate: z.number().positive(),
  source: fxSourceSchema,
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  pickedBy: z.string(),
});
export type FxDecision = z.infer<typeof fxDecisionSchema>;

export const recipeLineSchema = z.object({
  // Exactly one of these: a raw ingredient, or another menu item used as
  // a sub-recipe ("side of rice" inside "salmon with rice", a prep like
  // a demi-glace). Sub-recipes expand recursively for costing and pantry
  // depletion (cycle-guarded) — see subMultiplier in @teremu/shared.
  ingredientId: z.string().optional(),
  subItemId: z.string().optional(),
  qty: z.number().positive(),
  // Optional recipe unit (e.g. grams while stock is in kg). Converted to
  // the ingredient's unit for pantry depletion — see units.ts. Absent =
  // legacy behavior: qty is already in the ingredient's unit. On a
  // sub-recipe line, a unit means "this much of the prep's yield"; no
  // unit means qty is batches / portions (docs/prep-recipes.md).
  unit: unitSchema.optional(),
});
export type RecipeLine = z.infer<typeof recipeLineSchema>;

// ── Firestore document shapes (plain JSON, ms-epoch numbers) ────────
// (docTypeSchema comes from @teremu/shared, re-exported above.)

/**
 * A payslip's figures (docs/client-feedback-2026-11-plan.md #16) — the
 * ONLY thing a payslip document keeps: no names, ids, NIF / SSN or bank
 * accounts, ever (docs/security.md). Strict: an unknown key is a 400, so a
 * client can never smuggle per-employee data into the record.
 */
const payslipMoney = () => z.number().min(0).max(100_000_000);
export const payslipFiguresSchema = z
  .object({
    period: z.string().regex(PAYSLIP_PERIOD).nullable(),
    employeeCount: z.number().int().min(0).max(100_000).nullable(),
    gross: payslipMoney().nullable(),
    netPaid: payslipMoney().nullable(),
    employerCost: payslipMoney().nullable(),
  })
  .strict();
export type PayslipFiguresDoc = z.infer<typeof payslipFiguresSchema>;

export const invoiceDocSchema = z.object({
  status: invoiceStatusSchema,
  // .catch so pre-docType documents read as regular invoices.
  docType: docTypeSchema.catch("invoice"),
  vendorName: z.string().nullable(),
  // The seller's tax id (CIF / NIF / EIN / RIF) as OCR read it (ocr.ts
  // resolveVendor drops one read next to the restaurant). When it matches a
  // vendor contact's tax id, the pipeline names the document after that
  // vendor (pipeline.ts vendorByTaxId). Approval files it on the vendor's
  // contact, first wins (pipeline.ts vendorTaxIdPatch). Absent = not read.
  vendorTaxId: z.string().max(TAX_ID_MAX).nullable().optional(),
  // The vendor name as printed, kept when the tax id match above renamed
  // the document to the contact's name ("FRUTAS PACO S.L." → "Frutas Paco").
  // Absent = vendorName is what OCR read.
  vendorNamePrinted: z.string().nullable().optional(),
  invoiceDate: z.string().nullable(), // YYYY-MM-DD
  imagePath: z.string(),
  // Multi-page documents: EVERY page path in order (imagePath stays the
  // first page for pre-multi-page docs and single shots). Absent =
  // single page at imagePath.
  imagePaths: z.array(z.string()).optional(),
  // Present only on multi-page captures: true while the client is still
  // uploading pages. The Storage trigger skips any doc CARRYING this
  // field (true or false) — for those, PUT /invoices/:id/complete runs
  // the pipeline once every page is in.
  pagesPending: z.boolean().optional(),
  // The Triage thumbnail (receipts/{rid}/{id}/thumb.jpg, thumbs.ts):
  // true = stored; false = page 1 does not decode (GET /thumb is a fast
  // 404, never retried); absent = not yet (pending, or a pre-thumbnail doc
  // — GET /invoices/:id/thumb renders it on first miss) or never (a
  // text-only email invoice).
  thumbReady: z.boolean().optional(),
  // SHA-256 per uploaded page, in order — the upload idempotency key.
  // POST /invoices rejects bytes any invoice in this restaurant already
  // holds (double-tap / client retry), and /pages rejects re-adding a
  // page this capture already has. Absent on pre-hash documents.
  // Also holds the ORIGINAL file's SHA-256 (dedupe.ts): the picked file
  // the client hashed before rendering it (X-File-Hash), or an email
  // attachment's bytes — so one document arriving by email and again in
  // a batch import is caught before any OCR spend.
  imageHashes: z.array(z.string()).optional(),
  // ── Batch import (docs/client-feedback-2026-11-plan.md #14) ────────
  // The import batch (restaurants/{rid}/imports/{batchId}) this document
  // came in, and the file's name in it. Absent = not imported.
  batchId: z.string().optional(),
  fileName: z.string().optional(),
  // A deferred batch document the owner dismissed before it was read:
  // restoring it puts it back in the queue, not in Triage.
  wasDeferred: z.boolean().optional(),
  // ── Email ingestion (docs/email-ingestion.md) ─────────────────────
  // Absent source = a scan; absent extraction = read from page images.
  source: invoiceSourceSchema.optional(),
  extraction: extractionPathSchema.optional(),
  // Provenance of an emailed document. Nobody "uploaded" it: this says
  // which message (and inbox) it came from. textPath = the stored text
  // the model read (text_layer and body paths) — Triage shows it for a
  // body invoice, and a reprocess reads it again.
  email: z
    .object({
      messageId: z.string(),
      rfc822MessageId: z.string().nullable(),
      from: z.string(),
      subject: z.string(),
      receivedAt: z.number(),
      connectionId: z.string(),
      textPath: z.string().optional(),
    })
    .optional(),
  // The month (YYYY-MM) whose scan quota this document spent, and whether
  // it was given back. Discarding an EMAILED one refunds it; any document
  // the classifier routes to bank statements is refunded (docs/bank-feeds.md).
  // Absent on documents scanned before it was stamped on every read.
  scanPeriod: z.string().optional(),
  scanRefunded: z.boolean().optional(),
  // The classifier read a bank statement (error "bank_statement"): the
  // statement it became, on /bank. Absent otherwise.
  bankStatementId: z.string().optional(),
  // The owner said it is not a bank statement ("read it as an invoice"):
  // never routed to the statement reader again.
  notBankStatement: z.boolean().optional(),
  // "Paid another way" (PUT /invoices/:id/payment): out of the bank
  // reconciliation's "receipt, not paid". Absent = paid through the bank, or unknown.
  payment: z.object({ method: invoicePaymentMethodSchema, at: z.number(), by: z.string() }).optional(),
  // ── Money (docs/multi-currency.md — "it's timezones") ─────────────
  // `total` and the line amounts are the PRINTED figures, in `currency`,
  // never rewritten. Absent currency = the restaurant's base.
  currency: currencySchema.optional(),
  // The exchange rate the document itself prints ("Tasa BCV 36,52"),
  // read by OCR; Triage offers it as the first rate candidate.
  printedFxRate: z.number().positive().nullable().optional(),
  // Present iff currency !== base: the reviewer's rate decision, frozen
  // at approval, and the base total derived from it in the same write.
  fx: fxDecisionSchema.optional(),
  baseTotal: z.number().min(0).optional(),
  lineItems: z.array(lineItemSchema),
  // The PRINTED gross total — the canonical money figure, the big number
  // on every screen (docs/client-feedback-2026-11-plan.md #7). A document
  // that carries a totals block keeps it through approval; one without
  // (pre-#7 documents, a reply that read no block) is re-summed from its
  // lines at approval, as before.
  total: z.number().nullable(),
  // ── The printed totals block (#7). All optional: absent = not read ─
  // (pre-#7 documents fall back to the line sum; no backfill).
  // Net, AFTER any discount, before tax: subtotal + Σ taxes = total.
  subtotal: z.number().min(0).nullable().optional(),
  // The subtotal the model read when the extraction repaired it
  // (@teremu/shared repairedSubtotal: lines + taxes = total, the printed
  // subtotal did not fit) — shown with the "subtotal_repaired" notice;
  // cleared at approval. null = the model read none.
  subtotalRead: z.number().nullable().optional(),
  // A printed discount as a POSITIVE amount (never a negative line).
  discount: z.number().min(0).nullable().optional(),
  taxes: z.array(taxLineSchema).optional(),
  // The line prices already include tax (tickets, supermarket receipts):
  // the lines add up to `total`, not to `subtotal`.
  linePricesIncludeTax: z.boolean().optional(),
  // The per-line rate attribution's verdict (taxes.ts). Absent = nothing
  // to attribute (no rates printed, or no pack rule).
  taxAttribution: taxAttributionSchema.optional(),
  // Base-currency twins of subtotal / discount (fx/convert.ts, approval).
  baseSubtotal: z.number().min(0).optional(),
  baseDiscount: z.number().min(0).optional(),
  // Validation-stage warning codes: "total_mismatch", "line_math",
  // "currency_assumed" (OCR could not read a currency; base assumed),
  // "thousands_repaired" (a figure read 1000× too big, e.g. 3 kg as 3000,
  // was divided back; the repaired lines are flagged), "vendor_unsure"
  // (the vendor OCR read looked like the restaurant itself, by tax id or
  // by name, so it was dropped or swapped — the reviewer confirms it),
  // "tax_mismatch" (subtotal + taxes ≠ the printed total, or gross-printed
  // lines with no confirmed rate), "discount_unclear" (a printed discount
  // the lines and subtotal don't agree on), "category_suspect" (a line had
  // to move rate to reconcile the printed bases — taxes.ts),
  // "subtotal_repaired" (informational: the printed subtotal was read as
  // `subtotalRead`; lines + taxes = total, so the line sum is used).
  // Cleared on approval (the human reviewed the numbers).
  warnings: z.array(z.string()),
  // Set when the bill was approved AS AN EXPENSE (non-food): the invoice
  // stays for the record but is excluded from pantry/food-cost math.
  expenseTag: z.string().nullable().optional(),
  // docType "payslip" only: the figures OCR read (the reviewer's, once
  // approved). The document then has no lines and no tax block; its
  // `total` is the expense amount (payslipAmount).
  payslip: payslipFiguresSchema.optional(),
  // Reconciliation resolution (delivery notes only): a manual link to a
  // specific invoice overrides the auto-matcher; handled hides the row.
  reconInvoiceId: z.string().nullable().optional(),
  reconHandled: z.boolean().optional(),
  // Written when a person links a note by hand: how far the note sat
  // from the invoice they chose, and what the matcher had paired it with
  // (null = nothing). Ground truth for tuning the matcher's bands —
  // read in aggregate, never shown.
  reconGap: z
    .object({
      invoiceId: z.string(),
      autoMatchId: z.string().nullable(),
      noteValue: z.number(),
      invoiceValue: z.number(),
      gapPct: z.number().nullable(),
      overlap: z.number(),
      unpricedLines: z.number(),
      at: z.number(),
    })
    .optional(),
  error: z.string().nullable(),
  createdAt: z.number(),
  approvedAt: z.number().nullable(),
});
export type InvoiceDoc = z.infer<typeof invoiceDocSchema>;

export const ingredientDocSchema = z.object({
  name: z.string(),
  nameKey: z.string(),
  unit: unitSchema,
  // .catch so pre-category documents still parse (they become "other").
  category: categorySchema.catch("other"),
  // .catch so pre-subcategory documents still parse (null = unknown).
  subcategory: subcategorySchema.nullable().catch(null),
  lastUnitPrice: z.number().nullable(),
  prevUnitPrice: z.number().nullable(),
  lastPriceAt: z.number().nullable(),
  // AI estimate of the typical price per stock unit (base currency), set
  // when the recipe drafts created it (docs/prep-recipes.md § Estimated
  // prices). Costing uses it only while lastUnitPrice is null, and flags
  // the cost as estimated. Absent = no estimate. .catch: never block a doc.
  estUnitPrice: z.number().positive().nullable().optional().catch(undefined),
  // The DOCUMENT date (YYYY-MM-DD) of the invoice that set lastUnitPrice.
  // Approval only moves the price forward from a document at least this
  // recent, so a backlog (a batch import, an old invoice approved late)
  // never overwrites a newer price. Absent (a price typed by hand, or set
  // before this field) = no date: the next approval rolls it, as before
  // (pipeline.ts priceMovesForward).
  lastPriceDate: z.string().nullable().optional(),
  lastVendorName: z.string().nullable(),
  theoreticalQty: z.number(),
  lastCountQty: z.number().nullable(),
  lastCountAt: z.number().nullable(),
  // The owner said this never goes in a recipe (packaging, a bottle sold
  // as-is…): the pantry stops flagging it as unused. Absent = false.
  notInRecipes: z.boolean().optional(),
  // Hidden from the pantry and recipe pickers (an old product, a line
  // approved by mistake). Never deleted: past invoices and costs still
  // point at it. A new invoice for it un-archives it. Absent = false.
  archived: z.boolean().optional(),
  // Other spellings of this ingredient, as foldName keys (language-free,
  // never shown as labels). Learned when a reviewer links an invoice line
  // to it in triage and when another ingredient is merged into it;
  // approval matches on them (docs/architecture.md §Ingredient identity).
  // .catch: approval and usage safeParse-skip malformed docs.
  aliases: z.array(z.string()).optional().catch(undefined),
});
export type IngredientDoc = z.infer<typeof ingredientDocSchema>;

export const menuItemDocSchema = z.object({
  name: z.string().min(1),
  price: z.number().min(0),
  targetMarginPct: z.number().min(0).max(100),
  // Kitchen labor per plate. Costed client-side against the restaurant's
  // laborRatePerHour — absent (pre-existing dishes) means 0.
  prepMinutes: z.number().min(0).max(600).optional(),
  recipe: z.array(recipeLineSchema),
  active: z.boolean(),
  // The printed menu heading ("Arroces") — imported menus keep it.
  section: z.string().max(80).nullable().optional(),
  // A drink (sold from a POS drinks category — docs/pos.md §Categories):
  // lets Pulse split drinks revenue. Absent = not known to be one.
  // Server-owned: POST/PUT /menu-items ignore it in the body.
  beverage: z.boolean().optional(),
  // How the dish got here (absent = manual). docs/restaurant-listing.md.
  origin: menuItemOriginSchema.optional(),
  // Who owns the price (docs/pos.md §Price follows the POS): "pos" = the
  // POS sync overwrites it (the API keeps the stored price on a PUT);
  // "owner" = the owner took it over. Absent = the owner's, until a POS
  // link with a fixed price claims it.
  priceSource: menuPriceSourceSchema.optional(),
  // Server-owned (POST/PUT ignore them in the body): the last price change
  // the POS made — when, from which price, and which POS; and when the POS
  // archived the dish (its products left the catalog), so it comes back
  // with them.
  posPrice: z
    .object({ provider: posProviderSchema, at: z.number(), previous: z.number().nullable() })
    .optional(),
  posArchivedAt: z.number().optional(),
  // Server-owned: the owner's price from before the POS first claimed a
  // dish that was theirs — given back if the POS lets it go (a wrong link
  // undone).
  ownerPrice: z.number().min(0).optional(),
  // Server-owned: the owner brought the dish back after the POS archived
  // it — the POS does not archive it again for the same removal.
  posKept: z.boolean().optional(),
  // dish (absent) or prep; a prep has a yield instead of a price.
  kind: menuItemKindSchema.optional(),
  yield: z.object({ qty: z.number().positive().max(100_000), unit: unitSchema }).optional(),
});
export type MenuItemDoc = z.infer<typeof menuItemDocSchema>;

// ── Request bodies ──────────────────────────────────────────────────

/** The tax the reviewer typed because OCR read none (rate %, amount, in
 * the document currency). The kind and the base are derived server-side
 * (@teremu/shared reviewerTaxRows). Absent = keep what OCR read. */
const reviewerTaxesSchema = z
  .array(z.object({ rate: z.number().min(0).max(100), amount: z.number().positive().max(10_000_000) }))
  .max(6)
  .optional();

/** PUT /invoices/:id/approve — reviewed (possibly corrected) line items.
 * (POST /invoices takes a raw image/jpeg body — no JSON schema.) */
export const approveInvoiceSchema = z.object({
  vendorName: z.string().nullable(),
  invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  // Reviewer can correct OCR's classification. Delivery notes approve as
  // reconciliation-only records: no price roll, no pantry, no spend.
  docType: docTypeSchema.optional(),
  lineItems: z.array(lineItemSchema).min(1),
  // Document currency (reviewer-confirmed). Absent = base.
  currency: currencySchema.optional(),
  // Required iff the document is priced in a currency other than the
  // restaurant's base (the server decides — it reads base itself and
  // stamps pickedBy); rejected on a same-currency document. Base
  // amounts are recomputed server-side from this, never trusted from
  // the client.
  fx: fxDecisionSchema.omit({ pickedBy: true }).optional(),
  // The reviewer's corrections to the printed totals block (#7), in the
  // document currency. Absent = keep what OCR read. Kept only while the
  // lines still match (taxes.ts approvalTotals).
  total: z.number().positive().max(10_000_000).optional(),
  subtotal: z.number().min(0).max(10_000_000).optional(),
  taxes: reviewerTaxesSchema,
});

/** GET /taxes?from&to — the Pulse purchase-tax card's period. */
export const taxesQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/** POST /menu-items and PUT /menu-items/:id — the doc's shape. A prep
 * must say what one batch makes; the route stores its price as 0. */
export const menuItemSchema = menuItemDocSchema.refine((m) => m.kind !== "prep" || m.yield !== undefined, {
  message: "a prep needs a yield",
  path: ["yield"],
});

/** POST /revenue — manual daily sales entry. */
export const revenueSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount: z.number().min(0),
  // Absent = a day's total with no dishes (the assistant's proposeRevenue, a typed-in day).
  itemsSold: z
    .array(
      z.object({ menuItemId: z.string().min(1), qty: z.number().int().positive() })
    )
    .default([]),
});

/** PUT /ingredients/:id/recipe-use — "this never goes in a recipe". */
export const recipeUseSchema = z.object({
  notInRecipes: z.boolean(),
});

/** PUT /invoices/:id/rate — the reviewer corrects an approved foreign
 * document's exchange rate (it is theirs to set; docs/multi-currency.md). */
export const rerateSchema = z.object({
  rate: z.number().positive(),
});

/** PUT /ingredients/:id/archive — hide (or restore) an ingredient. */
export const archiveSchema = z.object({
  archived: z.boolean(),
});

/** POST /ingredients/:id/merge — fold this ingredient into `into`. */
export const mergeIngredientSchema = z
  .object({
    into: z.string().min(1),
  })
  .strict();

/** PUT /ingredients/:id/aliases — the owner's edit of the learned
 * spellings (the only way to undo a wrong triage link). */
export const aliasesSchema = z
  .object({
    aliases: z.array(z.string().max(120)).max(100),
  })
  .strict();

/** PUT /ingredients/:id/count — monthly physical-count true-up. */
export const countSchema = z.object({
  qty: z.number().min(0),
});

/** PUT /ingredients/:id — editable ingredient fields (categorization).
 * Omitted/null subcategory = unknown; a mismatched pair is a 400,
 * not a silent fix — these bodies are human edits, not model output. */
export const updateIngredientSchema = z
  .object({
    category: categorySchema,
    subcategory: subcategorySchema.nullable().optional(),
  })
  .refine((b) => b.subcategory == null || isSubcategoryOf(b.category, b.subcategory), {
    message: "subcategory does not belong to category",
  });

/** POST /ingredients — manual creation (cold-start / menu building).
 * Price and stock are optional: the AI's catalog matching links scanned
 * invoice lines onto these by name, filling both automatically. */
export const createIngredientSchema = z
  .object({
    name: z.string().min(1).max(80),
    unit: unitSchema,
    category: categorySchema,
    subcategory: subcategorySchema.nullable().optional(),
    lastUnitPrice: z.number().positive().optional(),
    // The recipe drafts' AI estimate (base currency per stock unit).
    estUnitPrice: z.number().positive().max(1_000_000).optional(),
    theoreticalQty: z.number().min(0).optional(),
  })
  .refine((b) => b.subcategory == null || isSubcategoryOf(b.category, b.subcategory), {
    message: "subcategory does not belong to category",
  });

/**
 * POST /expenses — non-food spend (marketing, staff, rent…). Tags are
 * free-form user text; tagKey (normalized) groups them, so the tag
 * system is fully dynamic — no predefined category collection.
 */
export const expenseSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount: z.number().positive(),
  tag: z.string().min(1).max(40),
  vendorName: z.string().max(80).optional(),
  note: z.string().max(200).optional(),
});

/** POST /expenses — plus, from the bank page's "quick expense", the
 * movement it explains: linked by hand in the same request. */
export const createExpenseSchema = expenseSchema.extend({
  bankTxKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

export const expenseDocSchema = z.object({
  date: z.string(),
  amount: z.number(),
  tag: z.string(),
  tagKey: z.string(),
  vendorName: z.string().nullable(),
  note: z.string().nullable(),
  createdAt: z.number(),
  // The scanned bill it came from (PUT /invoices/:id/expense), so a later
  // rate correction on that bill restates this amount. Absent = manual
  // entry, or diverted before the link existed.
  invoiceId: z.string().optional(),
  // A payslip's expense (#16): the month it covers, so Labour % spreads it
  // over that month's days (@teremu/shared labourCost).
  period: z.string().regex(PAYSLIP_PERIOD).optional(),
});
export type ExpenseDoc = z.infer<typeof expenseDocSchema>;

/** PUT /invoices/:id/expense — divert a scanned non-food bill into a
 * tagged expense (hosting, photography…). The invoice is archived with
 * `expenseTag` set and excluded from all food math. */
export const approveAsExpenseSchema = z.object({
  tag: z.string().min(1).max(40),
  // The reviewer's header corrections, same as approve. Absent = keep
  // what OCR read (older clients).
  vendorName: z.string().max(120).nullable().optional(),
  invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  // Same money rule as approve: a foreign bill needs the reviewer's rate
  // so the expense lands in base (docs/multi-currency.md).
  currency: currencySchema.optional(),
  fx: fxDecisionSchema.omit({ pickedBy: true }).optional(),
  // The reviewer's document type. Absent = keep the stored one (older
  // clients). Anything but "payslip" drops a payslip's figures.
  docType: docTypeSchema.optional(),
  // A payslip (#16): the reviewer's figures. The expense amount is derived
  // from them server-side (employer cost, else gross) — never sent.
  payslip: payslipFiguresSchema.optional(),
  // A bill whose tax OCR missed: the reviewer's rows, kept on the invoice
  // for the Pulse tax card (the expense amount stays the gross total).
  taxes: reviewerTaxesSchema,
});

// ── Membership & granular permissions ───────────────────────────────
// permLevelSchema / permsSchema / Perms come from @teremu/shared
// (re-exported above) — owners bypass all checks (enforced server-side).

export const OWNER_PERMS: Perms = {
  scan: true,
  triage: "edit",
  menu: "edit",
  pantry: "edit",
  finance: "edit",
  vendors: "read",
  integrations: "edit",
};

export const memberDocSchema = z.object({
  email: z.string(),
  role: z.enum(["owner", "member"]),
  perms: permsSchema,
  addedAt: z.number(),
});
export type MemberDoc = z.infer<typeof memberDocSchema>;

/**
 * users/{uid}/memberships/{rid} — one doc per restaurant the user
 * belongs to. This index is the multi-location switcher's source of
 * truth (see docs/multi-location-plan.md); it exists alongside, not
 * instead of, users/{uid}.restaurantId, which is kept as the caller's
 * default location until header-driven resolution lands.
 */
export const membershipDocSchema = z.object({
  role: z.enum(["owner", "member"]),
  addedAt: z.number(),
});
export type MembershipDoc = z.infer<typeof membershipDocSchema>;

// ── Partner API, stored blocks (docs/partner-api.md; the wire shapes are
// at the end of this file) ──────────────────────────────────────────

/** The plans sold: what Checkout takes and the partner API opens accounts for. */
export const paidPlanSchema = z.enum(["pro", "max"]);
export const billingIntervalSchema = z.enum(["month", "year"]);

const attributionSourceSchema = z.enum(["rep", "link", "house_lead", "admin"]);

/** restaurants/{rid}.attribution — who opened the account; frozen at creation. */
export const storedAttributionSchema = z.object({
  source: attributionSourceSchema,
  partnerId: z.string().nullable(),
  managerId: z.string().nullable(),
  partnerCode: z.string().nullable(),
  campaign: z.string().nullable(),
  attributedAt: z.number(),
});
export type StoredAttribution = z.infer<typeof storedAttributionSchema>;

/** restaurants/{rid}.partner — what the accounts feed needs beyond the
 * restaurant's own fields. `updatedAt` moves with every reported change. */
export const partnerBlockSchema = z.object({
  /** The plan the partner opened the account for; null on a link signup. */
  plan: paidPlanSchema.nullable(),
  /** The plan last paid for (the restaurant's own `plan` drops to free on cancel). */
  paidPlan: paidPlanSchema.nullable(),
  ownerEmailHash: z.string(),
  ownerAcceptedAt: z.number().nullable(),
  activatedAt: z.number().nullable(),
  firstPaidAt: z.number().nullable(),
  interval: billingIntervalSchema.nullable(),
  periodEnd: z.number().nullable(),
  canceledAt: z.number().nullable(),
  updatedAt: z.number(),
});
export type PartnerBlock = z.infer<typeof partnerBlockSchema>;

/**
 * restaurants/{rid} — the restaurant/location profile doc. `name` is
 * required going forward (multi-location plan); older docs may still
 * lack it until the migration CLI backfills a default.
 */
export const restaurantDocSchema = z.object({
  name: z.string(),
  createdAt: z.number(),
  // null only on a restaurant the partner API opened for a customer who has
  // not signed in yet (partners/accounts.ts): accepting the owner invite
  // sets it (tenancy.ts).
  ownerUid: z.string().nullable(),
  plan: z.enum(["free", "pro", "max"]),
  scanPeriod: z.string().nullable(),
  scanCount: z.number(),
  // Bank statements a model read this month (docs/bank-feeds.md §Plan
  // gating): their own small allowance, not the scan meter. Same lazy reset.
  bankAiPeriod: z.string().optional(),
  bankAiCount: z.number().int().min(0).optional(),
  // Where the signup came from (`?src=` captured by the client, written once
  // at bootstrap by tenancy.ts). Only ever counted; absent = direct/unknown.
  signupSource: z.string().optional(),
  // Partner API (docs/partner-api.md). `attribution` is written once by
  // POST /partner/accounts and never changes; `partner` is what the
  // accounts feed reports, kept by partners/hooks.ts. A restaurant with a
  // `partner` block is in the feed; one without is not.
  attribution: storedAttributionSchema.optional(),
  partner: partnerBlockSchema.optional(),
  // Kitchen labor per hour, in the restaurant's currency — feeds prep-time
  // plate costing in the app. Absent/null = labor costing off.
  laborRatePerHour: z.number().min(0).nullable().optional(),
  // BASE currency (docs/multi-currency.md): every aggregated amount is in
  // it; foreign documents are converted into it once, at approval.
  // Locked once any invoice is approved. Absent = default.
  currency: currencySchema.optional(),
  // "owner" = picked in Settings (never overwritten); "country" = adopted
  // from the country's default, so a later country change may move it
  // (baseCurrency.ts). Absent on an existing currency = the owner's.
  currencySource: z.enum(["owner", "country"]).optional(),
  // ISO 3166-1 alpha-2 — selects the country pack (countries/). Prefilled
  // from the device region by the app, shown, editable, never asked.
  country: countryCodeSchema.optional(),
  timezone: timezoneSchema.optional(),
  // Where Stripe Checkout said the bill goes (billing.ts webhook) — tax
  // reporting, independent of `country`, which drives behaviour.
  billingCountry: countryCodeSchema.optional(),
  // Owner overrides of the country pack's menu-price tax setting
  // (docs/us-market-readiness.md A6): US rates are local, some Spanish
  // places run mixed rates. Absent/null = the pack's value.
  pricesIncludeTax: z.boolean().nullable().optional(),
  salesTaxRate: z.number().min(0).max(0.5).nullable().optional(),
  // Tax ids this restaurant's own documents printed in the BUYER block
  // (ocr.ts resolveVendor ownTaxId), learned at extraction, first
  // MAX_BUYER_TAX_IDS kept, once documents from two vendors printed it and
  // no vendor contact holds it (pipeline.ts learnBuyerTaxId). Nothing the
  // owner enters or sees: such an id is dropped from a document's vendorTaxId,
  // never filed on a vendor contact and never matched to one.
  buyerTaxIds: z.array(z.string().max(TAX_ID_MAX)).optional(),
  // Ids seen on the buyer side but not yet learned: id → the vendor keys
  // whose documents printed it (learned at two — pipeline.ts learnBuyerTaxId).
  buyerTaxIdSeen: z.record(z.string(), z.array(z.string())).optional(),
  // Who set country/timezone: the device guess, the owner in Settings, or
  // the confirmed Google listing. Only an owner choice is never overwritten.
  regionSource: z.enum(["device", "owner", "listing"]).optional(),
  // Owner overrides for the pack's rate sources (only meaningful when the
  // pack offers more than one / has opt-ins). Empty for the world.
  fxDefaultSource: fxSourceSchema.optional(),
  fxOptIns: z.array(fxSourceSchema).optional(),
  // "Find your restaurant" first-run step (docs/restaurant-listing.md).
  // Absent = done: only locations created after it shipped start pending.
  setupListing: setupListingSchema.optional(),
  // The confirmed public listing (docs/restaurant-listing.md). Only the
  // place ID and what the owner confirmed are stored — never Google's
  // rating, reviews or photos.
  listing: z
    .object({
      placeId: z.string().nullable(),
      // Set when another account already holds this place (Claims).
      contestedPlaceId: z.string().nullable().optional(),
      website: z.string().nullable(),
      cuisines: z.array(cuisineSchema),
      priceLevel: z.number().int().min(1).max(4).nullable(),
      // Owner-confirmed contact details (2026-10-21, open decision 1):
      // prefilled from the listing, edited and saved by the owner, so they
      // are the owner's data. Absent on restaurants set up before this.
      address: z.string().nullable().optional(),
      phone: z.string().nullable().optional(),
      hours: z.string().nullable().optional(),
      confirmedAt: z.number(),
    })
    .optional(),
});
export type RestaurantDoc = z.infer<typeof restaurantDocSchema>;

export const DEFAULT_RESTAURANT_NAME = "My restaurant";

/**
 * The first-run fields a NEW location is created with. Gated until the
 * listing import goes live (docs/restaurant-listing.md — the Places key
 * must be bound first): on in the emulator unless LISTING_SETUP=off, off
 * when deployed unless LISTING_SETUP=on.
 */
export function newRestaurantSetupFields(): { setupListing?: "pending" } {
  const flag = process.env.LISTING_SETUP;
  const on = flag === "on" || (flag !== "off" && process.env.FUNCTIONS_EMULATOR === "true");
  return on ? { setupListing: "pending" } : {};
}

/** POST /billing/checkout — `returnCard` brings the owner back from
 * Stripe to that Settings card (the email card, after a paywall). */
export const checkoutSchema = z.object({
  plan: paidPlanSchema.default("pro"),
  interval: billingIntervalSchema.default("month"),
  returnCard: settingsCardSchema.optional(),
});

/** POST /restaurants (create). */
export const restaurantProfileSchema = z.object({
  name: z.string().min(1).max(80),
});

/** PUT /restaurants/:rid — partial profile update (rename, the labor
 * rate that feeds prep-time plate costing, the base currency — refused
 * with 409 once any invoice is approved — country/timezone, and the
 * rate-source preferences). */
export const updateRestaurantSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  laborRatePerHour: z.number().min(0).max(500).nullable().optional(),
  currency: currencySchema.optional(),
  country: countryCodeSchema.optional(),
  timezone: timezoneSchema.optional(),
  regionSource: z.enum(["device", "owner"]).optional(),
  fxDefaultSource: fxSourceSchema.optional(),
  fxOptIns: z.array(fxSourceSchema).max(8).optional(),
  // null clears the override back to the country pack's value.
  pricesIncludeTax: z.boolean().nullable().optional(),
  salesTaxRate: z.number().min(0).max(0.5).nullable().optional(),
});

// ── Restaurant listing import (docs/restaurant-listing.md) ──────────

/** POST /listing/imports — a Google place, or "not on Google" by name. */
export const listingImportCreateSchema = z.union([
  z.object({ placeId: z.string().min(1).max(300), session: z.string().max(64).optional() }).strict(),
  z.object({ manual: z.object({ name: z.string().trim().min(1).max(80) }).strict() }).strict(),
]);

/** POST /listing/imports/:id/website — re-read with the owner's own link. */
export const listingWebsiteSchema = z.object({ url: z.string().trim().min(3).max(500).optional() }).strict();

/** POST /listing/imports/:id/commit — what the owner reviewed and kept. */
export const listingCommitSchema = z
  .object({
    restaurant: z
      .object({
        name: z.string().trim().min(1).max(80),
        website: z.string().trim().max(500).nullable(),
        cuisines: z.array(cuisineSchema).max(4),
        priceLevel: z.number().int().min(1).max(4).nullable(),
        address: z.string().trim().max(200).nullable().optional(),
        phone: z.string().trim().max(40).nullable().optional(),
        hours: z.string().trim().max(400).nullable().optional(),
      })
      .strict(),
    dishes: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(120),
            price: z.number().min(0).max(100_000),
            section: z.string().trim().max(80).nullable(),
            action: z.enum(["create", "update_price", "skip_existing"]),
            menuItemId: z.string().min(1).max(200).optional(),
          })
          .strict(),
      )
      .max(150),
    notes: z
      .array(z.object({ text: z.string().trim().min(1).max(200), origin: z.enum(["suggested", "owner"]) }).strict())
      .max(20),
  })
  .strict();
export type ListingCommit = z.infer<typeof listingCommitSchema>;

/** PUT /listing — the Settings card edits (all optional). */
export const listingUpdateSchema = z
  .object({
    website: z.string().trim().max(500).nullable().optional(),
    cuisines: z.array(cuisineSchema).max(4).optional(),
    address: z.string().trim().max(200).nullable().optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    hours: z.string().trim().max(400).nullable().optional(),
    notes: z
      .array(z.object({ text: z.string().trim().min(1).max(200), origin: z.enum(["suggested", "owner"]) }).strict())
      .max(20)
      .optional(),
  })
  .strict();

/** Claim verification (docs/restaurant-listing.md §Claims). */
export const listingVerifyStartSchema = z.object({ email: z.string().trim().email().max(120) }).strict();
export const listingVerifyConfirmSchema = z.object({ code: z.string().regex(/^\d{6}$/) }).strict();
export const listingReviewSchema = z.object({ note: z.string().trim().max(500).optional() }).strict();

/** POST /members — invite by email with explicit perms. */
export const inviteSchema = z.object({
  email: z.string().email().max(120),
  perms: permsSchema,
});

/** PUT /me/locale — the caller's UI language, stored on users/{uid}.locale
 * (per person, not per location). Emails they trigger use it, and so will
 * scheduled mail addressed to them. */
export const updateLocaleSchema = z.object({
  locale: localeSchema,
});

/** PUT /integrations/:provider — bind this restaurant to one POS location. */
export const selectPosLocationSchema = z.object({
  locationExternalId: z.string().min(1).max(128),
});

/** POST /integrations/oauth and POST /email/oauth — the signed-in user
 * finishes an OAuth flow they started (the callback hands `state` +
 * `code` back to the app). */
export const completePosOAuthSchema = z.object({
  state: z.string().min(1).max(128),
  code: z.string().min(1).max(2048),
});

/** PUT /integrations/:provider/links/:linkId — the owner's decision on
 * one POS catalog item: it is this dish (`confirm`), it is a dish of its
 * own (`create` — "no, son distintos"; also needs menu:edit), it is not a
 * dish (`ignore`), it is not THAT dish (`unlink`: it becomes a dish of its
 * own on the next import), or it is a dish after all (`restore`). */
export const posLinkActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("confirm"), menuItemId: z.string().min(1).max(128) }),
  z.object({ action: z.literal("create") }),
  z.object({ action: z.literal("ignore") }),
  z.object({ action: z.literal("unlink") }),
  z.object({ action: z.literal("restore") }),
]);

/** PUT /integrations/:provider/categories/:categoryId — the owner says
 * whether a POS category is drinks (wins over the name rule). */
export const posCategoryUpdateSchema = z.object({ beverage: z.boolean() }).strict();

/** POST /integrations/:provider/categories/confirm — the owner confirms
 * category → menu section pairings (docs/pos.md §Section pairing). */
export const posConfirmSectionsSchema = z
  .object({
    pairs: z
      .array(z.object({ categoryId: z.string().min(1).max(300), section: z.string().trim().min(1).max(80) }).strict())
      .min(1)
      .max(500),
  })
  .strict();

/** PUT /members/:uid — adjust a member's perms. */
export const updateMemberSchema = z.object({
  perms: permsSchema,
});

// ── Vendor contacts & supplier orders ───────────────────────────────

/** PUT /vendor-contacts/:key — how to reach a (derived) vendor. */
export const vendorContactSchema = z.object({
  name: z.string().min(1).max(80),
  email: z.string().email().max(120).nullable(),
  phone: z.string().max(30).nullable(), // E.164-ish, for WhatsApp links
  // The vendor's tax id as the owner typed it. Absent = keep the stored one
  // (and its conflict notes); a value or null replaces it and clears them.
  taxId: z.string().trim().max(TAX_ID_MAX).nullable().optional(),
});

/** restaurants/{rid}/vendorContacts/{vendorKey} — what PUT above writes,
 * plus what approval learns: the tax id the first approved invoice carried,
 * and a note per later invoice that carried a different one (shown on the
 * vendor page, never applied — docs/client-feedback-2026-11-plan.md #8). */
export const vendorContactDocSchema = z.object({
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  taxId: z.string().nullable().optional(),
  taxIdConflicts: z.array(z.object({ taxId: z.string(), invoiceId: z.string() })).optional(),
});
export type VendorContactDoc = z.infer<typeof vendorContactDocSchema>;

/** PUT /invoices/:id/reconcile — resolve a delivery-note row manually. */
export const reconcileSchema = z.object({
  invoiceId: z.string().nullable().optional(), // manual link (or clear)
  handled: z.boolean().optional(), // mark resolved / reopen
  // What the client's matcher had paired the note with when the person
  // linked it by hand (null = it was unmatched) — recorded as reconGap.
  autoMatchId: z.string().nullable().optional(),
});

/** PUT /invoices/:id/discard — drop a scan from Triage, or put it back. */
/** POST /invoices/:id/reprocess — optionally "not a bank statement: read it as an invoice". */
export const reprocessSchema = z.object({ asInvoice: z.boolean().optional() }).strict();

export const discardSchema = z.object({
  discarded: z.boolean().default(true),
});

// ── Batch import (docs/client-feedback-2026-11-plan.md #14) ─────────
/** Most files one import batch may declare (a year of a busy kitchen). */
export const MAX_IMPORT_FILES = 1000;
const importFileName = z.string().trim().min(1).max(200);
/** A file's SHA-256, lower-case hex (dedupe.ts contentHash). */
export const fileHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** POST /imports — the up-front pre-check: what the batch holds. */
export const createImportSchema = z.object({
  files: z
    .array(z.object({ name: importFileName, hash: fileHashSchema.optional() }).strict())
    .min(1)
    .max(MAX_IMPORT_FILES),
}).strict();

/** PUT /imports/:id — files the client could not send, and "all sent". */
export const updateImportSchema = z.object({
  failed: z
    .array(z.object({ name: importFileName, reason: z.enum(["unreadable", "upload"]) }).strict())
    .max(MAX_IMPORT_FILES)
    .optional(),
  finished: z.boolean().optional(),
}).strict();

/** restaurants/{rid}/imports/{id} — one batch and its counters. */
export const importDocSchema = z.object({
  createdAt: z.number(),
  createdBy: z.string(),
  /** "open" while the client is sending; "finished" once it said so. */
  status: z.enum(["open", "finished"]),
  /** Files declared at the pre-check. */
  files: z.number().int().min(0),
  /** Documents the batch may create (files − the pre-check's duplicates):
   * uploads past it are refused (409 import_full). */
  needed: z.number().int().min(0),
  /** Created and read now (spent a scan). */
  imported: z.number().int().min(0),
  /** Created and stored for later (the meter had no room): status "deferred".
   * Goes down as the release reads them or the owner dismisses them. */
  deferred: z.number().int().min(0),
  /** Never created: the same file is already in the restaurant. */
  duplicates: z.number().int().min(0),
  /** Files the client could not send (unique name + reason). */
  failed: z.number().int().min(0),
  /** Names for the list after a reload (documents carry their own). */
  duplicateFiles: z.array(z.object({ name: z.string(), invoiceId: z.string().nullable() })),
  failedFiles: z.array(z.object({ name: z.string(), reason: z.string() })),
});
export type ImportDoc = z.infer<typeof importDocSchema>;

/** POST /menu/draft-recipes — batch AI recipe drafts for the menu-scan
 * wizard. Quota-free (menu setup is onboarding, not a metered scan). */
export const draftRecipesSchema = z.object({
  dishes: z.array(z.string().min(1).max(120)).min(1).max(60),
});

// normalizeName is re-exported from @teremu/shared (via the barrel above).

// ── Bank statements (docs/bank-feeds.md) ─────────────────────────────
// Rows arrive already parsed (structured files are read on the device) and
// are the restaurant's own assertion about its own account — the same
// trust model as the batch import's X-File-Hash — but every field is
// re-validated here, descriptions re-masked, the balance check recomputed
// (shared verify.ts) and the dedupe keys derived server-side.

const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "not a calendar day");
/** Signed integer minor units, bounded so no sum overflows a double. */
const minorUnits = z.number().int().min(-1e12).max(1e12);
const BANK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** What kind of account it is (entity shape, mirrored in app/src/lib/schemas.ts). */
export const BANK_ACCOUNT_KINDS = ["checking", "card", "other"] as const;
export const bankAccountKindSchema = z.enum(BANK_ACCOUNT_KINDS);

export const bankRowSchema = z
  .object({
    bookedOn: isoDay,
    valueOn: isoDay.optional(),
    amountMinor: minorUnits.refine((n) => n !== 0, "zero amount"),
    description: z.string().max(400),
    counterparty: z.string().max(400).optional(),
    balanceAfterMinor: minorUnits.optional(),
    scheme: bankSchemeSchema.optional(),
    creditorId: z.string().regex(/^[A-Z]{2}\d{2}[A-Z0-9]{3}[A-Z0-9]{1,28}$/).optional(),
    reference: z.string().max(40).optional(),
    checkNumber: z.string().max(20).optional(),
    sourceId: z.string().max(100).optional(),
  })
  .strict();
export type BankRow = z.infer<typeof bankRowSchema>;

/** A CSV / Excel column mapping (shared/src/bank/types.ts ColumnMapping). */
const column = z.number().int().min(0).max(SAMPLE_COLS - 1);
export const columnMappingSchema = z
  .object({
    date: column,
    description: z.array(column).min(1).max(8),
    amount: column.optional(),
    debit: column.optional(),
    credit: column.optional(),
    valueDate: column.optional(),
    balance: column.optional(),
    dateOrder: z.enum(["DMY", "MDY"]).optional(),
    decimal: z.enum([",", "."]).optional(),
    invertSign: z.boolean().optional(),
  })
  .strict()
  .refine((m) => m.amount !== undefined || m.debit !== undefined || m.credit !== undefined, "an amount column is required");
/** shared/src/bank/mapping.ts headerSignature: a header hash, or a headerless table's width. */
export const headerSignatureSchema = z.string().regex(/^h(_[0-9a-f]{8}|0_\d{1,3})$/);

/** POST /bank/mappings — the top of a CSV / Excel table whose layout no account knows yet. */
export const inferMappingSchema = z
  .object({
    format: bankStatementFormatSchema.extract(["csv", "xlsx", "xls_html"]),
    rows: z.array(z.array(z.string().max(SAMPLE_CELL * 4)).max(SAMPLE_COLS)).min(2).max(SAMPLE_ROWS),
  })
  .strict();

/** Which account a statement belongs to: an existing one, or a new one by label. */
export const bankAccountChoiceSchema = z.union([
  z.object({ id: z.string().regex(BANK_ID) }).strict(),
  z
    .object({
      new: z
        .object({
          label: z.string().trim().min(1).max(60).optional(),
          last4: z.string().regex(/^[A-Za-z0-9]{4}$/).optional(),
          kind: bankAccountKindSchema.optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type BankAccountChoice = z.infer<typeof bankAccountChoiceSchema>;

/** POST /bank/statements — a structured file's rows, after the on-device preview. */
export const createBankStatementSchema = z
  .object({
    format: bankStatementFormatSchema.exclude(["pdf", "scan"]),
    fileName: z.string().max(400),
    fileHash: fileHashSchema,
    account: bankAccountChoiceSchema,
    /** The full account number, when the file carries one: fingerprinted, never stored. */
    accountNumber: z.string().regex(/^[A-Za-z0-9 -]{6,42}$/).optional(),
    bankCode: z.string().regex(/^[A-Za-z0-9]{1,11}$/).optional(),
    currency: currencySchema,
    /** The mapping the owner confirmed in the preview (inferred or saved): saved on the account. */
    mapping: z.object({ signature: headerSignatureSchema, columns: columnMappingSchema }).strict().optional(),
    periodFrom: isoDay.optional(),
    periodTo: isoDay.optional(),
    openingMinor: minorUnits.optional(),
    closingMinor: minorUnits.optional(),
    rows: z.array(bankRowSchema).min(1).max(5000),
  })
  .strict();
export type CreateBankStatement = z.infer<typeof createBankStatementSchema>;

/** POST /bank/statements/:id/confirm — a model-read statement out of preview / review. */
export const confirmBankStatementSchema = z
  .object({ account: bankAccountChoiceSchema, currency: currencySchema.optional() })
  .strict();

/** PUT /bank/accounts/:id */
export const updateBankAccountSchema = z
  .object({
    label: z.string().trim().min(1).max(60).optional(),
    kind: bankAccountKindSchema.optional(),
    status: z.enum(["active", "archived"]).optional(),
  })
  .strict();

/** PUT /me/notices/bank-statement — the banner's "remind me in 3 days" / "not this month". */
export const bankNoticeSchema = z
  .object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), action: z.enum(["snooze", "dismiss"]) })
  .strict();

/** PUT /me/notices/pos-pending — "Más tarde" on the POS notice, with the
 * counts the member saw (more waiting than that shows it again at once). */
export const posNoticeSchema = z
  .object({ provider: posProviderSchema, questions: z.number().int().min(0).max(100_000), sections: z.number().int().min(0).max(100_000) })
  .strict();

/** restaurants/{rid}/bankAccounts/{id} */
export const bankAccountDocSchema = z.object({
  /** Owner-editable; default "<bank> ••1234". */
  label: z.string(),
  bankName: z.string().nullable(),
  bankCode: z.string().nullable(),
  last4: z.string().nullable(),
  kind: bankAccountKindSchema,
  currency: currencySchema,
  country: z.string().nullable(),
  /** HMAC-SHA256(BANK_ACCOUNT_KEY, normalized account number) — never the number. */
  fingerprint: z.string().nullable(),
  /** Confirmed CSV / Excel mappings, by header signature: next month's file needs no model call. */
  mappings: z.record(z.string(), columnMappingSchema),
  coveredFrom: z.string().nullable(),
  /** The latest day any confirmed statement covers: drives the monthly reminder. */
  coveredThrough: z.string().nullable(),
  status: z.enum(["active", "archived"]),
  createdAt: z.number(),
  createdBy: z.string(),
  /** Phase 2 (not built): the live feed this account is linked to, with the
   * connection's state mirrored here by whoever writes `bankConnections`. A
   * live one (shared `feedLive`) never asks for a statement. Absent = upload only. */
  connection: z.object({ provider: bankProviderSchema, id: z.string(), status: bankConnectionStatusSchema }).nullable().optional(),
});
export type BankAccountDoc = z.infer<typeof bankAccountDocSchema>;

/** reading (queued, read in the background) → preview, or review when its balances break → confirmed; failed when the read could not finish. */
export const bankStatementStatusSchema = z.enum(["reading", "preview", "review", "confirmed", "failed"]);

const bankWarningSchema = z.object({
  code: z.string(),
  row: z.number().optional(),
  gapMinor: z.number().optional(),
  count: z.number().optional(),
});

/** restaurants/{rid}/bankStatements/{id} */
export const bankStatementDocSchema = z.object({
  /** Null while a model-read statement waits for its account. */
  accountId: z.string().nullable(),
  format: bankStatementFormatSchema,
  /** Display only: control characters stripped, 200 characters. */
  fileName: z.string(),
  fileHash: fileHashSchema,
  currency: currencySchema.nullable(),
  periodFrom: z.string().nullable(),
  periodTo: z.string().nullable(),
  openingMinor: z.number().nullable(),
  closingMinor: z.number().nullable(),
  integrity: bankIntegritySchema,
  /** The preview's notes (shared StatementWarning): the gap, the broken and the sign-corrected rows. */
  warnings: z.array(bankWarningSchema),
  counts: z.object({ rows: z.number(), added: z.number(), merged: z.number(), inflows: z.number(), outflows: z.number() }),
  status: bankStatementStatusSchema,
  /** Why a read failed (`failed` only): pdf_unreadable, statement_unreadable, statement_read_timeout, … */
  error: z.string().nullable(),
  /** A PDF statement: its file lives in Storage only until confirmed. */
  pdf: z.object({ storagePath: z.string(), pages: z.number() }).nullable(),
  /** What a queued read reads (Storage paths). Null once read or confirmed. */
  source: z
    .union([z.object({ pdf: z.string() }), z.object({ images: z.array(z.string()) }), z.object({ textPath: z.string() })])
    .nullable(),
  /** The month whose AI allowance the read spent, refunded if it fails. */
  chargedPeriod: z.string().nullable(),
  /** A read still `reading` after this is stale (the hourly sweep fails it). */
  readBy: z.number().nullable(),
  /** Unconfirmed read statements are swept (with their files) after this; null once confirmed. */
  deleteAfter: z.number().nullable(),
  /** Read by a model, awaiting confirmation. Its rows wait in Storage
   * (bankStatements/{rid}/{id}.rows.json — never this doc, Firestore's 1 MiB). */
  pending: z.object({ last4: z.string().nullable(), bankName: z.string().nullable() }).nullable(),
  /** A photo or scanned page the scanner's classifier routed here: the invoice doc it came in as. */
  invoiceId: z.string().optional(),
  /** Null when the classifier routed it (nobody uploaded it as a statement). */
  uploadedBy: z.string().nullable(),
  createdAt: z.number(),
  confirmedAt: z.number().nullable(),
});
export type BankStatementDoc = z.infer<typeof bankStatementDocSchema>;

/** A link from a movement to a document (shared bankMatch.ts TxLink). */
const bankLinkSchema = z.object({ rid: z.string(), kind: bankLinkKindSchema, id: z.string(), amountMinor: z.number().int() }).strict();

/** The reconciliation layer on a transaction (shared bankMatch.ts TxResolution). */
export const bankResolutionSchema = z
  .object({
    status: bankTxResolutionSchema,
    links: z.array(bankLinkSchema).optional(),
    by: z.enum(["auto", "manual"]).optional(),
    candidates: z.array(z.object({ rid: z.string(), kind: bankLinkKindSchema, id: z.string() }).strict()).optional(),
    dismissReason: bankDismissReasonSchema.optional(),
    resolvedAt: z.number().optional(),
    resolvedBy: z.string().optional(),
  })
  .strict();

/** restaurants/{rid}/bankTransactions/{txKey} — an immutable fact + the matcher's layer. */
export const bankTransactionDocSchema = z.object({
  accountId: z.string(),
  bookedOn: z.string(),
  valueOn: z.string().optional(),
  amountMinor: z.number().int(),
  currency: currencySchema,
  description: z.string(),
  /** Which format wrote the description (a richer one replaces it on a merge). */
  descriptionFrom: bankStatementFormatSchema,
  counterparty: z.string().optional(),
  scheme: bankSchemeSchema.optional(),
  creditorId: z.string().optional(),
  reference: z.string().optional(),
  checkNumber: z.string().optional(),
  balanceAfterMinor: z.number().int().optional(),
  sourceIds: z.object({ fitid: z.string().optional() }),
  statementIds: z.array(z.string()),
  personal: z.literal(true).optional(),
  resolution: bankResolutionSchema,
  createdAt: z.number(),
});
export type BankTransactionDoc = z.infer<typeof bankTransactionDocSchema>;

/** POST /bank/transactions/:key/resolve — a person's decision on a movement. */
export const resolveBankTxSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("link"), kind: bankLinkKindSchema, id: z.string().regex(BANK_ID) }).strict(),
  z.object({ action: z.literal("confirm") }).strict(),
  z.object({ action: z.literal("unlink") }).strict(),
  z.object({ action: z.literal("dismiss"), reason: bankDismissReasonSchema }).strict(),
  z.object({ action: z.literal("reopen") }).strict(),
]);
export type ResolveBankTx = z.infer<typeof resolveBankTxSchema>;

/** PUT /invoices/:id/payment — "paid another way", or null to undo it. */
export const invoicePaymentSchema = z.object({ method: invoicePaymentMethodSchema.nullable() }).strict();

/** restaurants/{rid}/memberNotices/{uid} — per person, server-side so it
 * follows them: the bank banner per month, the POS notice's "Más tarde"
 * per business day (with what was waiting when it was put off). */
export const memberNoticesDocSchema = z.object({
  bankStatement: z
    .object({ period: z.string(), snoozedUntil: z.string().optional(), dismissed: z.boolean().optional() })
    .optional(),
  posPending: z
    .object({ provider: z.string(), day: z.string(), questions: z.number(), sections: z.number() })
    .optional(),
});
export type MemberNoticesDoc = z.infer<typeof memberNoticesDocSchema>;

// ── Partner API (docs/partner-api.md) ────────────────────────────────
// The payment record, then the wire shapes: a copy of
// mtmcya-partners-app/shared/src/product-api.ts (the contract's §5), kept
// here because this file is where the API's schemas live. Timestamps are
// epoch ms in Firestore and ISO strings on the wire.

const refundReasonSchema = z.enum(["refund", "dispute"]);

/** payments/{stripe invoice id} — one per collected payment, every
 * restaurant (written by the Stripe webhook through partners/hooks.ts).
 * Amounts are what Stripe charged, tax included; the feed reports them
 * net of tax (partners/payments.ts). */
export const paymentDocSchema = z.object({
  rid: z.string(),
  plan: paidPlanSchema,
  interval: billingIntervalSchema,
  amountCents: z.number().int().positive(),
  taxCents: z.number().int().min(0),
  currency: z.literal("USD"),
  rail: z.literal("card"),
  paidAt: z.number(),
  /** End of the period this payment bought. */
  periodEnd: z.number().nullable(),
  refunds: z.array(z.object({ id: z.string(), amountCents: z.number().int().positive(), at: z.number(), reason: refundReasonSchema })),
  /** The restaurant had a `partner` block when it paid: the feed reports only these. */
  attributed: z.boolean(),
  stripeChargeId: z.string().nullable(),
  stripePaymentIntentId: z.string().nullable(),
  updatedAt: z.number(),
});
export type PaymentDoc = z.infer<typeof paymentDocSchema>;

export const productAccountSchema = z.object({
  product: z.literal("teremu"),
  accountId: z.string(),
  businessName: z.string(),
  ownerEmailHash: z.string(),
  plan: z.string(),
  interval: billingIntervalSchema.nullable(),
  createdAt: z.string(),
  ownerAcceptedAt: z.string().nullable(),
  activatedAt: z.string().nullable(),
  firstPaidAt: z.string().nullable(),
  periodEnd: z.string().nullable(),
  canceledAt: z.string().nullable(),
  attribution: storedAttributionSchema.extend({ attributedAt: z.string() }),
  updatedAt: z.string(),
});
export type ProductAccount = z.infer<typeof productAccountSchema>;

export const productPaymentSchema = z.object({
  product: z.literal("teremu"),
  paymentId: z.string(),
  accountId: z.string(),
  plan: z.string(),
  interval: billingIntervalSchema,
  amountCents: z.number().int(),
  feeCents: z.number().int(),
  currency: z.literal("USD"),
  rail: z.enum(["card", "store", "manual"]),
  paidAt: z.string(),
  refunds: z.array(z.object({ id: z.string(), amountCents: z.number().int(), at: z.string(), reason: refundReasonSchema })),
  updatedAt: z.string(),
});
export type ProductPayment = z.infer<typeof productPaymentSchema>;

/** POST /partner/accounts. `plan` stays a string here: one we do not sell
 * is 422 `unsupported`, not a malformed request. `ownerName`, `whatsapp`
 * and `country` are part of the contract and are not kept: `country` is
 * the SELLER's, a default for products that cannot open an account without
 * one — a restaurant here gets its own from the owner's device at first
 * sign-in (and its base currency with it), so it is accepted and ignored. */
export const partnerCreateAccountSchema = z.object({
  plan: z.string().min(1),
  businessName: z.string().trim().min(1).max(80),
  ownerName: z.string().max(120),
  ownerEmail: z.string().trim().email().max(120),
  whatsapp: z.string().max(40).nullable(),
  country: z.string().nullable().optional(),
  partnerId: z.string().min(1).max(128),
  managerId: z.string().min(1).max(128).nullable(),
  source: attributionSourceSchema,
});
export type PartnerCreateAccount = z.infer<typeof partnerCreateAccountSchema>;

/** POST /partner/accounts/:id/checkout — strings for the same reason. */
export const partnerCheckoutSchema = z.object({ plan: z.string().min(1), interval: z.string().min(1) });
