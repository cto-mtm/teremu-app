import { beforeEach, describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import type { InvoiceDoc } from "../src/models";
import { planRereads, rereadOne, runRereads } from "../src/reread";
import { clearFirestore, clearStorage, col, makeOwner, seedInvoice, uniqueId, uniqueJpeg, type Owner } from "./helpers";

beforeEach(async () => {
  await clearFirestore();
  await clearStorage();
});

/**
 * The post-deploy re-read of pending documents read before the purchase-tax
 * pipeline (src/reread.ts, scripts/reread-pending.ts): the old-shape
 * pending drafts get the totals block, tax rates and the vendor tax id
 * field; everything a person approved, edited or routed is left alone; a
 * read that is not reviewable keeps the old draft; no scan is charged; a
 * second run finds nothing. Driven in-process against the emulators with
 * the offline OCR mock (a Spanish restaurant's mock reads an IVA block).
 */

const owner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
const invoiceOf = async (o: Owner, id: string) => (await col(o.rid, "invoices").doc(id).get()).data() as InvoiceDoc;
const restaurantOf = async (o: Owner) => (await getFirestore().collection("restaurants").doc(o.rid).get()).data() ?? {};

/** A pending draft as the previous pipeline left it: lines and a total, no totals block, no vendorTaxId field. */
async function oldDraft(o: Owner, over: Partial<InvoiceDoc> = {}, page: Buffer = uniqueJpeg()) {
  // One level deeper than a scan's page 1: the Storage trigger
  // (onReceiptUploaded) must not read it on its own.
  const imagePath = `receipts/${o.rid}/${uniqueId()}/p1.jpg`;
  await getStorage().bucket().file(imagePath).save(page, { contentType: "image/jpeg" });
  return seedInvoice(o.rid, {
    vendorName: "Proveedor Antiguo",
    imagePath,
    thumbReady: true,
    lineItems: [{ name: "Tomate Ficticio", qty: 2, unit: "kg", unitPrice: 3, total: 6 }],
    total: 6,
    createdAt: Date.now() - 86_400_000,
    ...over,
  });
}

/** A page the offline classifier reads as a bank statement (ocr.ts pageMark: a cyan corner tab). */
async function statementPage(): Promise<Buffer> {
  const { createCanvas } = await import("@napi-rs/canvas");
  const canvas = createCanvas(600, 800);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 600, 800);
  ctx.fillStyle = "#00ffff";
  ctx.fillRect(0, 0, 60, 60);
  return canvas.encode("jpeg", 90);
}

describe("re-reading pending documents after the purchase-tax deploy", () => {
  it("re-reads only old-shape pending drafts, leaves the rest alone, charges no scan, and is idempotent", async () => {
    const o = await owner();
    await getFirestore().collection("restaurants").doc(o.rid).set({ country: "ES", currency: "EUR" }, { merge: true });
    const before = await restaurantOf(o);

    const target = await oldDraft(o);
    const approved = await oldDraft(o, { status: "approved", approvedAt: Date.now() });
    const handled = await oldDraft(o, { docType: "delivery_note", reconHandled: true });
    const paid = await oldDraft(o, { payment: { method: "cash", at: Date.now(), by: "someone" } });
    const routed = await oldDraft(o, { status: "failed", error: "bank_statement" });
    const deferred = await oldDraft(o, { status: "deferred" });
    const discarded = await oldDraft(o, { status: "discarded" });
    const current = await oldDraft(o, { vendorTaxId: null });
    const blocked = await oldDraft(o, { subtotal: 5, taxes: [{ rate: 21, base: 5, amount: 1.05, kind: "vat" }], total: 6.05 });
    const other = await owner(); // another restaurant, filtered out by --restaurant
    await oldDraft(other);

    // The dry run: what would be read, and why the other pending ones are not.
    const plan = await planRereads({ restaurant: o.rid });
    expect(plan.restaurants).toHaveLength(1);
    expect(plan.restaurants[0]!.candidates.map((c) => c.id)).toEqual([target.id]);
    expect(plan.restaurants[0]!.candidates[0]).toMatchObject({ rid: o.rid, pages: 1 });
    // Only needs_review documents are looked at; the others never reach the plan.
    expect(plan.skipped).toEqual({ edited: 2, current_pipeline: 1, has_totals_block: 1 });
    // Across restaurants (no --restaurant), the other one shows up too; --limit caps the total.
    expect((await planRereads({})).restaurants.flatMap((r) => r.candidates)).toHaveLength(2);
    expect((await planRereads({ limit: 1 })).restaurants.flatMap((r) => r.candidates)).toHaveLength(1);

    const untouched = await Promise.all([approved, handled, paid, routed, deferred, discarded, current, blocked].map((d) => invoiceOf(o, d.id)));

    const counts = await runRereads(plan.restaurants[0]!.candidates, { concurrency: 2, delayMs: 0 });
    expect([...counts]).toEqual([["read", 1]]);

    const reread = await invoiceOf(o, target.id);
    expect(reread.status).toBe("needs_review");
    expect(reread.subtotal).toBeGreaterThan(0);
    expect(reread.taxes?.length).toBeGreaterThan(0);
    expect(reread.lineItems.every((l) => typeof l.taxRate === "number")).toBe(true);
    expect(reread).toHaveProperty("vendorTaxId");
    expect(reread.error).toBeNull();

    // Nobody else moved, and no scan was charged or refunded.
    expect(await Promise.all([approved, handled, paid, routed, deferred, discarded, current, blocked].map((d) => invoiceOf(o, d.id)))).toEqual(untouched);
    const after = await restaurantOf(o);
    expect(after.scanCount).toEqual(before.scanCount);
    expect(after.scanPeriod).toEqual(before.scanPeriod);

    // A second run finds nothing: the re-read document now carries the current pipeline's fields.
    const again = await planRereads({ restaurant: o.rid });
    expect(again.restaurants).toEqual([]);
    expect(again.skipped.has_totals_block ?? 0).toBeGreaterThanOrEqual(2);
    expect(await rereadOne(o.rid, target.id)).toMatch(/^skipped:/);
  });

  it("a re-read that sees a bank statement keeps the old draft: never routed, never failed, no refund", async () => {
    const o = await owner();
    const doc = await oldDraft(o, {}, await statementPage());
    const before = await invoiceOf(o, doc.id);
    expect(await rereadOne(o.rid, doc.id)).toBe("statement");
    expect(await invoiceOf(o, doc.id)).toEqual(before);
    expect((await getFirestore().collection(`restaurants/${o.rid}/bankStatements`).get()).size).toBe(0);
  });

  it("a page that cannot be read (storage error) keeps the old draft", async () => {
    const o = await owner();
    const doc = await seedInvoice(o.rid, { imagePath: `receipts/${o.rid}/missing.jpg`, thumbReady: true, total: 6 });
    const before = await invoiceOf(o, doc.id);
    expect(await rereadOne(o.rid, doc.id)).toBe("error");
    expect(await invoiceOf(o, doc.id)).toEqual(before);
  });

  it("a document approved before its turn is skipped", async () => {
    const o = await owner();
    const doc = await oldDraft(o);
    await col(o.rid, "invoices").doc(doc.id).update({ status: "approved", approvedAt: Date.now() });
    expect(await rereadOne(o.rid, doc.id)).toBe("skipped:status");
    expect((await invoiceOf(o, doc.id)).status).toBe("approved");
  });
});
