import { createHash } from "node:crypto";
import { logger } from "firebase-functions/v2";
import { getFirestore, type Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { verificationWarnings, verifyBalances, type Currency } from "@teremu/shared";
import { RequestError } from "../pipeline.js";
import { consumeBankAi, refundBankAi, type PlanInfo } from "../plan.js";
import { UnreadableDocumentError } from "../email/pdf.js";
import type { BankAccountChoice, BankRow, BankStatementDoc, CreateBankStatement } from "../models.js";
import { accountsCol, resolveAccount } from "./accounts.js";
import { readStatementImages, readStatementPdf, readStatementText, type StatementRead } from "./pdf.js";
import { reconcileRestaurant } from "./reconcile.js";
import { expireAtFor, recomputeCoverage, removeStatementTransactions, sanitizeRow, statementsCol, upsertTransactions, widenCoverage } from "./store.js";

/**
 * Statements (docs/bank-feeds.md §Data model). A structured file's rows
 * arrive after the on-device preview and are written at once. A statement
 * a model reads (a PDF, or a photo / scan the classifier routed here)
 * waits in `preview` — or `review` when its balances break — until the
 * owner confirms its account; a PDF's file is deleted then (swept after 7
 * days otherwise). Confirmed rows run the matcher. Logs carry ids only —
 * never amounts, descriptions, last 4 or names.
 */

const DAY_MS = 86_400_000;
/** An unconfirmed read statement (its rows, its file, its source pages) is kept this long. */
const READ_KEEP_MS = 7 * DAY_MS;
export const MAX_PDF_BYTES = 10 * 1024 * 1024;

/** A file name for display only: no path, no control characters, 200 characters. */
export const displayName = (raw: string): string =>
  raw.replace(/^.*[\\/]/, "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);

/** The wire shape. `pending` (a read statement's rows awaiting confirmation) only on request. */
export function statementView(id: string, doc: BankStatementDoc, withRows = false) {
  const { pdf, pending, fileHash: _fileHash, ...rest } = doc;
  return {
    id,
    ...rest,
    pages: pdf?.pages ?? null,
    pendingRows: pending?.rows.length ?? 0,
    ...(withRows && pending ? { pending } : {}),
  };
}

/** The same file (by hash) is already a statement here: "already uploaded". */
async function duplicateOf(rid: string, fileHash: string): Promise<string | null> {
  const snap = await statementsCol(rid).where("fileHash", "==", fileHash).limit(1).get();
  return snap.docs[0]?.id ?? null;
}

const counts = (rows: BankRow[], added: number, merged: number) => ({
  rows: rows.length,
  added,
  merged,
  inflows: rows.filter((r) => r.amountMinor > 0).length,
  outflows: rows.filter((r) => r.amountMinor < 0).length,
});

/** Write a statement's rows into the account, widen its coverage, run the matcher. */
async function commitRows(
  rid: string,
  statementId: string,
  account: { id: string; doc: { coveredFrom: string | null; coveredThrough: string | null } },
  currency: Currency,
  format: BankStatementDoc["format"],
  rows: BankRow[],
  periodFrom: string | null,
  periodTo: string | null,
  extra: Record<string, unknown> = {},
) {
  const { added, merged } = await upsertTransactions(rid, account.id, statementId, currency, format, rows);
  await accountsCol(rid).doc(account.id).update({ ...widenCoverage(account.doc, periodFrom, periodTo), ...extra });
  await reconcileRestaurant(rid);
  return counts(rows, added, merged);
}

const period = (rows: BankRow[], from?: string | null, to?: string | null): { from: string | null; to: string | null } => {
  const days = rows.map((r) => r.bookedOn).sort();
  return { from: from ?? days[0] ?? null, to: to ?? days[days.length - 1] ?? null };
};

const newDoc = (over: Partial<BankStatementDoc> & Pick<BankStatementDoc, "format" | "fileName" | "fileHash" | "uploadedBy">, now: number): BankStatementDoc & { expireAt: Timestamp } => ({
  accountId: null,
  currency: null,
  periodFrom: null,
  periodTo: null,
  openingMinor: null,
  closingMinor: null,
  integrity: "unverified",
  warnings: [],
  counts: counts([], 0, 0),
  status: "reading",
  pdf: null,
  pending: null,
  deleteAfter: now + READ_KEEP_MS,
  createdAt: now,
  confirmedAt: null,
  expireAt: expireAtFor(new Date(now).toISOString().slice(0, 10)),
  ...over,
});

/** POST /bank/statements — a structured file (Norma 43, OFX, CSV, Excel). */
export async function createStatement(rid: string, uid: string, body: CreateBankStatement, plan: PlanInfo) {
  const dup = await duplicateOf(rid, body.fileHash);
  if (dup) throw Object.assign(new RequestError("duplicate_statement", 409), { id: dup });
  const account = await resolveAccount(rid, uid, body.account, {
    number: body.accountNumber,
    bankCode: body.bankCode,
    currency: body.currency,
    country: plan.country,
    limit: plan.limits.bankAccounts,
  });
  if (account.doc.currency !== body.currency) throw new RequestError("currency_mismatch", 409);
  const rows = body.rows.map(sanitizeRow);
  const { from, to } = period(rows, body.periodFrom, body.periodTo);
  // The balance check is recomputed here from what arrived, never taken on trust.
  const v = verifyBalances(rows, body.openingMinor, body.closingMinor);
  const ref = statementsCol(rid).doc();
  const now = Date.now();
  const mapping = body.mapping ? { [`mappings.${body.mapping.signature}`]: body.mapping.columns } : {};
  const learnCode = body.bankCode && !account.doc.bankCode ? { bankCode: body.bankCode } : {};
  const doc = newDoc(
    {
      accountId: account.id,
      format: body.format,
      fileName: displayName(body.fileName),
      fileHash: body.fileHash,
      currency: body.currency,
      periodFrom: from,
      periodTo: to,
      openingMinor: v.openingMinor ?? null,
      closingMinor: v.closingMinor ?? null,
      integrity: v.integrity,
      warnings: verificationWarnings(v),
      counts: counts(rows, 0, 0),
      status: "confirmed",
      uploadedBy: uid,
      confirmedAt: now,
    },
    now,
  );
  // The statement doc goes first, so a crash midway leaves a record the
  // owner can delete (which removes whatever rows did land).
  await ref.set(doc);
  doc.counts = await commitRows(rid, ref.id, account, body.currency, body.format, rows, from, to, { ...mapping, ...learnCode });
  await ref.update({ counts: doc.counts });
  logger.info("bank_statement_created", { rid, statementId: ref.id, accountId: account.id, format: body.format });
  return statementView(ref.id, doc);
}

/** What a model read, onto its statement doc: `preview`, or `review` when the balances break. */
function readPatch(read: StatementRead): Partial<BankStatementDoc> {
  return {
    currency: read.currency,
    periodFrom: read.periodFrom,
    periodTo: read.periodTo,
    openingMinor: read.openingMinor,
    closingMinor: read.closingMinor,
    integrity: read.integrity,
    warnings: read.warnings,
    counts: counts(read.rows, 0, 0),
    status: read.integrity === "mismatch" ? "review" : "preview",
    pending: { rows: read.rows, last4: read.last4, bankName: read.bankName },
  };
}

/** POST /bank/statements/pdf — read now, confirm later. */
export async function createPdfStatement(rid: string, uid: string, file: Buffer, fileName: string, plan: PlanInfo) {
  const fileHash = createHash("sha256").update(file).digest("hex");
  const dup = await duplicateOf(rid, fileHash);
  if (dup) throw Object.assign(new RequestError("duplicate_statement", 409), { id: dup });
  const charged = await consumeBankAi(rid);
  if (!charged) throw new RequestError("bank_ai_limit", 402);
  const ref = statementsCol(rid).doc();
  const storagePath = `bankStatements/${rid}/${ref.id}.pdf`;
  const now = Date.now();
  const doc = newDoc({ format: "pdf", fileName: displayName(fileName), fileHash, uploadedBy: uid, pdf: { storagePath, pages: 0 } }, now);
  await ref.set(doc);
  const stored = getStorage().bucket().file(storagePath);
  try {
    await stored.save(file, { contentType: "application/pdf", resumable: false });
    const read = await readStatementPdf(file, plan.currency);
    if (read.rows.length === 0) throw new RequestError("statement_unreadable", 422);
    Object.assign(doc, readPatch(read), { pdf: { storagePath, pages: read.pages } });
    await ref.set(doc);
    logger.info("bank_statement_pdf_read", { rid, statementId: ref.id, pages: read.pages, integrity: read.integrity });
    return statementView(ref.id, doc, true);
  } catch (err) {
    // Nothing kept of a file that could not be read, and the allowance comes back.
    await refundBankAi(rid, charged);
    await stored.delete({ ignoreNotFound: true }).catch(() => undefined);
    await ref.delete();
    if (err instanceof UnreadableDocumentError) throw new RequestError("pdf_unreadable", 422);
    if (err instanceof RequestError) throw err;
    logger.error("bank_statement_pdf_failed", { rid, statementId: ref.id, err: err instanceof Error ? err.message : String(err) });
    throw new RequestError("statement_read_failed", 502);
  }
}

/**
 * A document the scanner's classifier read as a bank statement (a photo,
 * a scanned PDF's pages, an emailed PDF's text): the pipeline refunds its
 * scan and hands it here. It spends the AI allowance like a PDF and waits
 * in preview / review on /bank. Returns the statement's id; throws
 * RequestError `bank_ai_limit` when the allowance is spent.
 */
export async function createRoutedStatement(
  rid: string,
  invoiceId: string,
  source: { images: string[] } | { textPath: string },
  fileHash: string,
  baseCurrency: Currency,
): Promise<string> {
  const dup = await duplicateOf(rid, fileHash);
  if (dup) return dup;
  const charged = await consumeBankAi(rid);
  if (!charged) throw new RequestError("bank_ai_limit", 402);
  const ref = statementsCol(rid).doc();
  const now = Date.now();
  const doc = newDoc({ format: "images" in source ? "scan" : "pdf", fileName: "", fileHash, uploadedBy: null, invoiceId }, now);
  await ref.set(doc);
  try {
    const bucket = getStorage().bucket();
    const read =
      "images" in source
        ? await readStatementImages(await Promise.all(source.images.map(async (p) => (await bucket.file(p).download())[0])), baseCurrency)
        : await readStatementText((await bucket.file(source.textPath).download())[0].toString("utf8"), baseCurrency);
    if (read.rows.length === 0) throw new RequestError("statement_unreadable", 422);
    Object.assign(doc, readPatch(read));
    await ref.set(doc);
    logger.info("bank_statement_routed", { rid, statementId: ref.id, invoiceId, integrity: read.integrity });
    return ref.id;
  } catch (err) {
    await refundBankAi(rid, charged);
    await ref.delete();
    throw err;
  }
}

/** POST /bank/statements/:id/confirm — a read statement out of preview / review into its account. */
export async function confirmReadStatement(rid: string, uid: string, id: string, choice: BankAccountChoice, currencyPick: Currency | undefined, plan: PlanInfo) {
  const ref = statementsCol(rid).doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new RequestError("statement_not_found", 404);
  const doc = snap.data() as BankStatementDoc;
  if ((doc.status !== "preview" && doc.status !== "review") || !doc.pending) throw new RequestError("statement_not_in_review", 409);
  const currency = currencyPick ?? doc.currency ?? plan.currency;
  const pick: BankAccountChoice = "new" in choice ? { new: { ...(doc.pending.last4 ? { last4: doc.pending.last4 } : {}), ...choice.new } } : choice;
  const account = await resolveAccount(rid, uid, pick, {
    bankName: doc.pending.bankName ?? undefined,
    last4: doc.pending.last4 ?? undefined,
    currency,
    country: plan.country,
    limit: plan.limits.bankAccounts,
  });
  if (account.doc.currency !== currency) throw new RequestError("currency_mismatch", 409);
  const rows = doc.pending.rows;
  const result = await commitRows(rid, id, account, currency, doc.format, rows, doc.periodFrom, doc.periodTo);
  await forgetFiles(rid, doc);
  const patch = { accountId: account.id, currency, counts: result, status: "confirmed" as const, pdf: null, pending: null, deleteAfter: null, confirmedAt: Date.now() };
  await ref.update(patch);
  logger.info("bank_statement_confirmed", { rid, statementId: id, accountId: account.id });
  return statementView(id, { ...doc, ...patch });
}

/**
 * A read statement's files go once it is confirmed or swept: the PDF, and
 * for one the classifier routed, the document it came in as (its page
 * images, its stored text, the Triage card). Never fails the caller.
 */
async function forgetFiles(rid: string, doc: BankStatementDoc): Promise<void> {
  const bucket = getStorage().bucket();
  try {
    if (doc.pdf) await bucket.file(doc.pdf.storagePath).delete({ ignoreNotFound: true });
    if (doc.invoiceId) {
      const inv = getFirestore().doc(`restaurants/${rid}/invoices/${doc.invoiceId}`);
      const textPath = (await inv.get()).get("email.textPath") as string | undefined;
      // Ids are fixed-length, so the prefix is this document's pages and thumbnail only.
      await bucket.deleteFiles({ prefix: `receipts/${rid}/${doc.invoiceId}` });
      if (textPath) await bucket.file(textPath).delete({ ignoreNotFound: true });
      await inv.delete();
    }
  } catch (err) {
    logger.warn("bank_statement_files_kept", { rid, err: err instanceof Error ? err.message : String(err) });
  }
}

/** DELETE /bank/statements/:id — the statement, the rows only it contributed, its file. */
export async function deleteStatement(rid: string, id: string) {
  const ref = statementsCol(rid).doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new RequestError("statement_not_found", 404);
  const doc = snap.data() as BankStatementDoc;
  const removed = await removeStatementTransactions(rid, id);
  if (doc.status !== "confirmed") await forgetFiles(rid, doc);
  await ref.delete();
  if (doc.accountId) await recomputeCoverage(rid, doc.accountId);
  // Rows gone: what they explained is "receipt, not paid" again if due.
  if (removed) await reconcileRestaurant(rid);
  logger.info("bank_statement_deleted", { rid, statementId: id, removed });
  return { removed };
}

export async function listStatements(rid: string) {
  const snap = await statementsCol(rid).orderBy("createdAt", "desc").limit(100).get();
  return snap.docs.map((d) => statementView(d.id, d.data() as BankStatementDoc));
}

export async function getStatement(rid: string, id: string) {
  const snap = await statementsCol(rid).doc(id).get();
  if (!snap.exists) throw new RequestError("statement_not_found", 404);
  return statementView(id, snap.data() as BankStatementDoc, true);
}

/**
 * The daily `bankMonthly` sweep: a read statement never confirmed is
 * deleted with its files after 7 days (§Privacy). Its allowance stays
 * spent — it was read.
 */
export async function sweepUnconfirmedStatements(now = Date.now()): Promise<number> {
  const snap = await getFirestore().collectionGroup("bankStatements").where("deleteAfter", "<=", now).limit(200).get();
  let swept = 0;
  for (const d of snap.docs) {
    const doc = d.data() as BankStatementDoc;
    if (doc.status === "confirmed") continue;
    const rid = d.ref.parent.parent!.id;
    await forgetFiles(rid, doc);
    await d.ref.delete();
    swept += 1;
  }
  return swept;
}
