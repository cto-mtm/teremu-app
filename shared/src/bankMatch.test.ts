import { describe, expect, it } from "vitest";
import {
  matchTransactions,
  nameSignal,
  paymentWindow,
  type Coverage,
  type MatchDoc,
  type MatchTx,
  type TxResolution,
} from "./bankMatch.js";

// The two-pass matcher (docs/bank-feeds.md §The matching engine): windows,
// the cent tolerance, the name signal, ambiguity refused, people never
// overruled, "receipt, not paid" only under coverage, and determinism.

const tx = (key: string, bookedOn: string, amountMinor: number, description: string, resolution: TxResolution = { status: "unmatched" }): MatchTx => ({
  key,
  bookedOn,
  amountMinor,
  currency: "EUR",
  description,
  resolution,
});
const inv = (id: string, date: string, amountMinor: number, vendorName: string | null, over: Partial<MatchDoc> = {}): MatchDoc => ({
  rid: "r1",
  kind: "invoice",
  id,
  amountMinor,
  currency: "EUR",
  date,
  window: "invoice",
  vendorName,
  expectsPayment: true,
  ...over,
});
const run = (transactions: MatchTx[], documents: MatchDoc[], coverage: Coverage[] = [], today = "2026-11-05") =>
  matchTransactions({ transactions, documents, coverage, today });
const res = (r: ReturnType<typeof run>, key: string) => r.changed.find((c) => c.key === key)?.resolution;

describe("paymentWindow", () => {
  it("invoices −5…+60, expenses ±5, payslips period end −5 … the 10th of next month", () => {
    expect(paymentWindow({ date: "2026-10-10", window: "invoice" })).toEqual({ from: "2026-10-05", to: "2026-12-09" });
    expect(paymentWindow({ date: "2026-10-10", window: "expense" })).toEqual({ from: "2026-10-05", to: "2026-10-15" });
    expect(paymentWindow({ date: "2026-12-31", window: "payslip" })).toEqual({ from: "2026-12-26", to: "2027-01-10" });
  });
});

describe("nameSignal", () => {
  it("finds a distinctive vendor word in the movement, accents and legal form aside", () => {
    expect(nameSignal({ description: "RECIBO FRESCOS DEL MAR SL REF 123" }, "Frescos del Mar, S.L.")).toBe(true);
    expect(nameSignal({ description: "ADEUDO", counterparty: "JORDA FRUITES" }, "Jaume Jordà 2018 SLU")).toBe(true);
    expect(nameSignal({ description: "TRANSFERENCIA DISTRIBUCIONES" }, "Distribuciones Frescos")).toBe(false);
    expect(nameSignal({ description: "SYSCO" }, null)).toBe(false);
  });
});

describe("pass 1", () => {
  it("a unique pair with a name signal is matched", () => {
    const r = run([tx("t1", "2026-10-12", -12_345, "RECIBO ENDESA ENERGIA")], [inv("i1", "2026-10-03", 12_345, "Endesa Energía SAU")]);
    expect(res(r, "t1")).toEqual({ status: "matched", by: "auto", links: [{ rid: "r1", kind: "invoice", id: "i1", amountMinor: 12_345 }] });
  });

  it("a unique pair without a name signal is only suggested", () => {
    const r = run([tx("t1", "2026-10-12", -12_345, "TRANSFERENCIA 0042")], [inv("i1", "2026-10-03", 12_345, "Endesa")]);
    expect(res(r, "t1")?.status).toBe("suggested");
  });

  it("within one cent, never more", () => {
    expect(res(run([tx("t1", "2026-10-12", -12_346, "ENDESA")], [inv("i1", "2026-10-03", 12_345, "Endesa")]), "t1")?.status).toBe("matched");
    expect(res(run([tx("t1", "2026-10-12", -12_347, "ENDESA")], [inv("i1", "2026-10-03", 12_345, "Endesa")]), "t1")).toBeUndefined();
  });

  it("outside the window, no candidate", () => {
    const r = run([tx("t1", "2026-09-27", -12_345, "ENDESA"), tx("t2", "2026-10-09", -5_000, "MAKRO")], [
      inv("i1", "2026-10-03", 12_345, "Endesa"),
      inv("e1", "2026-10-01", 5_000, "Makro", { kind: "expense", window: "expense" }),
    ]);
    expect(r.changed).toEqual([]);
  });

  it("payslips match their net paid in their own window", () => {
    const r = run([tx("t1", "2026-11-03", -788_960, "NOMINAS")], [inv("p1", "2026-10-31", 788_960, null, { window: "payslip" })]);
    expect(res(r, "t1")?.status).toBe("suggested");
  });

  it("two documents at the same amount are never chosen between: both listed", () => {
    const r = run([tx("t1", "2026-10-12", -5_000, "TRANSFERENCIA")], [inv("i1", "2026-10-03", 5_000, "Makro"), inv("i2", "2026-10-05", 5_000, "Metro")]);
    expect(res(r, "t1")).toEqual({
      status: "unmatched",
      candidates: [
        { rid: "r1", kind: "invoice", id: "i1" },
        { rid: "r1", kind: "invoice", id: "i2" },
      ],
    });
  });

  it("the name settles what the amount cannot", () => {
    const r = run([tx("t1", "2026-10-12", -5_000, "RECIBO MAKRO"), tx("t2", "2026-10-12", -5_000, "RECIBO METRO")], [
      inv("i1", "2026-10-03", 5_000, "Makro"),
      inv("i2", "2026-10-05", 5_000, "Metro"),
    ]);
    expect(res(r, "t1")?.links?.[0].id).toBe("i1");
    expect(res(r, "t2")?.links?.[0].id).toBe("i2");
  });

  it("two movements for one document: neither is suggested", () => {
    const r = run([tx("t1", "2026-10-12", -5_000, "TRANSFER A"), tx("t2", "2026-10-13", -5_000, "TRANSFER B")], [inv("i1", "2026-10-03", 5_000, "Makro")]);
    expect(res(r, "t1")?.status).toBe("unmatched");
    expect(res(r, "t1")?.candidates).toHaveLength(1);
    expect(res(r, "t2")?.status).toBe("unmatched");
  });

  it("another currency is never compared", () => {
    expect(run([{ ...tx("t1", "2026-10-12", -5_000, "MAKRO"), currency: "USD" }], [inv("i1", "2026-10-03", 5_000, "Makro")]).changed).toEqual([]);
  });

  it("inflows are left alone", () => {
    expect(run([tx("t1", "2026-10-12", 5_000, "MAKRO")], [inv("i1", "2026-10-03", 5_000, "Makro")]).changed).toEqual([]);
  });
});

describe("people are never overruled", () => {
  const manual: TxResolution = { status: "matched", by: "manual", links: [{ rid: "r1", kind: "invoice", id: "i1", amountMinor: 5_000 }], resolvedBy: "u1" };

  it("a manual link stays, and its document is offered to no one else", () => {
    const r = run([tx("t1", "2026-10-12", -5_000, "X", manual), tx("t2", "2026-10-12", -5_000, "MAKRO")], [inv("i1", "2026-10-03", 5_000, "Makro")]);
    expect(r.changed).toEqual([]);
  });

  it("a dismissal stays", () => {
    const dismissed: TxResolution = { status: "dismissed", by: "manual", dismissReason: "own_transfer" };
    expect(run([tx("t1", "2026-10-12", -5_000, "MAKRO", dismissed)], [inv("i1", "2026-10-03", 5_000, "Makro")]).changed).toEqual([]);
  });

  it("an auto match whose document is gone falls back to unmatched", () => {
    const auto: TxResolution = { status: "matched", by: "auto", links: [{ rid: "r1", kind: "invoice", id: "gone", amountMinor: 5_000 }] };
    expect(res(run([tx("t1", "2026-10-12", -5_000, "MAKRO", auto)], []), "t1")).toEqual({ status: "unmatched" });
  });
});

describe("pass 2: receipt, not paid", () => {
  const covered: Coverage[] = [{ from: "2026-08-01", through: "2026-10-31" }];

  it("an approved invoice past 35 days with no outflow, while the statements cover it", () => {
    const r = run([], [inv("i1", "2026-09-01", 9_900, "Makro")], covered);
    expect(r.unpaid).toEqual([{ rid: "r1", kind: "invoice", id: "i1" }]);
  });

  it("not before 35 days, not without coverage, not when linked, never a typed expense", () => {
    expect(run([], [inv("i1", "2026-10-20", 9_900, "Makro")], covered).unpaid).toEqual([]);
    expect(run([], [inv("i1", "2026-09-01", 9_900, "Makro")], [{ from: "2026-09-15", through: "2026-10-31" }]).unpaid).toEqual([]);
    expect(run([], [inv("i1", "2026-09-01", 9_900, "Makro")], [{ from: "2026-08-01", through: "2026-09-30" }]).unpaid).toEqual([]);
    expect(run([tx("t1", "2026-09-10", -9_900, "MAKRO")], [inv("i1", "2026-09-01", 9_900, "Makro")], covered).unpaid).toEqual([]);
    expect(run([], [inv("e1", "2026-09-01", 9_900, "Makro", { kind: "expense", window: "expense", expectsPayment: false })], covered).unpaid).toEqual([]);
  });
});

describe("determinism", () => {
  it("the same input in another order gives the same output, and a re-run changes nothing", () => {
    const txs = [tx("t2", "2026-10-12", -5_000, "RECIBO METRO"), tx("t1", "2026-10-12", -5_000, "RECIBO MAKRO"), tx("t3", "2026-10-15", -700, "BIZUM")];
    const docs = [inv("i2", "2026-10-05", 5_000, "Metro"), inv("i1", "2026-10-03", 5_000, "Makro"), inv("i3", "2026-10-14", 700, null)];
    const a = run(txs, docs);
    const b = run([...txs].reverse(), [...docs].reverse());
    expect(b).toEqual(a);
    const applied = txs.map((t) => ({ ...t, resolution: a.changed.find((c) => c.key === t.key)?.resolution ?? t.resolution }));
    expect(run(applied, docs).changed).toEqual([]);
  });
});
