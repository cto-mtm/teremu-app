import type { BankStatementFormat } from "../vocab.js";
import type { ParsedRow } from "./types.js";

/**
 * Re-uploading an overlapping statement never duplicates
 * (docs/bank-feeds.md §Dedupe). Statement formats share no transaction id,
 * so a transaction's key uses only what every format agrees on:
 *
 *   txKey = sha256(accountId | bookedOn | amountMinor | n)
 *
 * where n is the occurrence of that (bookedOn, amountMinor) pair among the
 * statement's rows in file order — two identical 3,50 € charges on one
 * day are n = 0 and n = 1. The server hashes the material below; it is
 * pure here so the unit tier pins it.
 */
export function txKeyMaterials(accountId: string, rows: Pick<ParsedRow, "bookedOn" | "amountMinor">[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const pair = `${r.bookedOn}|${r.amountMinor}`;
    const n = seen.get(pair) ?? 0;
    seen.set(pair, n + 1);
    return `${accountId}|${pair}|${n}`;
  });
}

/** How much a format's description is worth on a merge: the bank's own
 * statement formats over a spreadsheet export over a model's reading. */
const RICHNESS: Record<BankStatementFormat, number> = { n43: 3, ofx: 3, csv: 2, xlsx: 2, xls_html: 2, pdf: 1, scan: 1 };

/** The fields a stored transaction carries from its rows. */
export interface MergeableTx {
  description: string;
  descriptionFrom: BankStatementFormat;
  counterparty?: string;
  valueOn?: string;
  scheme?: ParsedRow["scheme"];
  creditorId?: string;
  reference?: string;
  checkNumber?: string;
  balanceAfterMinor?: number;
}

/**
 * The same movement seen again (an overlapping statement): the richer
 * description wins (ties keep the stored one), and fields the stored
 * transaction lacks fill in. Returns only the fields that change — the
 * resolution and every other field are never touched by a merge.
 */
export function mergeTx(stored: MergeableTx, row: ParsedRow, format: BankStatementFormat): Partial<MergeableTx> {
  const patch: Partial<MergeableTx> = {};
  if (RICHNESS[format] > RICHNESS[stored.descriptionFrom] && row.description && row.description !== stored.description) {
    patch.description = row.description;
    patch.descriptionFrom = format;
    if (row.counterparty) patch.counterparty = row.counterparty;
  }
  const fill = <K extends "counterparty" | "valueOn" | "scheme" | "creditorId" | "reference" | "checkNumber" | "balanceAfterMinor">(k: K) => {
    if (stored[k] === undefined && row[k] !== undefined && patch[k] === undefined) patch[k] = row[k] as MergeableTx[K];
  };
  (["counterparty", "valueOn", "scheme", "creditorId", "reference", "checkNumber", "balanceAfterMinor"] as const).forEach(fill);
  return patch;
}
