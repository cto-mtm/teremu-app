import { z } from "zod";
import { logger } from "firebase-functions/v2";
import {
  cleanDescription,
  maskNumbers,
  currencySchema,
  flipSigns,
  isPayrollText,
  payrollDescription,
  toMinor,
  verificationWarnings,
  verifyBalances,
  type Currency,
  type StatementWarning,
} from "@teremu/shared";
import { chatCompletion, llmEnabled, parseModelJson } from "../llm.js";
import { imageDataUrl } from "../ocr.js";
import { inspectPdf, pageHasText, rasterizePdf } from "../email/pdf.js";
import type { BankIntegrity, BankRow } from "../models.js";
import { RequestError } from "../pipeline.js";
import { mockStatementRead } from "./mock.js";

/**
 * Statements a model reads — PDFs, and the photos or scanned pages the
 * scanner's classifier routes here (docs/bank-feeds.md §Reading
 * statements). The model only copies what is printed: each movement and
 * the printed balances. Code does every sum (shared verify.ts):
 *
 *   1. read in chunks of ≤ 5 pages (no reply nears its max_tokens), the
 *      text layer of the pages that have one, images only for the others;
 *   2. opening + Σ rows = closing to the cent, and each printed running
 *      balance chained, which locates the exact broken row;
 *   3. a break one row's sign explains is corrected (flipSigns) — the
 *      model's usual slip on credits — and shown in the preview;
 *   4. anything still broken: that chunk is read once more, naming the break;
 *   5. still broken → `review`, the rows flagged, nothing corrected silently.
 *
 * Calls go through llm.ts on the `vertex` backend (bank data stays on
 * Google Cloud, like email data). Without Vertex the offline mock reads it.
 */

export const MAX_STATEMENT_PAGES = 40;
export const CHUNK_PAGES = 5;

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

const PROMPT = `You read a bank account statement (extracto bancario). Copy what is printed; do no arithmetic. Reply with JSON only:
{"header": {"bankName": the bank's name or null, "last4": the LAST 4 characters of the account number or IBAN only (never the full number) or null, "currency": ISO 4217 code or null, "periodFrom": "YYYY-MM-DD" or null, "periodTo": "YYYY-MM-DD" or null, "opening": the opening balance as printed (saldo anterior / beginning balance) or null, "closing": the closing balance as printed (saldo final / ending balance) or null},
 "rows": [{"date": operation / posting date "YYYY-MM-DD", "valueDate": value date "YYYY-MM-DD" or null, "description": the movement's text as printed, "amount": signed number — NEGATIVE for money out (cargo, debe, debit, withdrawal, payment), POSITIVE for money in (abono, haber, credit, deposit), "balance": the running balance printed on that row, or null if the row prints none}]}
Every movement row, in the order printed; never a total, subtotal or carried-forward line. Amounts as plain numbers (1234.56). Never copy a full account number, IBAN or card number anywhere: only its last 4 characters. If these pages show no opening or closing balance, use null.`;

/** A run of ≤ CHUNK_PAGES consecutive pages read in one call. */
export type Chunk = { kind: "text"; pages: string[] } | { kind: "images"; pages: Buffer[] };
/** One call for a chunk; `hint` names a balance break to re-read. */
export type AskChunk = (chunk: Chunk, hint?: string) => Promise<StatementReply>;

export interface StatementRead {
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

const askModel: AskChunk = async (chunk, hint) => {
  const prompt = hint ? `${PROMPT}\n\n${hint}` : PROMPT;
  const label = chunk.kind === "text" ? "bank-statement-text" : "bank-statement";
  const content =
    chunk.kind === "text"
      ? `${prompt}\n\nSTATEMENT TEXT:\n${chunk.pages.join("\n\n")}`
      : [{ type: "text", text: prompt }, ...chunk.pages.map((b) => ({ type: "image_url", image_url: { url: imageDataUrl(b.toString("base64")) } }))];
  const raw = await chatCompletion([{ role: "user", content }], {
    maxTokens: 8192,
    temperature: 0,
    label,
    // Bank data stays on Google Cloud, like email data (llm.md §Two backends).
    backend: "vertex",
    json: { name: "bank_statement", schema: replySchema },
  });
  return replySchema.parse(parseModelJson(raw, label));
};

/** A reply's rows as stored: dated, in minor units, masked; unreadable rows counted. */
function rowsOf(reply: StatementReply): { rows: BankRow[]; skipped: number } {
  const rows: BankRow[] = [];
  let skipped = 0;
  for (const r of reply.rows) {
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
    if (r.balance !== null && Number.isFinite(r.balance)) row.balanceAfterMinor = toMinor(r.balance);
    if (payroll) row.scheme = "payroll";
    else if (/\bBIZUM\b/i.test(r.description)) row.scheme = "bizum";
    rows.push(row);
  }
  return { rows, skipped };
}

/** The chunks' rows in order, with the chunk each came from. */
function gather(replies: StatementReply[]) {
  const rows: BankRow[] = [];
  const chunkOf: number[] = [];
  let skipped = 0;
  replies.forEach((reply, c) => {
    const read = rowsOf(reply);
    skipped += read.skipped;
    for (const row of read.rows) {
      rows.push(row);
      chunkOf.push(c);
    }
  });
  return { rows, chunkOf, skipped };
}

const firstOf = <K extends keyof StatementReply["header"]>(replies: StatementReply[], k: K): StatementReply["header"][K] | null =>
  replies.map((r) => r.header[k]).find((v) => v !== null && v !== undefined) ?? null;

/** A re-read's instruction naming where the balances broke. */
function breakHint(rows: BankRow[], broken: number[]): string {
  const named = broken
    .slice(0, 3)
    .map((i) => `${rows[i].bookedOn} ${(rows[i].amountMinor / 100).toFixed(2)}${rows[i].balanceAfterMinor !== undefined ? ` (printed balance ${(rows[i].balanceAfterMinor! / 100).toFixed(2)})` : ""}`)
    .join("; ");
  return `A previous reading of these pages does not add up: the running balance breaks at ${named || "a movement on these pages"}. Re-read EVERY movement on these pages carefully — whether each amount is money out (negative) or money in (positive), each amount's digits, and that no row is missing or repeated.`;
}

/**
 * Read chunks into one checked statement (exported for the hermetic tests:
 * `ask` is the model, or a fake). Steps 2–5 of the file comment.
 */
export async function readChunks(chunks: Chunk[], ask: AskChunk, reread = true): Promise<StatementRead> {
  const replies = await Promise.all(chunks.map((c) => ask(c)));
  const opening = firstOf(replies, "opening");
  const closing = [...replies].reverse().map((r) => r.header.closing).find((v) => v !== null) ?? null;
  const openingMinor = opening === null ? null : toMinor(opening);
  const closingMinor = closing === null ? null : toMinor(closing);

  const check = () => {
    const g = gather(replies);
    const { rows, flipped } = flipSigns(g.rows, openingMinor, closingMinor);
    return { ...g, rows, flipped, v: verifyBalances(rows, openingMinor, closingMinor) };
  };
  let result = check();
  if (reread && result.v.integrity === "mismatch") {
    // Which chunks hold the break; a gap with no running balances to locate
    // it is re-read only when the statement is one chunk.
    const broken = result.v.breaks.flatMap((b) => b.rows);
    const suspects = broken.length ? [...new Set(broken.map((i) => result.chunkOf[i]))] : chunks.length === 1 ? [0] : [];
    if (suspects.length) {
      const again = await Promise.all(
        suspects.map((c) => ask(chunks[c], breakHint(result.rows, broken.filter((i) => result.chunkOf[i] === c)))),
      );
      suspects.forEach((c, k) => (replies[c] = again[k]));
      result = check();
      logger.info("bank_statement_reread", { chunks: suspects.length, integrity: result.v.integrity });
    }
  }

  const warnings: StatementWarning[] = [];
  if (result.skipped) warnings.push({ code: "rows_skipped", count: result.skipped });
  warnings.push(...verificationWarnings(result.v, result.flipped));
  const currency = currencySchema.safeParse((firstOf(replies, "currency") ?? "").toUpperCase());
  const last4 = (firstOf(replies, "last4") ?? "").replace(/[^A-Za-z0-9]/g, "").slice(-4).toUpperCase() || null;
  const days = result.rows.map((r) => r.bookedOn).sort();
  return {
    bankName: (firstOf(replies, "bankName") ?? "").trim().slice(0, 40) || null,
    last4,
    currency: currency.success ? currency.data : null,
    periodFrom: validDay(firstOf(replies, "periodFrom")) ?? days[0] ?? null,
    periodTo: validDay(firstOf(replies, "periodTo")) ?? days[days.length - 1] ?? null,
    openingMinor: result.v.openingMinor ?? null,
    closingMinor: result.v.closingMinor ?? null,
    rows: result.rows,
    integrity: result.v.integrity,
    warnings,
  };
}

/** Consecutive pages of one kind, ≤ CHUNK_PAGES each, in page order. */
function chunkPages<T>(pages: T[], kindOf: (p: T) => Chunk["kind"]): { kind: Chunk["kind"]; pages: T[] }[] {
  const out: { kind: Chunk["kind"]; pages: T[] }[] = [];
  for (const p of pages) {
    const kind = kindOf(p);
    const last = out[out.length - 1];
    if (last && last.kind === kind && last.pages.length < CHUNK_PAGES) last.pages.push(p);
    else out.push({ kind, pages: [p] });
  }
  return out;
}

/** The emulator and the suite: no model, the offline mock stands in. */
const offline = (): boolean => process.env.FUNCTIONS_EMULATOR === "true" || Boolean(process.env.TEREMU_TEST_MOCKS);

/**
 * A statement can be read here: Vertex is configured, or this is the
 * emulator / the suite (the offline mock). A deployment without Vertex
 * never reads — and never stores mock rows as a restaurant's movements —
 * so it refuses before any allowance is spent (like email's emailAvailable).
 */
export function requireStatementReader(): void {
  if (!llmEnabled("vertex") && !offline()) throw new RequestError("statement_reader_unavailable", 503);
}

/** The offline read: the mock's one reply, through the same checks (no re-read). Emulator and suite only. */
function mockRead(texts: string[] | null, data: Buffer, baseCurrency: Currency): Promise<StatementRead> {
  requireStatementReader();
  return readChunks([{ kind: "text", pages: [] }], async () => mockStatementRead(texts, data, baseCurrency), false);
}

/** Text as the model may see it: account and card numbers masked to their last 4 first. */
const masked = (text: string): string => text.split("\n").map(maskNumbers).join("\n");

/** A PDF statement: text layer per page, images only for pages without one. */
export async function readStatementPdf(data: Buffer, baseCurrency: Currency): Promise<StatementRead & { pages: number }> {
  const inspection = await inspectPdf(data, { maxPages: MAX_STATEMENT_PAGES, maxTextChars: Infinity });
  // Refused before any call: a longer file is not one month of one account.
  if (inspection.truncated) throw new RequestError("pdf_too_long", 413);
  const meta = { pages: inspection.pageCount };
  if (!llmEnabled("vertex")) {
    const texts = inspection.pageTexts.every(pageHasText) ? inspection.pageTexts : null;
    return { ...(await mockRead(texts, data, baseCurrency)), ...meta };
  }
  const imageNeeded = new Set(inspection.pageTexts.map((t, i) => (pageHasText(t) ? 0 : i + 1)).filter(Boolean));
  const images = imageNeeded.size ? await rasterizePdf(data, MAX_STATEMENT_PAGES, imageNeeded) : [];
  let nextImage = 0;
  const pages = inspection.pageTexts.map((t, i) => (imageNeeded.has(i + 1) ? { image: images[nextImage++] } : { text: masked(t) }));
  const chunks: Chunk[] = chunkPages(pages, (p) => ("text" in p ? "text" : "images")).map((c) =>
    c.kind === "text" ? { kind: "text", pages: c.pages.map((p) => (p as { text: string }).text) } : { kind: "images", pages: c.pages.map((p) => (p as { image: Buffer }).image) },
  );
  return { ...(await readChunks(chunks, askModel)), ...meta };
}

/** Page images (a photographed or scanned statement the classifier routed). */
export async function readStatementImages(images: Buffer[], baseCurrency: Currency): Promise<StatementRead> {
  if (!llmEnabled("vertex")) return mockRead(null, Buffer.concat(images), baseCurrency);
  const chunks: Chunk[] = [];
  for (let i = 0; i < images.length; i += CHUNK_PAGES) chunks.push({ kind: "images", pages: images.slice(i, i + CHUNK_PAGES) });
  return readChunks(chunks, askModel);
}

/** A statement's text (an emailed PDF's stored text layer): form feeds split pages, else ~3,000 characters a page. */
export async function readStatementText(text: string, baseCurrency: Currency): Promise<StatementRead> {
  if (!llmEnabled("vertex")) return mockRead([text], Buffer.from(text), baseCurrency);
  const pages: string[] = [];
  for (const part of masked(text).split("\f")) {
    let page = "";
    for (const line of part.split("\n")) {
      if (page.length + line.length > 3000 && page) {
        pages.push(page);
        page = "";
      }
      page += `${line}\n`;
    }
    if (page.trim()) pages.push(page);
  }
  const chunks: Chunk[] = [];
  for (let i = 0; i < pages.length; i += CHUNK_PAGES) chunks.push({ kind: "text", pages: pages.slice(i, i + CHUNK_PAGES) });
  return readChunks(chunks, askModel);
}
