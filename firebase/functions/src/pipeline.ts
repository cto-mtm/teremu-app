import { createHash } from "node:crypto";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { logger } from "firebase-functions/v2";
import { extractInvoice, extractInvoiceFromText, VENDOR_UNSURE, type ExtractionContext, type OcrResult } from "./ocr.js";
import { refundScan } from "./plan.js";
import { createRoutedStatement } from "./bank/statements.js";
import { storeThumb } from "./thumbs.js";
import type { LlmBackend } from "./llm.js";
import {
  expandUsage,
  normalizeTaxId,
  payslipDate,
  keepsTaxBlock,
  roundCents,
  sameTaxId,
  todayIn,
  vendorKey,
  withReviewerTaxes,
  type ReviewerTax,
} from "@teremu/shared";
import { convertQty } from "./units.js";
import { convertInvoice, convertTotals, hasPricedLines, rerateBasePrice, toBaseTotal } from "./fx/convert.js";
import { packFor } from "./countries/index.js";
import type { CountryPack } from "./countries/types.js";
import {
  approvalTotals,
  attributeTaxRates,
  checkTaxBlock,
  repairSubtotal,
  SUBTOTAL_REPAIRED,
  hasTaxBlock,
  linesAreGross,
  netUnitPrice,
  type TaxBlock,
} from "./taxes.js";
import {
  currencySchema,
  DEFAULT_CURRENCY,
  foldName,
  IngredientIndex,
  ingredientDocSchema,
  menuItemDocSchema,
  normalizeName,
  pairSubcategory,
  type Currency,
  type FxDecision,
  type IngredientDoc,
  type InvoiceDoc,
  type MenuItemDoc,
  type LineItem,
  type DocType,
  type VendorContactDoc,
  vendorContactDocSchema,
  type Category,
} from "./models.js";

/** A request the pipeline refuses on business grounds (not a schema
 * failure) — api.ts maps it to a 400 with the code as `error`. */
export class RequestError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 400,
  ) {
    super(code);
  }
}

// All data is namespaced per restaurant workspace: restaurants/{rid}/….
export const restCol = (rid: string, name: string) =>
  getFirestore().collection("restaurants").doc(rid).collection(name);

const CONTAINERS = new Set(["case", "box", "bunch", "pack", "can"]);

/** Approval-time warning: a line's unit does not convert to its
 * ingredient's stock unit, so no stock or price was applied for it
 * (docs/us-market-readiness.md A9). The line itself carries `unitMismatch`. */
const UNIT_MISMATCH = "unit_mismatch";

/**
 * A line billed by the container with known pack contents becomes its
 * CONTENTS for stock math: "3 cases (24×400g) @ $38/case" → 28.8 kg at
 * $3.96/kg. Without pack info the line stays as billed.
 */
function contentTerms(li: LineItem): { qty: number; unit: LineItem["unit"]; unitPrice: number } {
  if (li.packQty && li.packUnit && CONTAINERS.has(li.unit)) {
    return {
      qty: li.qty * li.packQty,
      unit: li.packUnit,
      unitPrice: +(li.unitPrice / li.packQty).toFixed(4),
    };
  }
  return { qty: li.qty, unit: li.unit, unitPrice: li.unitPrice };
}

/** qty × unitPrice disagrees with the line total (2% or 5¢ tolerance —
 * receipts round in odd ways). */
const lineOff = (li: Pick<LineItem, "qty" | "unitPrice" | "total">): boolean => {
  const expected = +(li.qty * li.unitPrice).toFixed(2);
  return Math.abs(expected - li.total) > Math.max(0.05, expected * 0.02);
};

/**
 * Undo the decimal-separator misread: "3,000" kg or "26,140" €/u printed
 * with three decimals comes back from the model as 3000 / 26140 — a
 * value exactly 1000× too big. Only the arithmetic decides, never the
 * locale: a figure ≥ 1000 is divided by 1000 when that makes its own line
 * add up (qty × price = total), or — when the line math is consistent but
 * the lines sum to far more than the printed total — when it brings the
 * document back to the printed total's order of magnitude (×½ to ×2).
 * Repaired lines are flagged so the reviewer checks them against the image.
 */
function repairThousands(lineItems: LineItem[], statedTotal: number): { lineItems: LineItem[]; repaired: boolean } {
  let repaired = false;
  const lines = lineItems.map((li) => {
    if (!lineOff(li)) return li;
    for (const field of ["qty", "unitPrice", "total"] as const) {
      if (li[field] < 1000) continue;
      const fixed = { ...li, [field]: li[field] / 1000 };
      if (!lineOff(fixed)) {
        repaired = true;
        return { ...fixed, flagged: true };
      }
    }
    return li;
  });

  const sum = (ls: LineItem[]) => ls.reduce((s, l) => s + l.total, 0);
  // A printed total with more than 2 decimals ("1.307,50" read as 1.3075)
  // is itself the misread — the lines are not to blame.
  if (!(statedTotal > 0) || subCent(statedTotal) || sum(lines) <= statedTotal * 1.25) return { lineItems: lines, repaired };
  // Biggest lines first, until the sum is no longer above the printed total.
  const trial = [...lines];
  const order = trial.map((_, i) => i).sort((a, b) => trial[b].total - trial[a].total);
  let changed = false;
  for (const i of order) {
    if (sum(trial) <= statedTotal * 1.25) break;
    const li = trial[i];
    const field = li.qty >= 1000 ? "qty" : li.unitPrice >= 1000 ? "unitPrice" : null;
    if (!field) continue;
    trial[i] = { ...li, [field]: li[field] / 1000, total: +(li.total / 1000).toFixed(2), flagged: true };
    changed = true;
  }
  const ratio = statedTotal / sum(trial);
  if (changed && ratio >= 0.5 && ratio <= 2) return { lineItems: trial, repaired: true };
  return { lineItems: lines, repaired };
}

/** Money printed on a document never has more than two decimals. */
const subCent = (x: number): boolean => Math.abs(x * 100 - Math.round(x * 100)) > 1e-6;

/**
 * The opposite misread: "9.312,00" (a "." grouping thousands) read as
 * 9.312 — a value 1000× too SMALL. The tell is a grand total with a third
 * decimal. When ×1000 puts it in line with the lines (they were read
 * right), only the total is fixed; otherwise the lines were misread the
 * same way: those whose total has a third decimal are scaled, then — for
 * round thousands ("4.500,00" → 4.5) — the biggest remaining ones, until
 * the lines sit under the corrected total. Applied only when that lands.
 */
function repairThousandths(
  lines: LineItem[],
  statedTotal: number,
): { lineItems: LineItem[]; total: number; repaired: boolean } {
  const sum = (ls: LineItem[]) => ls.reduce((s, l) => s + l.total, 0);
  const fits = (total: number, ls: LineItem[]) => total >= sum(ls) * 0.98 && total <= sum(ls) * 1.25;
  const unchanged = { lineItems: lines, total: statedTotal, repaired: false };
  if (!(statedTotal > 0) || !subCent(statedTotal) || subCent(statedTotal * 1000)) return unchanged;
  const total = +(statedTotal * 1000).toFixed(2);
  if (fits(total, lines)) return { lineItems: lines, total, repaired: true };

  const scale = (li: LineItem): LineItem => ({
    ...li,
    unitPrice: +(li.unitPrice * 1000).toFixed(4),
    total: +(li.total * 1000).toFixed(2),
    flagged: true,
  });
  const trial = lines.map((li) => (subCent(li.total) ? scale(li) : li));
  const order = trial.map((_, i) => i).sort((a, b) => trial[b].total - trial[a].total);
  for (const i of order) {
    if (sum(trial) >= total / 1.25) break;
    if (trial[i].flagged || trial[i].total * 1000 > total) continue;
    trial[i] = scale(trial[i]);
  }
  return fits(total, trial) ? { lineItems: trial, total, repaired: true } : unchanged;
}

/**
 * Arithmetic validation stage: cross-check the model's numbers against
 * themselves. Cheap, deterministic, and catches most OCR misreads —
 * a wrong digit almost always breaks the math somewhere.
 * Returns warning codes and flags suspect lines (Triage highlights them).
 */
export function validateArithmetic(
  rawLineItems: LineItem[],
  rawTotal: number,
  // The printed totals block (#7), when the document prints one: the
  // real identity replaces the 0.98× / 1.25× heuristic.
  rawBlock?: TaxBlock,
): { lineItems: LineItem[]; total: number; warnings: string[]; block?: TaxBlock; subtotalRead?: number | null } {
  const warnings: string[] = [];
  const small = repairThousandths(rawLineItems, rawTotal);
  const statedTotal = small.total;
  // A total read 1000× too small took its block with it ("9.312,00" →
  // 9.312): the block's sub-cent figures are scaled back the same way.
  const scaled = rawBlock && statedTotal !== rawTotal ? scaleBlock(rawBlock) : rawBlock;
  const { lineItems, repaired } = repairThousands(small.lineItems, statedTotal);
  if (repaired || small.repaired) warnings.push("thousands_repaired");
  let anyLineOff = false;
  const checked = lineItems.map((li) => {
    const off = lineOff(li);
    if (off) anyLineOff = true;
    return off ? { ...li, flagged: true } : li;
  });
  if (anyLineOff) warnings.push("line_math");

  if (scaled && hasTaxBlock(scaled)) {
    // A misread subtotal the rest of the block contradicts is repaired
    // first, so neither the identity check nor the rate attribution (its
    // exempt group is subtotal − printed bases) trips on it.
    const repair = repairSubtotal(checked, statedTotal, scaled);
    if (repair.read !== undefined) warnings.push(SUBTOTAL_REPAIRED);
    const block = { ...repair.block, linePricesIncludeTax: linesAreGross(checked, repair.block, statedTotal) };
    for (const w of checkTaxBlock(checked, statedTotal, block)) if (!warnings.includes(w)) warnings.push(w);
    return { lineItems: checked, total: statedTotal, warnings, block, ...(repair.read !== undefined ? { subtotalRead: repair.read } : {}) };
  }
  const sum = +checked.reduce((s, l) => s + l.total, 0).toFixed(2);
  // Stated total may legitimately exceed the line sum (tax, delivery),
  // so only a total BELOW the line sum — or wildly above — is suspect.
  if (statedTotal > 0 && (statedTotal < sum * 0.98 || statedTotal > sum * 1.25)) {
    warnings.push("total_mismatch");
  }
  return { lineItems: checked, total: statedTotal, warnings };
}

/** The 1000×-too-small repair, applied to a block's sub-cent figures. */
function scaleBlock(block: TaxBlock): TaxBlock {
  const up = (x: number | null): number | null => (x != null && subCent(x) ? +(x * 1000).toFixed(2) : x);
  return {
    ...block,
    subtotal: up(block.subtotal),
    discount: up(block.discount),
    taxes: block.taxes.map((t) => ({ ...t, base: up(t.base), amount: up(t.amount) ?? t.amount })),
  };
}

type OcrPatch =
  | { status: "failed"; error: "not_a_document" | "unreadable" }
  | (Pick<InvoiceDoc, "docType" | "vendorName" | "vendorTaxId" | "invoiceDate" | "lineItems" | "total" | "warnings" | "printedFxRate"> &
      Partial<Pick<InvoiceDoc, "subtotal" | "subtotalRead" | "discount" | "taxes" | "linePricesIncludeTax" | "taxAttribution" | "payslip">> & {
      status: "needs_review";
      error: null;
      currency?: Currency;
    });

/**
 * Stages 1–3 as a pure decision: the OCR result → the invoice fields it
 * sets. Shared by the pipeline and the real-corpus prod seed, so seeded
 * documents are exactly what a scan would have stored.
 */
export function invoicePatchFromOcr(
  result: OcrResult,
  today: string = todayIn(null),
  // The restaurant's pack: its purchase-tax map drives the per-line rate
  // attribution. Absent = no attribution (the block is still checked).
  pack?: CountryPack,
): OcrPatch {
  if (result.notDocument) return { status: "failed", error: "not_a_document" };
  // No lines AND no printed total is nothing to review. A document read
  // right except its lines (a tiny ticket whose one line the model
  // skipped) goes to review with its total and a `no_lines` warning: the
  // reviewer adds the line or approves it as an expense — never a
  // made-up line that approval would turn into an ingredient.
  if (result.unreadable || (result.lineItems.length === 0 && !(result.total > 0))) {
    return { status: "failed", error: "unreadable" };
  }
  if (result.docType === "payslip" && result.payslip) return payslipPatch(result, result.payslip, today);
  const read: TaxBlock | undefined = hasTaxBlock(result)
    ? {
        subtotal: result.subtotal ?? null,
        discount: result.discount ?? null,
        taxes: result.taxes ?? [],
        linePricesIncludeTax: Boolean(result.linePricesIncludeTax),
      }
    : undefined;
  const checked = validateArithmetic(result.lineItems, result.total, read);
  const { total, warnings, block } = checked;
  let lineItems = checked.lineItems;
  let money: Partial<Pick<InvoiceDoc, "subtotal" | "subtotalRead" | "discount" | "taxes" | "linePricesIncludeTax" | "taxAttribution">> = {};
  if (block) {
    // Deterministic per-line rates, reconciled against the printed bases.
    // A rate map that postdates the document (rates change by law) is not
    // passed: only what the document itself says — rates printed on the
    // lines, a single printed rate — can attribute it.
    const rule = pack?.purchaseTax;
    const date = result.date ?? today;
    const stale = Boolean(rule?.validFrom && date < rule.validFrom);
    const attributed = attributeTaxRates(lineItems, block, stale ? undefined : rule);
    lineItems = attributed.lineItems;
    for (const w of attributed.warnings) if (!warnings.includes(w)) warnings.push(w);
    money = {
      subtotal: block.subtotal,
      // The model's misread subtotal, for the subtotal_repaired notice.
      ...(checked.subtotalRead !== undefined ? { subtotalRead: checked.subtotalRead } : {}),
      discount: block.discount,
      taxes: block.taxes,
      ...(block.linePricesIncludeTax ? { linePricesIncludeTax: true } : {}),
      ...(attributed.taxAttribution ? { taxAttribution: attributed.taxAttribution } : {}),
    };
  }
  // The model looked and could not tell → the reviewer must confirm the
  // currency (Triage highlights the header). A reply that simply did not
  // report one (older cassettes) is the base currency, no ceremony.
  if (result.currency === null) warnings.push("currency_assumed");
  if (lineItems.length === 0) warnings.push(NO_LINES);
  // Extraction-stage findings (ocr.ts: "vendor_unsure") ride along.
  for (const w of result.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
  return {
    status: "needs_review",
    docType: result.docType,
    vendorName: result.vendor,
    vendorTaxId: result.vendorTaxId ?? null,
    // A document with no readable date lands on the restaurant's today
    // (A4), not the server's — after 4 pm Pacific those differ.
    invoiceDate: result.date ?? today,
    ...(result.currency ? { currency: result.currency } : {}),
    printedFxRate: result.printedFxRate ?? null,
    lineItems,
    total,
    ...money,
    warnings,
    error: null,
  };
}

/**
 * A payslip's fields (#16): its figures, no lines, no vendor, no tax block
 * — there is nothing to cross-check but the figures themselves (ocr.ts
 * payslipWarnings). The date the expense lands on is the last day of the
 * period it covers (never after today), else the printed date, else today
 * (@teremu/shared payslipDate). `total` is the expense amount (employer
 * cost, else gross).
 */
function payslipPatch(result: OcrResult, payslip: NonNullable<OcrResult["payslip"]>, today: string): OcrPatch {
  return {
    status: "needs_review",
    docType: "payslip",
    vendorName: null,
    vendorTaxId: null,
    invoiceDate: payslipDate(payslip.period, result.date, today),
    ...(result.currency ? { currency: result.currency } : {}),
    printedFxRate: null,
    lineItems: [],
    total: result.total,
    payslip,
    warnings: [...(result.warnings ?? [])],
    error: null,
  };
}

/**
 * Personal data a payslip's ingestion may have left next to it (#16 —
 * figures only, docs/security.md), scrubbed wherever the document BECOMES
 * a payslip (OCR here, or the reviewer re-typing it — api.ts):
 * - the stored text an email's text layer or body was read from
 *   (`text.txt` — it names every employee). `email.textPath` goes only
 *   once the delete succeeded, so a failure can be retried;
 * - the email's subject and a batch file's name (both often carry a name);
 * - the message's ingest record (email/sync.ts): subject, preview, the
 *   classifier's hints and the attachments' file names.
 * The page images stay, under the same per-restaurant rules as any
 * document. Returns the invoice-doc patch; the rest is written here.
 */
export async function forgetPayslipText(ref: FirebaseFirestore.DocumentReference, inv: InvoiceDoc): Promise<Record<string, unknown>> {
  const patch: Record<string, unknown> = {};
  if (inv.email) {
    const { textPath, ...email } = inv.email;
    let textGone = !textPath;
    if (textPath) {
      try {
        await getStorage().bucket().file(textPath).delete({ ignoreNotFound: true });
        textGone = true;
      } catch (err) {
        logger.warn(`payslip ${ref.id}: could not delete its stored text`, err);
      }
    }
    patch.email = { ...email, subject: "", ...(textGone ? {} : { textPath }) };
    const ingest = ref.parent.parent?.collection("emailIngests").doc(`${inv.email.connectionId}_${inv.email.messageId}`);
    const snap = ingest ? await ingest.get() : null;
    if (ingest && snap?.exists) {
      const attachments = (snap.get("attachments") as { filename?: string }[] | undefined) ?? [];
      await ingest.update({
        subject: "",
        snippet: FieldValue.delete(),
        vendorHint: FieldValue.delete(),
        amountHint: FieldValue.delete(),
        ...(attachments.length ? { attachments: attachments.map((a) => ({ ...a, filename: "" })) } : {}),
      });
    }
  }
  if (inv.fileName) patch.fileName = FieldValue.delete();
  return patch;
}

/**
 * What an extraction is allowed to know about the restaurant: its
 * ingredient catalog (so "TOMATE 25#" lands on "Roma Tomatoes" instead
 * of spawning a near-duplicate), its own name (so the buyer printed in
 * the "cliente / bill to" box is never mistaken for the vendor), its base
 * currency (a prior) and its country pack — never more.
 */
async function extractionContext(rid: string): Promise<{ context: ExtractionContext; buyer: BuyerTaxIdState }> {
  const [catalogSnap, restaurantSnap] = await Promise.all([
    restCol(rid, "ingredients").limit(300).get(),
    getFirestore().collection("restaurants").doc(rid).get(),
  ]);
  // Archived ingredients are out of the hint list (merged ones are gone);
  // each alias rides along as an extra string and maps back to its name.
  // An alias rides along only while it is the strongest owner of its key
  // (never shadowing another ingredient's name).
  const live = catalogSnap.docs
    .map((d) => ({ id: d.id, ing: ingredientDocSchema.safeParse(d.data()) }))
    .flatMap(({ id, ing }) => (ing.success && ing.data.name && !ing.data.archived ? [{ id, ing: ing.data }] : []));
  const index = new IngredientIndex(live.map(({ id, ing }) => [id, ing] as const));
  const known: string[] = [];
  const aliasNames: Record<string, string> = {};
  const knownCategories: Record<string, Category> = {};
  for (const { id, ing } of live) {
    known.push(ing.name);
    knownCategories[ing.name] = ing.category;
    for (const a of ing.aliases ?? []) {
      if (!a || aliasNames[a] || index.ownerOf(a) !== id) continue;
      aliasNames[a] = ing.name;
      known.push(a);
    }
  }
  const context: ExtractionContext = {
    knownIngredients: known,
    ...(Object.keys(aliasNames).length ? { aliasNames } : {}),
    knownCategories,
    restaurantName: (restaurantSnap.get("name") as string | undefined) ?? null,
    baseCurrency: currencySchema.catch(DEFAULT_CURRENCY).parse(restaurantSnap.get("currency")),
    pack: packFor((restaurantSnap.get("country") as string | undefined) ?? null),
    timezone: (restaurantSnap.get("timezone") as string | undefined) ?? null,
  };
  // Not for the model: the pipeline's own guard on vendor ids.
  return { context, buyer: buyerTaxIdStateOf(restaurantSnap.get("buyerTaxIds"), restaurantSnap.get("buyerTaxIdSeen")) };
}

/**
 * Background OCR pipeline, in stages:
 *   1. classify — the model tags the image (receipt vs not a document)
 *   2. extract  — structured line items (zod-sanitized in ocr.ts)
 *   3. validate — deterministic arithmetic cross-checks (above)
 *   4. review   — a human approves in Triage; warnings guide their eye
 * Called by the Storage trigger, POST /invoices/:id/reprocess and email
 * ingestion (the `vision` path).
 */
export async function processInvoiceImage(
  rid: string,
  invoiceId: string,
  imagePaths: string[],
  // "vertex" for an emailed PDF/photo: its page images are Gmail user
  // data and must not reach the third-party default provider (Limited Use).
  backend: LlmBackend = "default",
  // False when the doc already has its thumbnail (a reprocess: same pages).
  withThumb = true,
  reread?: RereadGuard,
): Promise<ExtractionOutcome> {
  // The Triage thumbnail (#10) renders from page 1 while the model reads,
  // so it lands in seconds, not after OCR. storeThumb never throws.
  let thumbDone: Promise<unknown> = Promise.resolve();
  const outcome = await runExtraction(rid, invoiceId, async (context) => {
    // All pages of the document, in capture order — one extraction call.
    const buffers = await Promise.all(
      imagePaths.map(async (p) => (await getStorage().bucket().file(p).download())[0])
    );
    if (withThumb && buffers[0]) thumbDone = storeThumb(rid, invoiceId, buffers[0]);
    return extractInvoice(buffers.map((b) => b.toString("base64")), context, backend);
  }, { images: imagePaths }, reread);
  await thumbDone;
  return outcome;
}

/**
 * The same pipeline over TEXT — a PDF's own text layer or an email body
 * (docs/email-ingestion.md, the `text_layer` and `body` paths): exact
 * characters instead of a picture of them. From the OcrResult on, it is
 * the image pipeline.
 */
export async function processInvoiceText(rid: string, invoiceId: string, textPath: string, reread?: RereadGuard): Promise<ExtractionOutcome> {
  return runExtraction(rid, invoiceId, async (context) => {
    const [buffer] = await getStorage().bucket().file(textPath).download();
    return extractInvoiceFromText(buffer.toString("utf8"), context);
  }, { textPath }, reread);
}

/** The page images a document was stored with (none: an emailed one that never was). */
export const storedPages = (inv: Pick<InvoiceDoc, "imagePath" | "imagePaths">): string[] =>
  (inv.imagePaths?.length ? inv.imagePaths : [inv.imagePath]).filter(Boolean);

/**
 * What a fresh read decides again. It may see a different currency, so
 * every money decision derived from the old one goes with it; so do the
 * printed totals block (#7) and a payslip's figures (#16).
 */
export const rereadClears = () => ({
  currency: FieldValue.delete(),
  printedFxRate: FieldValue.delete(),
  fx: FieldValue.delete(),
  baseTotal: FieldValue.delete(),
  subtotal: FieldValue.delete(),
  discount: FieldValue.delete(),
  taxes: FieldValue.delete(),
  linePricesIncludeTax: FieldValue.delete(),
  taxAttribution: FieldValue.delete(),
  baseSubtotal: FieldValue.delete(),
  baseDiscount: FieldValue.delete(),
  payslip: FieldValue.delete(),
});

/**
 * Read a stored document again, the way it was first read: an emailed
 * document from its text (text_layer / body) or its page images, which
 * are Gmail data and go to Vertex, not the default provider (Limited
 * Use); a scan from its pages, rendering a thumbnail only for a document
 * without one. POST /invoices/:id/reprocess (after clearing rereadClears)
 * and scripts/reread-pending.ts (with a `reread` guard) both come here.
 */
export function readAgain(rid: string, invoiceId: string, inv: InvoiceDoc, reread?: RereadGuard): Promise<ExtractionOutcome> {
  if (inv.email?.textPath && inv.extraction !== "vision") return processInvoiceText(rid, invoiceId, inv.email.textPath, reread);
  return processInvoiceImage(rid, invoiceId, storedPages(inv), inv.email ? "vertex" : "default", inv.thumbReady !== true, reread);
}

/** How an extraction ended: a reviewable draft, a bank statement, an
 * unusable read, a model / storage error, or (re-read mode only) the
 * document changed while it was being read. */
export type ExtractionOutcome = "read" | "statement" | "unreadable" | "not_a_document" | "error" | "changed";

/**
 * Re-read mode (scripts/reread-pending.ts): a document a person may be
 * reviewing is read again in place. Only a reviewable read is written,
 * in one transaction, clearing rereadClears, and only while the guard
 * still holds for the stored document (not approved, not edited in the
 * meantime). Anything else leaves the document exactly as it was: no
 * `processing`, no `failed`, never routed to the statement reader or
 * discarded, no scan charged or refunded.
 */
export type RereadGuard = (current: InvoiceDoc) => boolean;

/** What a document was read from — what its statement reader reads again if it is one. */
type ExtractionSource = { images: string[] } | { textPath: string };

/**
 * The classifier read the restaurant's own bank statement (docs/bank-feeds.md
 * §The monthly loop, step 2): never a scan — the scan comes back — and the
 * statement reader takes it (queued, read in the background), on the
 * statements' own allowance. The document stays in Triage as a pointer to
 * /bank (`failed`, error `bank_statement`), or `bank_statement_limit` when
 * the allowance is spent. It is deleted with its pages only once the
 * statement is saved; an unsaved statement (failed, deleted, expired)
 * hands it back as `bank_statement_expired`, re-readable. "Read it as an
 * invoice" (POST /invoices/:id/reprocess { asInvoice }) sets
 * `notBankStatement` and it is never routed again.
 */
async function routeStatement(rid: string, ref: FirebaseFirestore.DocumentReference, source: ExtractionSource): Promise<void> {
  await refundScan(rid, ref.id);
  const inv = (await ref.get()).data() as InvoiceDoc | undefined;
  const material = inv?.imageHashes?.length ? inv.imageHashes : "images" in source ? source.images : [source.textPath];
  const fileHash = createHash("sha256").update(JSON.stringify(material)).digest("hex");
  let error = "bank_statement";
  let statementId: string | null = null;
  try {
    statementId = await createRoutedStatement(rid, ref.id, source, fileHash);
  } catch (err) {
    if (err instanceof RequestError && err.code === "bank_ai_limit") error = "bank_statement_limit";
    else {
      logger.error(`invoice ${ref.id}: bank statement read failed`, err);
      error = "processing";
    }
  }
  await ref.update({
    status: "failed",
    error,
    ...(statementId ? { bankStatementId: statementId } : {}),
    vendorNamePrinted: FieldValue.delete(),
  });
}

async function runExtraction(
  rid: string,
  invoiceId: string,
  extract: (context: ExtractionContext) => Promise<OcrResult>,
  source: ExtractionSource,
  reread?: RereadGuard,
): Promise<ExtractionOutcome> {
  const ref = restCol(rid, "invoices").doc(invoiceId);
  try {
    const { context, buyer } = await extractionContext(rid);
    if ((await ref.get()).get("notBankStatement") === true) context.notBankStatement = true;
    const result = await extract(context);
    if (result.bankStatement) {
      // An old document is never routed by a re-read: a person decides.
      if (!reread) await routeStatement(rid, ref, source);
      return "statement";
    }
    const patch = invoicePatchFromOcr(result, todayIn(context.timezone), context.pack);
    // A re-read keeps the old draft unless the new one is reviewable.
    if (reread && patch.status !== "needs_review") return patch.error;
    // The restaurant's own tax id, as its documents print it in the buyer
    // block: learned here (from two vendors, never a contact's id), and
    // never kept as a vendor's.
    const review = patch.status === "needs_review" ? patch : null;
    const needContacts = Boolean(result.buyerTaxId) || Boolean(review?.vendorTaxId);
    const contacts = needContacts ? await contactsForMatch(rid) : [];
    const buyerTaxIds = contacts
      ? await rememberBuyerTaxId(rid, review ? result.buyerTaxId : null, review?.vendorName ? vendorKey(review.vendorName) : "", buyer, contacts)
      : buyer.ids;
    if (review && isBuyerTaxId(review.vendorTaxId, buyerTaxIds)) review.vendorTaxId = null;
    const inv = (await ref.get()).data() as InvoiceDoc | undefined;
    // An emailed "document" the model says is no document means the
    // classifier was wrong — the owner should not have to clean that up:
    // it leaves Triage on its own, and its scan comes back.
    if (inv?.source === "email" && patch.status === "failed" && patch.error === "not_a_document") {
      await ref.update({ ...patch, status: "discarded", vendorNamePrinted: FieldValue.delete() });
      await refundScan(rid, invoiceId);
      return patch.error;
    }
    // The printed tax id names a known vendor: the document takes that
    // vendor's name (#8) — before the duplicate check, which compares
    // vendors. Every path (scan, email, batch, share) lands here.
    let printedName: string | null = null;
    if (patch.status === "needs_review" && patch.vendorTaxId && contacts) {
      const canonical = await canonicalVendorName(rid, patch, buyerTaxIds, contacts);
      if (canonical) {
        printedName = patch.vendorName;
        patch.vendorName = canonical;
      }
    }
    if (patch.status === "needs_review" && inv) {
      // Set at ingest, not by the model: an emailed PDF longer than the page cap.
      if (inv.warnings.includes(PAGES_TRUNCATED)) patch.warnings.push(PAGES_TRUNCATED);
      const twins = await possibleDuplicates(rid, invoiceId, { ...patch, vendorNamePrinted: printedName });
      if (twins.found) {
        patch.warnings.push(POSSIBLE_DUPLICATE);
        // Both directions: a twin still waiting for review is flagged too.
        await Promise.all(twins.pending.map((t) => t.ref.update({ warnings: FieldValue.arrayUnion(POSSIBLE_DUPLICATE) })));
      }
    }
    // A payslip keeps its figures and nothing else (#16).
    const forget = patch.status === "needs_review" && patch.docType === "payslip" && inv ? await forgetPayslipText(ref, inv) : {};
    const write = {
      ...patch,
      // A reprocess that no longer renames (or fails) drops the old printed name.
      vendorNamePrinted: printedName ?? FieldValue.delete(),
      // A reprocess that repairs nothing drops an earlier repair's note.
      ...(patch.status === "needs_review" && patch.subtotalRead !== undefined ? {} : { subtotalRead: FieldValue.delete() }),
      ...forget,
    };
    if (reread) {
      const written = await getFirestore().runTransaction(async (tx) => {
        const current = await tx.get(ref);
        if (!current.exists || !reread(current.data() as InvoiceDoc)) return false;
        tx.update(ref, { ...rereadClears(), ...write });
        return true;
      });
      if (!written) return "changed";
    } else await ref.update(write);
    if (patch.status === "needs_review") {
      logger.info(
        `Invoice ${invoiceId} digitized for ${rid}: ${patch.lineItems.length} items` +
          (patch.warnings.length ? ` (warnings: ${patch.warnings.join(", ")})` : "")
      );
    }
    return patch.status === "needs_review" ? "read" : patch.error;
  } catch (err) {
    logger.error(`OCR failed for invoice ${invoiceId}`, err);
    if (reread) return "error";
    try {
      await ref.update({ status: "failed", error: "processing", vendorNamePrinted: FieldValue.delete() });
    } catch {
      // The doc can be gone by the time this queued event runs (the test
      // suite clears Firestore between tests; a deploy could too). An
      // unhandled rejection here kills the whole functions instance —
      // there is nothing left to mark failed, so just log it.
      logger.warn(`invoice ${invoiceId} vanished before its failure could be recorded`);
    }
    return "error";
  }
}

const POSSIBLE_DUPLICATE = "possible_duplicate";
/** The document's total was read but none of its lines (invoicePatchFromOcr). */
const NO_LINES = "no_lines";
const PAGES_TRUNCATED = "pages_truncated";

/**
 * The same invoice arriving twice — emailed AND photographed, or two
 * inboxes — is invisible before OCR (different bytes). After it: same
 * vendor, same date, total within 2%, not discarded. A warning for the
 * reviewer's eye, never a block. `found`: the new document has a twin;
 * `pending`: twins still waiting for review (they get flagged too — an
 * approved one is past the point where a warning helps).
 */
async function possibleDuplicates(
  rid: string,
  invoiceId: string,
  patch: Extract<ReturnType<typeof invoicePatchFromOcr>, { status: "needs_review" }> & { vendorNamePrinted?: string | null },
): Promise<{ found: boolean; pending: FirebaseFirestore.QueryDocumentSnapshot[] }> {
  if (patch.docType === "payslip") return payslipTwins(rid, invoiceId, patch.payslip);
  if (!patch.vendorName || !patch.invoiceDate || !patch.total) return { found: false, pending: [] };
  const snap = await restCol(rid, "invoices").where("invoiceDate", "==", patch.invoiceDate).limit(50).get();
  const twins = snap.docs.filter((d) => d.id !== invoiceId && isTwin(patch, d.data() as InvoiceDoc));
  return { found: twins.length > 0, pending: twins.filter((d) => d.get("status") === "needs_review") };
}

/**
 * A payslip has no vendor to compare: the same payroll twice is the same
 * period with the same employer cost (±0.5 %), approved or waiting.
 * Equality on docType only — the automatic single-field index.
 */
async function payslipTwins(
  rid: string,
  invoiceId: string,
  figures: InvoiceDoc["payslip"],
): Promise<{ found: boolean; pending: FirebaseFirestore.QueryDocumentSnapshot[] }> {
  const cost = figures?.employerCost ?? null;
  if (!figures?.period || !(cost && cost > 0)) return { found: false, pending: [] };
  const snap = await restCol(rid, "invoices").where("docType", "==", "payslip").limit(200).get();
  const twins = snap.docs.filter((d) => {
    const other = d.data() as InvoiceDoc;
    const otherCost = other.payslip?.employerCost ?? null;
    return (
      d.id !== invoiceId &&
      (other.status === "approved" || other.status === "needs_review") &&
      other.payslip?.period === figures.period &&
      otherCost != null &&
      Math.abs(otherCost - cost) <= cost * 0.005
    );
  });
  return { found: twins.length > 0, pending: twins.filter((d) => d.get("status") === "needs_review") };
}

/**
 * Two documents that look like the same paper scanned twice: same vendor,
 * same total (2 % / 5 ¢), and the SAME KIND — a credit memo dated the day
 * of its invoice for the full amount is the refund, not a repeat (A8).
 * Pure; the date match is the Firestore query's job.
 */
export function isTwin(
  doc: { vendorName: string | null; vendorNamePrinted?: string | null; total: number | null; docType?: DocType },
  other: Pick<InvoiceDoc, "status" | "vendorName" | "vendorNamePrinted" | "total" | "docType">,
): boolean {
  if (!doc.vendorName || !doc.total || !other.vendorName || other.total == null) return false;
  if (!(other.status === "needs_review" || other.status === "approved")) return false;
  if ((doc.docType ?? "invoice") !== (other.docType ?? "invoice")) return false;
  // A vendor is the name it is filed under OR the one printed (a tax id
  // match renamed one copy and not, say, an older one).
  const keys = (d: { vendorName: string | null; vendorNamePrinted?: string | null }) =>
    [d.vendorName, d.vendorNamePrinted].flatMap((n) => (n ? [vendorKey(n)] : []));
  const theirs = keys(other);
  return keys(doc).some((k) => theirs.includes(k)) && Math.abs(other.total - doc.total) <= Math.max(0.05, doc.total * 0.02);
}

/**
 * Whether a document dated `docDate` may roll this ingredient's price
 * (docs/client-feedback-2026-11-plan.md #14): no price yet, a price with
 * no document date (typed by hand, or set before `lastPriceDate`
 * existed — the old behaviour: the invoice wins), or a document at least
 * as recent as the one the price came from. Pure.
 */
export function priceMovesForward(docDate: string, ing: Pick<IngredientDoc, "lastUnitPrice" | "lastPriceDate">): boolean {
  if (ing.lastUnitPrice == null || !ing.lastPriceDate) return true;
  return docDate >= ing.lastPriceDate;
}

/** The money side of an approval — see docs/multi-currency.md. */
export interface ApprovalMoney {
  /** The restaurant's base currency (read server-side, never from the client). */
  base: Currency;
  /** Document currency as confirmed by the reviewer; absent = base. */
  currency?: Currency;
  /** The reviewer's rate decision; required iff the document is foreign AND priced. */
  fx?: Omit<FxDecision, "pickedBy">;
  /** Who approved — stamped onto `fx.pickedBy`. */
  uid: string;
}

/**
 * Decide whether a document needs a rate, and which. Pure, so the rule
 * ("foreign + priced ⇒ fx required; same-currency ⇒ fx forbidden") is
 * testable without Firestore. Returns the decision to freeze, or null
 * for a same-currency (or unpriced foreign) document.
 */
export function resolveFx(money: ApprovalMoney, lineItems: LineItem[]): FxDecision | null {
  const currency = money.currency ?? money.base;
  const foreign = currency !== money.base;
  if (!foreign) {
    if (money.fx) throw new RequestError("fx_not_applicable");
    return null;
  }
  if (!hasPricedLines(lineItems)) return null; // nothing to convert
  if (!money.fx) throw new RequestError("fx_required");
  return { ...money.fx, pickedBy: money.uid };
}

/** Most conflict notes a contact keeps — enough to see the pattern. */
const MAX_TAXID_CONFLICTS = 10;

/**
 * What an approved document's vendor tax id changes on the vendor's
 * contact (docs/client-feedback-2026-11-plan.md #8), pure: the first id
 * wins; a different one later is a note (`taxIdConflicts`, shown on the
 * vendor page), never an overwrite; the same id, or a note already taken,
 * changes nothing. null = no write.
 */
export function vendorTaxIdPatch(
  contact: Pick<VendorContactDoc, "taxId" | "taxIdConflicts"> | undefined,
  taxId: string | null | undefined,
  invoiceId: string,
): Partial<VendorContactDoc> | null {
  if (!taxId) return null;
  if (!contact?.taxId) return { taxId };
  if (sameTaxId(contact.taxId, taxId)) return null;
  const notes = contact.taxIdConflicts ?? [];
  if (notes.some((c) => sameTaxId(c.taxId, taxId)) || notes.length >= MAX_TAXID_CONFLICTS) return null;
  return { taxIdConflicts: [...notes, { taxId, invoiceId }] };
}

/**
 * Pure: the vendor tax id an approval may file — the one OCR read, and
 * only while it plausibly belongs to the approved vendor. Not when OCR
 * flagged the vendor (`vendor_unsure` — the id sat next to a party we
 * rejected); not when the reviewer renamed the vendor away from what OCR
 * read (the id is the other name's). An id read for both parties never
 * gets here (ocr.ts resolveVendor drops it).
 */
export function taxIdToFile(
  ocr: Pick<InvoiceDoc, "vendorName" | "vendorTaxId" | "warnings">,
  approvedVendorName: string | null,
): string | null {
  const taxId = ocr.vendorTaxId;
  if (!taxId || !approvedVendorName || !ocr.vendorName) return null;
  if (ocr.warnings.includes(VENDOR_UNSURE)) return null;
  if (vendorKey(ocr.vendorName) !== vendorKey(approvedVendorName)) return null;
  return taxId;
}

/** Longest contact name the contacts route accepts (vendorContactSchema). */
const CONTACT_NAME_MAX = 80;

/**
 * A vendor's contact document: under its vendor key, else under the pre-B1
 * legacy key (normalizeName, legal suffix kept) it may still live under.
 * `get` lets a
 * transaction do the reads. Returns the existing snapshot, or the
 * (missing) one at the vendor key.
 */
export async function findVendorContact(
  rid: string,
  vendorName: string,
  opts: { get?: (ref: FirebaseFirestore.DocumentReference) => Promise<FirebaseFirestore.DocumentSnapshot> } = {},
): Promise<FirebaseFirestore.DocumentSnapshot> {
  const get = opts.get ?? ((ref) => ref.get());
  const contacts = restCol(rid, "vendorContacts");
  const key = vendorKey(vendorName);
  const snap = await get(contacts.doc(key));
  if (snap.exists) return snap;
  const legacy = normalizeName(vendorName);
  if (legacy && legacy !== key) {
    const old = await get(contacts.doc(legacy));
    if (old.exists) return old;
  }
  return snap;
}

/** File an approved document's vendor tax id on its contact
 * (vendorTaxIdPatch), read and written in one transaction so two
 * approvals for the same vendor cannot both "win" first. */
export async function fileVendorTaxId(
  rid: string,
  vendorName: string | null,
  taxId: string | null | undefined,
  invoiceId: string,
): Promise<void> {
  if (!vendorName || !taxId || !vendorKey(vendorName)) return;
  await getFirestore().runTransaction(async (tx) => {
    // The restaurant's own id is never a vendor's — read now, so a document
    // that sat in Triage since before the id was learned is caught too.
    const restaurant = await tx.get(getFirestore().collection("restaurants").doc(rid));
    if (isBuyerTaxId(taxId, buyerTaxIdStateOf(restaurant.get("buyerTaxIds"), null).ids)) return;
    const snap = await findVendorContact(rid, vendorName, { get: (ref) => tx.get(ref) });
    const parsed = vendorContactDocSchema.partial().safeParse(snap.data() ?? {});
    const patch = vendorTaxIdPatch(snap.exists && parsed.success ? parsed.data : undefined, taxId, invoiceId);
    if (!patch) return;
    tx.set(
      snap.ref,
      snap.exists ? patch : { name: vendorName.trim().slice(0, CONTACT_NAME_MAX), email: null, phone: null, ...patch },
      { merge: true },
    );
  });
}

/** Most buyer tax ids a restaurant remembers: its own CIF in a few
 * spellings, a second company for a second location — and a cap on what a
 * misread can poison. */
export const MAX_BUYER_TAX_IDS = 10;
/** Distinct vendors whose documents must print an id on the buyer side
 * before it is learned: one vendor's swapped-ids reply (its own id read
 * as the buyer's) can never teach it, however often it repeats. */
export const BUYER_TAX_ID_VENDORS = 2;
/** Most ids waiting for a second vendor (`buyerTaxIdSeen`). */
export const MAX_PENDING_BUYER_TAX_IDS = 20;

/** What a restaurant knows of its own tax id (restaurants/{rid}):
 * `buyerTaxIds` learned, `buyerTaxIdSeen` id → vendor keys that printed it
 * on the buyer side so far. Nothing the owner enters or sees. */
export interface BuyerTaxIdState {
  ids: string[];
  seen: Record<string, string[]>;
}

/** The stored state, tolerating anything malformed. */
function buyerTaxIdStateOf(ids: unknown, seen: unknown): BuyerTaxIdState {
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : []);
  const pending: Record<string, string[]> = {};
  if (seen && typeof seen === "object" && !Array.isArray(seen)) {
    for (const [k, v] of Object.entries(seen as Record<string, unknown>)) pending[k] = strings(v);
  }
  return { ids: strings(ids), seen: pending };
}

/** Pure: is this id one the restaurant's own documents printed as the buyer's? */
export function isBuyerTaxId(taxId: string | null | undefined, buyerTaxIds: string[]): boolean {
  return Boolean(taxId) && buyerTaxIds.some((b) => sameTaxId(b, taxId));
}

/**
 * Pure: the state after a document that printed `read` on the restaurant's
 * side (ocr.ts resolveVendor ownTaxId), from the vendor keyed `vendor`.
 * The id is learned once BUYER_TAX_ID_VENDORS distinct vendors printed it
 * there; until then it waits in `seen`. Never learned: an id a vendor
 * contact holds (it is that vendor's), one already learned, or with no
 * vendor to count. null = nothing to write.
 */
export function learnBuyerTaxId(
  state: BuyerTaxIdState,
  read: string | null | undefined,
  vendor: string,
  contactTaxIds: (string | null | undefined)[],
): BuyerTaxIdState | null {
  if (!read || !vendor || isBuyerTaxId(read, state.ids)) return null;
  if (contactTaxIds.some((t) => sameTaxId(t, read))) return null;
  const existing = Object.keys(state.seen).find((k) => sameTaxId(k, read));
  const key = existing ?? normalizeTaxId(read);
  const vendors = state.seen[key] ?? [];
  if (vendors.includes(vendor)) return null;
  const nextVendors = [...vendors, vendor];
  if (nextVendors.length >= BUYER_TAX_ID_VENDORS) {
    if (state.ids.length >= MAX_BUYER_TAX_IDS) return null;
    const { [key]: _learned, ...rest } = state.seen;
    return { ids: [...state.ids, read], seen: rest };
  }
  if (!existing && Object.keys(state.seen).length >= MAX_PENDING_BUYER_TAX_IDS) return null;
  return { ids: state.ids, seen: { ...state.seen, [key]: nextVendors } };
}

/** Apply learnBuyerTaxId and store the result. Returns the learned ids to
 * guard with. Never throws: a failed write only loses the learning. */
async function rememberBuyerTaxId(
  rid: string,
  read: string | null | undefined,
  vendor: string,
  state: BuyerTaxIdState,
  contacts: ContactForMatch[],
): Promise<string[]> {
  const next = learnBuyerTaxId(state, read, vendor, contacts.map((c) => c.taxId));
  if (!next) return state.ids;
  try {
    await getFirestore().collection("restaurants").doc(rid).update({ buyerTaxIds: next.ids, buyerTaxIdSeen: next.seen });
  } catch (err) {
    logger.warn(`could not remember a buyer tax id for ${rid}`, err);
    return state.ids;
  }
  return next.ids;
}

/** The owner typed this id for a vendor (PUT /vendor-contacts): their word
 * wins over what extraction learned, so it stops counting as the
 * restaurant's own — learned or pending. */
export async function forgetBuyerTaxId(rid: string, taxId: string): Promise<void> {
  const ref = getFirestore().collection("restaurants").doc(rid);
  await getFirestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const state = buyerTaxIdStateOf(snap.get("buyerTaxIds"), snap.get("buyerTaxIdSeen"));
    const ids = state.ids.filter((b) => !sameTaxId(b, taxId));
    const seen = Object.fromEntries(Object.entries(state.seen).filter(([k]) => !sameTaxId(k, taxId)));
    if (ids.length === state.ids.length && Object.keys(seen).length === Object.keys(state.seen).length) return;
    tx.update(ref, { buyerTaxIds: ids, buyerTaxIdSeen: seen });
  });
}

/** A vendor contact as the tax id match reads it: its doc id and fields. */
export interface ContactForMatch {
  key: string;
  name: string;
  taxId?: string | null;
}

/**
 * Pure: the vendor a document's tax id names (docs/client-feedback-2026-
 * 11-plan.md #8). The id is printed on the invoice and is the vendor's
 * real identity, so when exactly one contact holds it (sameTaxId: case,
 * punctuation and an "ES" prefix aside) and the printed name is not a
 * vendor the restaurant already knows, the document takes that contact's
 * name — "FRUTAS PACO S.L." read off the page files under "Frutas Paco".
 * Returns that name, or null to keep what OCR read:
 * - no id read, or no contact holds it;
 * - the id is the restaurant's own (`buyerTaxIds`): a vendor block that
 *   printed it was misread;
 * - two contacts hold it (the vendor page's "same tax id" hint): which one
 *   is meant is the owner's call;
 * - the printed name is a known vendor in its own right — it has its own
 *   contact (with or without an id; a different id is noted at approval,
 *   vendorTaxIdPatch) or approved documents under its key
 *   (`approvedKeys`): never a silent move between two known vendors; the
 *   vendor page's "same tax id" hint shows the pair;
 * - the contact's name is already the name read.
 */
export function vendorByTaxId(
  contacts: ContactForMatch[],
  read: { vendorName: string | null; vendorTaxId?: string | null },
  buyerTaxIds: string[] = [],
  approvedKeys: ReadonlySet<string> = new Set(),
): string | null {
  const taxId = read.vendorTaxId;
  if (!taxId || isBuyerTaxId(taxId, buyerTaxIds)) return null;
  const holders = contacts.filter((c) => c.name.trim() && sameTaxId(c.taxId, taxId));
  if (new Set(holders.map((c) => c.key)).size !== 1) return null;
  const match = holders[0];
  if (read.vendorName) {
    const readKey = vendorKey(read.vendorName);
    // The contact the read name already has: its vendor key, else the
    // pre-B1 legacy key (findVendorContact's order).
    const own =
      contacts.find((c) => c.key === readKey) ?? contacts.find((c) => c.key === normalizeName(read.vendorName!));
    if (own && own.key !== match.key) return null;
    if (!own && readKey !== vendorKey(match.name) && approvedKeys.has(readKey)) return null;
    if (match.name.trim() === read.vendorName.trim()) return null;
  }
  return match.name.trim();
}

/** Upper bound on the contacts read for the tax id match — far above any
 * restaurant's real vendor count, so a runaway collection stays cheap. */
const MAX_CONTACTS_FOR_MATCH = 1000;
/** Upper bound on the approved documents read for their vendor keys. */
const MAX_APPROVED_FOR_MATCH = 3000;

/** The restaurant's contacts as the match and the learning read them;
 * null when the read failed (both are then skipped — never guessed). */
async function contactsForMatch(rid: string): Promise<ContactForMatch[] | null> {
  try {
    const snap = await restCol(rid, "vendorContacts").select("name", "taxId").limit(MAX_CONTACTS_FOR_MATCH).get();
    return snap.docs.map((d) => ({
      key: d.id,
      name: typeof d.get("name") === "string" ? (d.get("name") as string) : "",
      taxId: typeof d.get("taxId") === "string" ? (d.get("taxId") as string) : null,
    }));
  } catch (err) {
    logger.warn(`vendor contacts read failed for ${rid} (tax id match skipped)`, err);
    return null;
  }
}

/** vendorByTaxId over the stored contacts; the approved-history read only
 * happens when a rename is on the table. Never throws: a failed read
 * keeps the name OCR read. */
async function canonicalVendorName(
  rid: string,
  read: { vendorName: string | null; vendorTaxId?: string | null },
  buyerTaxIds: string[],
  contacts: ContactForMatch[],
): Promise<string | null> {
  const candidate = vendorByTaxId(contacts, read, buyerTaxIds);
  if (!candidate || !read.vendorName || vendorKey(read.vendorName) === vendorKey(candidate)) return candidate;
  try {
    const snap = await restCol(rid, "invoices").where("status", "==", "approved").select("vendorName").limit(MAX_APPROVED_FOR_MATCH).get();
    const approvedKeys = new Set(
      snap.docs.flatMap((d) => (typeof d.get("vendorName") === "string" ? [vendorKey(d.get("vendorName") as string)] : [])),
    );
    return vendorByTaxId(contacts, read, buyerTaxIds, approvedKeys);
  } catch (err) {
    logger.warn(`vendor tax id match failed for ${rid} (name kept as read)`, err);
    return null;
  }
}

/** Clears the base twins of a block (a same-currency approval, or a
 * document without a block). */
const NO_BASE_BLOCK = { baseSubtotal: FieldValue.delete(), baseDiscount: FieldValue.delete() };
/** Clears a dropped block itself (approval re-summed the lines). */
const NO_BLOCK = {
  subtotal: FieldValue.delete(),
  discount: FieldValue.delete(),
  taxes: FieldValue.delete(),
  linePricesIncludeTax: FieldValue.delete(),
  taxAttribution: FieldValue.delete(),
};

/**
 * Approve a reviewed invoice in one transaction (refused with 409
 * `already_approved` when the document is already approved):
 * - match/create the user's ingredients by normalized name
 * - roll prices (prev <- last, last <- new) for vendor-change alerts
 * - add purchased qty to the Theoretical Pantry
 * - if the document is in a foreign currency, freeze the rate and write
 *   the base amounts next to the printed ones (fx/convert.ts) — the
 *   pantry roll only ever sees base numbers
 */
export async function approveInvoice(
  rid: string,
  invoiceId: string,
  vendorName: string | null,
  invoiceDate: string | null,
  lineItems: LineItem[],
  docType: DocType = "invoice",
  money: ApprovalMoney,
  // The vendor tax id to file on the contact (taxIdToFile decides; the
  // caller has the OCR read in hand). null/absent = nothing to file.
  vendorTaxId: string | null = null,
  // The reviewer's corrections to the printed totals block (#7), from the
  // detail page's breakdown card, and the tax they typed when the read
  // found none. Absent = keep what OCR read.
  reviewer: { total?: number; subtotal?: number; taxes?: ReviewerTax[] } = {},
  // The restaurant's pack: the kind of a typed tax and the rate map that
  // attributes it to the lines. Absent = "vat", no category map.
  pack?: CountryPack,
): Promise<InvoiceDoc> {
  const db = getFirestore();
  const now = Date.now();
  const ingredients = restCol(rid, "ingredients");
  // Delivery notes (albaranes) approve as reconciliation-only records:
  // the matching factura carries the money and the stock — applying
  // both would double-count everything.
  const applyEffects = docType !== "delivery_note";
  // A credit memo takes stock back out and never rolls a price: the
  // vendor crediting a short case is not a new price for the case (A8).
  const credit = docType === "credit_memo";
  let unitMismatches = 0;
  // The document's own date, for the price roll's order (no date read =
  // today: it is the newest thing the reviewer has).
  const docDate = invoiceDate ?? new Date(now).toISOString().slice(0, 10);
  const fx = resolveFx(money, lineItems);
  const currency = money.currency ?? money.base;

  // The document as OCR read it: its printed totals block (#7) survives
  // approval — the reviewer corrects lines, not the paper.
  const [ingredientsSnap, ocrSnap] = await Promise.all([ingredients.get(), restCol(rid, "invoices").doc(invoiceId).get()]);
  // Not in this restaurant: a 404, not the write's NOT_FOUND as a 500.
  if (!ocrSnap.exists) throw new RequestError("invoice not found", 404);
  const ocrDoc = ocrSnap.data() as InvoiceDoc | undefined;
  // Approving twice would add the stock (and roll the prices) twice.
  // Checked again inside the transaction below, against a concurrent approval.
  if (ocrDoc?.status === "approved") throw new RequestError("already_approved", 409);
  // The tax the reviewer typed because the read missed it becomes the
  // document's block — the rule Triage previewed (@teremu/shared
  // withReviewerTaxes) — and its rates are attributed to the lines like a
  // printed block's, so a ticket's prices roll net. Only while approval
  // keeps it: a typed tax the lines contradict is dropped whole, rates
  // included (else a ticket would roll net of a tax nobody stored). A
  // delivery note carries no money: nothing typed applies.
  const typedSum = roundCents(lineItems.reduce((s, l) => s + l.total, 0));
  const reviewed =
    ocrDoc && docType !== "delivery_note"
      ? withReviewerTaxes(ocrDoc, typedSum, reviewer.taxes, pack?.purchaseTax?.kind ?? "vat", reviewer.total)
      : null;
  let blockDoc = ocrDoc;
  if (ocrDoc && reviewed && keepsTaxBlock(reviewed, typedSum, { total: reviewer.total, subtotal: reviewer.subtotal }).keep) {
    const rule = pack?.purchaseTax;
    const stale = Boolean(rule?.validFrom && (invoiceDate ?? todayIn(null)) < rule.validFrom);
    const attributed = attributeTaxRates(lineItems, reviewed, stale ? undefined : rule);
    lineItems = attributed.lineItems;
    blockDoc = { ...ocrDoc, ...reviewed, taxAttribution: attributed.taxAttribution };
  }
  const gross = Boolean(blockDoc?.linePricesIncludeTax && hasTaxBlock(blockDoc));
  // Tiered lookup — nameKey, then folded name, then learned alias
  // (docs/architecture.md §Ingredient identity, shared/src/identity.ts).
  type Known = { id: string; data: IngredientDoc };
  const byId = new Map<string, Known>();
  const index = new IngredientIndex();
  ingredientsSnap.forEach((d) => {
    // Validated read: a malformed doc is skipped, not propagated.
    const parsed = ingredientDocSchema.safeParse(d.data());
    if (!parsed.success) return;
    byId.set(d.id, { id: d.id, data: parsed.data });
    index.add(d.id, parsed.data);
  });

  // Every write lands in ONE transaction that re-reads the status first
  // (below): of two approvals racing, only one applies its effects.
  const writes: ((tx: FirebaseFirestore.Transaction) => void)[] = [];
  const resolved: LineItem[] = [];

  // Base amounts are computed ONCE, here, by fx/convert.ts — any base
  // figures the client sent are discarded first (never trusted).
  const cleaned = lineItems.map(
    ({ flagged: _flagged, unitMismatch: _um, categorySuspect: _cs, baseUnitPrice: _bu, baseTotal: _bt, ...rest }) => rest,
  );
  const priced = fx ? convertInvoice(cleaned, fx.rate).lineItems : cleaned;

  for (const raw of priced) {
    // Validation flags were stripped above — approved numbers are
    // human-verified — and the pairing is normalized so data AT REST
    // upholds the invariant (approve bodies come from client edits;
    // lineItemSchema deliberately doesn't refine the pairing, a crossed
    // pair degrades to null here).
    const li: LineItem = {
      ...raw,
      subcategory: pairSubcategory(raw.category ?? "other", raw.subcategory),
    };
    const key = normalizeName(li.name);
    const fold = foldName(li.name);
    // 1. The reviewer linked this line to an ingredient in triage: honor
    //    it and remember the vendor's spelling as an alias (the line keeps
    //    its printed name). 2. Name lookup. 3. Create.
    let existing: Known | undefined;
    let learnAlias: string | null = null;
    if (li.ingredientId) {
      existing = byId.get(li.ingredientId);
      if (!existing) {
        logger.warn("approve: unknown ingredientId, matching by name", { rid, invoiceId, ingredientId: li.ingredientId });
      } else if (fold) {
        const owner = index.ownerOf(fold);
        if (!owner) learnAlias = fold;
        else if (owner !== existing.id) {
          // The spelling already names another ingredient: link this
          // line, but never let one key point at two ingredients.
          logger.info("approve: alias belongs to another ingredient", { rid, invoiceId, alias: fold, owner });
        }
      }
    }
    if (!existing) {
      const id = index.resolve(li.name);
      existing = id ? byId.get(id) : undefined;
    }
    if (!existing && !key) {
      resolved.push({ ...li, ingredientId: null });
      continue;
    }
    if (learnAlias && existing) index.learn(existing.id, learnAlias);
    // Container lines with known pack contents convert to their contents
    // first (case → kg); then re-base to the stock unit if it differs.
    // Stock math runs on BASE money: for a foreign document that is the
    // converted unit price, for a same-currency one the printed price.
    // A gross-printed line (a ticket) rolls its price NET of the confirmed
    // rate (taxes.ts); without one the gross price stands, as before.
    const stockPrice = netUnitPrice(fx ? li.baseUnitPrice ?? li.unitPrice : li.unitPrice, li.taxRate, gross);
    const terms = contentTerms({ ...li, unitPrice: stockPrice });
    if (existing) {
      const linked: LineItem = { ...li, ingredientId: existing.id };
      // The link is a fact even when nothing else is applied.
      const linkOnly = () => {
        if (learnAlias) {
          const aliasRef = ingredients.doc(existing!.id);
          const alias = learnAlias;
          writes.push((tx) => tx.update(aliasRef, { aliases: FieldValue.arrayUnion(alias) }));
        }
      };
      if (!applyEffects) {
        // A delivery note writes no stock, but the link is still a fact.
        resolved.push(linked);
        linkOnly();
        continue;
      }
      // "25 lb" onto kg stock must add 11.34 kg, and the rolling price
      // must be re-based to $/stock-unit — otherwise both the pantry and
      // every margin quietly go wrong. A unit that does NOT convert ("3
      // case" onto lb stock with no pack size) applies nothing: the line
      // stays linked, is marked, and the invoice carries the warning —
      // never "3 lb" (A9).
      const ratio =
        terms.unit === existing.data.unit ? 1 : convertQty(1, terms.unit, existing.data.unit);
      if (ratio == null || ratio === 0) {
        unitMismatches += 1;
        resolved.push({ ...linked, unitMismatch: true });
        linkOnly();
        continue;
      }
      resolved.push(linked);
      const qtyAdd = terms.qty * ratio;
      const pricePerStockUnit = +(terms.unitPrice / ratio).toFixed(4);
      if (credit) {
        const credited = {
          theoreticalQty: FieldValue.increment(-qtyAdd),
          ...(learnAlias ? { aliases: FieldValue.arrayUnion(learnAlias) } : {}),
        };
        const creditRef = ingredients.doc(existing.id);
        writes.push((tx) => tx.update(creditRef, credited));
        continue;
      }
      // Opportunistic backfill: an ingredient that predates subcategories
      // (or was never classified) adopts the line's — piggybacking on the
      // update approval already writes, so it costs zero extra writes.
      // Only when the line's category agrees with the ingredient's (the
      // line's subcategory is already normalized against li.category).
      const subFill =
        existing.data.subcategory == null && li.category === existing.data.category
          ? li.subcategory
          : null;
      // Only a document at least as recent as the price's own moves it
      // (docs/client-feedback-2026-11-plan.md #14): approving last year's
      // backlog adds its stock but leaves today's price alone.
      const rolls = priceMovesForward(docDate, existing.data);
      const rolled = {
        ...(rolls
          ? {
              prevUnitPrice: existing.data.lastUnitPrice,
              lastUnitPrice: pricePerStockUnit,
              lastPriceAt: now,
              lastPriceDate: docDate,
              lastVendorName: vendorName,
            }
          : {}),
        theoreticalQty: FieldValue.increment(qtyAdd),
        ...(subFill ? { subcategory: subFill } : {}),
        // Bought again → back in use: an archived ingredient reappears.
        ...(existing.data.archived ? { archived: false } : {}),
        ...(learnAlias ? { aliases: FieldValue.arrayUnion(learnAlias) } : {}),
      };
      const rolledRef = ingredients.doc(existing.id);
      writes.push((tx) => tx.update(rolledRef, rolled));
    } else {
      // A delivery note links nothing new; a credit for something never
      // bought has no stock to take back — neither creates an ingredient.
      if (!applyEffects || credit) {
        resolved.push({ ...li, ingredientId: null });
        continue;
      }
      const ref = ingredients.doc();
      const fresh: IngredientDoc = {
        name: li.name,
        nameKey: key,
        // Stock in content units (kg, not "case") when pack info exists.
        unit: terms.unit,
        category: li.category ?? "other",
        subcategory: li.subcategory ?? null,
        lastUnitPrice: terms.unitPrice,
        prevUnitPrice: null,
        lastPriceAt: now,
        lastPriceDate: docDate,
        lastVendorName: vendorName,
        theoreticalQty: terms.qty,
        lastCountQty: null,
        lastCountAt: null,
      };
      writes.push((tx) => tx.set(ref, fresh));
      byId.set(ref.id, { id: ref.id, data: fresh });
      index.add(ref.id, fresh);
      resolved.push({ ...li, ingredientId: ref.id });
    }
  }

  // The printed gross total and its block when the block is trustworthy
  // and still matches the reviewed lines; the line sum otherwise, with the
  // block dropped (taxes.ts approvalTotals).
  const { keptBlock: blocked, ...totals } = approvalTotals(blockDoc, resolved, { total: reviewer.total, subtotal: reviewer.subtotal });
  const invoiceRef = restCol(rid, "invoices").doc(invoiceId);
  const approval = {
    status: "approved",
    docType,
    // A document OCR read as a payslip and the reviewer approved as a
    // purchase keeps no payroll figures (#16).
    payslip: FieldValue.delete(),
    vendorName,
    invoiceDate,
    lineItems: resolved,
    ...(blocked ? totals : { total: totals.total, ...NO_BLOCK }),
    currency,
    // Same write as the base line amounts — fx and base* are one fact.
    ...(fx
      ? blocked
        ? { fx, ...convertTotals(totals, fx.rate) }
        : { fx, baseTotal: convertInvoice(resolved, fx.rate).baseTotal, ...NO_BASE_BLOCK }
      : { fx: FieldValue.delete(), baseTotal: FieldValue.delete(), ...NO_BASE_BLOCK }),
    warnings: unitMismatches > 0 ? [UNIT_MISMATCH] : [],
    // Its notice (subtotal_repaired) is cleared with the other warnings.
    subtotalRead: FieldValue.delete(),
    approvedAt: now,
    error: null,
  };
  await db.runTransaction(async (tx) => {
    const current = await tx.get(invoiceRef);
    if (!current.exists) throw new RequestError("invoice not found", 404);
    if (current.get("status") === "approved") throw new RequestError("already_approved", 409);
    for (const write of writes) write(tx);
    tx.update(invoiceRef, approval);
  });
  // First wins on the contact; a different id later is a note.
  await fileVendorTaxId(rid, vendorName, vendorTaxId, invoiceId);

  const updated = await invoiceRef.get();
  return updated.data() as InvoiceDoc;
}

/**
 * Pantry usage implied by dishes sold, in each ingredient's STOCK unit.
 * Recipe lines may be authored in a different compatible unit — convert.
 *
 * Batch-reads all menu items and ingredients upfront (instead of N+1 doc
 * reads per sold dish) so the cost is 2 reads regardless of how many
 * dishes appear in the revenue entry.
 */
export async function usageFor(
  rid: string,
  itemsSold: { menuItemId: string; qty: number }[]
): Promise<Map<string, number>> {
  if (itemsSold.length === 0) return new Map();

  // Pre-fetch the full catalog (capped by Firestore's 300-doc convention
  // used elsewhere in the codebase — enough for any realistic menu).
  const [menuSnap, ingredientsSnap] = await Promise.all([
    restCol(rid, "menuItems").limit(300).get(),
    restCol(rid, "ingredients").limit(300).get(),
  ]);
  const menuMap = new Map<string, MenuItemDoc & { id: string }>();
  for (const doc of menuSnap.docs) {
    const parsed = menuItemDocSchema.safeParse(doc.data());
    if (parsed.success) menuMap.set(doc.id, { id: doc.id, ...parsed.data });
  }
  const ingredientMap = new Map<string, { unit: IngredientDoc["unit"] }>();
  for (const doc of ingredientsSnap.docs) {
    const parsed = ingredientDocSchema.safeParse(doc.data());
    if (parsed.success) ingredientMap.set(doc.id, parsed.data);
  }

  // The one recipe walk (@teremu/shared), preps and their yields included.
  const raw = expandUsage(itemsSold, menuMap);

  const usage = new Map<string, number>();
  for (const [ingredientId, entries] of raw) {
    const ing = ingredientMap.get(ingredientId);
    if (!ing) continue;
    let used = 0;
    for (const e of entries) {
      if (!e.unit) {
        used += e.qty; // legacy: qty already in stock units
        continue;
      }
      const converted = convertQty(e.qty, e.unit, ing.unit);
      // Unconvertible (150 g of a by-the-case ingredient): deplete
      // nothing rather than 150 cases; the dish's cost is already marked
      // incomplete for the same reason (shared/src/cost.ts, A9).
      if (converted == null) {
        logger.warn("usageFor: recipe unit does not convert to stock unit — skipped", { rid, ingredientId, from: e.unit, to: ing.unit });
        continue;
      }
      used += converted;
    }
    usage.set(ingredientId, used);
  }
  return usage;
}

type SoldItems = { menuItemId: string; qty: number }[];

/** POS entries belong to the projector: it diffs the pantry against the
 * exact amounts IT applied, so a hand edit or delete would corrupt that
 * accounting. Fix the cause (a mapping, a refund) and the day rebuilds. */
function assertManual(entry: { source?: string }): void {
  if (entry.source === "pos") throw new RequestError("pos_entry_readonly", 409);
}

/** Record revenue and deplete the Theoretical Pantry via menu recipes. */
export async function recordRevenue(
  rid: string,
  date: string,
  amount: number,
  itemsSold: SoldItems
): Promise<{ id: string; createdAt: number }> {
  const db = getFirestore();
  const batch = db.batch();
  const revRef = restCol(rid, "revenue").doc();
  const createdAt = Date.now();
  batch.set(revRef, { date, amount, itemsSold, createdAt });
  for (const [ingredientId, used] of await usageFor(rid, itemsSold)) {
    batch.update(restCol(rid, "ingredients").doc(ingredientId), {
      theoreticalQty: FieldValue.increment(-used),
    });
  }
  await batch.commit();
  return { id: revRef.id, createdAt };
}

/** Edit a revenue entry: revert its old pantry usage, apply the new. */
export async function updateRevenue(
  rid: string,
  id: string,
  date: string,
  amount: number,
  itemsSold: SoldItems
): Promise<boolean> {
  const db = getFirestore();
  const ref = restCol(rid, "revenue").doc(id);
  const snap = await ref.get();
  if (!snap.exists) return false;
  const old = snap.data() as { itemsSold?: SoldItems; source?: string };
  assertManual(old);
  const oldUsage = await usageFor(rid, old.itemsSold ?? []);
  const newUsage = await usageFor(rid, itemsSold);

  const batch = db.batch();
  const ids = new Set([...oldUsage.keys(), ...newUsage.keys()]);
  for (const ingredientId of ids) {
    const delta = (oldUsage.get(ingredientId) ?? 0) - (newUsage.get(ingredientId) ?? 0);
    if (delta !== 0) {
      batch.update(restCol(rid, "ingredients").doc(ingredientId), {
        theoreticalQty: FieldValue.increment(delta),
      });
    }
  }
  batch.update(ref, { date, amount, itemsSold });
  await batch.commit();
  return true;
}

/** Delete a revenue entry, restoring its pantry usage. */
export async function deleteRevenue(rid: string, id: string): Promise<boolean> {
  const db = getFirestore();
  const ref = restCol(rid, "revenue").doc(id);
  const snap = await ref.get();
  if (!snap.exists) return false;
  const old = snap.data() as { itemsSold?: SoldItems; source?: string };
  assertManual(old);
  const batch = db.batch();
  for (const [ingredientId, used] of await usageFor(rid, old.itemsSold ?? [])) {
    batch.update(restCol(rid, "ingredients").doc(ingredientId), {
      theoreticalQty: FieldValue.increment(used),
    });
  }
  batch.delete(ref);
  await batch.commit();
  return true;
}

/**
 * Change the rate of an APPROVED foreign document — the rate is the
 * reviewer's, and an old invoice's rate is often only known later. One
 * batch restates everything the rate derived:
 * - `fx` (source becomes manual, same asOf, who changed it) and the
 *   base line amounts + `baseTotal`, through fx/convert.ts;
 * - the pantry's rolling price of each ingredient whose LATEST price
 *   came from this invoice (a later invoice already superseded the rest);
 * - the linked expense, for a bill diverted to expenses.
 * Stock quantities do not depend on the rate and are untouched.
 */
export async function rerateInvoice(rid: string, invoiceId: string, rate: number, uid: string): Promise<InvoiceDoc> {
  const ref = restCol(rid, "invoices").doc(invoiceId);
  const snap = await ref.get();
  if (!snap.exists) throw new RequestError("invoice not found", 404);
  const inv = snap.data() as InvoiceDoc;
  if (inv.status !== "approved") throw new RequestError("not_approved");
  if (!inv.fx) throw new RequestError("fx_not_applicable");
  const oldRate = inv.fx.rate;
  const fx: FxDecision = { rate, source: "manual", asOf: inv.fx.asOf, pickedBy: uid };
  const batch = getFirestore().batch();

  // The printed block's base twins move with the rate (fx/convert.ts).
  const blockBase = hasTaxBlock(inv) ? convertTotals(inv, rate) : null;
  if (inv.expenseTag) {
    const printedTotal = inv.total ?? +inv.lineItems.reduce((s, l) => s + l.total, 0).toFixed(2);
    const amount = toBaseTotal(printedTotal, rate);
    batch.update(ref, { fx, baseTotal: amount, ...(blockBase ? { ...blockBase, baseTotal: amount } : {}) });
    const expenses = restCol(rid, "expenses");
    let linked = await expenses.where("invoiceId", "==", invoiceId).limit(1).get();
    // Diverted before the link existed: the same day, tag and old amount.
    if (linked.empty && inv.baseTotal != null) {
      linked = await expenses
        .where("tagKey", "==", normalizeName(inv.expenseTag))
        .where("date", "==", inv.invoiceDate ?? "")
        .where("amount", "==", inv.baseTotal)
        .limit(1)
        .get();
    }
    linked.forEach((d) => batch.update(d.ref, { amount, invoiceId }));
  } else {
    const printed = inv.lineItems.map(({ baseUnitPrice: _bu, baseTotal: _bt, ...rest }) => rest);
    const { lineItems, baseTotal } = convertInvoice(printed, rate);
    batch.update(ref, { fx, lineItems, baseTotal, ...(blockBase ?? {}) });
    if (inv.docType !== "delivery_note" && inv.approvedAt) {
      const ids = [...new Set(lineItems.map((l) => l.ingredientId).filter((id): id is string => !!id))];
      const snaps = ids.length ? await getFirestore().getAll(...ids.map((id) => restCol(rid, "ingredients").doc(id))) : [];
      for (const ing of snaps) {
        const data = ing.data() as IngredientDoc | undefined;
        if (!data || data.lastPriceAt !== inv.approvedAt || data.lastUnitPrice == null) continue;
        batch.update(ing.ref, { lastUnitPrice: rerateBasePrice(data.lastUnitPrice, oldRate, rate) });
      }
    }
  }
  await batch.commit();
  return (await ref.get()).data() as InvoiceDoc;
}
