import { z } from "zod";
import {
  checkRunningBalance,
  cleanDescription,
  currencySchema,
  isPayrollText,
  payrollDescription,
  toMinor,
  type Currency,
  type ParsedRow,
  type StatementWarning,
} from "@teremu/shared";
import { chatCompletion, llmEnabled, parseModelJson } from "../llm.js";
import { imageDataUrl } from "../ocr.js";
import { inspectPdf, rasterizePdf } from "../email/pdf.js";
import type { BankIntegrity, BankRow } from "../models.js";
import { mockStatementRead } from "./mock.js";

/**
 * PDF bank statements (docs/bank-feeds.md §PDF statements): the email
 * path's tools — text layer first (bank PDFs are almost always digital),
 * page images only when a page has no text — through `llm.ts` on the
 * `vertex` backend (bank data stays on Google Cloud), in chunks of ≤ 5
 * pages so no reply nears its max_tokens. Without Vertex (emulator, tests)
 * the offline mock reads it.
 */

export const MAX_STATEMENT_PAGES = 40;
const CHUNK_PAGES = 5;

/** The model's reply, per chunk (lenient: the server checks the sums). */
const replySchema = z.object({
  header: z.object({
    bankName: z.string().nullable().catch(null),
    last4: z.string().nullable().catch(null),
    currency: z.string().nullable().catch(null),
    periodFrom: z.string().nullable().catch(null),
    periodTo: z.string().nullable().catch(null),
    opening: z.number().nullable().catch(null),
    closing: z.number().nullable().catch(null),
  }),
  rows: z.array(
    z.object({
      date: z.string(),
      valueDate: z.string().nullable().catch(null),
      description: z.string().catch(""),
      amount: z.number(),
      balance: z.number().nullable().catch(null),
    }),
  ),
});
export type StatementReply = z.infer<typeof replySchema>;

const PROMPT = `You read a bank account statement (extracto bancario). Reply with JSON only:
{"header": {"bankName": the bank's name or null, "last4": the LAST 4 characters of the account number or IBAN only (never the full number) or null, "currency": ISO 4217 code or null, "periodFrom": "YYYY-MM-DD" or null, "periodTo": "YYYY-MM-DD" or null, "opening": the opening balance (saldo anterior / beginning balance) as a number or null, "closing": the closing balance (saldo final / ending balance) as a number or null},
 "rows": [{"date": operation / posting date "YYYY-MM-DD", "valueDate": value date "YYYY-MM-DD" or null, "description": the movement's text as printed, "amount": signed number — NEGATIVE for money out (cargo, debit, withdrawal), positive for money in, "balance": the running balance printed on that row or null}]}
Every movement row, in the order printed. Amounts as plain numbers (1234.56). Never copy a full account number, IBAN or card number anywhere: write only its last 4 characters. If these pages show no opening or closing balance, use null.`;

export interface PdfStatementRead {
  pages: number;
  truncated: boolean;
  bankName: string | null;
  last4: string | null;
  currency: Currency | null;
  periodFrom: string | null;
  periodTo: string | null;
  openingMinor: number | null;
  closingMinor: number | null;
  rows: BankRow[];
  integrity: BankIntegrity;
  warnings: StatementWarning[];
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (s: string | null | undefined): string | undefined => {
  if (!s || !ISO.test(s)) return undefined;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? undefined : s;
};

async function askModel(content: string | unknown[], label: "bank-statement-text" | "bank-statement"): Promise<StatementReply> {
  const raw = await chatCompletion([{ role: "user", content }], {
    maxTokens: 8192,
    temperature: 0,
    label,
    // Bank data stays on Google Cloud, like email data (llm.md §Two backends).
    backend: "vertex",
    json: { name: "bank_statement", schema: replySchema },
  });
  return replySchema.parse(parseModelJson(raw, label));
}

const chunks = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

/** Read a PDF statement. Throws UnreadableDocumentError (email/pdf.ts) for a locked or corrupt file. */
export async function readStatementPdf(data: Buffer, baseCurrency: Currency): Promise<PdfStatementRead> {
  const inspection = await inspectPdf(data, { maxPages: MAX_STATEMENT_PAGES, maxTextChars: Infinity });
  let replies: StatementReply[];
  if (!llmEnabled("vertex")) {
    replies = [mockStatementRead(inspection.text, data, baseCurrency)];
  } else if (inspection.text) {
    replies = await Promise.all(chunks(inspection.text, CHUNK_PAGES).map((pages) => askModel(`${PROMPT}\n\nSTATEMENT TEXT:\n${pages.join("\n\n")}`, "bank-statement-text")));
  } else {
    const images = await rasterizePdf(data, MAX_STATEMENT_PAGES);
    replies = await Promise.all(
      chunks(images, CHUNK_PAGES).map((pages) =>
        askModel([{ type: "text", text: PROMPT }, ...pages.map((b) => ({ type: "image_url", image_url: { url: imageDataUrl(b.toString("base64")) } }))], "bank-statement"),
      ),
    );
  }
  return assemble(replies, inspection.pageCount, inspection.truncated);
}

/** The chunks' replies → one statement: header from the first chunk that has
 * each field (closing from the last), rows in order, masked, checked. */
function assemble(replies: StatementReply[], pages: number, truncated: boolean): PdfStatementRead {
  const first = <K extends keyof StatementReply["header"]>(k: K) => replies.map((r) => r.header[k]).find((v) => v !== null && v !== undefined) ?? null;
  const closing = [...replies].reverse().map((r) => r.header.closing).find((v) => v !== null) ?? null;
  const rows: BankRow[] = [];
  let skipped = 0;
  for (const r of replies.flatMap((x) => x.rows)) {
    const bookedOn = validDay(r.date);
    const amountMinor = toMinor(r.amount);
    if (!bookedOn || !amountMinor || Math.abs(amountMinor) > 1e12) {
      skipped += 1;
      continue;
    }
    const payroll = isPayrollText(r.description);
    const row: BankRow = { bookedOn, amountMinor, description: payroll ? payrollDescription(r.description) : cleanDescription(r.description) };
    const valueOn = validDay(r.valueDate);
    if (valueOn && valueOn !== bookedOn) row.valueOn = valueOn;
    if (r.balance !== null) row.balanceAfterMinor = toMinor(r.balance);
    if (payroll) row.scheme = "payroll";
    else if (/\bBIZUM\b/i.test(r.description)) row.scheme = "bizum";
    rows.push(row);
  }
  const warnings: StatementWarning[] = [];
  if (skipped) warnings.push({ code: "rows_skipped", count: skipped });
  const opening = first("opening");
  const openingMinor = opening === null ? null : toMinor(opening as number);
  const closingMinor = closing === null ? null : toMinor(closing);
  // Opening + Σ rows must equal closing, and printed running balances must chain.
  let integrity: BankIntegrity = "unchecked";
  if (openingMinor !== null && closingMinor !== null) {
    const gap = closingMinor - (openingMinor + rows.reduce((s, r) => s + r.amountMinor, 0));
    integrity = gap === 0 ? "balanced" : "mismatch";
    if (gap !== 0) warnings.push({ code: "footer_mismatch", gapMinor: gap });
  }
  const chain = checkRunningBalance(rows as ParsedRow[]);
  if (chain.integrity === "mismatch") {
    integrity = "mismatch";
    warnings.push({ code: "balance_break", row: chain.breakAt });
  }
  const currency = currencySchema.safeParse((first("currency") as string | null)?.toUpperCase());
  const last4 = (first("last4") as string | null)?.replace(/[^A-Za-z0-9]/g, "").slice(-4).toUpperCase() || null;
  const days = rows.map((r) => r.bookedOn).sort();
  return {
    pages,
    truncated,
    bankName: ((first("bankName") as string | null) ?? "").trim().slice(0, 40) || null,
    last4,
    currency: currency.success ? currency.data : null,
    periodFrom: validDay(first("periodFrom") as string | null) ?? days[0] ?? null,
    periodTo: validDay(first("periodTo") as string | null) ?? days[days.length - 1] ?? null,
    openingMinor,
    closingMinor,
    rows,
    integrity,
    warnings,
  };
}
