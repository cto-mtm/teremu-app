import { beforeEach, describe, expect, it } from "vitest";
import type { IngredientDoc, InvoiceDoc, TaxLine } from "../src/models";
import {
  api,
  clearFirestore,
  col,
  makeOwner,
  makeUserToken,
  put,
  seedIngredient,
  seedInvoice,
  seedMember,
  uniqueId,
  type Owner,
} from "./helpers";

beforeEach(async () => {
  await clearFirestore();
});

/**
 * An approved document is final: approving it again (as a purchase, a
 * credit memo, an expense or a payslip) would apply its stock or file its
 * expense twice, and reading it again would overwrite the reviewed lines
 * and drop its totals block while the stock stays. Every path refuses with
 * 409 `already_approved` — two approvals racing included (the status is
 * re-checked inside the transaction that applies the effects).
 */

const owner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
const vat = (rate: number, base: number, amount: number): TaxLine => ({ rate, base, amount, kind: "vat" });
const stockOf = async (o: Owner, id: string) => ((await col(o.rid, "ingredients").doc(id).get()).data() as IngredientDoc).theoreticalQty;
const invoiceOf = async (o: Owner, id: string) => (await col(o.rid, "invoices").doc(id).get()).data() as InvoiceDoc;
const today = new Date().toISOString().slice(0, 10);

async function pendingPurchase(o: Owner, docType: InvoiceDoc["docType"] = "invoice") {
  const flour = await seedIngredient(o.rid, { name: "Harina Ficticia", unit: "kg", theoreticalQty: 10 });
  const line = { name: "Harina Ficticia", qty: 5, unit: "kg" as const, unitPrice: 2, total: 10, ingredientId: flour.id };
  const doc = await seedInvoice(o.rid, { docType, vendorName: "Molinos Ficticios", lineItems: [line], total: 10 });
  const body = { vendorName: "Molinos Ficticios", invoiceDate: today, docType, lineItems: [line] };
  return { flour, doc, body };
}

describe("PUT /invoices/:id/approve on an approved document", () => {
  it("401 without a token, 403 for a member who cannot edit triage", async () => {
    const o = await owner();
    const { doc, body } = await pendingPurchase(o);
    expect((await api(`/invoices/${doc.id}/approve`, { method: "PUT", body })).status).toBe(401);
    const uid = `viewer-${uniqueId()}`;
    await seedMember(o.rid, uid, { scan: false, triage: "read", menu: "none", pantry: "none", finance: "none", vendors: "none", integrations: "none" });
    const token = await makeUserToken({ uid, email: `${uid}@example.com` });
    expect((await put(`/invoices/${doc.id}/approve`, token, body, o.rid)).status).toBe(403);
  });

  it("is refused with 409 already_approved, and the stock moves once", async () => {
    const o = await owner();
    const { flour, doc, body } = await pendingPurchase(o);
    expect((await put(`/invoices/${doc.id}/approve`, o.token, body)).status).toBe(200);
    expect(await stockOf(o, flour.id)).toBe(15);
    const again = await put(`/invoices/${doc.id}/approve`, o.token, body);
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "already_approved" });
    expect(await stockOf(o, flour.id)).toBe(15);
  });

  it("two approvals racing: one wins, the other gets 409, the stock moves once", async () => {
    const o = await owner();
    const { flour, doc, body } = await pendingPurchase(o);
    const results = await Promise.all([put(`/invoices/${doc.id}/approve`, o.token, body), put(`/invoices/${doc.id}/approve`, o.token, body)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stockOf(o, flour.id)).toBe(15);
  });

  it("a credit memo takes its stock back out once", async () => {
    const o = await owner();
    const { flour, doc, body } = await pendingPurchase(o, "credit_memo");
    const results = await Promise.all([put(`/invoices/${doc.id}/approve`, o.token, body), put(`/invoices/${doc.id}/approve`, o.token, body)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stockOf(o, flour.id)).toBe(5);
    expect((await put(`/invoices/${doc.id}/approve`, o.token, body)).status).toBe(409);
    expect(await stockOf(o, flour.id)).toBe(5);
  });
});

describe("PUT /invoices/:id/expense on an approved document", () => {
  it("401 without a token, 403 for a member who cannot edit triage", async () => {
    const o = await owner();
    const doc = await seedInvoice(o.rid, { vendorName: "Nube Ficticia", total: 121 });
    expect((await api(`/invoices/${doc.id}/expense`, { method: "PUT", body: { tag: "Web" } })).status).toBe(401);
    const uid = `viewer-${uniqueId()}`;
    await seedMember(o.rid, uid, { scan: false, triage: "read", menu: "none", pantry: "none", finance: "none", vendors: "none", integrations: "none" });
    const token = await makeUserToken({ uid, email: `${uid}@example.com` });
    expect((await put(`/invoices/${doc.id}/expense`, token, { tag: "Web" }, o.rid)).status).toBe(403);
  });

  it("a bill: 409 the second time, one expense filed — also when two race", async () => {
    const o = await owner();
    const doc = await seedInvoice(o.rid, { vendorName: "Nube Ficticia", total: 121 });
    const results = await Promise.all([put(`/invoices/${doc.id}/expense`, o.token, { tag: "Web" }), put(`/invoices/${doc.id}/expense`, o.token, { tag: "Web" })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const again = await put(`/invoices/${doc.id}/expense`, o.token, { tag: "Web" });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "already_approved" });
    expect((await col(o.rid, "expenses").where("invoiceId", "==", doc.id).get()).size).toBe(1);
  });

  it("an invoice approved as a purchase cannot also be filed as an expense", async () => {
    const o = await owner();
    const { doc, body } = await pendingPurchase(o);
    expect((await put(`/invoices/${doc.id}/approve`, o.token, body)).status).toBe(200);
    expect((await put(`/invoices/${doc.id}/expense`, o.token, { tag: "Web" })).status).toBe(409);
    expect((await col(o.rid, "expenses").where("invoiceId", "==", doc.id).get()).size).toBe(0);
  });

  it("a payslip: its Staff expense is filed once", async () => {
    const o = await owner();
    const payslip = { period: "2026-10", employeeCount: 2, gross: 3000, netPaid: 2400, employerCost: 3900 };
    const doc = await seedInvoice(o.rid, { docType: "payslip", vendorName: null, payslip, total: 3900 });
    expect((await put(`/invoices/${doc.id}/expense`, o.token, { tag: "Personal", docType: "payslip", payslip })).status).toBe(200);
    const again = await put(`/invoices/${doc.id}/expense`, o.token, { tag: "Personal", docType: "payslip", payslip });
    expect(again.status).toBe(409);
    expect((await col(o.rid, "expenses").where("invoiceId", "==", doc.id).get()).size).toBe(1);
    // …and not through the purchase path either.
    expect((await put(`/invoices/${doc.id}/approve`, o.token, { vendorName: null, invoiceDate: today, lineItems: [{ name: "x", qty: 1, unit: "each", unitPrice: 1, total: 1 }] })).status).toBe(409);
  });
});

describe("POST /invoices/:id/reprocess on an approved document", () => {
  it("401 without a token, 403 for a member who cannot edit triage", async () => {
    const o = await owner();
    const doc = await seedInvoice(o.rid, { status: "approved", approvedAt: Date.now() });
    expect((await api(`/invoices/${doc.id}/reprocess`, { method: "POST" })).status).toBe(401);
    const uid = `viewer-${uniqueId()}`;
    await seedMember(o.rid, uid, { scan: false, triage: "read", menu: "none", pantry: "none", finance: "none", vendors: "none", integrations: "none" });
    const token = await makeUserToken({ uid, email: `${uid}@example.com` });
    expect((await api(`/invoices/${doc.id}/reprocess`, { token, rid: o.rid, method: "POST" })).status).toBe(403);
  });

  it("is refused with 409: the reviewed lines, the totals block and the money stay", async () => {
    const o = await owner();
    const lines = [{ name: "Aceite Ficticio", qty: 2, unit: "L" as const, unitPrice: 50, total: 100 }];
    const doc = await seedInvoice(o.rid, {
      status: "approved",
      approvedAt: Date.now(),
      lineItems: lines,
      total: 110,
      subtotal: 100,
      taxes: [vat(10, 100, 10)],
      currency: "USD",
      fx: { rate: 2, source: "manual", asOf: today, pickedBy: "x" },
      baseTotal: 220,
    });
    const res = await api(`/invoices/${doc.id}/reprocess`, { token: o.token, method: "POST" });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "already_approved" });
    const stored = await invoiceOf(o, doc.id);
    expect(stored).toMatchObject({ status: "approved", lineItems: lines, total: 110, subtotal: 100, taxes: [vat(10, 100, 10)], baseTotal: 220, fx: { rate: 2 } });
  });

  it("asInvoice on an approved document is refused the same way", async () => {
    const o = await owner();
    const doc = await seedInvoice(o.rid, { status: "approved", approvedAt: Date.now() });
    const res = await api(`/invoices/${doc.id}/reprocess`, { token: o.token, method: "POST", body: { asInvoice: true } });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "already_approved" });
  });
});
