import { describe, expect, it } from "vitest";
import { looksLikeOfx, parseOfx } from "./ofx.js";
import { readBankFile } from "./sniff.js";
import { buildOfx, type OfxTxn } from "./fixtures/build.js";

// OFX / QFX: 1.x SGML (unclosed leaves) and 2.x XML, LEDGERBAL, FITID kept
// as sourceId, card accounts (CCSTMTRS).

const txns: OfxTxn[] = [
  { type: "DEBIT", date: "2026-10-02", amount: "-1234.56", fitid: "202610020001", name: "SYSCO CORP", memo: "ACH DEBIT 0123" },
  { type: "CHECK", date: "2026-10-03", amount: "-250.00", fitid: "202610030001", name: "CHECK", checkNum: "1042" },
  { type: "SRVCHG", date: "2026-10-31", amount: "-12.00", fitid: "202610310001", name: "MONTHLY SERVICE FEE" },
  { type: "DIRECTDEP", date: "2026-10-15", amount: "4000.00", fitid: "202610150001", name: "SQUARE INC", memo: "DEPOSIT" },
];

describe("parseOfx", () => {
  it.each([1, 2] as const)("reads OFX %i.x: account, currency, rows, ledger balance", (version) => {
    const file = buildOfx({ version, acctId: "000123456789", from: "2026-10-01", to: "2026-10-31", ledger: "12503.44", txns });
    expect(looksLikeOfx(file)).toBe(true);
    const [s] = parseOfx(file);
    expect(s.format).toBe("ofx");
    expect(s.account).toEqual({ number: "000123456789", last4: "6789", bankCode: "021000021", currency: "USD" });
    expect(s.periodFrom).toBe("2026-10-01");
    expect(s.periodTo).toBe("2026-10-31");
    expect(s.rows.map((r) => r.amountMinor)).toEqual([-123_456, -25_000, -1_200, 400_000]);
    expect(s.closingMinor).toBe(1_250_344);
    // No opening and no running balances: nothing to check the rows against.
    expect(s.openingMinor).toBeUndefined();
    expect(s.integrity).toBe("unverified");
    expect(s.rows[0]).toMatchObject({ description: "SYSCO CORP ACH DEBIT 0123", counterparty: "SYSCO CORP", sourceId: "202610020001" });
    expect(s.rows[1]).toMatchObject({ checkNumber: "1042", scheme: "check" });
    expect(s.rows[2].scheme).toBe("fee");
  });

  it("reads a credit-card statement", () => {
    const [s] = parseOfx(buildOfx({ version: 1, card: true, acctId: "4111111111111111", from: "2026-10-01", to: "2026-10-31", txns: txns.slice(0, 1) }));
    expect(s.account.last4).toBe("1111");
    expect(s.rows).toHaveLength(1);
  });

  it("is routed by readBankFile, QFX included", async () => {
    const file = buildOfx({ version: 1, acctId: "000123456789", from: "2026-10-01", to: "2026-10-31", txns });
    const read = await readBankFile("Chase.qfx", new Blob([file]));
    expect(read.kind).toBe("statements");
  });
});
