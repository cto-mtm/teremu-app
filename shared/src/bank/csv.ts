import { parseAmount, splitCsvLine, type DateOrder, type Delimiter } from "../csv.js";
import type { BankStatementFormat } from "../vocab.js";
import { decodeText, toMinor } from "./decode.js";
import { cleanDescription, isPayrollText, payrollDescription } from "./mask.js";
import type { TableMapping } from "./mapping.js";
import type { ColumnMapping, ParsedRow, ParsedStatement, StatementWarning } from "./types.js";
import { verificationWarnings, verifyBalances } from "./verify.js";

/**
 * CSV statements, and the row reading Excel shares (xlsx.ts hands its
 * first sheet here as a table). docs/bank-feeds.md §Reading statements:
 * delimiter and encoding sniffed; the column mapping comes from the model
 * once per layout (mapping.ts), and every row is then read here by code —
 * dates and decimal marks settled per file, one signed amount column or
 * debit + credit, a running balance checked (verify.ts).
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

// ── Reading rows ─────────────────────────────────────────────────────

const NUM_DATE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/;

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
  at: Pick<TableMapping, "headerRow" | "signature">,
  mapping: ColumnMapping,
  format: Extract<BankStatementFormat, "csv" | "xlsx" | "xls_html">,
  opts: TableReadOptions,
): ParsedStatement {
  const data = table.slice(at.headerRow + 1).filter((r) => r.some((c) => c.trim()));
  const cell = (row: string[], i: number | undefined): string => (i === undefined ? "" : (row[i] ?? "").trim());
  const dateOrder = mapping.dateOrder ?? settleDateOrder(data.map((r) => cell(r, mapping.date)), opts.dateOrder);
  const moneyCols = [mapping.amount, mapping.debit, mapping.credit, mapping.balance].filter((i): i is number => i !== undefined);
  const decimal = mapping.decimal ?? settleDecimal(data.flatMap((r) => moneyCols.map((i) => cell(r, i))), opts.decimal);

  const rows: ParsedRow[] = [];
  let skipped = 0;
  for (const r of data) {
    const bookedOn = parseBankDate(cell(r, mapping.date), dateOrder);
    let amountMinor: number | null = null;
    if (mapping.amount !== undefined) {
      amountMinor = parseBankAmount(cell(r, mapping.amount), decimal);
      if (amountMinor !== null && mapping.invertSign) amountMinor = -amountMinor;
    } else {
      const debit = parseBankAmount(cell(r, mapping.debit), decimal);
      const credit = parseBankAmount(cell(r, mapping.credit), decimal);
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
    const text = mapping.description.map((i) => cell(r, i)).filter(Boolean).join(" ");
    const payroll = isPayrollText(text);
    const row: ParsedRow = { bookedOn, amountMinor, description: payroll ? payrollDescription(text) : cleanDescription(text) };
    const valueOn = mapping.valueDate !== undefined ? parseBankDate(cell(r, mapping.valueDate), dateOrder) : null;
    if (valueOn && valueOn !== bookedOn) row.valueOn = valueOn;
    const balance = mapping.balance !== undefined ? parseBankAmount(cell(r, mapping.balance), decimal) : null;
    if (balance !== null) row.balanceAfterMinor = balance;
    if (payroll) row.scheme = "payroll";
    else if (/\bBIZUM\b/i.test(text)) row.scheme = "bizum";
    rows.push(row);
  }

  const warnings: StatementWarning[] = [];
  if (skipped) warnings.push({ code: "rows_skipped", count: skipped });
  // A spreadsheet prints no opening or closing of its own: a running
  // balance column is the check, and the balances it derives.
  const v = verifyBalances(rows);
  warnings.push(...verificationWarnings(v));
  const dates = rows.map((r) => r.bookedOn).sort();
  return {
    format,
    account: {},
    ...(dates.length ? { periodFrom: dates[0], periodTo: dates[dates.length - 1] } : {}),
    ...(v.openingMinor !== undefined ? { openingMinor: v.openingMinor } : {}),
    ...(v.closingMinor !== undefined ? { closingMinor: v.closingMinor } : {}),
    rows,
    integrity: v.integrity,
    warnings,
    signature: at.signature,
  };
}
