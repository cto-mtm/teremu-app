import { describe, expect, it } from "vitest";
import { looksLikeN43, parseN43 } from "./n43.js";
import { validIban } from "./mask.js";
import { buildN43, type N43Options } from "./fixtures/build.js";

// Norma 43 (AEB / CSB 43): record parsing, the 33 footer and 88 count
// checks, Latin-1, multi-account files, 23 concatenation, creditor id and
// reference mining, concept → scheme (docs/bank-feeds.md §Dev & testing).

const october: N43Options = {
  from: "2026-10-01",
  to: "2026-10-31",
  openingMinor: 1_250_000,
  movements: [
    { date: "2026-10-02", valueDate: "2026-10-03", amountMinor: -12_345, concept: "03", texts: ["ENDESA ENERGIA SAU", "ADEUDO SEPA FRA 2026/318", "ID ACREEDOR ES12000A81948077"] },
    { date: "2026-10-05", amountMinor: -350, concept: "12", texts: ["COMPRA TARJ. 1234 5678 9012 3456", "PANADERIA SOL"] },
    { date: "2026-10-05", amountMinor: -350, concept: "12", texts: ["COMPRA TARJ. 1234 5678 9012 3456", "PANADERIA SOL"] },
    { date: "2026-10-10", amountMinor: 845_000, concept: "04", texts: ["TRANSFERENCIA DE CLIENTE", "ORD. ES91 2100 0418 4502 0005 1332"] },
    { date: "2026-10-28", amountMinor: -180_000, concept: "15", texts: ["NOMINA OCTUBRE JUAN PEREZ GARCIA"] },
    { date: "2026-10-30", amountMinor: -2_000, concept: "99", texts: ["BIZUM A MERCADO CENTRAL"] },
  ],
};

describe("parseN43", () => {
  it("reads the header, every movement and balances against the footer", () => {
    const [s] = parseN43(buildN43(october));
    expect(s.format).toBe("n43");
    expect(s.integrity).toBe("reconciled");
    expect(s.warnings).toEqual([]);
    expect(s.periodFrom).toBe("2026-10-01");
    expect(s.periodTo).toBe("2026-10-31");
    expect(s.openingMinor).toBe(1_250_000);
    expect(s.closingMinor).toBe(1_250_000 - 12_345 - 350 - 350 + 845_000 - 180_000 - 2_000);
    expect(s.account.currency).toBe("EUR");
    expect(s.account.bankCode).toBe("2100");
    expect(s.rows.map((r) => r.amountMinor)).toEqual([-12_345, -350, -350, 845_000, -180_000, -2_000]);
  });

  it("builds the account's IBAN (with its CCC control digits) once, for the fingerprint", () => {
    const [s] = parseN43(buildN43(october));
    // 2100 0418 + DC 45 + 0200051332 is the textbook valid CCC.
    expect(s.account.number).toBe("ES9121000418450200051332");
    expect(validIban(s.account.number!)).toBe(true);
    expect(s.account.last4).toBe("1332");
  });

  it("joins the 23 concepts, mines the creditor id and the invoice reference, maps concepts to schemes", () => {
    const [s] = parseN43(buildN43(october));
    const [debit, card, , transfer, payroll, bizum] = s.rows;
    expect(debit).toMatchObject({ scheme: "direct_debit", creditorId: "ES12000A81948077", reference: "2026/318", counterparty: "ENDESA ENERGIA SAU", valueOn: "2026-10-03" });
    expect(debit.description).toContain("ENDESA ENERGIA SAU ADEUDO SEPA FRA 2026/318");
    expect(card.scheme).toBe("card");
    expect(transfer.scheme).toBe("transfer");
    expect(bizum.scheme).toBe("bizum");
    expect(payroll.scheme).toBe("payroll");
  });

  it("masks card numbers and IBANs, and keeps no employee name on payroll", () => {
    const [s] = parseN43(buildN43(october));
    const [, card, , transfer, payroll] = s.rows;
    expect(card.description).toContain("•••• 3456");
    expect(card.description).not.toMatch(/1234 5678/);
    expect(transfer.description).toContain("ES91 •••• 1332");
    expect(transfer.description).not.toContain("0418");
    expect(payroll.description).toBe("NOMINA");
    expect(payroll.counterparty).toBeUndefined();
    expect(JSON.stringify(s.rows)).not.toContain("PEREZ");
  });

  it("refuses a footer that does not reproduce the movements, with the gap", () => {
    const [s] = parseN43(buildN43({ ...october, breakFooter: true }));
    expect(s.integrity).toBe("mismatch");
    expect(s.warnings).toContainEqual({ code: "footer_mismatch", gapMinor: 1000 });
  });

  it("flags a truncated download (no 33, no 88)", () => {
    const [s] = parseN43(buildN43({ ...october, truncate: true }));
    expect(s.integrity).toBe("mismatch");
    expect(s.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(["footer_missing", "record_count"]));
  });

  it("checks the 88 record count", () => {
    const file = buildN43(october).replace(/^88(9{18})(\d{6})/m, (_m, nines) => `88${nines}000999`);
    const [s] = parseN43(file);
    expect(s.integrity).toBe("mismatch");
    expect(s.warnings).toContainEqual({ code: "record_count" });
  });

  it("reads every account block of a multi-account file", () => {
    const second: N43Options = { ...october, account: "0200099999", openingMinor: -5_000, movements: [{ date: "2026-10-15", amountMinor: 10_000, concept: "02" }] };
    const statements = parseN43(buildN43(october, second));
    expect(statements).toHaveLength(2);
    expect(statements[1].openingMinor).toBe(-5_000);
    expect(statements[1].closingMinor).toBe(5_000);
    expect(statements.every((s) => s.integrity === "reconciled")).toBe(true);
    expect(statements[0].account.number).not.toBe(statements[1].account.number);
  });

  it("decodes Latin-1 bytes", () => {
    const file = buildN43({ ...october, movements: [{ date: "2026-10-02", amountMinor: -1_000, texts: ["CAFÉ PEÑA Y ÁLVAREZ"] }] });
    const latin1 = Uint8Array.from(file, (c) => c.charCodeAt(0));
    const [s] = parseN43(latin1);
    expect(s.rows[0].description).toBe("CAFÉ PEÑA Y ÁLVAREZ");
  });

  it("is recognised by its 11 record, and nothing else is", () => {
    expect(looksLikeN43(buildN43(october))).toBe(true);
    expect(looksLikeN43("Fecha;Concepto;Importe\n01/10/2026;X;1,00")).toBe(false);
  });
});
