import { decodeText } from "./decode.js";
import { detectLayout, readCsv, type TableLayout } from "./csv.js";
import { looksLikeN43, parseN43 } from "./n43.js";
import { looksLikeOfx, parseOfx } from "./ofx.js";
import { readHtmlTable, readSpreadsheetMl, readXlsx, SpreadsheetError, xlsKind } from "./xlsx.js";
import type { ColumnMapping, ParsedStatement } from "./types.js";

/**
 * The scanner's content sniffing for bank files (docs/bank-feeds.md §The
 * monthly loop, step 2): a file that is not a photo or a PDF is read here,
 * on the device, and never uploaded — only its normalized rows are.
 */

/** Statement files the scanner's file picker accepts besides PDFs. */
export const BANK_FILE_ACCEPT = ".n43,.aeb,.q43,.txt,.csv,.tsv,.xls,.xlsx,.ofx,.qfx";

export type BankFileRead =
  /** Self-describing formats: ready for the preview. */
  | { kind: "statements"; statements: ParsedStatement[] }
  /** CSV / Excel: a table and its layout; the preview (or the mapper) reads the rows. */
  | { kind: "table"; format: "csv" | "xlsx" | "xls_html"; table: string[][]; layout: TableLayout }
  /** Not readable as a statement: `biff` = a binary .xls (download Norma 43 or CSV). */
  | { kind: "error"; reason: "biff" | "unreadable" | "empty" };

const ext = (name: string): string => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
const isZip = (b: Uint8Array): boolean => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/**
 * Read a picked or shared file as a bank statement. `saved` are the column
 * mappings the restaurant's accounts saved, by header signature.
 */
export async function readBankFile(name: string, file: Blob, saved: Record<string, ColumnMapping> = {}): Promise<BankFileRead> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length === 0) return { kind: "error", reason: "empty" };
  const table = (format: "csv" | "xlsx" | "xls_html", rows: string[][]): BankFileRead =>
    rows.length === 0 ? { kind: "error", reason: "unreadable" } : { kind: "table", format, table: rows, layout: detectLayout(rows, saved) };
  try {
    if (isZip(bytes)) return table("xlsx", await readXlsx(file));
    const head = decodeText(bytes.subarray(0, 4096));
    const kind = xlsKind(bytes, head);
    if (kind === "biff") return { kind: "error", reason: "biff" };
    const text = decodeText(bytes);
    if (looksLikeN43(text)) {
      const statements = parseN43(text);
      return statements.length ? { kind: "statements", statements } : { kind: "error", reason: "unreadable" };
    }
    if (looksLikeOfx(text)) {
      const statements = parseOfx(text);
      return statements.length ? { kind: "statements", statements } : { kind: "error", reason: "unreadable" };
    }
    if (kind === "html") return table("xls_html", readHtmlTable(text));
    if (kind === "spreadsheetml") return table("xls_html", readSpreadsheetMl(text));
    if (ext(name) === "xls" || ext(name) === "xlsx") return { kind: "error", reason: "unreadable" };
    return table("csv", readCsv(text));
  } catch (err) {
    if (err instanceof SpreadsheetError) return { kind: "error", reason: err.reason };
    return { kind: "error", reason: "unreadable" };
  }
}

// What a bank statement PDF says about itself — and an invoice never does.
const PDF_HINTS = [
  /\bextracto\b/i,
  /\bmovimientos\b/i,
  /\bsaldo (anterior|inicial)\b/i,
  /\bsaldo (final|actual)\b/i,
  /\b(beginning|opening) balance\b/i,
  /\b(ending|closing) balance\b/i,
  /\bstatement period\b/i,
  /\b(account|bank) statement\b/i,
  /\bfecha valor\b/i,
];

/**
 * Whether a PDF's text (its first page is enough) reads as a bank
 * statement: two different hints, so a vendor's "statement of account"
 * or an invoice that says "movimientos" once is not one.
 */
export const looksLikeBankStatementText = (text: string): boolean => PDF_HINTS.filter((re) => re.test(text)).length >= 2;
