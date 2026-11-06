import type { BankIntegrity, BankScheme, BankStatementFormat, Currency } from "../vocab.js";
import type { DateOrder } from "../csv.js";

/**
 * The one shape every statement parser returns (docs/bank-feeds.md
 * §Formats and parsers). Structured files are parsed on the device and only
 * these rows go to the API; the server re-validates them strictly
 * (firebase/functions/src/models.ts) and computes the dedupe keys itself.
 *
 * Money is integer minor units (cents), signed: negative = money out.
 */
export interface ParsedRow {
  /** Booking (operation) date, YYYY-MM-DD — the date every format agrees on. */
  bookedOn: string;
  valueOn?: string;
  amountMinor: number;
  /** Masked (IBANs, card numbers) and capped at DESCRIPTION_MAX. */
  description: string;
  /** Who the money went to or came from, when the source names it. Never
   * set on a payroll movement (employee names stay out). */
  counterparty?: string;
  balanceAfterMinor?: number;
  scheme?: BankScheme;
  /** SEPA creditor identifier of a direct debit ("ES12000B12345678"). */
  creditorId?: string;
  /** A document or remittance reference printed with the movement. */
  reference?: string;
  checkNumber?: string;
  /** The source's own id (OFX FITID) — kept, never the dedupe key. */
  sourceId?: string;
}

export interface ParsedAccount {
  /** The full account number or IBAN, when the file carries it. Transient:
   * sent once so the server can fingerprint the account, never stored. */
  number?: string;
  last4?: string;
  /** Bank (entidad) code: 4 digits in Spain, the routing number in OFX. */
  bankCode?: string;
  currency?: Currency;
}

export interface ParsedStatement {
  format: BankStatementFormat;
  account: ParsedAccount;
  periodFrom?: string;
  periodTo?: string;
  openingMinor?: number;
  closingMinor?: number;
  rows: ParsedRow[];
  integrity: BankIntegrity;
  /** Machine-readable notes for the preview (`bank.warning.<code>`). */
  warnings: StatementWarning[];
  /** CSV / Excel only: the preset or saved mapping that read the table. */
  presetId?: string;
  /** CSV / Excel only: the header signature (presets.ts headerSignature). */
  signature?: string;
}

export type StatementWarningCode =
  | "footer_mismatch" // Norma 43: the 33 record's totals or closing balance disagree with the movements
  | "footer_missing" // Norma 43: no 33 record (a truncated download)
  | "record_count" // Norma 43: the 88 record's count disagrees
  | "balance_break" // a running balance does not chain
  | "unknown_currency" // a currency the app has no code for
  | "rows_skipped"; // rows whose date or amount could not be read

export interface StatementWarning {
  code: StatementWarningCode;
  /** For the preview: the row (1-based, file order) or the gap in minor units. */
  row?: number;
  gapMinor?: number;
  count?: number;
}

/** The roles a CSV / Excel column can play (the mapper's choices). */
export type ColumnRole = "date" | "valueDate" | "description" | "amount" | "debit" | "credit" | "balance" | "reference" | "checkNumber";

/**
 * How a CSV / Excel table reads: column indexes per role, plus the
 * conventions. Saved on the account per header signature
 * (`bankAccounts/{id}.mappings[signature]`) once the owner confirms it.
 * Either `amount` (one signed column) or `debit` + `credit`.
 */
export interface ColumnMapping {
  date: number;
  description: number[];
  amount?: number;
  debit?: number;
  credit?: number;
  valueDate?: number;
  balance?: number;
  reference?: number;
  checkNumber?: number;
  /** Day/month order of the date columns; absent = settled per file. */
  dateOrder?: DateOrder;
  /** Decimal mark of the amounts; absent = settled per file. */
  decimal?: "," | ".";
  /** The signed amount column counts money OUT as positive (a card
   * account export: Amex). */
  invertSign?: boolean;
}

/** Descriptions and counterparties are capped at this many characters. */
export const DESCRIPTION_MAX = 200;
