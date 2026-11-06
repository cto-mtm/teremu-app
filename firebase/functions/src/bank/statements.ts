import { createHash } from "node:crypto";
import { logger } from "firebase-functions/v2";
import { FieldValue, getFirestore, type Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { verificationWarnings, verifyBalances, type Currency } from "@teremu/shared";
import { RequestError } from "../pipeline.js";
import { consumeBankAi, refundBankAi, type PlanInfo } from "../plan.js";
import { inspectPdf, UnreadableDocumentError } from "../email/pdf.js";
import { bankRowSchema, type BankAccountChoice, type BankRow, type BankStatementDoc, type CreateBankStatement } from "../models.js";
import { accountsCol, resolveAccount } from "./accounts.js";
import { MAX_STATEMENT_PAGES, readStatementImages, readStatementPdf, readStatementText, requireStatementReader, type StatementRead } from "./pdf.js";
import { reconcileAfterChange } from "./reconcile.js";
import { expireAtFor, recomputeCoverage, removeStatementTransactions, sanitizeRow, statementsCol, upsertTransactions, widenCoverage } from "./store.js";

/**
 * Statements (docs/bank-feeds.md §Data model). A structured file's rows
 * arrive after the on-device preview and are written at once. A statement
 * a model reads (a PDF, or a photo / scan the classifier routed here) is
 * QUEUED: the request stores the source, sets `reading`, and writes a job
 * object (`bankStatements/{rid}/{id}.job.json`) whose upload fires the
 * `onBankStatementQueued` Storage trigger (index.ts: its own timeout and
 * memory, never the api's 120 s). The read lands in `preview` — or
 * `review` when its balances break — with its rows in Storage
 * (`{id}.rows.json`, never the statement doc: Firestore's 1 MiB) until the
 * owner confirms its account. A failed or stale read refunds its allowance
 * and cleans its files. Logs carry ids only — never amounts, descriptions,
 * last 4 or names.
 */

const DAY_MS = 86_400_000;
/** An unconfirmed read statement (its rows, its file) is kept this long. */
const READ_KEEP_MS = 7 * DAY_MS;
/** A read still `reading` after this is stale (the trigger died): the hourly sweep fails it. */
const READ_DEADLINE_MS = 15 * 60_000;
export const MAX_PDF_BYTES = 10 * 1024 * 1024;

const bucket = () => getStorage().bucket();
/** Every file of a statement shares this prefix (the dot keeps ids from prefixing each other). */
const filesOf = (rid: string, id: string) => `bankStatements/${rid}/${id}.`;
const rowsPath = (rid: string, id: string) => `${filesOf(rid, id)}rows.json`;
const jobPath = (rid: string, id: string) => `${filesOf(rid, id)}job.json`;

/** A file name for display only: no path, no control characters, 200 characters. */
export const displayName = (raw: string): string =>
  raw.replace(/^.*[\\/]/, "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);

/** A read statement's rows, from Storage (null when gone). */
async function pendingRows(rid: string, id: string): Promise<BankRow[] | null> {
  try {
    const [buf] = await bucket().file(rowsPath(rid, id)).download();
    return bankRowSchema.array().parse(JSON.parse(buf.toString("utf8")));
  } catch {
    return null;
  }
}

/** The wire shape. `pending.rows` (a read statement's rows awaiting confirmation) only on request. */
export async function statementView(rid: string, id: string, doc: BankStatementDoc, withRows = false) {
  const { pdf, pending, fileHash: _fileHash, source: _source, chargedPeriod: _charged, readBy: _readBy, ...rest } = doc;
  const rows = withRows && pending ? await pendingRows(rid, id) : null;
  return {
    id,
    ...rest,
    pages: pdf?.pages ?? null,
    pendingRows: pending ? doc.counts.rows : 0,
    ...(pending && rows ? { pending: { ...pending, rows } } : {}),
  };
}

/** The same file (by hash) is already a statement here: "already uploaded". */
async function duplicateOf(rid: string, fileHash: string): Promise<string | null> {
  const snap = await statementsCol(rid).where("fileHash", "==", fileHash).limit(5).get();
  return snap.docs.find((d) => d.get("status") !== "failed")?.id ?? null;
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
  // Never fails the save: a conflicting or failed run is redone by the next view.
  await reconcileAfterChange(rid);
  return counts(rows, added, merged);
}

const period = (rows: BankRow[], from?: string | null, to?: string | null): { from: string | null; to: string | null } => {
  const days = rows.map((r) => r.bookedOn).sort();
  return { from: from ?? days[0] ?? null, to: to ?? days[days.length - 1] ?? null };
};

type NewDoc = Partial<BankStatementDoc> & Pick<BankStatementDoc, "format" | "fileName" | "fileHash" | "uploadedBy">;
const newDoc = (over: NewDoc, now: number): BankStatementDoc & { expireAt: Timestamp } => ({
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
  error: null,
  pdf: null,
  pending: null,
  source: null,
  chargedPeriod: null,
  readBy: null,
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
      deleteAfter: null,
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
  return statementView(rid, ref.id, doc);
}

/** Queue a read: the job object's upload fires onBankStatementQueued. */
async function queue(rid: string, id: string): Promise<void> {
  await bucket().file(jobPath(rid, id)).save(JSON.stringify({ rid, id }), { contentType: "application/json", resumable: false });
}

/**
 * POST /bank/statements/pdf — checked now (opens, ≤ 40 pages, a reader is
 * available), read in the background. Answers the statement in `reading`;
 * the app polls GET /bank/statements/:id.
 */
export async function createPdfStatement(rid: string, uid: string, file: Buffer, fileName: string) {
  requireStatementReader();
  const fileHash = createHash("sha256").update(file).digest("hex");
  const dup = await duplicateOf(rid, fileHash);
  if (dup) throw Object.assign(new RequestError("duplicate_statement", 409), { id: dup });
  let pages: number;
  try {
    const inspection = await inspectPdf(file, { maxPages: MAX_STATEMENT_PAGES, maxTextChars: Infinity });
    if (inspection.truncated) throw new RequestError("pdf_too_long", 413);
    pages = inspection.pageCount;
  } catch (err) {
    if (err instanceof UnreadableDocumentError) throw new RequestError("pdf_unreadable", 422);
    throw err;
  }
  const charged = await consumeBankAi(rid);
  if (!charged) throw new RequestError("bank_ai_limit", 402);
  const ref = statementsCol(rid).doc();
  const storagePath = `${filesOf(rid, ref.id)}pdf`;
  const now = Date.now();
  const doc = newDoc(
    { format: "pdf", fileName: displayName(fileName), fileHash, uploadedBy: uid, pdf: { storagePath, pages }, source: { pdf: storagePath }, chargedPeriod: charged, readBy: now + READ_DEADLINE_MS },
    now,
  );
  try {
    await ref.set(doc);
    await bucket().file(storagePath).save(file, { contentType: "application/pdf", resumable: false });
    await queue(rid, ref.id);
  } catch (err) {
    await refundBankAi(rid, charged);
    await bucket().deleteFiles({ prefix: filesOf(rid, ref.id) }).catch(() => undefined);
    await ref.delete().catch(() => undefined);
    throw err;
  }
  logger.info("bank_statement_queued", { rid, statementId: ref.id, pages });
  return statementView(rid, ref.id, doc);
}

/**
 * A document the scanner's classifier read as a bank statement (a photo,
 * a scanned PDF's pages, an emailed PDF's text): the pipeline refunds its
 * scan and hands it here. It spends the AI allowance like a PDF, is read
 * in the background and waits in preview / review on /bank. Returns the
 * statement's id (an existing one for the same pages: never charged
 * twice); throws RequestError `bank_ai_limit` when the allowance is spent.
 */
export async function createRoutedStatement(
  rid: string,
  invoiceId: string,
  source: { images: string[] } | { textPath: string },
  fileHash: string,
): Promise<string> {
  const dup = await duplicateOf(rid, fileHash);
  if (dup) return dup;
  requireStatementReader();
  const charged = await consumeBankAi(rid);
  if (!charged) throw new RequestError("bank_ai_limit", 402);
  const ref = statementsCol(rid).doc();
  const now = Date.now();
  const doc = newDoc(
    { format: "images" in source ? "scan" : "pdf", fileName: "", fileHash, uploadedBy: null, invoiceId, source, chargedPeriod: charged, readBy: now + READ_DEADLINE_MS },
    now,
  );
  try {
    await ref.set(doc);
    await queue(rid, ref.id);
  } catch (err) {
    await refundBankAi(rid, charged);
    await ref.delete().catch(() => undefined);
    throw err;
  }
  logger.info("bank_statement_routed", { rid, statementId: ref.id, invoiceId });
  return ref.id;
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
    pending: { last4: read.last4, bankName: read.bankName },
    readBy: null,
  };
}

/** The error a failed read shows (`bank.error.<key>` in the app). */
function readError(err: unknown): string {
  if (err instanceof UnreadableDocumentError) return "pdf_unreadable";
  if (err instanceof RequestError) return err.code;
  return "statement_read_failed";
}

/**
 * The document a routed statement came in as, once that statement is gone
 * without being saved (its read failed, it was deleted, it expired): back
 * to a re-readable Triage card, its pages kept — Retry reads it again, or
 * the owner reads it as an invoice.
 */
async function releaseSource(rid: string, invoiceId: string): Promise<void> {
  const inv = getFirestore().doc(`restaurants/${rid}/invoices/${invoiceId}`);
  await inv.update({ status: "failed", error: "bank_statement_expired", bankStatementId: FieldValue.delete() }).catch(() => undefined);
}

/** A read that will not finish: allowance back, files gone, the source released. */
async function failRead(rid: string, id: string, doc: BankStatementDoc, error: string): Promise<void> {
  if (doc.chargedPeriod) await refundBankAi(rid, doc.chargedPeriod);
  await bucket().deleteFiles({ prefix: filesOf(rid, id) }).catch(() => undefined);
  const ref = statementsCol(rid).doc(id);
  if (doc.invoiceId) {
    // Routed: no statement to show — the Triage card is the place to retry.
    await ref.delete();
    await releaseSource(rid, doc.invoiceId);
  } else {
    // Uploaded: the app shows why on its poll, and the sweep removes it.
    await ref.update({ status: "failed", error, pdf: null, source: null, chargedPeriod: null, readBy: null, pending: null });
  }
  logger.warn("bank_statement_read_failed", { rid, statementId: id, error });
}

/**
 * The background read (onBankStatementQueued). Claimed once in a
 * transaction (a retried trigger never reads twice), read, checked, and
 * its rows written to Storage. Never throws: a failure is recorded.
 */
export async function readQueuedStatement(rid: string, id: string, baseCurrencyOf: () => Promise<Currency>): Promise<void> {
  const ref = statementsCol(rid).doc(id);
  const claimed = await getFirestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const doc = snap.data() as (BankStatementDoc & { readStartedAt?: number }) | undefined;
    if (!doc || doc.status !== "reading" || doc.readStartedAt) return null;
    tx.update(ref, { readStartedAt: Date.now() });
    return doc;
  });
  if (!claimed?.source) return;
  try {
    const base = await baseCurrencyOf();
    const source = claimed.source;
    let read: StatementRead;
    if ("pdf" in source) read = await readStatementPdf((await bucket().file(source.pdf).download())[0], base);
    else if ("images" in source) read = await readStatementImages(await Promise.all(source.images.map(async (p) => (await bucket().file(p).download())[0])), base);
    else read = await readStatementText((await bucket().file(source.textPath).download())[0].toString("utf8"), base);
    if (read.rows.length === 0) throw new RequestError("statement_unreadable", 422);
    await bucket().file(rowsPath(rid, id)).save(JSON.stringify(read.rows), { contentType: "application/json", resumable: false });
    // Still ours? (deleted or swept meanwhile: leave nothing behind)
    const now = (await ref.get()).data() as BankStatementDoc | undefined;
    if (now?.status !== "reading") {
      await bucket().file(rowsPath(rid, id)).delete({ ignoreNotFound: true });
      return;
    }
    await ref.update({ ...readPatch(read), readStartedAt: FieldValue.delete() });
    await bucket().file(jobPath(rid, id)).delete({ ignoreNotFound: true });
    logger.info("bank_statement_read", { rid, statementId: id, integrity: read.integrity });
  } catch (err) {
    if (!(err instanceof RequestError) && !(err instanceof UnreadableDocumentError)) {
      logger.error("bank_statement_read_error", { rid, statementId: id, err: err instanceof Error ? err.message : String(err) });
    }
    await failRead(rid, id, claimed, readError(err));
  }
}

/** POST /bank/statements/:id/confirm — a read statement out of preview / review into its account. */
export async function confirmReadStatement(rid: string, uid: string, id: string, choice: BankAccountChoice, currencyPick: Currency | undefined, plan: PlanInfo) {
  const ref = statementsCol(rid).doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new RequestError("statement_not_found", 404);
  const doc = snap.data() as BankStatementDoc;
  if ((doc.status !== "preview" && doc.status !== "review") || !doc.pending) throw new RequestError("statement_not_in_review", 409);
  const rows = await pendingRows(rid, id);
  if (!rows) throw new RequestError("statement_not_in_review", 409);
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
  const result = await commitRows(rid, id, account, currency, doc.format, rows, doc.periodFrom, doc.periodTo);
  await forgetFiles(rid, id, doc);
  const patch = { accountId: account.id, currency, counts: result, status: "confirmed" as const, pdf: null, pending: null, source: null, deleteAfter: null, confirmedAt: Date.now() };
  await ref.update(patch);
  logger.info("bank_statement_confirmed", { rid, statementId: id, accountId: account.id });
  return statementView(rid, id, { ...doc, ...patch });
}

/**
 * A confirmed read statement's files go: its PDF and pending rows, and for
 * one the classifier routed, the document it came in as (its page images,
 * its stored text, the Triage card) — only now that its rows are saved.
 * Never fails the caller.
 */
async function forgetFiles(rid: string, id: string, doc: BankStatementDoc): Promise<void> {
  try {
    await bucket().deleteFiles({ prefix: filesOf(rid, id) });
    if (doc.invoiceId) {
      const inv = getFirestore().doc(`restaurants/${rid}/invoices/${doc.invoiceId}`);
      const textPath = (await inv.get()).get("email.textPath") as string | undefined;
      // Ids are fixed-length, so the prefix is this document's pages and thumbnail only.
      await bucket().deleteFiles({ prefix: `receipts/${rid}/${doc.invoiceId}` });
      if (textPath) await bucket().file(textPath).delete({ ignoreNotFound: true });
      await inv.delete();
    }
  } catch (err) {
    logger.warn("bank_statement_files_kept", { rid, err: err instanceof Error ? err.message : String(err) });
  }
}

/** An unsaved statement goes: refund if still reading, its files, and a routed one's source back to Triage. */
async function dropUnsaved(rid: string, id: string, doc: BankStatementDoc): Promise<void> {
  if (doc.status === "reading" && doc.chargedPeriod) await refundBankAi(rid, doc.chargedPeriod);
  await bucket().deleteFiles({ prefix: filesOf(rid, id) }).catch(() => undefined);
  if (doc.invoiceId) await releaseSource(rid, doc.invoiceId);
}

/** DELETE /bank/statements/:id — the statement, the rows only it contributed, its files. */
export async function deleteStatement(rid: string, id: string) {
  const ref = statementsCol(rid).doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new RequestError("statement_not_found", 404);
  const doc = snap.data() as BankStatementDoc;
  const removed = await removeStatementTransactions(rid, id);
  if (doc.status !== "confirmed") await dropUnsaved(rid, id, doc);
  await ref.delete();
  if (doc.accountId) await recomputeCoverage(rid, doc.accountId);
  // Rows gone: what they explained is "receipt, not paid" again if due.
  if (removed) await reconcileAfterChange(rid);
  logger.info("bank_statement_deleted", { rid, statementId: id, removed });
  return { removed };
}

/**
 * "Not a bank statement — read it as an invoice" on a routed document:
 * its unsaved statement goes (allowance back if never shown), the source
 * stays for the invoice read.
 */
export async function dropRoutedStatement(rid: string, statementId: string): Promise<void> {
  const ref = statementsCol(rid).doc(statementId);
  const snap = await ref.get();
  const doc = snap.data() as BankStatementDoc | undefined;
  if (!doc || doc.status === "confirmed") return;
  // A misroute is not the owner's spend: the read comes back.
  if (doc.chargedPeriod) await refundBankAi(rid, doc.chargedPeriod);
  await bucket().deleteFiles({ prefix: filesOf(rid, statementId) }).catch(() => undefined);
  await ref.delete();
}

export async function listStatements(rid: string) {
  const snap = await statementsCol(rid).orderBy("createdAt", "desc").limit(100).get();
  return Promise.all(snap.docs.map((d) => statementView(rid, d.id, d.data() as BankStatementDoc)));
}

export async function getStatement(rid: string, id: string) {
  const snap = await statementsCol(rid).doc(id).get();
  if (!snap.exists) throw new RequestError("statement_not_found", 404);
  return statementView(rid, id, snap.data() as BankStatementDoc, true);
}

/**
 * The hourly `bankSweep`: a read still `reading` past its deadline (the
 * trigger died or timed out) fails — allowance back, files gone; an
 * unconfirmed statement older than 7 days is deleted with its files, a
 * routed one's document returned to Triage. A read's allowance stays spent
 * once it was shown.
 */
export async function sweepStatements(now = Date.now()): Promise<number> {
  const db = getFirestore();
  let swept = 0;
  const stale = await db.collectionGroup("bankStatements").where("readBy", "<=", now).limit(200).get();
  for (const d of stale.docs) {
    const doc = d.data() as BankStatementDoc;
    if (doc.status !== "reading") continue;
    await failRead(d.ref.parent.parent!.id, d.id, doc, "statement_read_timeout");
    swept += 1;
  }
  const old = await db.collectionGroup("bankStatements").where("deleteAfter", "<=", now).limit(200).get();
  for (const d of old.docs) {
    const doc = d.data() as BankStatementDoc;
    if (doc.status === "confirmed") continue;
    await dropUnsaved(d.ref.parent.parent!.id, d.id, doc);
    await d.ref.delete();
    swept += 1;
  }
  return swept;
}
