import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { packFor } from "../src/countries/index";
import { docTypeFromTitle, hasPayslipMark, periodFromModel, toResult } from "../src/ocr";
import { invoicePatchFromOcr } from "../src/pipeline";

/**
 * Hermetic: how a payslip reply is read (docs/client-feedback-2026-11-plan.md
 * #16) — figures only, whatever else the model wrote. Canned model JSON,
 * no emulator, no model.
 */
const es = { baseCurrency: "EUR" as const, pack: packFor("ES"), restaurantName: "La Brasa", restaurantTaxId: "B12345678" };

const reply = (over: Record<string, unknown>) =>
  JSON.stringify({
    kind: "receipt",
    title: "Nómina",
    docType: "payslip",
    confidence: 0.9,
    vendor: null,
    vendorTaxId: null,
    buyer: null,
    buyerTaxId: null,
    date: "2026-10-31",
    currency: "EUR",
    printedFxRate: null,
    lineItems: [],
    subtotal: null,
    discount: null,
    taxes: [],
    linePricesIncludeTax: false,
    total: 13034,
    payslip: { period: "2026-10", employeeCount: 4, gross: "9.800,00", netPaid: "7.889,60", employerCost: "13.034,00" },
    ...over,
  });

describe("payslip replies", () => {
  it("keeps the figures, in the restaurant's number convention", () => {
    const r = toResult(reply({}), es);
    expect(r.docType).toBe("payslip");
    expect(r.payslip).toEqual({ period: "2026-10", employeeCount: 4, gross: 9800, netPaid: 7889.6, employerCost: 13034 });
    expect(r.total).toBe(13034);
    expect(r.warnings).toEqual([]);
  });

  it("drops every field that could carry a person, whatever the model wrote", () => {
    const r = toResult(
      reply({
        title: "Recibo de salarios — Jane Example",
        vendor: "Jane Example",
        vendorTaxId: "00000000T",
        buyer: "La Brasa SL",
        buyerTaxId: "B12345678",
        lineItems: [{ name: "Jane Example — salario base", qty: 1, unit: "each", unitPrice: 1500, total: 1500, category: "other" }],
        taxes: [{ rate: 15, base: 1500, amount: 225, kind: "withholding" }],
      }),
      es,
    );
    expect(r.docType).toBe("payslip");
    expect(r.vendor).toBeNull();
    expect(r.vendorTaxId).toBeNull();
    expect(r.lineItems).toEqual([]);
    expect(r.taxes).toBeUndefined();
    expect(JSON.stringify(r)).not.toMatch(/Jane|00000000T|B12345678/);
    const patch = invoicePatchFromOcr(r, "2026-11-05", es.pack);
    expect(patch).toMatchObject({ status: "needs_review", docType: "payslip", vendorName: null, vendorTaxId: null, lineItems: [], total: 13034, invoiceDate: "2026-10-31" });
    expect(JSON.stringify(patch)).not.toMatch(/Jane|00000000T/);
  });

  it("falls back to the gross with a warning, and flags contradictory figures", () => {
    const noCost = toResult(reply({ total: 9800, payslip: { period: "2026-10", employeeCount: null, gross: 9800, netPaid: 7889.6, employerCost: null } }), es);
    expect(noCost.total).toBe(9800);
    expect(noCost.warnings).toEqual(["employer_cost_missing"]);
    const off = toResult(reply({ payslip: { period: "2026-10", employeeCount: 4, gross: 9800, netPaid: 11000, employerCost: 13034 } }), es);
    expect(off.warnings).toEqual(["payslip_math"]);
  });

  it("dates a sheet on its period's last day, not the day it was printed", () => {
    const r = toResult(reply({ date: "2026-11-03" }), es);
    expect(invoicePatchFromOcr(r, "2026-11-05")).toMatchObject({ invoiceDate: "2026-10-31" });
    const noPeriod = toResult(reply({ date: "2026-11-03", payslip: { period: null, employeeCount: 4, gross: 9800, netPaid: 7889.6, employerCost: 13034 } }), es);
    // No period read: the printed month stands in, so the date is still that month's end — capped at today.
    expect(invoicePatchFromOcr(noPeriod, "2026-11-05")).toMatchObject({ invoiceDate: "2026-11-05" });
  });

  it("dates an undated sheet on its period's last day, never after today", () => {
    const r = toResult(reply({ date: null }), es);
    expect(invoicePatchFromOcr(r, "2026-11-05")).toMatchObject({ invoiceDate: "2026-10-31" });
    const current = toResult(reply({ date: null, payslip: { period: "2026-11", employeeCount: 4, gross: 9800, netPaid: 7889.6, employerCost: 13034 } }), es);
    expect(invoicePatchFromOcr(current, "2026-11-05")).toMatchObject({ invoiceDate: "2026-11-05" });
  });

  it("a reply recorded before payslips existed reads exactly as before", () => {
    const old = JSON.parse(reply({ docType: "invoice", title: "FACTURA", vendor: "Frutas Ejemplo", total: 12.5, lineItems: [{ name: "Tomate", qty: 1, unit: "kg", unitPrice: 12.5, total: 12.5, category: "produce" }] }));
    delete old.payslip;
    const r = toResult(JSON.stringify(old), es);
    expect(r.docType).toBe("invoice");
    expect(r.payslip).toBeUndefined();
    expect(r.lineItems).toHaveLength(1);
  });
});

describe("docTypeFromTitle — payroll headings", () => {
  it("recognises payroll headings in the packs' languages", () => {
    for (const title of ["NÓMINA", "Recibo de salarios", "RESUMEN DE NÓMINAS", "Recibo de nómina", "Pay Stub", "Earnings Statement", "Payroll Register", "Payroll Summary", "Payslip"]) {
      expect(docTypeFromTitle(title, "invoice"), title).toBe("payslip");
    }
  });
  it("keeps the gestoría's own fee an invoice", () => {
    expect(docTypeFromTitle("Factura — gestión de nóminas", "payslip")).toBe("invoice");
    expect(docTypeFromTitle("Invoice: payroll services", "invoice")).toBe("invoice");
    expect(docTypeFromTitle("Recibo de alquiler", "invoice")).toBe("invoice");
    expect(docTypeFromTitle("ADP Payroll Fees", "payslip")).toBe("invoice");
    expect(docTypeFromTitle("ADP Payroll Fees", "invoice")).toBe("invoice");
    expect(docTypeFromTitle("Honorarios nóminas octubre", "invoice")).toBe("invoice");
    expect(docTypeFromTitle("Servicios de nóminas", "payslip")).toBe("invoice");
  });
  it("leaves a bare 'payroll' heading to the model", () => {
    expect(docTypeFromTitle("Payroll", "invoice")).toBe("invoice");
    expect(docTypeFromTitle("Payroll", "payslip")).toBe("payslip");
    // A word that merely contains the letters is not a heading.
    expect(docTypeFromTitle("Denominación social", "invoice")).toBe("invoice");
  });
});

describe("periodFromModel", () => {
  it("normalizes the shapes a model writes", () => {
    expect(periodFromModel("2026-10")).toBe("2026-10");
    expect(periodFromModel("2026-10-31")).toBe("2026-10");
    expect(periodFromModel("10/2026")).toBe("2026-10");
    expect(periodFromModel("3-2026")).toBe("2026-03");
    expect(periodFromModel("octubre")).toBeNull();
  });
});

describe("the offline mock's payslip mark", () => {
  const SAMPLES = fileURLToPath(new URL("../../../docs/samples/dummy/", import.meta.url));
  it("is on the fictional payroll sheets and on no other sample", async () => {
    for (const f of ["payslip-summary-a.jpg", "payslip-summary-b.jpg"]) {
      expect(await hasPayslipMark(readFileSync(SAMPLES + f).toString("base64")), f).toBe(true);
    }
    for (const f of ["receipt-produce.jpg", "receipt-bakery.jpg", "delivery-note-albaran.jpg", "receipt-spanish-factura.jpg"]) {
      expect(await hasPayslipMark(readFileSync(SAMPLES + f).toString("base64")), f).toBe(false);
    }
    expect(await hasPayslipMark(Buffer.from("not a jpeg").toString("base64"))).toBe(false);
  });
});
