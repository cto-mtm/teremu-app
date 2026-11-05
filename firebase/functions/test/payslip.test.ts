import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { beforeEach, describe, expect, it } from "vitest";
import type { ExpenseDoc, InvoiceDoc } from "../src/models";
import {
  clearFirestore,
  clearStorage,
  col,
  makeOwner,
  makeUserToken,
  post,
  put,
  seedInvoice,
  seedMember,
  uniqueId,
  upload,
  waitForStatus,
} from "./helpers";

/**
 * Payroll as figures (docs/client-feedback-2026-11-plan.md #16, decision
 * 6). The offline OCR mock reads a page with the magenta tab
 * (docs/samples/dummy/payslip-*.jpg, ocr.ts hasPayslipMark) as a payslip
 * with the fixed MOCK_PAYSLIP figures, and a text whose heading is a
 * payroll one as the same.
 */
const SAMPLES = fileURLToPath(new URL("../../../docs/samples/dummy/", import.meta.url));
// Unique bytes per test (the API refuses bytes it already holds); the
// trailing junk after the JPEG's end marker does not change its pixels.
const sample = (file: string) => Buffer.concat([readFileSync(SAMPLES + file), Buffer.from(`teremu-${uniqueId()}`)]);

const FIGURES = { employeeCount: 4, gross: 9800, netPaid: 7889.6, employerCost: 13034 };

beforeEach(async () => {
  await clearFirestore();
  await clearStorage();
});

const newOwner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
const expensesOf = async (rid: string) => (await col(rid, "expenses").get()).docs.map((d) => d.data() as ExpenseDoc);

describe("payslip classification (offline mock)", () => {
  it("reads a payroll sheet as a payslip: figures only, no lines, no vendor", async () => {
    const owner = await newOwner();
    const created = await upload<{ id: string }>("/invoices", owner.token, sample("payslip-summary-a.jpg"));
    expect(created.status).toBe(201);
    const doc = await waitForStatus(owner.token, created.body.id, "needs_review");
    expect(doc.docType).toBe("payslip");
    expect(doc.lineItems).toEqual([]);
    expect(doc.vendorName).toBeNull();
    expect(doc.vendorTaxId ?? null).toBeNull();
    expect(doc.taxes ?? []).toEqual([]);
    expect(doc.payslip).toMatchObject(FIGURES);
    expect(doc.payslip?.period).toMatch(/^\d{4}-\d{2}$/);
    // The expense amount: the employer cost.
    expect(doc.total).toBe(13034);
    expect(doc.warnings).toEqual([]);
    // Dated within its period (the last day, mocked as last month).
    expect(doc.invoiceDate?.slice(0, 7)).toBe(doc.payslip?.period);
  });

  it("leaves an ordinary receipt an invoice", async () => {
    const owner = await newOwner();
    const created = await upload<{ id: string }>("/invoices", owner.token, sample("receipt-produce.jpg"));
    const doc = await waitForStatus(owner.token, created.body.id, "needs_review");
    expect(doc.docType).toBe("invoice");
    expect(doc.payslip).toBeUndefined();
    expect(doc.lineItems.length).toBeGreaterThan(0);
  });
});

describe("payslip duplicates", () => {
  it("flags the same period and employer cost scanned twice, both ways", async () => {
    const owner = await newOwner();
    const first = await upload<{ id: string }>("/invoices", owner.token, sample("payslip-summary-a.jpg"));
    const a = await waitForStatus(owner.token, first.body.id, "needs_review");
    expect(a.warnings).toEqual([]);
    const second = await upload<{ id: string }>("/invoices", owner.token, sample("payslip-summary-b.jpg"));
    const b = await waitForStatus(owner.token, second.body.id, "needs_review");
    expect(b.warnings).toContain("possible_duplicate");
    const again = (await col(owner.rid, "invoices").doc(first.body.id).get()).data() as InvoiceDoc;
    expect(again.warnings).toContain("possible_duplicate");
  });
});

describe("payslip approval → one Staff expense", () => {
  it("files the reviewed employer cost under the Staff tag and keeps the figures", async () => {
    const owner = await newOwner();
    const slip = await seedInvoice(owner.rid, {
      docType: "payslip",
      vendorName: null,
      invoiceDate: "2026-10-31",
      total: 13034,
      payslip: { period: "2026-10", ...FIGURES },
    });
    const reviewed = { period: "2026-10", employeeCount: 5, gross: 9800, netPaid: 7889.6, employerCost: 13100 };
    const { status, body } = await put<{ id: string } & InvoiceDoc>(`/invoices/${slip.id}/expense`, owner.token, {
      tag: "Personal",
      payslip: reviewed,
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      status: "approved",
      docType: "payslip",
      expenseTag: "Personal",
      total: 13100,
      lineItems: [],
      vendorName: null,
      invoiceDate: "2026-10-31",
    });
    expect(body.payslip).toEqual(reviewed);
    expect(body.warnings).toEqual([]);

    const expenses = await expensesOf(owner.rid);
    expect(expenses).toHaveLength(1);
    expect(expenses[0]).toMatchObject({
      amount: 13100,
      tag: "Personal",
      tagKey: "personal",
      date: "2026-10-31",
      vendorName: null,
      invoiceId: slip.id,
      period: "2026-10",
    });
  });

  it("dates the expense on the period's last day, whatever date was sent", async () => {
    const owner = await newOwner();
    const slip = await seedInvoice(owner.rid, {
      docType: "payslip",
      vendorName: null,
      invoiceDate: "2026-10-03",
      total: 13034,
      payslip: { period: "2026-09", ...FIGURES },
    });
    const { body } = await put<{ id: string } & InvoiceDoc>(`/invoices/${slip.id}/expense`, owner.token, {
      tag: "Staff",
      invoiceDate: "2026-10-03",
    });
    expect(body.invoiceDate).toBe("2026-09-30");
    const [expense] = await expensesOf(owner.rid);
    expect(expense.date).toBe("2026-09-30");
  });

  it("files the gross when no employer cost is printed, and says so", async () => {
    const owner = await newOwner();
    const slip = await seedInvoice(owner.rid, {
      docType: "payslip",
      vendorName: null,
      total: 9800,
      warnings: ["employer_cost_missing"],
      payslip: { period: "2026-10", employeeCount: null, gross: 9800, netPaid: 7889.6, employerCost: null },
    });
    const { status, body } = await put<{ id: string } & InvoiceDoc>(`/invoices/${slip.id}/expense`, owner.token, { tag: "Staff" });
    expect(status).toBe(200);
    expect(body.total).toBe(9800);
    expect(body.warnings).toEqual(["employer_cost_missing"]);
    const [expense] = await expensesOf(owner.rid);
    expect(expense).toMatchObject({ amount: 9800, tag: "Staff" });
  });

  it("refuses a payslip with no amount, a food approval, and any extra field", async () => {
    const owner = await newOwner();
    const slip = await seedInvoice(owner.rid, {
      docType: "payslip",
      vendorName: null,
      payslip: { period: "2026-10", employeeCount: 3, gross: null, netPaid: null, employerCost: null },
    });
    expect((await put(`/invoices/${slip.id}/expense`, owner.token, { tag: "Staff" })).body).toMatchObject({ error: "payslip_amount_missing" });
    const food = await put(`/invoices/${slip.id}/approve`, owner.token, {
      vendorName: null,
      invoiceDate: "2026-10-31",
      lineItems: [{ name: "x", qty: 1, unit: "each", unitPrice: 1, total: 1 }],
    });
    expect(food.status).toBe(400);
    expect(food.body).toMatchObject({ error: "payslip_is_expense" });
    // The figures object is strict: no per-employee data rides along.
    const smuggled = await put(`/invoices/${slip.id}/expense`, owner.token, {
      tag: "Staff",
      payslip: { period: "2026-10", employeeCount: 1, gross: 1500, netPaid: 1200, employerCost: 1995, employee: "Jane Example" },
    });
    expect(smuggled.status).toBe(400);
    expect((await col(owner.rid, "expenses").get()).size).toBe(0);
  });

  it("is refused without a token (401), without triage edit (403), and to another restaurant's owner (404)", async () => {
    const owner = await newOwner();
    const slip = await seedInvoice(owner.rid, {
      docType: "payslip",
      vendorName: null,
      total: 13034,
      payslip: { period: "2026-10", ...FIGURES },
    });
    const path = `/invoices/${slip.id}/expense`;
    expect((await put(path, undefined, { tag: "Staff" }, owner.rid)).status).toBe(401);
    const uid = `reader-${uniqueId()}`;
    const reader = await makeUserToken({ uid, email: `${uid}@example.com` });
    await seedMember(owner.rid, uid, {
      triage: "read",
      menu: "none",
      pantry: "none",
      finance: "edit",
      vendors: "none",
      integrations: "none",
      scan: true,
    });
    expect((await put(path, reader, { tag: "Staff" }, owner.rid)).status).toBe(403);
    // Another restaurant's owner: tenancy answers as if the location did
    // not exist (404 — no existence leak), and nothing is filed.
    const other = await newOwner();
    expect((await put(path, other.token, { tag: "Staff" }, owner.rid)).status).toBe(404);
    expect((await put(path, other.token, { tag: "Staff" })).status).toBe(404);
    expect((await col(owner.rid, "expenses").get()).size).toBe(0);
    expect(((await col(owner.rid, "invoices").doc(slip.id).get()).data() as InvoiceDoc).status).toBe("needs_review");
  });

  it("files a document the reviewer re-typed as a payslip", async () => {
    const owner = await newOwner();
    const inv = await seedInvoice(owner.rid, { vendorName: "Gestoría Ejemplo", total: 500 });
    const { status, body } = await put<{ id: string } & InvoiceDoc>(`/invoices/${inv.id}/expense`, owner.token, {
      tag: "Staff",
      docType: "payslip",
      payslip: { period: "2026-09", employeeCount: 2, gross: 4000, netPaid: 3300, employerCost: 5320 },
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ docType: "payslip", total: 5320, vendorName: null, invoiceDate: "2026-09-30" });
  });

  it("files a payslip the reviewer re-typed as a bill as that bill, figures dropped", async () => {
    const owner = await newOwner();
    const slip = await seedInvoice(owner.rid, {
      docType: "payslip",
      vendorName: null,
      total: 250,
      payslip: { period: "2026-10", ...FIGURES },
    });
    const { status, body } = await put<{ id: string } & InvoiceDoc>(`/invoices/${slip.id}/expense`, owner.token, {
      tag: "Gestoría",
      docType: "invoice",
      vendorName: "Gestoría Ejemplo",
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ docType: "invoice", vendorName: "Gestoría Ejemplo", total: 250, expenseTag: "Gestoría" });
    expect(body.payslip).toBeUndefined();
    const [expense] = await expensesOf(owner.rid);
    expect(expense).toMatchObject({ amount: 250, tag: "Gestoría" });
    expect(expense.period).toBeUndefined();
  });

  it("drops leftover figures when a payslip is approved as a purchase", async () => {
    const owner = await newOwner();
    const slip = await seedInvoice(owner.rid, { docType: "payslip", payslip: { period: "2026-10", ...FIGURES } });
    const { status, body } = await put<{ id: string } & InvoiceDoc>(`/invoices/${slip.id}/approve`, owner.token, {
      vendorName: "Frutas Ejemplo",
      invoiceDate: "2026-10-31",
      docType: "invoice",
      lineItems: [{ name: "Tomate", qty: 2, unit: "kg", unitPrice: 2, total: 4 }],
    });
    expect(status).toBe(200);
    expect(body.docType).toBe("invoice");
    expect(body.payslip).toBeUndefined();
  });
});

/** An emailed document carrying everything that could name a person:
 * stored text, subject, file name, and the message's ingest record. */
async function seedEmailed(rid: string, over: Partial<InvoiceDoc> = {}) {
  const ref = col(rid, "invoices").doc();
  const textPath = `receipts/${rid}/${ref.id}/text.txt`;
  // Fictional people — the point is that none of it survives.
  await getStorage()
    .bucket()
    .file(textPath)
    .save(
      "RESUMEN DE NÓMINAS — Octubre 2026\nJane Example  NIF 00000000T  IBAN ES00 0000 0000 0000 0000 0000\nTotal devengado 9.800,00\nTOTAL COSTE EMPRESA 13.034,00",
      { contentType: "text/plain; charset=utf-8" },
    );
  const messageId = `m-${uniqueId()}`;
  const ingest = getFirestore().doc(`restaurants/${rid}/emailIngests/c1_${messageId}`);
  await ingest.set({
    connectionId: "c1",
    messageId,
    internalDate: Date.now(),
    verdict: "ingested",
    kind: "attachment",
    from: "gestoria@example.com",
    subject: "Nómina Jane Example octubre",
    snippet: "Adjunto la nómina de Jane Example",
    vendorHint: "Jane Example",
    amountHint: { value: 1500, currency: "EUR" },
    attachments: [{ attachmentId: "a1", filename: "nomina_jane_example.pdf", mimeType: "application/pdf", sizeBytes: 1000 }],
  });
  const doc: InvoiceDoc = {
    status: "failed",
    error: "processing",
    docType: "invoice",
    vendorName: null,
    invoiceDate: null,
    imagePath: "",
    imagePaths: [],
    lineItems: [],
    total: null,
    warnings: [],
    expenseTag: null,
    createdAt: Date.now(),
    approvedAt: null,
    source: "email",
    extraction: "body",
    fileName: "nomina_jane_example.pdf",
    email: {
      messageId,
      rfc822MessageId: null,
      from: "gestoria@example.com",
      subject: "Nómina Jane Example octubre",
      receivedAt: Date.now(),
      connectionId: "c1",
      textPath,
    },
    ...over,
  };
  await ref.set(doc);
  return { ref, textPath, ingest };
}

/** Everything seedEmailed planted is gone. */
async function expectScrubbed(seeded: Awaited<ReturnType<typeof seedEmailed>>) {
  const stored = (await seeded.ref.get()).data() as InvoiceDoc;
  expect(stored.email?.textPath).toBeUndefined();
  expect(stored.email?.subject).toBe("");
  expect(stored.fileName).toBeUndefined();
  expect(JSON.stringify(stored)).not.toMatch(/Jane|Example|00000000T|IBAN/);
  const [exists] = await getStorage().bucket().file(seeded.textPath).exists();
  expect(exists).toBe(false);
  const ingest = (await seeded.ingest.get()).data()!;
  expect(ingest.subject).toBe("");
  expect(ingest.snippet).toBeUndefined();
  expect(ingest.vendorHint).toBeUndefined();
  expect(ingest.amountHint).toBeUndefined();
  expect(ingest.attachments).toEqual([{ attachmentId: "a1", filename: "", mimeType: "application/pdf", sizeBytes: 1000 }]);
  expect(JSON.stringify(ingest)).not.toMatch(/Jane/);
}

describe("no personal data persisted", () => {
  it("drops the stored text, the email's traces and the file name once a text reads as a payslip", async () => {
    const owner = await newOwner();
    await seedInvoice(owner.rid, {}); // an unrelated document stays as it is
    const seeded = await seedEmailed(owner.rid);
    const res = await post(`/invoices/${seeded.ref.id}/reprocess`, owner.token);
    expect(res.status).toBe(200);
    const doc = await waitForStatus(owner.token, seeded.ref.id, "needs_review");
    expect(doc.docType).toBe("payslip");
    expect(doc.payslip).toMatchObject(FIGURES);
    await expectScrubbed(seeded);
  });

  it("scrubs the same when the reviewer re-types a document as a payslip at approval", async () => {
    const owner = await newOwner();
    const seeded = await seedEmailed(owner.rid, { status: "needs_review", error: null, vendorName: "Gestoría Ejemplo", total: 13034 });
    const { status } = await put(`/invoices/${seeded.ref.id}/expense`, owner.token, {
      tag: "Personal",
      docType: "payslip",
      payslip: { period: "2026-10", ...FIGURES },
    });
    expect(status).toBe(200);
    await expectScrubbed(seeded);
  });
});
