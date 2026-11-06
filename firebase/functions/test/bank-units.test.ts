import { describe, expect, it } from "vitest";
import { readChunks, requireStatementReader, type AskChunk, type Chunk, type StatementReply } from "../src/bank/pdf";
import { BANK_STATEMENT_CONFIDENCE, toResult } from "../src/ocr";

// The model-read statement's checks, hermetic (docs/bank-feeds.md §Reading
// statements): a fake model stands in for llm.ts, so the order of the
// steps is pinned — sum check, sign flip, ONE re-read of the chunk that
// broke naming the break, then review with the rows flagged.

const header = (over: Partial<StatementReply["header"]> = {}): StatementReply["header"] => ({
  bankName: "Banco de Pruebas",
  last4: "ES91 •••• 1332",
  currency: "EUR",
  periodFrom: "2026-10-01",
  periodTo: "2026-10-31",
  opening: null,
  closing: null,
  ...over,
});
const row = (date: string, amount: number, balance: number | null, description = "MOV") => ({ date, valueDate: null, description, amount, balance });
const text = (n: number): Chunk => ({ kind: "text", pages: [`page ${n}`] });

/** A fake model: each chunk's replies in order (the re-read gets the next one) and the hints it was given. */
function fake(replies: StatementReply[][]) {
  const calls: { chunk: number; hint?: string }[] = [];
  const seen = new Map<number, number>();
  const ask: AskChunk = async (chunk, hint) => {
    const c = Number((chunk.pages[0] as string).split(" ")[1]);
    const k = seen.get(c) ?? 0;
    seen.set(c, k + 1);
    calls.push({ chunk: c, ...(hint ? { hint } : {}) });
    return replies[c][Math.min(k, replies[c].length - 1)];
  };
  return { ask, calls };
}

describe("readChunks", () => {
  it("joins the chunks: header from the first, closing from the last, rows in order, reconciled", async () => {
    const { ask, calls } = fake([
      [{ header: header({ opening: 1000 }), rows: [row("2026-10-02", -123.45, 876.55)] }],
      [{ header: header({ closing: 1370.55 }), rows: [row("2026-10-10", 500, 1376.55), row("2026-10-20", -6, 1370.55)] }],
    ]);
    const read = await readChunks([text(0), text(1)], ask);
    expect(read).toMatchObject({ integrity: "reconciled", openingMinor: 100_000, closingMinor: 137_055, last4: "1332", currency: "EUR" });
    expect(read.rows.map((r) => r.amountMinor)).toEqual([-12_345, 50_000, -600]);
    expect(calls).toHaveLength(2);
  });

  it("corrects a sign the balances prove wrong, without asking again", async () => {
    const { ask, calls } = fake([[{ header: header({ opening: 1000, closing: 1376.55 }), rows: [row("2026-10-02", -123.45, 876.55), row("2026-10-10", -500, 1376.55)] }]]);
    const read = await readChunks([text(0)], ask);
    expect(read.integrity).toBe("reconciled");
    expect(read.rows[1].amountMinor).toBe(50_000);
    expect(read.warnings).toContainEqual({ code: "sign_flipped", row: 2 });
    expect(calls).toHaveLength(1);
  });

  it("re-reads only the chunk that broke, once, naming the break — and takes the fixed reading", async () => {
    const { ask, calls } = fake([
      [{ header: header({ opening: 1000 }), rows: [row("2026-10-02", -123.45, 876.55)] }],
      [
        { header: header({ closing: 1370.55 }), rows: [row("2026-10-10", 400, 1376.55), row("2026-10-20", -6, 1370.55)] },
        { header: header({ closing: 1370.55 }), rows: [row("2026-10-10", 500, 1376.55), row("2026-10-20", -6, 1370.55)] },
      ],
    ]);
    const read = await readChunks([text(0), text(1)], ask);
    expect(read.integrity).toBe("reconciled");
    expect(calls.map((c) => c.chunk)).toEqual([0, 1, 1]);
    expect(calls[2].hint).toContain("2026-10-10 400.00");
    expect(calls[2].hint).toContain("printed balance 1376.55");
  });

  it("still broken after the re-read: mismatch, the rows flagged, nothing corrected", async () => {
    const bad = { header: header({ opening: 1000, closing: 1370.55 }), rows: [row("2026-10-02", -123.45, 876.55), row("2026-10-10", 400, 1376.55), row("2026-10-20", -6, 1370.55)] };
    const { ask, calls } = fake([[bad]]);
    const read = await readChunks([text(0)], ask);
    expect(read.integrity).toBe("mismatch");
    expect(read.rows[1].amountMinor).toBe(40_000);
    expect(read.warnings).toEqual(expect.arrayContaining([{ code: "footer_mismatch", gapMinor: 10_000 }, { code: "balance_break", row: 2 }]));
    expect(calls).toHaveLength(2);
  });

  it("no balances printed: unverified, and no re-read", async () => {
    const { ask, calls } = fake([[{ header: header(), rows: [row("2026-10-02", -12, null), row("2026-10-03", -5, null)] }]]);
    const read = await readChunks([text(0)], ask);
    expect(read.integrity).toBe("unverified");
    expect(calls).toHaveLength(1);
  });

  it("drops rows it cannot date or price, and masks what the model copied", async () => {
    const { ask } = fake([[{ header: header(), rows: [row("2026-02-30", -12, null), row("2026-10-03", 0, null), row("2026-10-04", -5, null, "TRANSF A ES91 2100 0418 4502 0005 1332")] }]]);
    const read = await readChunks([text(0)], ask);
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0].description).toBe("TRANSF A ES91 •••• 1332");
    expect(read.warnings).toContainEqual({ code: "rows_skipped", count: 2 });
  });
});

describe("routing a scanned page to the statement reader", () => {
  const reply = (kind: string, confidence: number) =>
    JSON.stringify({ kind, confidence, title: null, docType: "invoice", vendor: null, vendorTaxId: null, buyer: null, buyerTaxId: null, date: null, currency: null, printedFxRate: null, lineItems: [], subtotal: null, discount: null, taxes: [], linePricesIncludeTax: false, total: 0, payslip: null });

  it("only when the classifier is sure (≥ 0.6), and never once the owner said it is not one", () => {
    expect(toResult(reply("bank_statement", 0.9), {}).bankStatement).toBe(true);
    expect(toResult(reply("bank_statement", BANK_STATEMENT_CONFIDENCE), {}).bankStatement).toBe(true);
    expect(toResult(reply("bank_statement", 0.5), {}).bankStatement).toBeUndefined();
    expect(toResult(reply("bank_statement", 0.9), { notBankStatement: true }).bankStatement).toBeUndefined();
  });
});

describe("requireStatementReader", () => {
  it("lets the emulator and the suite read with the mock, and refuses a deployment without Vertex", () => {
    expect(() => requireStatementReader()).not.toThrow();
    const saved = { mocks: process.env.TEREMU_TEST_MOCKS, emulator: process.env.FUNCTIONS_EMULATOR, vertex: process.env.GOOGLE_VERTEX_PROJECT };
    delete process.env.TEREMU_TEST_MOCKS;
    delete process.env.FUNCTIONS_EMULATOR;
    delete process.env.GOOGLE_VERTEX_PROJECT;
    try {
      expect(() => requireStatementReader()).toThrow("statement_reader_unavailable");
    } finally {
      if (saved.mocks !== undefined) process.env.TEREMU_TEST_MOCKS = saved.mocks;
      if (saved.emulator !== undefined) process.env.FUNCTIONS_EMULATOR = saved.emulator;
      if (saved.vertex !== undefined) process.env.GOOGLE_VERTEX_PROJECT = saved.vertex;
    }
  });
});
