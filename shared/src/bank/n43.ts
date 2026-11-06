import type { BankScheme, Currency } from "../vocab.js";
import { decodeText, impliedCents } from "./decode.js";
import {
  cccControlDigits,
  cleanDescription,
  cleanText,
  isPayrollText,
  last4Of,
  maskNumbers,
  mineCreditorId,
  mineReference,
  normalizeAccountNumber,
  payrollDescription,
} from "./mask.js";
import type { ParsedRow, ParsedStatement, StatementWarning } from "./types.js";

/**
 * Norma 43 (AEB / CSB Cuaderno 43): the statement file every Spanish bank
 * offers. Fixed-width 80-character records, Latin-1, one account block per
 * `11` … `33`, the file closed by `88`. Positions below are 1-based as in
 * the published layout (docs/bank-feeds.md §Reading statements; "verify before
 * building" item 1 — confirm against a real file per pilot bank).
 *
 *   11 header   3-6 bank · 7-10 branch · 11-20 account · 21-26 from YYMMDD
 *               27-32 to YYMMDD · 33 opening sign (1 debit, 2 credit)
 *               34-47 opening (2 implied decimals) · 48-50 currency (ISO 4217
 *               numeric) · 51 information mode · 52-77 short holder name
 *   22 movement 7-10 origin branch · 11-16 operation date · 17-22 value date
 *               23-24 common concept · 25-27 own concept · 28 debit/credit
 *               (1 debit, 2 credit) · 29-42 amount · 43-52 document number
 *               53-64 reference 1 · 65-80 reference 2
 *   23 concept  3-4 sequence (01-05) · 5-42 and 43-80 two 38-character texts
 *   24 foreign  3-4 "01" · 5-7 original currency · 8-21 original amount
 *   33 footer   21-25 debit count · 26-39 debit total · 40-44 credit count
 *               45-58 credit total · 59 closing sign · 60-73 closing · 74-76 currency
 *   88 end      21-26 record count
 */

const NUMERIC_CURRENCY: Record<string, Currency> = { "978": "EUR", "840": "USD", "826": "GBP", "484": "MXN", "124": "CAD", "928": "VES" };

/** Common concept → scheme. 01 is cheques and cash-desk withdrawals. */
const SCHEME_OF: Record<string, BankScheme> = {
  "01": "check",
  "03": "direct_debit",
  "04": "transfer",
  "11": "atm",
  "12": "card",
  "15": "payroll",
  "17": "fee",
};

/** A Norma 43 file starts with an `11` record: digits where the layout has them. */
export function looksLikeN43(text: string): boolean {
  const first = text.replace(/^﻿/, "").split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  return /^11\d{18}\d{12}[12]\d{14}\d{3}/.test(first);
}

/** YYMMDD → YYYY-MM-DD, or undefined when it is not a real date. */
function n43Date(s: string): string | undefined {
  if (!/^\d{6}$/.test(s)) return undefined;
  const y = 2000 + Number(s.slice(0, 2));
  const m = Number(s.slice(2, 4));
  const d = Number(s.slice(4, 6));
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return undefined;
  return date.toISOString().slice(0, 10);
}

const signed = (sign: string, digits: string): number => (sign === "1" ? -1 : 1) * impliedCents(digits);

interface Movement {
  line: string;
  concepts: string[];
}

interface Block {
  header: string;
  movements: Movement[];
  footer?: string;
}

function rowOf(mv: Movement): ParsedRow | null {
  const l = mv.line;
  const bookedOn = n43Date(l.slice(10, 16));
  if (!bookedOn) return null;
  const valueOn = n43Date(l.slice(16, 22));
  const common = l.slice(22, 24);
  const amountMinor = (l[27] === "1" ? -1 : 1) * impliedCents(l.slice(28, 42));
  const ref1 = l.slice(52, 64).trim();
  const ref2 = l.slice(64, 80).trim();
  const text = mv.concepts.join(" ").replace(/\s+/g, " ").trim();
  let scheme: BankScheme | undefined = SCHEME_OF[common];
  if (!scheme && /\bBIZUM\b/i.test(text)) scheme = "bizum";
  const payroll = scheme === "payroll" || isPayrollText(text);
  const refs = [ref1, ref2].filter((r) => r && !/^0+$/.test(r)).join(" ");
  const row: ParsedRow = {
    bookedOn,
    amountMinor,
    description: payroll ? payrollDescription(text) : cleanDescription(text || refs),
  };
  if (valueOn && valueOn !== bookedOn) row.valueOn = valueOn;
  if (scheme) row.scheme = scheme;
  const creditorId = mineCreditorId(text);
  if (creditorId) row.creditorId = creditorId;
  const reference = mineReference(`${text} ${refs}`);
  if (reference) row.reference = reference;
  // The first concept text is the counterparty on every bank seen so far
  // ("verify before building" item 2). Never on payroll: it names a person.
  const first = mv.concepts[0] ? cleanText(maskNumbers(mv.concepts[0])) : "";
  if (first && !payroll) row.counterparty = first;
  return row;
}

function statementOf(block: Block): ParsedStatement {
  const h = block.header;
  const bank = h.slice(2, 6);
  const branch = h.slice(6, 10);
  const account = h.slice(10, 20);
  const number = normalizeAccountNumber(`${bank}${branch}${cccControlDigits(bank, branch, account)}${account}`);
  const currency = NUMERIC_CURRENCY[h.slice(47, 50)];
  const opening = signed(h[32], h.slice(33, 47));
  const warnings: StatementWarning[] = [];
  if (!currency) warnings.push({ code: "unknown_currency" });

  const rows: ParsedRow[] = [];
  let skipped = 0;
  let debits = 0;
  let credits = 0;
  let debitCount = 0;
  let creditCount = 0;
  for (const mv of block.movements) {
    const row = rowOf(mv);
    if (!row) {
      skipped += 1;
      continue;
    }
    rows.push(row);
    if (row.amountMinor < 0) {
      debits += -row.amountMinor;
      debitCount += 1;
    } else {
      credits += row.amountMinor;
      creditCount += 1;
    }
  }
  if (skipped) warnings.push({ code: "rows_skipped", count: skipped });

  let integrity: ParsedStatement["integrity"] = "reconciled";
  let closing: number | undefined;
  const f = block.footer;
  if (!f) {
    integrity = "mismatch";
    warnings.push({ code: "footer_missing" });
  } else {
    closing = signed(f[58], f.slice(59, 73));
    const footerOk =
      Number(f.slice(20, 25)) === debitCount &&
      impliedCents(f.slice(25, 39)) === debits &&
      Number(f.slice(39, 44)) === creditCount &&
      impliedCents(f.slice(44, 58)) === credits;
    const computed = opening + credits - debits;
    if (!footerOk || computed !== closing) {
      integrity = "mismatch";
      warnings.push({ code: "footer_mismatch", gapMinor: closing - computed });
    }
  }

  return {
    format: "n43",
    account: { number, last4: last4Of(number), bankCode: bank, ...(currency ? { currency } : {}) },
    periodFrom: n43Date(h.slice(20, 26)),
    periodTo: n43Date(h.slice(26, 32)),
    openingMinor: opening,
    ...(closing !== undefined ? { closingMinor: closing } : {}),
    rows,
    integrity,
    warnings,
  };
}

/**
 * Every account block of a Norma 43 file, one statement each. The footer
 * (`33`) must reproduce the movements' counts and totals and opening +
 * movements = closing; the end record (`88`) must count the records.
 * Anything off marks the statement `mismatch` with the gap: the preview
 * refuses it (a truncated download is the usual cause). The footer checks
 * are the file's own; the server re-checks opening + rows = closing with
 * verify.ts, which is all it can see.
 */
export function parseN43(input: Uint8Array | string): ParsedStatement[] {
  const text = typeof input === "string" ? input : decodeText(input);
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l !== "")
    .map((l) => l.padEnd(80, " "));
  const blocks: Block[] = [];
  let current: Block | null = null;
  let last: Movement | null = null;
  let records = 0;
  let endCount: number | null = null;
  for (const line of lines) {
    const kind = line.slice(0, 2);
    if (kind === "88") {
      endCount = Number(line.slice(20, 26));
      break;
    }
    records += 1;
    if (kind === "11") {
      if (current) blocks.push(current);
      current = { header: line, movements: [] };
      last = null;
    } else if (kind === "22" && current) {
      last = { line, concepts: [] };
      current.movements.push(last);
    } else if (kind === "23" && last) {
      for (const part of [line.slice(4, 42), line.slice(42, 80)]) {
        const t = part.trim();
        if (t) last.concepts.push(t);
      }
    } else if (kind === "33" && current) {
      current.footer = line;
      blocks.push(current);
      current = null;
      last = null;
    }
    // 24 (foreign-currency equivalence) is a hint for a later phase; others are ignored.
  }
  if (current) blocks.push(current);
  const statements = blocks.map(statementOf);
  // The 88 record counts every record before it (the specification); some
  // banks count the 88 itself, which is accepted too.
  if (endCount === null || (endCount !== records && endCount !== records + 1)) {
    for (const s of statements) {
      s.integrity = "mismatch";
      s.warnings.push({ code: "record_count" });
    }
  }
  return statements;
}

/**
 * Spanish bank (entidad) codes → the name owners know, for a Norma 43's
 * account label ("CaixaBank ••1332"). The code is part of every Spanish
 * account number (the published CCC / IBAN layout), not a per-bank file
 * layout: data, not translated. The Banco de España register is the
 * source; an unknown code just labels the account by its last 4.
 */
const SPANISH_BANKS: Record<string, string> = {
  "0049": "Santander",
  "0073": "Openbank",
  "0075": "Santander",
  "0081": "Sabadell",
  "0128": "Bankinter",
  "0182": "BBVA",
  "1465": "ING",
  "2080": "Abanca",
  "2085": "Ibercaja",
  "2095": "Kutxabank",
  "2100": "CaixaBank",
  "2103": "Unicaja",
  "3058": "Cajamar",
};

/** The bank's name for a Spanish entidad code, if known. */
export const bankNameForCode = (code: string | undefined): string | undefined => (code ? SPANISH_BANKS[code] : undefined);
