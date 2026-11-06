import { createHash } from "node:crypto";
import { logger } from "firebase-functions/v2";
import { getFirestore, type Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import type { Currency } from "@teremu/shared";
import { RequestError } from "../pipeline.js";
import { consumeBankPdf, refundBankPdf, type PlanInfo } from "../plan.js";
import { UnreadableDocumentError } from "../email/pdf.js";
import type { BankAccountChoice, BankRow, BankStatementDoc, CreateBankStatement } from "../models.js";
import { accountsCol, resolveAccount } from "./accounts.js";
import { MAX_STATEMENT_PAGES, readStatementPdf } from "./pdf.js";
import { expireAtFor, recomputeCoverage, removeStatementTransactions, sanitizeRow, statementsCol, upsertTransactions, widenCoverage } from "./store.js";

/**
 * Statements (docs/bank-feeds.md §Data model): a structured file's rows
 * arrive after the on-device preview and are written at once; a PDF is
 * read here, waits in `review` until the owner confirms its account, and
 * its file is deleted on confirmation (swept after 7 days otherwise).
 * Logs carry ids only — never amounts, descriptions, last 4 or names.
 */

const DAY_MS = 86_400_000;
const PDF_KEEP_MS = 7 * DAY_MS;
export const MAX_PDF_BYTES = 10 * 1024 * 1024;

/** A file name for display only: no path, no control characters, 200 characters. */
export const displayName = (raw: string): string =>
  raw.replace(/^.*[\\/]/, "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);

/** The wire shape. `pending` (a PDF's rows awaiting confirmation) only on request. */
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

/** Write a statement's rows into the account and widen its coverage. */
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
  return counts(rows, added, merged);
}

const period = (rows: BankRow[], from?: string | null, to?: string | null): { from: string | null; to: string | null } => {
  const days = rows.map((r) => r.bookedOn).sort();
  return { from: from ?? days[0] ?? null, to: to ?? days[days.length - 1] ?? null };
};

/** POST /bank/statements — a structured file (Norma 43, CSV, Excel, OFX). */
export async function createStatement(rid: string, uid: string, body: CreateBankStatement, plan: PlanInfo) {
  const fileHash = body.fileHash;
  const dup = await duplicateOf(rid, fileHash);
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
  const ref = statementsCol(rid).doc();
  const now = Date.now();
  const mapping = body.mapping ? { [`mappings.${body.mapping.signature}`]: body.mapping.columns } : {};
  const learnCode = body.bankCode && !account.doc.bankCode ? { bankCode: body.bankCode } : {};
  const doc: BankStatementDoc & { expireAt: Timestamp } = {
    accountId: account.id,
    format: body.format,
    presetId: body.presetId ?? null,
    fileName: displayName(body.fileName),
    fileHash,
    currency: body.currency,
    periodFrom: from,
    periodTo: to,
    openingMinor: body.openingMinor ?? null,
    closingMinor: body.closingMinor ?? null,
    integrity: body.integrity,
    warnings: [],
    counts: counts(rows, 0, 0),
    status: "confirmed",
    pdf: null,
    pending: null,
    uploadedBy: uid,
    createdAt: now,
    confirmedAt: now,
    expireAt: expireAtFor(new Date(now).toISOString().slice(0, 10)),
  };
  // The statement doc goes first, so a crash midway leaves a record the
  // owner can delete (which removes whatever rows did land).
  await ref.set(doc);
  doc.counts = await commitRows(rid, ref.id, account, body.currency, body.format, rows, from, to, { ...mapping, ...learnCode });
  await ref.update({ counts: doc.counts });
  logger.info("bank_statement_created", { rid, statementId: ref.id, accountId: account.id, format: body.format });
  return statementView(ref.id, doc);
}

/** POST /bank/statements/pdf — read now, confirm later. */
export async function createPdfStatement(rid: string, uid: string, file: Buffer, fileName: string, plan: PlanInfo) {
  const fileHash = createHash("sha256").update(file).digest("hex");
  const dup = await duplicateOf(rid, fileHash);
  if (dup) throw Object.assign(new RequestError("duplicate_statement", 409), { id: dup });
  const charged = await consumeBankPdf(rid);
  if (!charged) throw new RequestError("bank_pdf_limit", 402);
  const ref = statementsCol(rid).doc();
  const storagePath = `bankStatements/${rid}/${ref.id}.pdf`;
  const now = Date.now();
  const doc: BankStatementDoc & { expireAt: Timestamp } = {
    accountId: null,
    format: "pdf",
    presetId: null,
    fileName: displayName(fileName),
    fileHash,
    currency: null,
    periodFrom: null,
    periodTo: null,
    openingMinor: null,
    closingMinor: null,
    integrity: "unchecked",
    warnings: [],
    counts: counts([], 0, 0),
    status: "reading",
    pdf: { storagePath, pages: 0, deleteAfter: now + PDF_KEEP_MS },
    pending: null,
    uploadedBy: uid,
    createdAt: now,
    confirmedAt: null,
    expireAt: expireAtFor(new Date(now).toISOString().slice(0, 10)),
  };
  await ref.set(doc);
  const stored = getStorage().bucket().file(storagePath);
  try {
    await stored.save(file, { contentType: "application/pdf", resumable: false });
    const read = await readStatementPdf(file, plan.currency);
    if (read.pages > MAX_STATEMENT_PAGES) throw new RequestError("pdf_too_long", 413);
    if (read.rows.length === 0) throw new RequestError("statement_unreadable", 422);
    Object.assign(doc, {
      currency: read.currency,
      periodFrom: read.periodFrom,
      periodTo: read.periodTo,
      openingMinor: read.openingMinor,
      closingMinor: read.closingMinor,
      integrity: read.integrity,
      warnings: read.warnings,
      counts: counts(read.rows, 0, 0),
      status: "review",
      pdf: { storagePath, pages: read.pages, deleteAfter: now + PDF_KEEP_MS },
      pending: { rows: read.rows, last4: read.last4, bankName: read.bankName },
    } satisfies Partial<BankStatementDoc>);
    await ref.set(doc);
    logger.info("bank_statement_pdf_read", { rid, statementId: ref.id, pages: read.pages, integrity: read.integrity });
    return statementView(ref.id, doc, true);
  } catch (err) {
    // Nothing kept of a file that could not be read, and the allowance comes back.
    await refundBankPdf(rid, charged);
    await stored.delete({ ignoreNotFound: true }).catch(() => undefined);
    await ref.delete();
    if (err instanceof UnreadableDocumentError) throw new RequestError("pdf_unreadable", 422);
    if (err instanceof RequestError) throw err;
    logger.error("bank_statement_pdf_failed", { rid, statementId: ref.id, err: err instanceof Error ? err.message : String(err) });
    throw new RequestError("statement_read_failed", 502);
  }
}

/** POST /bank/statements/:id/confirm — a PDF out of review into its account. */
export async function confirmPdfStatement(rid: string, uid: string, id: string, choice: BankAccountChoice, currencyPick: Currency | undefined, plan: PlanInfo) {
  const ref = statementsCol(rid).doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new RequestError("statement_not_found", 404);
  const doc = snap.data() as BankStatementDoc;
  if (doc.status !== "review" || !doc.pending) throw new RequestError("statement_not_in_review", 409);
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
  const result = await commitRows(rid, id, account, currency, "pdf", rows, doc.periodFrom, doc.periodTo);
  if (doc.pdf) await getStorage().bucket().file(doc.pdf.storagePath).delete({ ignoreNotFound: true });
  const confirmed: BankStatementDoc = { ...doc, accountId: account.id, currency, counts: result, status: "confirmed", pdf: null, pending: null, confirmedAt: Date.now() };
  await ref.update({ accountId: account.id, currency, counts: result, status: "confirmed", pdf: null, pending: null, confirmedAt: confirmed.confirmedAt });
  logger.info("bank_statement_confirmed", { rid, statementId: id, accountId: account.id });
  return statementView(id, confirmed);
}

/** DELETE /bank/statements/:id — the statement, the rows only it contributed, its file. */
export async function deleteStatement(rid: string, id: string) {
  const ref = statementsCol(rid).doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new RequestError("statement_not_found", 404);
  const doc = snap.data() as BankStatementDoc;
  const removed = await removeStatementTransactions(rid, id);
  if (doc.pdf) await getStorage().bucket().file(doc.pdf.storagePath).delete({ ignoreNotFound: true }).catch(() => undefined);
  await ref.delete();
  if (doc.accountId) await recomputeCoverage(rid, doc.accountId);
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
 * The daily `bankMonthly` sweep: a PDF never confirmed is deleted with its
 * statement record after 7 days (§Privacy). Its allowance stays spent —
 * it was read.
 */
export async function sweepUnconfirmedPdfs(now = Date.now()): Promise<number> {
  const snap = await getFirestore().collectionGroup("bankStatements").where("pdf.deleteAfter", "<=", now).limit(200).get();
  const bucket = getStorage().bucket();
  let swept = 0;
  for (const d of snap.docs) {
    const doc = d.data() as BankStatementDoc;
    if (doc.status === "confirmed") continue;
    if (doc.pdf) await bucket.file(doc.pdf.storagePath).delete({ ignoreNotFound: true }).catch(() => undefined);
    await d.ref.delete();
    swept += 1;
  }
  return swept;
}
