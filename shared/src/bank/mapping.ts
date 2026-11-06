import type { DateOrder } from "../csv.js";
import { maskNumbers } from "./mask.js";
import type { ColumnMapping } from "./types.js";

/**
 * CSV and Excel statements have no standard layout (docs/bank-feeds.md
 * §Reading statements). Nobody maintains per-bank layouts: the model reads
 * the top of the table once and proposes how its columns map (the API's
 * `POST /bank/mappings`); code then reads every row with that mapping
 * (csv.ts readStatementTable), and the mapping is saved on the account
 * under the header's signature, so next month's file with the same header
 * needs no model call. This file holds the pure parts both sides share:
 * the signature, the masked sample the model sees, the lookup of a saved
 * mapping, the proposal's validation, and the deterministic heuristic the
 * offline mock stands in with.
 */

/** Rows the model sees: the preamble a Spanish export puts above the table, the header and ~10 data rows. */
export const SAMPLE_ROWS = 20;
/** Columns and characters per cell sent: enough to recognise a column, never the whole file. */
export const SAMPLE_COLS = 30;
export const SAMPLE_CELL = 80;

/** A header cell as compared: lower case, no accents, single spaces. */
export function normalizeHeader(cell: string): string {
  return cell
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** FNV-1a, 32 bits: a short, deterministic hash both sides agree on. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * The signature of a header row (case, accents, spacing and trailing
 * empty cells ignored), or of a headerless table by its column count.
 * Saved mappings are keyed by it.
 */
export function headerSignature(header: string[] | null, columns = 0): string {
  if (!header) return `h0_${columns}`;
  const cells = header.map(normalizeHeader);
  while (cells.length && !cells[cells.length - 1]) cells.pop();
  return `h_${fnv1a(cells.join("|"))}`;
}

/** The top of a table as the model may see it: capped and masked (IBANs, card numbers). */
export function mappingSample(table: string[][]): string[][] {
  return table.slice(0, SAMPLE_ROWS).map((row) => row.slice(0, SAMPLE_COLS).map((c) => maskNumbers(c.trim().slice(0, SAMPLE_CELL))));
}

/** How a table reads, once the header row is known. */
export interface TableMapping {
  /** Index of the header row in the table; -1 when the table has none. */
  headerRow: number;
  signature: string;
  mapping: ColumnMapping;
}

/** The signature a table has with its header at `headerRow` (-1 = headerless). */
export function signatureAt(table: string[][], headerRow: number): string {
  return headerRow >= 0 ? headerSignature(table[headerRow] ?? []) : headerSignature(null, (table[0] ?? []).length);
}

/**
 * A mapping the restaurant's accounts already saved for this table: a row
 * among the first SAMPLE_ROWS whose signature is saved is the header (the
 * preamble above it may change month to month); else a headerless layout
 * of the same width.
 */
export function findSavedMapping(table: string[][], saved: Record<string, ColumnMapping>): TableMapping | null {
  for (let i = 0; i < Math.min(table.length, SAMPLE_ROWS); i += 1) {
    const signature = headerSignature(table[i]);
    if (saved[signature]) return { headerRow: i, signature, mapping: saved[signature] };
  }
  const headerless = signatureAt(table, -1);
  return saved[headerless] ? { headerRow: -1, signature: headerless, mapping: saved[headerless] } : null;
}

/**
 * What the model proposes (and the offline heuristic too): the header row
 * and each role's column, by index into the sample it was shown. A
 * `null` role is absent. The API validates it (validateProposal) before
 * anyone reads a row with it.
 */
export interface MappingProposal {
  headerRow: number;
  date: number;
  description: number[];
  amount: number | null;
  debit: number | null;
  credit: number | null;
  valueDate: number | null;
  balance: number | null;
  dateOrder: DateOrder | "YMD";
  decimal: "," | ".";
  /** How the single amount column signs money out. */
  sign: "negative_is_out" | "positive_is_out";
}

/**
 * A proposal → a mapping, if it can read rows: indexes inside the sample's
 * width, distinct roles, a date, a description, and one signed amount or
 * debit / credit. Null otherwise (the model's slip never reaches a parser).
 */
export function validateProposal(p: MappingProposal, sample: string[][]): Omit<TableMapping, "signature"> | null {
  const width = Math.max(0, ...sample.map((r) => r.length));
  if (!Number.isInteger(p.headerRow) || p.headerRow < -1 || p.headerRow >= sample.length - 1) return null;
  const col = (i: number | null): number | undefined => (i !== null && Number.isInteger(i) && i >= 0 && i < width ? i : undefined);
  const date = col(p.date);
  const description = [...new Set(p.description.map(col).filter((i): i is number => i !== undefined))].sort((a, b) => a - b);
  const amount = col(p.amount);
  const debit = amount === undefined ? col(p.debit) : undefined;
  const credit = amount === undefined ? col(p.credit) : undefined;
  if (date === undefined || description.length === 0 || (amount === undefined && debit === undefined && credit === undefined)) return null;
  const singles = [date, amount, debit, credit, col(p.valueDate), col(p.balance)].filter((i): i is number => i !== undefined);
  if (new Set(singles).size !== singles.length || singles.some((i) => description.includes(i))) return null;
  const mapping: ColumnMapping = { date, description, ...(p.dateOrder !== "YMD" ? { dateOrder: p.dateOrder } : {}), decimal: p.decimal };
  if (amount !== undefined) mapping.amount = amount;
  if (debit !== undefined) mapping.debit = debit;
  if (credit !== undefined) mapping.credit = credit;
  if (col(p.valueDate) !== undefined) mapping.valueDate = col(p.valueDate);
  if (col(p.balance) !== undefined) mapping.balance = col(p.balance);
  if (amount !== undefined && p.sign === "positive_is_out") mapping.invertSign = true;
  // The signature is the device's to compute, from its own unmasked header (signatureAt).
  return { headerRow: p.headerRow, mapping };
}

// ── The offline heuristic (synonyms on header names) ─────────────────
// Stands in for the model in the emulator and the suite (no keys); never
// used when a model is configured.

const DATE_HEADER = /^(fecha|f\. ?(contable|operativa|operacion|valor)|date|posting date|post date|transaction date|booking date|fecha (operacion|contable|valor|movimiento))\b/;
const VALUE_DATE_HEADER = /valor|value/;
const AMOUNT_HEADER = /^(importe|amount|monto|cantidad)\b/;
const DEBIT_HEADER = /^(cargo|cargos|debe|debit|debits|withdrawal|withdrawals|retirada|salida|gasto)s?\b/;
const CREDIT_HEADER = /^(abono|abonos|haber|credit|credits|deposit|deposits|ingreso|ingresos|entrada)s?\b/;
const BALANCE_HEADER = /(saldo|balance|disponible|running bal)/;
const DESCRIPTION_HEADER = /(concepto|descripcion|description|movimiento|detalle|memo|observaciones|mas datos|payee|beneficiario|ordenante|name)/;

const NUM_DATE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/;
const looksLikeDate = (cell: string): boolean => /^\d{4}-\d{2}-\d{2}([ T].*)?$/.test(cell.trim()) || NUM_DATE.test(cell.trim());
const looksLikeAmount = (cell: string): boolean => /^\(?[-+]?\s*[$€£]?\s*\d[\d.,\s]*\)?-?\s*(€|EUR|USD)?$/.test(cell.trim()) && /\d/.test(cell);

const isHeaderRow = (row: string[]): boolean => {
  const norm = row.map(normalizeHeader);
  return norm.some((c) => DATE_HEADER.test(c)) && norm.some((c) => AMOUNT_HEADER.test(c) || DEBIT_HEADER.test(c) || CREDIT_HEADER.test(c));
};

/** The day/month order the sample's dates settle, else DMY (the offline default). */
function sampleDateOrder(cells: string[]): DateOrder | "YMD" {
  if (cells.some((c) => /^\d{4}-\d{2}-\d{2}/.test(c.trim()))) return "YMD";
  for (const c of cells) {
    const m = NUM_DATE.exec(c.trim());
    if (!m) continue;
    if (Number(m[1]) > 12) return "DMY";
    if (Number(m[2]) > 12) return "MDY";
  }
  return "DMY";
}

/** The decimal mark the sample's amounts settle: two digits after the last separator decide. */
function sampleDecimal(cells: string[]): "," | "." {
  for (const c of cells) {
    const s = c.replace(/[^\d.,]/g, "");
    if (/\d,\d{1,2}$/.test(s)) return ",";
    if (/\d\.\d{1,2}$/.test(s)) return ".";
  }
  return ",";
}

/**
 * The offline stand-in for the model: the header row is the first with a
 * date-like and an amount-like name (else the row above the first data
 * row), and each role is the first column whose name matches its synonyms.
 */
export function heuristicProposal(sample: string[][]): MappingProposal | null {
  let headerRow = sample.findIndex(isHeaderRow);
  if (headerRow < 0) {
    const firstData = sample.findIndex((r) => r.some(looksLikeDate) && r.some((c) => !looksLikeDate(c) && looksLikeAmount(c)));
    if (firstData < 0) return null;
    headerRow = firstData - 1;
  }
  const header = headerRow >= 0 ? sample[headerRow].map(normalizeHeader) : [];
  const data = sample.slice(headerRow + 1);
  const width = Math.max(header.length, ...data.map((r) => r.length));
  const used = new Set<number>();
  const pick = (test: (name: string, i: number) => boolean): number | null => {
    for (let i = 0; i < width; i += 1) {
      if (!used.has(i) && test(header[i] ?? "", i)) {
        used.add(i);
        return i;
      }
    }
    return null;
  };
  const date =
    pick((n) => DATE_HEADER.test(n) && !VALUE_DATE_HEADER.test(n)) ??
    pick((n) => DATE_HEADER.test(n)) ??
    pick((_n, i) => data.some((r) => r[i] && looksLikeDate(r[i])) && data.every((r) => !r[i] || looksLikeDate(r[i])));
  if (date === null) return null;
  const valueDate = pick((n) => DATE_HEADER.test(n) && VALUE_DATE_HEADER.test(n));
  const amount = pick((n) => AMOUNT_HEADER.test(n));
  const debit = amount === null ? pick((n) => DEBIT_HEADER.test(n)) : null;
  const credit = amount === null ? pick((n) => CREDIT_HEADER.test(n)) : null;
  const balance = pick((n) => BALANCE_HEADER.test(n));
  // A headerless table: the text column is the longest, the amount the first number.
  const description: number[] = [];
  for (let i = 0; i < width; i += 1) if (!used.has(i) && DESCRIPTION_HEADER.test(header[i] ?? "")) description.push(i);
  let headerlessAmount: number | null = null;
  if (headerRow < 0) {
    headerlessAmount = amount ?? pick((_n, i) => data.every((r) => !r[i] || looksLikeAmount(r[i])) && data.some((r) => r[i] && looksLikeAmount(r[i])));
    const longest = [...Array(width).keys()]
      .filter((i) => !used.has(i))
      .sort((a, b) => Math.max(...data.map((r) => (r[b] ?? "").length)) - Math.max(...data.map((r) => (r[a] ?? "").length)))[0];
    if (longest !== undefined) description.push(longest);
  }
  const theAmount = amount ?? headerlessAmount;
  if (description.length === 0 || (theAmount === null && debit === null && credit === null)) return null;
  const moneyCells = data.flatMap((r) => [theAmount, debit, credit, balance].filter((i): i is number => i !== null).map((i) => r[i] ?? ""));
  return {
    headerRow,
    date,
    description,
    amount: theAmount,
    debit,
    credit,
    valueDate,
    balance,
    dateOrder: sampleDateOrder(data.map((r) => r[date] ?? "")),
    decimal: sampleDecimal(moneyCells),
    sign: "negative_is_out",
  };
}
