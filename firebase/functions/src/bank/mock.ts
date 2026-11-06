import { createHash } from "node:crypto";
import { parseAmount, type Currency } from "@teremu/shared";
import type { StatementReply } from "./pdf.js";

/**
 * The offline PDF statement reader (docs/bank-feeds.md §Principles 7): no
 * model in the emulator or the suite, yet the whole flow works. With a text
 * layer it reads the lines a plain statement prints — "Saldo anterior",
 * "dd/mm/yyyy <tab> concept <tab> amount [<tab> balance]", "Saldo final"
 * (or the English labels) — deterministically, so tests can build a
 * statement that balances or one with a gap. A scan (no text) gets a
 * small statement seeded from its bytes, always the same for the same file.
 */

const DATE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const OPENING = /\b(saldo anterior|saldo inicial|beginning balance|opening balance)\b/i;
const CLOSING = /\b(saldo final|saldo actual|ending balance|closing balance)\b/i;

export function mockStatementRead(pages: string[] | null, data: Buffer, currency: Currency): StatementReply {
  const decimal = currency === "EUR" || currency === "VES" ? "," : ".";
  const amountOf = (s: string | undefined): number | null => {
    const v = s === undefined ? NaN : parseAmount(s, decimal);
    return Number.isFinite(v) ? v : null;
  };
  if (pages) {
    const reply: StatementReply = {
      header: { bankName: null, last4: null, currency, periodFrom: null, periodTo: null, opening: null, closing: null },
      rows: [],
    };
    for (const line of pages.join("\n").split("\n")) {
      const cells = line.split("\t").map((c) => c.trim()).filter(Boolean);
      if (cells.length === 0) continue;
      if (OPENING.test(cells[0])) reply.header.opening = amountOf(cells[cells.length - 1]);
      else if (CLOSING.test(cells[0])) reply.header.closing = amountOf(cells[cells.length - 1]);
      else if (/\b(cuenta|account)\b/i.test(cells[0]) && cells.length > 1) reply.header.last4 = cells[cells.length - 1].replace(/\W/g, "").slice(-4) || null;
      else {
        const d = DATE.exec(cells[0]);
        const amount = amountOf(cells[2]);
        if (d && cells.length >= 3 && amount !== null) {
          reply.rows.push({ date: `${d[3]}-${d[2]}-${d[1]}`, valueDate: null, description: cells[1], amount, balance: amountOf(cells[3]) });
        }
      }
    }
    const dates = reply.rows.map((r) => r.date).sort();
    reply.header.periodFrom = dates[0] ?? null;
    reply.header.periodTo = dates[dates.length - 1] ?? null;
    return reply;
  }
  // A scanned statement: a few movements from the bytes, balanced.
  const seed = createHash("sha256").update(data).digest();
  const now = new Date();
  const y = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
  const m = now.getUTCMonth() === 0 ? 12 : now.getUTCMonth();
  const day = (n: number) => `${y}-${String(m).padStart(2, "0")}-${String(n).padStart(2, "0")}`;
  const opening = 1000 + seed[0] * 10;
  const rows = [0, 1, 2, 3, 4].map((i) => ({
    date: day(2 + i * 5),
    valueDate: null,
    description: ["RECIBO PROVEEDOR", "COMPRA TARJETA", "TRANSFERENCIA", "COMISION MANTENIMIENTO", "INGRESO TPV"][i],
    amount: i === 4 ? 500 + seed[5] : -(10 + seed[i + 1] / 4),
    balance: null,
  }));
  const closing = Math.round((opening + rows.reduce((s, r) => s + r.amount, 0)) * 100) / 100;
  return {
    header: { bankName: null, last4: seed.readUInt16BE(8).toString().padStart(4, "0").slice(-4), currency, periodFrom: day(1), periodTo: day(28), opening, closing },
    rows,
  };
}
