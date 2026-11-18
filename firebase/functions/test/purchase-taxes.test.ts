import { beforeEach, describe, expect, it } from "vitest";
import type { ExpenseDoc, IngredientDoc, InvoiceDoc, TaxLine } from "../src/models";
import {
  api,
  clearFirestore,
  clearStorage,
  col,
  get,
  makeOwner,
  put,
  makeUserToken,
  seedIngredient,
  seedInvoice,
  seedMember,
  setPlan,
  uniqueId,
  uniqueJpeg,
  upload,
  waitForStatus,
} from "./helpers";
import { getFirestore } from "firebase-admin/firestore";

beforeEach(async () => {
  await clearFirestore();
  await clearStorage();
});

/**
 * Taxes on purchase documents through the real API
 * (docs/client-feedback-2026-11-plan.md #7): the offline mock reads a
 * totals block from the restaurant's pack, approval keeps the PRINTED
 * gross total and the block (a document without one is re-summed from
 * its lines, as before), a gross-printed ticket rolls its price net, a
 * foreign document gets base twins for every tax row, a bill approved as
 * an expense keeps its block, and a reprocess clears it. Fictional
 * suppliers only.
 */

type Wire = InvoiceDoc & {
  id: string;
  printed?: { total: number | null; subtotal?: number; taxes?: TaxLine[]; lineItems: { unitPrice: number; total: number }[] };
};

const owner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
const vat = (rate: number, base: number, amount: number): TaxLine => ({ rate, base, amount, kind: "vat" });
const setCountry = (rid: string, country: string, currency = "EUR") =>
  getFirestore().collection("restaurants").doc(rid).set({ country, currency }, { merge: true });

describe("the offline mock reads a totals block from the pack", () => {
  it("a Spanish restaurant's scan lands with subtotal, IVA rows, confirmed per-line rates and a gross total", async () => {
    const o = await owner();
    await setCountry(o.rid, "ES");
    const created = await upload<{ id: string }>("/invoices", o.token, uniqueJpeg());
    const inv = (await waitForStatus(o.token, created.body.id, "needs_review")) as Wire;
    expect(inv.subtotal).toBeGreaterThan(0);
    expect(inv.taxes?.length).toBeGreaterThan(0);
    const tax = (inv.taxes ?? []).reduce((s, t) => s + t.amount, 0);
    expect(inv.total).toBeCloseTo((inv.subtotal ?? 0) + tax, 2);
    expect(inv.taxAttribution).toBe("confirmed");
    expect(inv.lineItems.every((l) => typeof l.taxRate === "number")).toBe(true);
    expect(inv.warnings).not.toContain("tax_mismatch");
    // The card and the detail page read the same document: one total.
    const list = await get<Wire[]>("/invoices", o.token);
    expect(list.body.find((d) => d.id === inv.id)?.total).toBe(inv.total);
  });

  it("a restaurant whose pack has no purchase-tax rule reads no block (unchanged)", async () => {
    const o = await owner();
    const created = await upload<{ id: string }>("/invoices", o.token, uniqueJpeg());
    const inv = (await waitForStatus(o.token, created.body.id, "needs_review")) as Wire;
    expect(inv).not.toHaveProperty("taxes");
    expect(inv).not.toHaveProperty("subtotal");
  });
});

describe("approval keeps the printed totals block", () => {
  it("stores the printed gross total, the block and the line rates; drops the validation flags", async () => {
    const o = await owner();
    const doc = await seedInvoice(o.rid, {
      vendorName: "Pescados Ficticios",
      lineItems: [
        { name: "Merluza", qty: 4, unit: "kg", unitPrice: 30, total: 120, category: "seafood", taxRate: 10 },
        { name: "Rioja", qty: 3, unit: "each", unitPrice: 10, total: 30, category: "alcohol", taxRate: 21 },
      ],
      total: 168.3,
      subtotal: 150,
      taxes: [vat(10, 120, 12), vat(21, 30, 6.3)],
      taxAttribution: "unresolved",
      warnings: ["category_suspect"],
    });
    const { status, body } = await put<Wire>(`/invoices/${doc.id}/approve`, o.token, {
      vendorName: "Pescados Ficticios",
      invoiceDate: "2026-10-02",
      lineItems: [
        { name: "Merluza", qty: 4, unit: "kg", unitPrice: 30, total: 120, category: "seafood", taxRate: 10, categorySuspect: true },
        { name: "Rioja", qty: 3, unit: "each", unitPrice: 10, total: 30, category: "alcohol", taxRate: 21 },
      ],
    });
    expect(status).toBe(200);
    expect(body.total).toBe(168.3);
    expect(body.subtotal).toBe(150);
    expect(body.taxes).toEqual([vat(10, 120, 12), vat(21, 30, 6.3)]);
    expect(body.taxAttribution).toBe("unresolved");
    expect(body.lineItems[0].taxRate).toBe(10);
    expect(body.lineItems[0]).not.toHaveProperty("categorySuspect");
    expect(body.warnings).toEqual([]);
  });

  it("a removed line breaks the match: the lines are re-summed and the block dropped", async () => {
    const o = await owner();
    const lines = [
      { name: "Merluza", qty: 4, unit: "kg", unitPrice: 30, total: 120, category: "seafood" },
      { name: "Rioja", qty: 3, unit: "each", unitPrice: 10, total: 30, category: "alcohol" },
    ];
    const doc = await seedInvoice(o.rid, { lineItems: lines, total: 168.3, subtotal: 150, taxes: [vat(10, 120, 12), vat(21, 30, 6.3)], taxAttribution: "confirmed" });
    const { status, body } = await put<Wire>(`/invoices/${doc.id}/approve`, o.token, {
      vendorName: "Pescados Ficticios",
      invoiceDate: "2026-10-02",
      lineItems: [lines[0]],
    });
    expect(status).toBe(200);
    expect(body.total).toBe(120);
    for (const k of ["subtotal", "discount", "taxes", "taxAttribution", "linePricesIncludeTax", "baseSubtotal"]) expect(body).not.toHaveProperty(k);
  });

  it("the reviewer's corrected printed total is kept (a misread total OCR flagged)", async () => {
    const o = await owner();
    const lines = [{ name: "Merluza", qty: 5, unit: "kg", unitPrice: 30, total: 150, category: "seafood" }];
    const doc = await seedInvoice(o.rid, { lineItems: lines, total: 16.5, subtotal: 150, taxes: [vat(10, 150, 15)], warnings: ["tax_mismatch"] });
    const { status, body } = await put<Wire>(`/invoices/${doc.id}/approve`, o.token, {
      vendorName: "Pescados Ficticios",
      invoiceDate: "2026-10-02",
      lineItems: lines,
      total: 165,
    });
    expect(status).toBe(200);
    expect(body.total).toBe(165);
    expect(body.taxes).toEqual([vat(10, 150, 15)]);
  });

  it("a document without a block is still re-summed from its approved lines", async () => {
    const o = await owner();
    const doc = await seedInvoice(o.rid, { total: 999 });
    const { body } = await put<Wire>(`/invoices/${doc.id}/approve`, o.token, {
      vendorName: "Huerta Ficticia",
      invoiceDate: "2026-10-02",
      lineItems: [{ name: "Leeks", qty: 2, unit: "kg", unitPrice: 1.5, total: 3 }],
    });
    expect(body.total).toBe(3);
    expect(body).not.toHaveProperty("subtotal");
  });

  it("the tax the reviewer typed (the read found none) becomes the block: kept, counted in base", async () => {
    const o = await owner();
    const lines = [{ name: "Merluza", qty: 5, unit: "kg", unitPrice: 30, total: 150, category: "seafood" }];
    const doc = await seedInvoice(o.rid, { lineItems: lines, total: 165, warnings: ["total_mismatch"] });
    const { status, body } = await put<Wire>(`/invoices/${doc.id}/approve`, o.token, {
      vendorName: "Pescados Ficticios",
      invoiceDate: "2026-10-02",
      lineItems: lines,
      taxes: [{ rate: 10, amount: 15 }],
    });
    expect(status).toBe(200);
    expect(body.total).toBe(165);
    expect(body.subtotal).toBe(150);
    expect(body.taxes).toEqual([vat(10, 150, 15)]);
    expect(body.lineItems[0].taxRate).toBe(10);
    expect(body).not.toHaveProperty("linePricesIncludeTax");
  });

  it("a typed tax on a tax-inclusive ticket: the pantry price rolls net", async () => {
    const o = await owner();
    await setCountry(o.rid, "ES");
    const ing = await seedIngredient(o.rid, { name: "Jamón", unit: "kg", lastUnitPrice: 18, theoreticalQty: 0 });
    const line = { name: "Jamón", qty: 1, unit: "kg", unitPrice: 22, total: 22, category: "meat" };
    const doc = await seedInvoice(o.rid, { lineItems: [line], total: 22 });
    const { status, body } = await put<Wire>(`/invoices/${doc.id}/approve`, o.token, {
      vendorName: "Ultramarinos Ficticios",
      invoiceDate: "2026-10-02",
      lineItems: [line],
      taxes: [{ rate: 10, amount: 2 }],
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ total: 22, subtotal: 20, linePricesIncludeTax: true, taxAttribution: "confirmed" });
    const after = (await col(o.rid, "ingredients").doc(ing.id).get()).data() as IngredientDoc;
    expect(after.lastUnitPrice).toBe(20);
  });

  it("a typed tax the lines contradict is dropped; a bad row is a 400", async () => {
    const o = await owner();
    const lines = [{ name: "Merluza", qty: 5, unit: "kg", unitPrice: 30, total: 150, category: "seafood" }];
    const doc = await seedInvoice(o.rid, { lineItems: lines, total: 165 });
    const body = { vendorName: "Pescados Ficticios", invoiceDate: "2026-10-02", lineItems: lines };
    expect((await put(`/invoices/${doc.id}/approve`, o.token, { ...body, taxes: [{ rate: 120, amount: 15 }] })).status).toBe(400);
    const res = await put<Wire>(`/invoices/${doc.id}/approve`, o.token, { ...body, taxes: [{ rate: 10, amount: 5 }] });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(150);
    expect(res.body).not.toHaveProperty("taxes");
    // Dropped whole: no rate left on the line to roll a price net of.
    expect(res.body.lineItems[0]).not.toHaveProperty("taxRate");
  });

  it("a gross-printed ticket rolls the pantry price NET of its confirmed rate", async () => {
    const o = await owner();
    const ing = await seedIngredient(o.rid, { name: "Jamón", unit: "kg", lastUnitPrice: 18, theoreticalQty: 0 });
    const doc = await seedInvoice(o.rid, {
      lineItems: [{ name: "Jamón", qty: 1, unit: "kg", unitPrice: 22, total: 22, category: "meat", taxRate: 10 }],
      total: 22,
      subtotal: 20,
      taxes: [vat(10, 20, 2)],
      linePricesIncludeTax: true,
      taxAttribution: "confirmed",
    });
    const { status, body } = await put<Wire>(`/invoices/${doc.id}/approve`, o.token, {
      vendorName: "Ultramarinos Ficticios",
      invoiceDate: "2026-10-02",
      lineItems: [{ name: "Jamón", qty: 1, unit: "kg", unitPrice: 22, total: 22, category: "meat", taxRate: 10 }],
    });
    expect(status).toBe(200);
    expect(body.total).toBe(22);
    expect(body.linePricesIncludeTax).toBe(true);
    const after = (await col(o.rid, "ingredients").doc(ing.id).get()).data() as IngredientDoc;
    expect(after.lastUnitPrice).toBe(20);
  });

  it("a foreign document: base twins for the total, subtotal and every tax row; printed under `printed`", async () => {
    const o = await owner(); // base USD
    const doc = await seedInvoice(o.rid, {
      currency: "EUR",
      lineItems: [{ name: "Aceite", qty: 10, unit: "L", unitPrice: 10, total: 100, category: "dry" }],
      total: 110,
      subtotal: 100,
      taxes: [vat(10, 100, 10)],
    });
    const { status, body } = await put<Wire>(`/invoices/${doc.id}/approve`, o.token, {
      vendorName: "Oleum Ficticio",
      invoiceDate: "2026-10-02",
      lineItems: [{ name: "Aceite", qty: 10, unit: "L", unitPrice: 10, total: 100, category: "dry" }],
      currency: "EUR",
      fx: { rate: 0.5, source: "manual", asOf: "2026-10-02" },
    });
    expect(status).toBe(200);
    // Canonical = base.
    expect(body.total).toBe(220);
    expect(body.subtotal).toBe(200);
    expect(body.taxes).toEqual([vat(10, 200, 20)]);
    expect(body.printed?.total).toBe(110);
    expect(body.printed?.subtotal).toBe(100);
    expect(body.printed?.taxes).toEqual([vat(10, 100, 10)]);
    const stored = (await col(o.rid, "invoices").doc(doc.id).get()).data() as InvoiceDoc;
    expect(stored.baseTotal).toBe(220);
    expect(stored.baseSubtotal).toBe(200);
    expect(stored.taxes?.[0]).toMatchObject({ baseAmount: 20, baseBase: 200 });

    // A later rate correction restates the block's twins too.
    const re = await put<Wire>(`/invoices/${doc.id}/rate`, o.token, { rate: 1 });
    expect(re.status).toBe(200);
    expect(re.body.total).toBe(110);
    expect(re.body.taxes).toEqual([vat(10, 100, 10)]);
    expect(re.body.subtotal).toBe(100);
    const rerated = (await col(o.rid, "invoices").doc(doc.id).get()).data() as InvoiceDoc;
    expect(rerated).toMatchObject({ baseTotal: 110, baseSubtotal: 100 });
    expect(rerated.taxes?.[0]).toMatchObject({ baseAmount: 10, baseBase: 100 });
  });

  it("refuses another restaurant's document and an unauthenticated approve", async () => {
    const a = await owner();
    const b = await owner();
    const doc = await seedInvoice(a.rid, { total: 110, subtotal: 100, taxes: [vat(10, 100, 10)] });
    const body = { vendorName: "X", invoiceDate: "2026-10-02", lineItems: [{ name: "Y", qty: 1, unit: "kg", unitPrice: 100, total: 100 }] };
    expect((await put(`/invoices/${doc.id}/approve`, undefined, body)).status).toBe(401);
    const cross = await put(`/invoices/${doc.id}/approve`, b.token, body, a.rid);
    expect([403, 404]).toContain(cross.status);
    expect(((await col(a.rid, "invoices").doc(doc.id).get()).data() as InvoiceDoc).status).toBe("needs_review");
  });
});

describe("GET /taxes — the Pulse purchase-tax card", () => {
  const approved = (rid: string, over: Partial<InvoiceDoc>) =>
    seedInvoice(rid, { status: "approved", approvedAt: Date.now(), invoiceDate: "2026-10-05", lineItems: [{ name: "X", qty: 1, unit: "each", unitPrice: 100, total: 100 }], total: 110, subtotal: 100, taxes: [vat(10, 100, 10)], ...over });
  const today = new Date().toISOString().slice(0, 10);
  const q = (from: string, to: string) => `/taxes?from=${from}&to=${to}`;

  it("401 without a token, 403 for a member without finance, 400 on a bad range", async () => {
    const o = await owner();
    expect((await get(q("2026-10-01", "2026-12-31"))).status).toBe(401);
    const uid = `member-${uniqueId()}`;
    await seedMember(o.rid, uid, { scan: true, triage: "edit", menu: "none", pantry: "none", finance: "none", vendors: "none", integrations: "none" });
    const token = await makeUserToken({ uid, email: `${uid}@example.com` });
    expect((await get(q("2026-10-01", "2026-12-31"), token, o.rid)).status).toBe(403);
    expect((await get(q("2026-12-31", "2026-10-01"), o.token)).status).toBe(400);
    expect((await get("/taxes?from=yesterday&to=today", o.token)).status).toBe(400);
  });

  it("sums food and expense bills, minus credit memos, without delivery notes or pending scans, in base", async () => {
    const o = await owner();
    await setPlan(o.rid, "pro");
    const other = await owner();
    await approved(other.rid, {}); // another restaurant: never counted
    await approved(o.rid, { taxes: [vat(10, 120, 12), vat(21, 30, 6.3)] });
    await approved(o.rid, { expenseTag: "Web", taxes: [vat(21, 100, 21)] });
    await approved(o.rid, { docType: "credit_memo", taxes: [vat(10, 20, 2)] });
    await approved(o.rid, { docType: "delivery_note", taxes: [vat(10, 500, 50)] });
    await approved(o.rid, { status: "needs_review" });
    await approved(o.rid, { invoiceDate: "2026-09-30" });
    // A converted document counts its base twins.
    await approved(o.rid, { currency: "EUR", fx: { rate: 0.5, source: "manual", asOf: "2026-10-06", pickedBy: "x" }, taxes: [{ ...vat(10, 100, 10), baseAmount: 20, baseBase: 200 }] });
    const { status, body } = await get(q("2026-10-01", "2026-12-31"), o.token);
    expect(status).toBe(200);
    expect(body.cappedFrom).toBeNull();
    expect(body.amount).toBe(57.3); // 12 + 6.30 + 21 − 2 + 20
    expect(body.documents).toBe(4);
    expect(body.byRate).toEqual([
      { rate: 21, base: 130, amount: 27.3 },
      { rate: 10, base: 300, amount: 30 },
    ]);
    expect(body.missing).toEqual({ documents: 0, total: 0 });
  });

  /** An approved document with no totals block at all (read before it existed). */
  const bare = (rid: string, over: Partial<InvoiceDoc>) =>
    seedInvoice(rid, { status: "approved", approvedAt: Date.now(), invoiceDate: "2026-10-05", lineItems: [{ name: "X", qty: 1, unit: "each", unitPrice: 100, total: 100 }], total: 100, ...over });

  it("counts the approved documents with no breakdown apart (not in the sum), by the card's rules", async () => {
    const o = await owner();
    await setPlan(o.rid, "pro");
    await approved(o.rid, {}); // 10 of tax, counted
    await bare(o.rid, { total: 121 }); // read before the block existed
    await bare(o.rid, { expenseTag: "Luz", total: 60.5 }); // an expense bill
    await bare(o.rid, { docType: "credit_memo", total: 20 }); // subtracts
    await bare(o.rid, { docType: "delivery_note", total: 500 }); // out
    await bare(o.rid, { status: "needs_review", total: 70 }); // not approved
    await bare(o.rid, { invoiceDate: "2026-09-30", total: 90 }); // another quarter
    await approved(o.rid, { taxes: [], subtotal: 80, total: 80 }); // exempt: a breakdown with no tax
    // Foreign: the missing total is in base.
    await bare(o.rid, { total: 50, currency: "USD", fx: { rate: 2, source: "manual", asOf: "2026-10-05", pickedBy: "x" }, baseTotal: 100 });
    const { status, body } = await get(q("2026-10-01", "2026-12-31"), o.token);
    expect(status).toBe(200);
    expect(body).toMatchObject({ amount: 10, documents: 1 });
    expect(body.missing).toEqual({ documents: 4, total: 261.5 }); // 121 + 60.50 − 20 + 100
  });

  it("a dateless approved document counts on the day it was created, in the sum and in the missing count", async () => {
    const o = await owner();
    await setPlan(o.rid, "pro");
    const october = Date.UTC(2026, 9, 15, 12);
    await approved(o.rid, { invoiceDate: null, createdAt: october }); // 10 of tax
    await bare(o.rid, { invoiceDate: null, createdAt: october, total: 33 });
    await approved(o.rid, { invoiceDate: null, createdAt: Date.UTC(2026, 6, 15, 12), taxes: [vat(10, 500, 50)] }); // July: another quarter
    const q4 = await get(q("2026-10-01", "2026-12-31"), o.token);
    expect(q4.body).toMatchObject({ amount: 10, documents: 1, missing: { documents: 1, total: 33 } });
    const q3 = await get(q("2026-07-01", "2026-09-30"), o.token);
    expect(q3.body).toMatchObject({ amount: 50, documents: 1, missing: { documents: 0, total: 0 } });
  });

  it("caps the range by the plan's history window and says where", async () => {
    const o = await owner(); // Free: 90 days
    const { status, body } = await get(q("2000-01-01", today), o.token);
    expect(status).toBe(200);
    expect(body.cappedFrom).not.toBeNull();
    expect(body.cappedFrom > "2000-01-01").toBe(true);
  });
});

describe("a bill approved as an expense keeps its tax block", () => {
  it("the expense is the gross amount; the invoice keeps subtotal and taxes (with base twins when foreign)", async () => {
    const o = await owner();
    const doc = await seedInvoice(o.rid, { vendorName: "Nube Ficticia", total: 121, subtotal: 100, taxes: [vat(21, 100, 21)], currency: "EUR" });
    const { status, body } = await put<Wire>(`/invoices/${doc.id}/expense`, o.token, {
      tag: "Web",
      currency: "EUR",
      fx: { rate: 0.5, source: "manual", asOf: "2026-10-02" },
    });
    expect(status).toBe(200);
    expect(body.expenseTag).toBe("Web");
    expect(body.taxes).toEqual([vat(21, 200, 42)]);
    const expenses = await col(o.rid, "expenses").where("invoiceId", "==", doc.id).get();
    expect((expenses.docs[0].data() as ExpenseDoc).amount).toBe(242);
  });

  it("a bill whose tax the read missed keeps the reviewer's typed rows; the expense stays gross", async () => {
    const o = await owner();
    const doc = await seedInvoice(o.rid, { vendorName: "Nube Ficticia", total: 121 });
    const { status, body } = await put<Wire>(`/invoices/${doc.id}/expense`, o.token, { tag: "Web", taxes: [{ rate: 21, amount: 21 }] });
    expect(status).toBe(200);
    expect(body).toMatchObject({ total: 121, subtotal: 100, taxes: [vat(21, 100, 21)] });
    const expenses = await col(o.rid, "expenses").where("invoiceId", "==", doc.id).get();
    expect((expenses.docs[0].data() as ExpenseDoc).amount).toBe(121);
  });
});

describe("reprocess clears the block", () => {
  it("a fresh read brings its own (none, on the world pack)", async () => {
    const o = await owner();
    const created = await upload<{ id: string }>("/invoices", o.token, uniqueJpeg());
    await waitForStatus(o.token, created.body.id, "needs_review");
    await col(o.rid, "invoices").doc(created.body.id).update({ subtotal: 1, taxes: [vat(10, 1, 0.1)], taxAttribution: "confirmed", linePricesIncludeTax: true });
    const res = await api(`/invoices/${created.body.id}/reprocess`, { token: o.token, method: "POST" });
    expect(res.status).toBe(200);
    const inv = (await waitForStatus(o.token, created.body.id, "needs_review")) as Wire;
    expect(inv).not.toHaveProperty("taxes");
    expect(inv).not.toHaveProperty("subtotal");
    expect(inv).not.toHaveProperty("taxAttribution");
    expect(inv).not.toHaveProperty("linePricesIncludeTax");
  });
});
