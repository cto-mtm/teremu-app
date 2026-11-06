import { createHash } from "node:crypto";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { cleanDescription, cleanText, maskNumbers, mergeTx, payrollDescription, txKeyMaterials, type BankStatementFormat, type Currency, type MergeableTx } from "@teremu/shared";
import type { BankAccountDoc, BankRow, BankTransactionDoc } from "../models.js";
import { accountsCol } from "./accounts.js";

/**
 * The one transaction store (docs/bank-feeds.md §Principles 1, 3): rows →
 * keys → upsert. A transaction doc is created or merged only by its
 * dedupe key, so an overlapping statement merges instead of duplicating,
 * and a merge never touches the resolution.
 */

const db = () => getFirestore();
export const transactionsCol = (rid: string) => db().collection(`restaurants/${rid}/bankTransactions`);
export const statementsCol = (rid: string) => db().collection(`restaurants/${rid}/bankStatements`);

/** Kept 24 months after the booking date, then Firestore's TTL removes it (§Privacy). */
export const RETENTION_MONTHS = 24;
export function expireAtFor(day: string): Timestamp {
  const [y, m, d] = day.split("-").map(Number);
  return Timestamp.fromMillis(Date.UTC(y, m - 1 + RETENTION_MONTHS, d));
}

/** The document id of a transaction: sha256 of its key material (shared txKeyMaterials). */
export const txKeys = (accountId: string, rows: Pick<BankRow, "bookedOn" | "amountMinor">[]): string[] =>
  txKeyMaterials(accountId, rows).map((m) => createHash("sha256").update(m).digest("hex"));

/** What the server stores of a row, whatever the client sent: masked again,
 * capped, and a payroll movement without a name (docs/security.md). */
export function sanitizeRow(row: BankRow): BankRow {
  if (row.scheme === "payroll") {
    const { counterparty: _named, ...rest } = row;
    return { ...rest, description: payrollDescription(row.description) };
  }
  const out: BankRow = { ...row, description: cleanDescription(row.description) };
  if (row.counterparty !== undefined) {
    const c = cleanText(maskNumbers(row.counterparty));
    if (c) out.counterparty = c;
    else delete out.counterparty;
  }
  return out;
}

const WRITE_CHUNK = 400;
const READ_CHUNK = 300;

/** Upsert a statement's rows into the account's transactions; counts what was new. */
export async function upsertTransactions(
  rid: string,
  accountId: string,
  statementId: string,
  currency: Currency,
  format: BankStatementFormat,
  rows: BankRow[],
): Promise<{ added: number; merged: number }> {
  const keys = txKeys(accountId, rows);
  const refs = keys.map((k) => transactionsCol(rid).doc(k));
  let added = 0;
  let merged = 0;
  const now = Date.now();
  for (let i = 0; i < refs.length; i += READ_CHUNK) {
    const chunk = refs.slice(i, i + READ_CHUNK);
    const snaps = await db().getAll(...chunk);
    for (let j = 0; j < chunk.length; j += WRITE_CHUNK) {
      const batch = db().batch();
      snaps.slice(j, j + WRITE_CHUNK).forEach((snap, k) => {
        const row = rows[i + j + k];
        if (snap.exists) {
          const stored = snap.data() as BankTransactionDoc;
          const patch: Partial<MergeableTx> & Record<string, unknown> = mergeTx(stored as MergeableTx, row, format);
          batch.update(snap.ref, {
            ...patch,
            statementIds: FieldValue.arrayUnion(statementId),
            ...(row.sourceId && !stored.sourceIds?.fitid && format === "ofx" ? { "sourceIds.fitid": row.sourceId } : {}),
          });
          merged += 1;
        } else {
          const doc: BankTransactionDoc & { expireAt: Timestamp } = {
            accountId,
            bookedOn: row.bookedOn,
            amountMinor: row.amountMinor,
            currency,
            description: row.description,
            descriptionFrom: format,
            sourceIds: format === "ofx" && row.sourceId ? { fitid: row.sourceId } : {},
            statementIds: [statementId],
            resolution: { status: "unmatched" },
            createdAt: now,
            expireAt: expireAtFor(row.bookedOn),
          };
          for (const k2 of ["valueOn", "counterparty", "scheme", "creditorId", "reference", "checkNumber", "balanceAfterMinor"] as const) {
            if (row[k2] !== undefined) (doc as Record<string, unknown>)[k2] = row[k2];
          }
          batch.set(snap.ref, doc);
          added += 1;
        }
      });
      await batch.commit();
    }
  }
  return { added, merged };
}

/**
 * A deleted statement takes with it the transactions only it contributed
 * (and their resolutions); the ones another statement also covers stay.
 * Expenses filed from them are the owner's bookkeeping and stay (1b).
 */
export async function removeStatementTransactions(rid: string, statementId: string): Promise<number> {
  const snap = await transactionsCol(rid).where("statementIds", "array-contains", statementId).get();
  let removed = 0;
  for (let i = 0; i < snap.docs.length; i += WRITE_CHUNK) {
    const batch = db().batch();
    for (const d of snap.docs.slice(i, i + WRITE_CHUNK)) {
      const ids = (d.get("statementIds") as string[] | undefined) ?? [];
      if (ids.length <= 1) {
        batch.delete(d.ref);
        removed += 1;
      } else batch.update(d.ref, { statementIds: FieldValue.arrayRemove(statementId) });
    }
    await batch.commit();
  }
  return removed;
}

/** Re-derive an account's coverage from its confirmed statements (after a delete). */
export async function recomputeCoverage(rid: string, accountId: string): Promise<void> {
  const snap = await statementsCol(rid).where("accountId", "==", accountId).where("status", "==", "confirmed").get();
  let from: string | null = null;
  let through: string | null = null;
  for (const d of snap.docs) {
    const f = d.get("periodFrom") as string | null;
    const t = d.get("periodTo") as string | null;
    if (f && (!from || f < from)) from = f;
    if (t && (!through || t > through)) through = t;
  }
  await accountsCol(rid).doc(accountId).update({ coveredFrom: from, coveredThrough: through });
}

/** Widen an account's coverage with a newly confirmed statement's period. */
export function widenCoverage(doc: Pick<BankAccountDoc, "coveredFrom" | "coveredThrough">, from: string | null, to: string | null) {
  return {
    coveredFrom: from && (!doc.coveredFrom || from < doc.coveredFrom) ? from : doc.coveredFrom,
    coveredThrough: to && (!doc.coveredThrough || to > doc.coveredThrough) ? to : doc.coveredThrough,
  };
}
