import { describe, expect, it } from "vitest";
import { cleanDescription, ibanOf, maskNumbers, mineCreditorId, mineReference, normalizeAccountNumber, payrollDescription, validIban } from "./mask.js";
import { looksLikeBankStatementText } from "./sniff.js";

// What leaves the device: IBANs and card numbers masked to their last 4,
// payroll movements without names, descriptions collapsed and capped.

const B = "••••";

describe("maskNumbers", () => {
  it("masks IBANs with and without spaces, keeping the word after them", () => {
    expect(maskNumbers("A ES91 2100 0418 4502 0005 1332 PAGO")).toBe(`A ES91 ${B} 1332 PAGO`);
    expect(maskNumbers("A ES9121000418450200051332 PAGO")).toBe(`A ES91 ${B} 1332 PAGO`);
    expect(maskNumbers("TO DE89370400440532013000")).toBe(`TO DE89 ${B} 3000`);
  });

  it("masks card and account numbers of 12+ digits", () => {
    expect(maskNumbers("TARJ 4111 1111 1111 1234")).toBe(`TARJ ${B} 1234`);
    expect(maskNumbers("CTA 2100-0418-45-0200051332")).toBe(`CTA ${B} 1332`);
  });

  it("leaves dates, amounts and short references alone", () => {
    const text = "FRA 2026/318 DEL 05/10/2026 IMPORTE 1.234,56 REF 123456789";
    expect(maskNumbers(text)).toBe(text);
  });

  it("cleans and caps a description", () => {
    expect(cleanDescription("  A\tB\n\nC  ")).toBe("A B C");
    expect(cleanDescription("x".repeat(500))).toHaveLength(200);
  });
});

describe("payroll", () => {
  it("keeps only the institution or the keyword, never a person", () => {
    expect(payrollDescription("TRANSFERENCIA NÓMINA OCTUBRE MARIA LOPEZ")).toBe("NOMINA");
    expect(payrollDescription("SEGUROS SOCIALES TGSS REGIMEN GENERAL")).toBe("TGSS");
    expect(payrollDescription("ADP PAYROLL FEES")).toBe("ADP");
  });
});

describe("mining", () => {
  it("finds a SEPA creditor id, labelled or in the Spanish shape", () => {
    expect(mineCreditorId("ADEUDO ID. ACREEDOR: ES12000A81948077 REF")).toBe("ES12000A81948077");
    expect(mineCreditorId("RECIBO ES12ZZZB12345674 MAKRO")).toBe("ES12ZZZB12345674");
    expect(mineCreditorId("RECIBO ENDESA")).toBeUndefined();
  });

  it("finds an invoice number", () => {
    expect(mineReference("PAGO FRA. Nº 2026/318 HUERTA")).toBe("2026/318");
    expect(mineReference("ACH SYSCO INV #4471-A")).toBe("4471-A");
    expect(mineReference("TRANSFERENCIA SIN DATOS")).toBeUndefined();
  });
});

describe("account numbers", () => {
  it("turns a Spanish CCC into its IBAN, so formats fingerprint alike", () => {
    expect(normalizeAccountNumber("2100 0418 45 0200051332")).toBe("ES9121000418450200051332");
    expect(normalizeAccountNumber("es91 2100 0418 4502 0005 1332")).toBe("ES9121000418450200051332");
    expect(ibanOf("ES", "21000418450200051332")).toBe("ES9121000418450200051332");
    expect(validIban("ES9121000418450200051332")).toBe(true);
    expect(validIban("ES9221000418450200051332")).toBe(false);
  });
});

describe("looksLikeBankStatementText", () => {
  it("needs two different statement hints", () => {
    expect(looksLikeBankStatementText("EXTRACTO DE MOVIMIENTOS\nSaldo anterior 1.234,56")).toBe(true);
    expect(looksLikeBankStatementText("Account Statement\nBeginning balance $1,000.00\nEnding balance $900.00")).toBe(true);
    expect(looksLikeBankStatementText("Factura 2026/318\nMovimientos de almacén")).toBe(false);
    expect(looksLikeBankStatementText("Statement of Account\nBalance due 1,240.00")).toBe(false);
  });
});
