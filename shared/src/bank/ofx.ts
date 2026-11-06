import { currencySchema, type BankScheme } from "../vocab.js";
import { decodeText, toMinor } from "./decode.js";
import { cleanDescription, cleanText, isPayrollText, last4Of, maskNumbers, normalizeAccountNumber, payrollDescription } from "./mask.js";
import type { ParsedRow, ParsedStatement, StatementWarning } from "./types.js";

/**
 * OFX / QFX statements (US banks' "Quicken / Money" download). OFX 1.x is
 * SGML — leaf elements are not closed (`<TRNAMT>-12.50`) but aggregates are
 * (`<STMTTRN>…</STMTTRN>`) — and OFX 2.x is XML; QFX is OFX with an Intuit
 * header. Both read with the same tolerant scan. `FITID` is kept as
 * `sourceId`, never the dedupe key (docs/bank-feeds.md §Dedupe).
 */

/** OFX header or root element in the first bytes. */
export const looksLikeOfx = (text: string): boolean => /OFXHEADER\s*[:=]|<OFX>/i.test(text.slice(0, 2000));

/** A leaf element's value: up to the next tag or line end (SGML) or its close tag (XML). */
function leaf(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>([^<\\r\\n]*)`, "i").exec(block);
  const v = m?.[1].trim();
  return v ? v : undefined;
}

/** The aggregates `<NAME>…</NAME>` inside a block. */
const aggregates = (block: string, name: string): string[] =>
  [...block.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "gi"))].map((m) => m[1]);

/** OFX datetime "20261005120000.000[-5:EST]" → "2026-10-05". */
function ofxDate(raw: string | undefined): string | undefined {
  const m = raw && /^(\d{4})(\d{2})(\d{2})/.exec(raw);
  if (!m) return undefined;
  const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return date.getUTCDate() === +m[3] ? date.toISOString().slice(0, 10) : undefined;
}

/** An OFX amount: a point decimal by the spec; some European exports use a comma. */
function ofxAmount(raw: string | undefined): number | null {
  if (!raw) return null;
  const v = Number(raw.replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(v) ? toMinor(v) : null;
}

const SCHEME_OF: Record<string, BankScheme> = {
  CHECK: "check",
  ATM: "atm",
  POS: "card",
  FEE: "fee",
  SRVCHG: "fee",
  DIRECTDEBIT: "direct_debit",
  XFER: "transfer",
};

function rowOf(trn: string): ParsedRow | null {
  const bookedOn = ofxDate(leaf(trn, "DTPOSTED"));
  const amountMinor = ofxAmount(leaf(trn, "TRNAMT"));
  if (!bookedOn || amountMinor === null) return null;
  const name = leaf(trn, "NAME") ?? leaf(trn, "PAYEE") ?? "";
  const memo = leaf(trn, "MEMO") ?? "";
  const text = [name, memo].filter(Boolean).join(" ");
  const payroll = isPayrollText(text);
  const row: ParsedRow = { bookedOn, amountMinor, description: payroll ? payrollDescription(text) : cleanDescription(text) };
  const valueOn = ofxDate(leaf(trn, "DTUSER"));
  if (valueOn && valueOn !== bookedOn) row.valueOn = valueOn;
  if (name && !payroll) row.counterparty = cleanText(maskNumbers(name));
  const type = (leaf(trn, "TRNTYPE") ?? "").toUpperCase();
  const scheme: BankScheme | undefined = payroll ? "payroll" : SCHEME_OF[type];
  if (scheme) row.scheme = scheme;
  const check = leaf(trn, "CHECKNUM");
  if (check) {
    row.checkNumber = check.slice(0, 20);
    row.scheme = "check";
  }
  const fitid = leaf(trn, "FITID");
  if (fitid) row.sourceId = fitid.slice(0, 100);
  return row;
}

/** One statement per account response (`STMTRS` bank, `CCSTMTRS` card). */
export function parseOfx(input: Uint8Array | string): ParsedStatement[] {
  const text = typeof input === "string" ? input : decodeText(input);
  const responses = [...aggregates(text, "STMTRS"), ...aggregates(text, "CCSTMTRS")];
  return responses.map((rs) => {
    const acct = aggregates(rs, "BANKACCTFROM")[0] ?? aggregates(rs, "CCACCTFROM")[0] ?? "";
    const acctId = leaf(acct, "ACCTID");
    const bankId = leaf(acct, "BANKID");
    const cur = currencySchema.safeParse((leaf(rs, "CURDEF") ?? "").toUpperCase());
    const tranList = aggregates(rs, "BANKTRANLIST")[0] ?? rs;
    const warnings: StatementWarning[] = [];
    const rows: ParsedRow[] = [];
    let skipped = 0;
    for (const trn of aggregates(tranList, "STMTTRN")) {
      const row = rowOf(trn);
      if (row) rows.push(row);
      else skipped += 1;
    }
    if (skipped) warnings.push({ code: "rows_skipped", count: skipped });
    if (!cur.success) warnings.push({ code: "unknown_currency" });
    const ledger = aggregates(rs, "LEDGERBAL")[0];
    const closing = ofxAmount(ledger && leaf(ledger, "BALAMT"));
    const asOf = ofxDate(ledger && leaf(ledger, "DTASOF"));
    const periodFrom = ofxDate(leaf(tranList, "DTSTART"));
    const periodTo = ofxDate(leaf(tranList, "DTEND"));
    const number = acctId ? normalizeAccountNumber(acctId) : undefined;
    // LEDGERBAL is the closing balance; the opening follows from it only
    // when the ledger date is the statement's end. OFX prints no opening
    // of its own, so the file can't be checked against itself: unchecked.
    const ledgerAtEnd = closing !== null && (!asOf || !periodTo || asOf >= periodTo);
    const sum = rows.reduce((n, r) => n + r.amountMinor, 0);
    const dates = rows.map((r) => r.bookedOn).sort();
    return {
      format: "ofx" as const,
      account: {
        ...(number ? { number, last4: last4Of(number) } : {}),
        ...(bankId ? { bankCode: bankId.slice(0, 11) } : {}),
        ...(cur.success ? { currency: cur.data } : {}),
      },
      periodFrom: periodFrom ?? dates[0],
      periodTo: periodTo ?? dates[dates.length - 1],
      ...(ledgerAtEnd && closing !== null ? { closingMinor: closing, openingMinor: closing - sum } : {}),
      rows,
      integrity: "unchecked" as const,
      warnings,
    };
  });
}
