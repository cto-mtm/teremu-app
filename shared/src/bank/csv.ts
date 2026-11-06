import { parseAmount, splitCsvLine, type DateOrder, type Delimiter } from "../csv.js";
import type { BankStatementFormat } from "../vocab.js";
import { decodeText, toMinor } from "./decode.js";
import { cleanDescription, isPayrollText, payrollDescription } from "./mask.js";
import { headerSignature, normalizeHeader, presetForHeader, presetForHeaderless, presetMapping, type BankPreset } from "./presets.js";
import type { ColumnMapping, ParsedRow, ParsedStatement, StatementWarning } from "./types.js";

/**
 * CSV statements, and the column logic Excel shares (xlsx.ts hands its
 * first sheet here as a table). docs/bank-feeds.md §Formats: delimiter and
 * encoding sniffed, the header found under the preamble Spanish exports
 * put above the table, dates and decimal marks settled per file, one
 * signed amount column or debit + credit, a running balance checked.
 */

/** The delimiter that splits the most lines into the same (≥ 2) number of fields. */
export function sniffDelimiter(lines: string[]): Delimiter {
  let best: Delimiter = ",";
  let bestScore = -1;
  for (const d of [";", ",", "\t"] as Delimiter[]) {
    const counts = new Map<number, number>();
    for (const line of lines.slice(0, 40)) {
      const n = splitCsvLine(line, d).length;
      if (n >= 2) counts.set(n, (counts.get(n) ?? 0) + 1);
    }
    let score = 0;
    for (const [n, freq] of counts) score = Math.max(score, freq * 100 + n);
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

/** A CSV file → rows of cells (blank lines dropped). Quoted fields may not span lines. */
export function readCsv(input: Uint8Array | string): string[][] {
  const text = typeof input === "string" ? input.replace(/^﻿/, "") : decodeText(input);
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  const d = sniffDelimiter(lines);
  return lines.map((l) => splitCsvLine(l, d));
}

// ── Header and column roles ─────────────────────────────────────────

const DATE_HEADER = /^(fecha|f\. ?(contable|operativa|operacion|valor)|date|posting date|post date|transaction date|booking date|fecha (operacion|contable|valor|movimiento))\b/;
const VALUE_DATE_HEADER = /valor|value/;
const AMOUNT_HEADER = /^(importe|amount|monto|cantidad)\b/;
const DEBIT_HEADER = /^(cargo|cargos|debe|debit|debits|withdrawal|withdrawals|retirada|salida|gasto)s?\b/;
const CREDIT_HEADER = /^(abono|abonos|haber|credit|credits|deposit|deposits|ingreso|ingresos|entrada)s?\b/;
const BALANCE_HEADER = /(saldo|balance|disponible|running bal)/;
const DESCRIPTION_HEADER = /(concepto|descripcion|description|movimiento|detalle|memo|observaciones|mas datos|payee|beneficiario|ordenante|payee name|name)/;
const REFERENCE_HEADER = /(referencia|reference)/;
const CHECK_HEADER = /(check|cheque)/;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}([ T].*)?$/;
const NUM_DATE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/;
const looksLikeDate = (cell: string): boolean => ISO_DATE.test(cell.trim()) || NUM_DATE.test(cell.trim());
const looksLikeAmount = (cell: string): boolean => /^\(?[-+]?\s*[$€£]?\s*\d[\d.,\s]*\)?-?\s*(€|EUR|USD)?$/.test(cell.trim()) && /\d/.test(cell);

const isHeaderRow = (row: string[]): boolean => {
  const norm = row.map(normalizeHeader);
  return norm.some((c) => DATE_HEADER.test(c)) && norm.some((c) => AMOUNT_HEADER.test(c) || DEBIT_HEADER.test(c) || CREDIT_HEADER.test(c));
};

/** What the table looks like before any row is read. */
export interface TableLayout {
  /** Index of the header row; -1 when the table has none. */
  headerRow: number;
  header: string[] | null;
  signature: string;
  /** A known bank layout matched the signature (or the headerless shape). */
  preset?: BankPreset;
  /** How to read it: the preset's, the account's saved one, or null (the mapper decides). */
  mapping: ColumnMapping | null;
  /** The mapper's starting point when there is no mapping. */
  guess: ColumnMapping | null;
}

/** The header row under up to 20 preamble lines, else the row before the first data row. */
function findHeader(table: string[][]): number {
  const limit = Math.min(table.length, 20);
  for (let i = 0; i < limit; i += 1) if (isHeaderRow(table[i])) return i;
  for (let i = 0; i < limit; i += 1) {
    const row = table[i];
    // The first data row: whatever sits right above it is the header
    // (none at all, -1, for a headerless export such as Wells Fargo's).
    if (row.some(looksLikeDate) && row.some((c) => !looksLikeDate(c) && looksLikeAmount(c))) return i - 1;
  }
  return -1;
}

/** A first guess of each column's role from the header's names. */
export function guessMapping(header: string[] | null, sample: string[][]): ColumnMapping | null {
  const width = Math.max(header?.length ?? 0, ...sample.slice(0, 5).map((r) => r.length));
  const names = header?.map(normalizeHeader) ?? [];
  const used = new Set<number>();
  const pick = (test: (name: string, i: number) => boolean): number | undefined => {
    for (let i = 0; i < width; i += 1) {
      if (!used.has(i) && test(names[i] ?? "", i)) {
        used.add(i);
        return i;
      }
    }
    return undefined;
  };
  const date =
    pick((n) => DATE_HEADER.test(n) && !VALUE_DATE_HEADER.test(n)) ??
    pick((n) => DATE_HEADER.test(n)) ??
    pick((_n, i) => sample.slice(0, 5).every((r) => !r[i] || looksLikeDate(r[i])) && sample.some((r) => r[i] && looksLikeDate(r[i])));
  const valueDate = pick((n) => DATE_HEADER.test(n) && VALUE_DATE_HEADER.test(n));
  const amount = pick((n) => AMOUNT_HEADER.test(n));
  const debit = amount === undefined ? pick((n) => DEBIT_HEADER.test(n)) : undefined;
  const credit = amount === undefined ? pick((n) => CREDIT_HEADER.test(n)) : undefined;
  const balance = pick((n) => BALANCE_HEADER.test(n));
  const reference = pick((n) => REFERENCE_HEADER.test(n));
  const checkNumber = pick((n) => CHECK_HEADER.test(n));
  const description: number[] = [];
  for (let i = 0; i < width; i += 1) if (!used.has(i) && DESCRIPTION_HEADER.test(names[i] ?? "")) description.push(i);
  if (date === undefined) return null;
  const mapping: ColumnMapping = { date, description };
  if (valueDate !== undefined) mapping.valueDate = valueDate;
  if (amount !== undefined) mapping.amount = amount;
  if (debit !== undefined) mapping.debit = debit;
  if (credit !== undefined) mapping.credit = credit;
  if (balance !== undefined) mapping.balance = balance;
  if (reference !== undefined) mapping.reference = reference;
  if (checkNumber !== undefined) mapping.checkNumber = checkNumber;
  return mapping;
}

/** A mapping that can read rows: a date, a description, and an amount or debit / credit. */
export const mappingComplete = (m: ColumnMapping | null | undefined): m is ColumnMapping =>
  !!m && m.date >= 0 && m.description.length > 0 && (m.amount !== undefined || m.debit !== undefined || m.credit !== undefined);

/**
 * The table's layout: its header, its signature, and how to read it — a
 * preset, else a mapping the account saved for this signature, else none
 * (with a guess for the mapper).
 */
export function detectLayout(table: string[][], saved: Record<string, ColumnMapping> = {}): TableLayout {
  const headerRow = findHeader(table);
  const header = headerRow >= 0 ? table[headerRow] : null;
  const firstData = table[headerRow + 1] ?? [];
  const signature = headerSignature(header, firstData.length);
  const preset = header ? presetForHeader(header) : presetForHeaderless(firstData);
  const fromPreset = preset ? presetMapping(preset, header) : null;
  const mapping = fromPreset ?? (mappingComplete(saved[signature]) ? saved[signature] : null);
  return {
    headerRow,
    header,
    signature,
    ...(preset && fromPreset ? { preset } : {}),
    mapping,
    guess: mapping ? null : guessMapping(header, table.slice(headerRow + 1, headerRow + 6)),
  };
}

// ── Reading rows ─────────────────────────────────────────────────────

/** An Excel serial date (days since 1899-12-30) → YYYY-MM-DD. */
function excelSerialDate(n: number): string {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86_400_000).toISOString().slice(0, 10);
}

/** A statement date cell → YYYY-MM-DD, or null. */
export function parseBankDate(raw: string, order: DateOrder): string | null {
  const s = raw.trim();
  if (!s) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/.exec(s);
  if (iso) return validDate(+iso[1], +iso[2], +iso[3]);
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (compact) return validDate(+compact[1], +compact[2], +compact[3]);
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 20_000 && n < 80_000) return excelSerialDate(n);
  }
  const m = NUM_DATE.exec(s.replace(/\s.*$/, ""));
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  const [d, mo] = order === "MDY" ? [b, a] : [a, b];
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return validDate(y, mo, d);
}

function validDate(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

/** "1.234,56-", "(1,234.56)", "-1.234,56 €" → signed minor units; null if unreadable. */
export function parseBankAmount(raw: string, decimal: "," | "."): number | null {
  let s = raw.trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (/-\s*$/.test(s)) {
    negative = !negative;
    s = s.replace(/-\s*$/, "");
  }
  s = s.trim();
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith("+")) s = s.slice(1);
  if (/[-]/.test(s.replace(/^[^\d]*/, ""))) return null;
  const v = parseAmount(s, decimal);
  if (!Number.isFinite(v)) return null;
  return (negative ? -1 : 1) * toMinor(v);
}

/** Day/month order from the values: a first part above 12 means DMY, a second MDY. */
function settleDateOrder(cells: string[], fallback: DateOrder): DateOrder {
  for (const c of cells) {
    const m = NUM_DATE.exec(c.trim().replace(/\s.*$/, ""));
    if (!m) continue;
    if (Number(m[1]) > 12) return "DMY";
    if (Number(m[2]) > 12) return "MDY";
  }
  return fallback;
}

/** Decimal mark from the values: two digits after the last separator decide. */
function settleDecimal(cells: string[], fallback: "," | "."): "," | "." {
  for (const c of cells) {
    const s = c.replace(/[^\d.,]/g, "");
    if (/\d,\d{1,2}$/.test(s)) return ",";
    if (/\d\.\d{1,2}$/.test(s)) return ".";
  }
  return fallback;
}

export interface TableReadOptions {
  /** The restaurant's convention when the file does not settle it. */
  dateOrder: DateOrder;
  decimal: "," | ".";
}

/** The rows of a table under a mapping, as a statement. */
export function readStatementTable(
  table: string[][],
  layout: Pick<TableLayout, "headerRow" | "signature" | "preset">,
  mapping: ColumnMapping,
  format: Extract<BankStatementFormat, "csv" | "xlsx" | "xls_html">,
  opts: TableReadOptions,
): ParsedStatement {
  const data = table.slice(layout.headerRow + 1).filter((r) => r.some((c) => c.trim()));
  const at = (row: string[], i: number | undefined): string => (i === undefined ? "" : (row[i] ?? "").trim());
  const dateOrder = mapping.dateOrder ?? settleDateOrder(data.map((r) => at(r, mapping.date)), opts.dateOrder);
  const moneyCols = [mapping.amount, mapping.debit, mapping.credit, mapping.balance].filter((i): i is number => i !== undefined);
  const decimal = mapping.decimal ?? settleDecimal(data.flatMap((r) => moneyCols.map((i) => at(r, i))), opts.decimal);

  const rows: ParsedRow[] = [];
  let skipped = 0;
  for (const r of data) {
    const bookedOn = parseBankDate(at(r, mapping.date), dateOrder);
    let amountMinor: number | null = null;
    if (mapping.amount !== undefined) {
      amountMinor = parseBankAmount(at(r, mapping.amount), decimal);
      if (amountMinor !== null && mapping.invertSign) amountMinor = -amountMinor;
    } else {
      const debit = parseBankAmount(at(r, mapping.debit), decimal);
      const credit = parseBankAmount(at(r, mapping.credit), decimal);
      if (debit) amountMinor = -Math.abs(debit);
      else if (credit) amountMinor = Math.abs(credit);
      else if (debit === 0 || credit === 0) amountMinor = 0;
    }
    if (!bookedOn || amountMinor === null) {
      // A total / summary line under the table is not a movement.
      skipped += 1;
      continue;
    }
    if (amountMinor === 0) continue;
    const text = mapping.description.map((i) => at(r, i)).filter(Boolean).join(" ");
    const payroll = isPayrollText(text);
    const row: ParsedRow = { bookedOn, amountMinor, description: payroll ? payrollDescription(text) : cleanDescription(text) };
    const valueOn = mapping.valueDate !== undefined ? parseBankDate(at(r, mapping.valueDate), dateOrder) : null;
    if (valueOn && valueOn !== bookedOn) row.valueOn = valueOn;
    const balance = mapping.balance !== undefined ? parseBankAmount(at(r, mapping.balance), decimal) : null;
    if (balance !== null) row.balanceAfterMinor = balance;
    const reference = at(r, mapping.reference);
    if (reference) row.reference = reference.slice(0, 40);
    const check = at(r, mapping.checkNumber);
    if (check && /\d/.test(check)) {
      row.checkNumber = check.slice(0, 20);
      row.scheme = "check";
    } else if (payroll) row.scheme = "payroll";
    else if (/\bBIZUM\b/i.test(text)) row.scheme = "bizum";
    rows.push(row);
  }

  const warnings: StatementWarning[] = [];
  if (skipped) warnings.push({ code: "rows_skipped", count: skipped });
  const balanceCheck = checkRunningBalance(rows);
  if (balanceCheck.integrity === "mismatch") warnings.push({ code: "balance_break", row: balanceCheck.breakAt });
  const dates = rows.map((r) => r.bookedOn).sort();
  return {
    format,
    account: layout.preset?.currency ? { currency: layout.preset.currency } : {},
    ...(dates.length ? { periodFrom: dates[0], periodTo: dates[dates.length - 1] } : {}),
    ...(balanceCheck.opening !== undefined ? { openingMinor: balanceCheck.opening, closingMinor: balanceCheck.closing } : {}),
    rows,
    integrity: balanceCheck.integrity,
    warnings,
    signature: layout.signature,
    ...(layout.preset ? { presetId: layout.preset.id } : {}),
  };
}

/**
 * A running balance column must chain: each row's balance = the previous
 * one's + its amount, in chronological order — which is the file order or
 * its reverse (many banks list newest first). Rows without a balance leave
 * the statement unchecked.
 */
export function checkRunningBalance(rows: ParsedRow[]): {
  integrity: ParsedStatement["integrity"];
  opening?: number;
  closing?: number;
  breakAt?: number;
} {
  if (rows.length < 2 || rows.some((r) => r.balanceAfterMinor === undefined)) return { integrity: "unchecked" };
  const chains = (list: ParsedRow[]): number => {
    for (let i = 1; i < list.length; i += 1) {
      if (list[i - 1].balanceAfterMinor! + list[i].amountMinor !== list[i].balanceAfterMinor) return i;
    }
    return -1;
  };
  const newestFirst = rows[0].bookedOn > rows[rows.length - 1].bookedOn;
  const forward = newestFirst ? [...rows].reverse() : rows;
  const backward = newestFirst ? rows : [...rows].reverse();
  for (const list of [forward, backward]) {
    if (chains(list) === -1) {
      const first = list[0];
      const last = list[list.length - 1];
      return { integrity: "balanced", opening: first.balanceAfterMinor! - first.amountMinor, closing: last.balanceAfterMinor };
    }
  }
  const at = chains(forward);
  // 1-based, in file order.
  return { integrity: "mismatch", breakAt: newestFirst ? rows.length - at : at + 1 };
}
