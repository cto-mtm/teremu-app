import { DECIMAL_POINT_CURRENCIES } from "./vocab.js";
import type { Delimiter } from "./csv.js";

/**
 * Writing delimited text (the data exports; docs/assistant-refinement-plan.md
 * §5). The mirror of csv.ts: what `parseAmount` / `splitCsvLine` read, this
 * writes, so a file leaving Teremu opens in the spreadsheet of the country
 * its money belongs to. Pure, no I/O.
 */

/** The decimal mark a currency's documents use ("USD" -> ".", "EUR" -> ",") —
 * exports and paper follow the money, not the reader's language. */
export function decimalMarkForCurrency(currency: string | null | undefined): "," | "." {
  return currency && (DECIMAL_POINT_CURRENCIES as ReadonlySet<string>).has(currency) ? "." : ",";
}

export interface CsvDialect {
  delimiter: Delimiter;
  decimal: "," | ".";
}

/** Spain / EU: `;` and a decimal comma. US / MX / UK / CA: `,` and a decimal point. */
export function csvDialect(currency: string | null | undefined): CsvDialect {
  const decimal = decimalMarkForCurrency(currency);
  return { delimiter: decimal === "," ? ";" : ",", decimal };
}

export type CsvCell = string | number | null | undefined;

/** A spreadsheet runs a cell that starts with one of these as a formula;
 * vendor names and notes come from OCR and typing, so they are defanged. */
const FORMULA_START = /^[=+\-@\t\r]/;

function cell(value: CsvCell, d: CsvDialect): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    // Up to 6 decimals, no trailing zeros; the dialect's mark.
    return String(Math.round(value * 1e6) / 1e6).replace(".", d.decimal);
  }
  const text = FORMULA_START.test(value) ? `'${value}` : value;
  return /["\r\n]/.test(text) || text.includes(d.delimiter) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Header + rows as CSV text with CRLF line ends (RFC 4180). No BOM: the caller adds it for Excel. */
export function toCsv(header: string[], rows: CsvCell[][], dialect: CsvDialect): string {
  const line = (cells: CsvCell[]) => cells.map((c) => cell(c, dialect)).join(dialect.delimiter);
  return [line(header), ...rows.map(line)].join("\r\n") + "\r\n";
}
