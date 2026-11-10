import { beforeEach, describe, expect, it } from "vitest";
import { addDays, quarterStartOf } from "@teremu/shared";
import { getFirestore } from "firebase-admin/firestore";
import type { TaxLine } from "../src/models";
import { clearFirestore, col, get, makeOwner, makeUserToken, seedExpense, seedInvoice, seedMember, setPlan, uniqueId } from "./helpers";

beforeEach(async () => {
  await clearFirestore();
});

/**
 * GET /exports/:dataset — the books as CSV for the accountant
 * (docs/assistant-refinement-plan.md §5): who may read what, the calendar
 * gate on Free, the dialect of the restaurant's money, and a file that
 * holds only this restaurant's approved documents. Fictional suppliers only.
 */

const owner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
const today = new Date().toISOString().slice(0, 10);
const quarterStart = quarterStartOf(today);
const prevQuarterDay = addDays(quarterStart, -1);
const range = (from: string, to: string) => `from=${from}&to=${to}`;
const thisQuarter = range(quarterStart, today);
const vat = (rate: number, base: number, amount: number): TaxLine => ({ rate, base, amount, kind: "vat" });
const setCurrency = (rid: string, currency: string) => getFirestore().collection("restaurants").doc(rid).set({ currency }, { merge: true });
const lines = (csv: string) => csv.replace(/^\uFEFF/, "").trim().split("\r\n");

const approved = (rid: string, over: Parameters<typeof seedInvoice>[1]) =>
  seedInvoice(rid, {
    status: "approved",
    approvedAt: Date.now(),
    invoiceDate: today,
    lineItems: [{ name: "Tomate", qty: 2, unit: "kg", unitPrice: 50, total: 100 }],
    total: 110,
    subtotal: 100,
    taxes: [vat(10, 100, 10)],
    ...over,
  });

describe("who may export", () => {
  it("401 without a token, 404 for an unknown dataset, 400 for a bad range", async () => {
    const o = await owner();
    expect((await get(`/exports/expenses?${thisQuarter}`)).status).toBe(401);
    expect((await get(`/exports/everything?${thisQuarter}`, o.token)).status).toBe(404);
    expect((await get(`/exports/expenses?${range(today, quarterStart)}`, o.token)).status).toBe(400);
    expect((await get("/exports/expenses?from=yesterday&to=today", o.token)).status).toBe(400);
  });

  it("403 without finance; the invoices need triage too", async () => {
    const o = await owner();
    const none = { scan: true, triage: "none", menu: "none", pantry: "none", finance: "none", vendors: "none", integrations: "none" } as const;
    const noFinance = `member-${uniqueId()}`;
    await seedMember(o.rid, noFinance, { ...none, triage: "edit" });
    const tokenA = await makeUserToken({ uid: noFinance, email: `${noFinance}@example.com` });
    expect((await get(`/exports/expenses?${thisQuarter}`, tokenA, o.rid)).status).toBe(403);

    const books = `member-${uniqueId()}`;
    await seedMember(o.rid, books, { ...none, finance: "read" });
    const tokenB = await makeUserToken({ uid: books, email: `${books}@example.com` });
    expect((await get(`/exports/expenses?${thisQuarter}`, tokenB, o.rid)).status).toBe(200);
    expect((await get(`/exports/invoices?${thisQuarter}`, tokenB, o.rid)).status).toBe(403);
    expect((await get(`/exports/invoice-lines?${thisQuarter}`, tokenB, o.rid)).status).toBe(403);
  });
});

describe("the time gate is by calendar period", () => {
  it("Free exports the current quarter; an earlier start is a paywall, and a paid plan gets it", async () => {
    const o = await owner();
    expect((await get(`/exports/revenue?${thisQuarter}`, o.token)).status).toBe(200);
    const older = await get(`/exports/revenue?${range(addDays(quarterStart, -1), today)}`, o.token);
    expect(older.status).toBe(402);
    expect(older.body).toMatchObject({ error: "export_history", plan: "free", upgradeTo: "pro" });

    await setPlan(o.rid, "pro");
    const prevQuarter = range(quarterStartOf(prevQuarterDay), prevQuarterDay);
    expect((await get(`/exports/revenue?${prevQuarter}`, o.token)).status).toBe(200);
  });
});

describe("the files", () => {
  it("writes the invoices of the period in the money's dialect, approved only, with formulas defanged", async () => {
    const o = await owner();
    await setCurrency(o.rid, "EUR");
    await approved(o.rid, { vendorName: "Frutas Ficticias", invoiceDate: today });
    await approved(o.rid, { vendorName: "=HYPERLINK(1)", docType: "credit_memo", total: 11, subtotal: 10, taxes: [vat(10, 10, 1)] });
    await seedInvoice(o.rid, { status: "needs_review", vendorName: "Aún sin revisar", invoiceDate: today });
    await approved(o.rid, { vendorName: "Del trimestre pasado", invoiceDate: prevQuarterDay });

    const res = await get<string>(`/exports/invoices?${thisQuarter}`, o.token);
    expect(res.status).toBe(200);
    const rows = lines(res.body);
    expect(rows[0]).toBe("fecha;proveedor;id_fiscal;tipo;moneda_documento;total_documento;total;subtotal;impuestos;tipo_cambio;archivo");
    expect(rows).toHaveLength(3); // header + the two approved documents of the quarter
    expect(rows.join("\n")).not.toContain("sin revisar");
    expect(rows.join("\n")).not.toContain("trimestre pasado");
    expect(rows).toContain(`${today};Frutas Ficticias;;invoice;EUR;110;110;100;10;;`);
    expect(rows.find((r) => r.includes("credit_memo"))).toContain("'=HYPERLINK(1)");
  });

  it("a dollar restaurant gets commas and decimal points", async () => {
    const o = await owner();
    await setCurrency(o.rid, "USD");
    await approved(o.rid, { vendorName: "Produce, Inc.", total: 110.5, subtotal: 100.25, taxes: [vat(10, 100.25, 10.25)] });
    const rows = lines((await get<string>(`/exports/invoices?${thisQuarter}`, o.token)).body);
    expect(rows[0].startsWith("fecha,proveedor,")).toBe(true);
    expect(rows[1]).toBe(`${today},"Produce, Inc.",,invoice,USD,110.5,110.5,100.25,10.25,,`);
  });

  it("lists the lines, the expenses, the revenue and the tax by rate", async () => {
    const o = await owner();
    await setCurrency(o.rid, "EUR");
    await approved(o.rid, { vendorName: "Frutas Ficticias" });
    await seedExpense(o.rid, { date: today, amount: 45.5, tag: "Luz", note: "octubre" });
    await seedExpense(o.rid, { date: prevQuarterDay, amount: 9, tag: "Antigua" });
    await col(o.rid, "revenue").add({ date: today, amount: 1234.56, itemsSold: [], source: "pos", createdAt: Date.now() });

    const l = lines((await get<string>(`/exports/invoice-lines?${thisQuarter}`, o.token)).body);
    expect(l[1]).toBe(`${today};Frutas Ficticias;invoice;Tomate;2;kg;50;100;;`);

    const e = lines((await get<string>(`/exports/expenses?${thisQuarter}`, o.token)).body);
    expect(e).toEqual(["fecha;etiqueta;proveedor;importe;nota", `${today};Luz;;45,5;octubre`]);

    const r = lines((await get<string>(`/exports/revenue?${thisQuarter}`, o.token)).body);
    expect(r).toEqual(["fecha;importe;origen", `${today};1234,56;pos`]);

    const t = lines((await get<string>(`/exports/taxes?${thisQuarter}`, o.token)).body);
    expect(t).toEqual(["tipo_impuesto;base;impuesto", "10;100;10"]);
  });

  it("never includes another restaurant's documents", async () => {
    const a = await owner();
    const b = await owner();
    await approved(b.rid, { vendorName: "Solo de B" });
    await seedExpense(b.rid, { date: today, amount: 1, tag: "Solo de B" });
    for (const dataset of ["invoices", "invoice-lines", "expenses"]) {
      const res = await get<string>(`/exports/${dataset}?${thisQuarter}`, a.token);
      expect(res.status).toBe(200);
      expect(lines(res.body)).toHaveLength(1); // the header only
    }
    // Naming B's restaurant with A's token does not open it: A still reads A's own (empty) books.
    const named = await get<string>(`/exports/expenses?${thisQuarter}`, a.token, b.rid);
    expect(lines(named.body)).toHaveLength(1);
  });
});
