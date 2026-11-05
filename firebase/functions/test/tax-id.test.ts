import { beforeEach, describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import type { InvoiceDoc, Perms } from "../src/models";
import { clearFirestore, col, get, makeOwner, makeUserToken, put, seedInvoice, seedMember, uniqueId } from "./helpers";

/**
 * Tax ids (docs/client-feedback-2026-11-plan.md #4 and #8): the
 * restaurant's own in Settings (owner-only), the vendor's on its contact,
 * and approval filing the seller's id OCR read — first wins, a different
 * one is a note. Billing is "not configured" here (TEREMU_TEST_MOCKS), so
 * the Stripe write-back is a no-op; its plan is unit-tested in
 * billing-units.test.ts and the webhook prefill in billing.test.ts.
 */
beforeEach(async () => {
  await clearFirestore();
});

const ALL: Perms = { scan: true, triage: "edit", menu: "edit", pantry: "edit", finance: "edit", vendors: "read", integrations: "edit" };
const newOwner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
async function newMember(rid: string, perms: Perms = ALL): Promise<string> {
  const uid = `member-${uniqueId()}`;
  await seedMember(rid, uid, perms);
  return makeUserToken({ uid, email: `${uid}@test.local` });
}
const restaurantDoc = (rid: string) => getFirestore().collection("restaurants").doc(rid).get();

describe("PUT /restaurants/:rid — taxId", () => {
  it("rejects an unauthenticated caller (401)", async () => {
    const owner = await newOwner();
    const res = await put(`/restaurants/${owner.rid}`, undefined, { taxId: "B12345674" });
    expect(res.status).toBe(401);
  });

  it("refuses a member, even one with every permission (403), and hides the id from them", async () => {
    const owner = await newOwner();
    await put(`/restaurants/${owner.rid}`, owner.token, { taxId: "B12345674" });
    const member = await newMember(owner.rid);
    const res = await put(`/restaurants/${owner.rid}`, member, { taxId: "A00000000" }, owner.rid);
    expect(res.status).toBe(403);
    expect((await restaurantDoc(owner.rid)).get("taxId")).toBe("B12345674");
    const me = await get<{ taxId: string | null }>("/me", member, owner.rid);
    expect(me.status).toBe(200);
    expect(me.body.taxId).toBeNull();
  });

  it("refuses another restaurant's owner (403)", async () => {
    const owner = await newOwner();
    const other = await newOwner();
    const res = await put(`/restaurants/${owner.rid}`, other.token, { taxId: "B12345674" });
    expect(res.status).toBe(403);
    expect((await restaurantDoc(owner.rid)).get("taxId")).toBeUndefined();
  });

  it("the owner sets it, reads it back on /me, and clears it with an empty string", async () => {
    const owner = await newOwner();
    const saved = await put(`/restaurants/${owner.rid}`, owner.token, { taxId: "  B-12345674 " });
    expect(saved.status).toBe(200);
    expect(saved.body.taxId).toBe("B-12345674");
    const me = await get<{ taxId: string | null; countryProfile: { taxIdLabel: string | null } }>("/me", owner.token);
    expect(me.body.taxId).toBe("B-12345674");
    expect(me.body.countryProfile).toHaveProperty("taxIdLabel");

    const cleared = await put(`/restaurants/${owner.rid}`, owner.token, { taxId: "" });
    expect(cleared.status).toBe(200);
    expect((await restaurantDoc(owner.rid)).get("taxId")).toBeNull();
  });

  it("rejects a value that cannot be a tax id (400)", async () => {
    const owner = await newOwner();
    const res = await put(`/restaurants/${owner.rid}`, owner.token, { taxId: "X".repeat(40) });
    expect(res.status).toBe(400);
  });
});

describe("PUT /vendor-contacts/:key — taxId", () => {
  it("stores it, keeps it through an edit that sends none, and an explicit value settles the conflict notes", async () => {
    const owner = await newOwner();
    const saved = await put("/vendor-contacts/frutas selectas", owner.token, { name: "Frutas Selectas", email: null, phone: null, taxId: "B87654321" });
    expect(saved.status).toBe(200);
    expect(saved.body.taxId).toBe("B87654321");

    await col(owner.rid, "vendorContacts").doc("frutas selectas").set({ taxIdConflicts: [{ taxId: "A11111111", invoiceId: "x" }] }, { merge: true });
    const edited = await put("/vendor-contacts/frutas selectas", owner.token, { name: "Frutas Selectas", email: "p@frutas.test", phone: null });
    expect(edited.body).toMatchObject({ taxId: "B87654321", email: "p@frutas.test", taxIdConflicts: [{ taxId: "A11111111", invoiceId: "x" }] });

    const fixed = await put("/vendor-contacts/frutas selectas", owner.token, { name: "Frutas Selectas", email: "p@frutas.test", phone: null, taxId: "A11111111" });
    expect(fixed.body.taxId).toBe("A11111111");
    expect(fixed.body.taxIdConflicts).toBeUndefined();
  });

  it("refuses a member without pantry edit (403)", async () => {
    const owner = await newOwner();
    const member = await newMember(owner.rid, { ...ALL, pantry: "read" });
    const res = await put("/vendor-contacts/frutas selectas", member, { name: "Frutas", email: null, phone: null, taxId: "B87654321" }, owner.rid);
    expect(res.status).toBe(403);
  });
});

describe("approval files the vendor's tax id", () => {
  const lines = [{ name: "Tomate", qty: 2, unit: "kg" as const, unitPrice: 1.5, total: 3 }];
  const approve = (token: string, id: string, vendorName = "Frutas Selectas S.L.") =>
    put<{ id: string } & InvoiceDoc>(`/invoices/${id}/approve`, token, { vendorName, invoiceDate: "2026-10-24", lineItems: lines });
  const contact = (rid: string) => col(rid, "vendorContacts").doc("frutas selectas").get();

  it("first wins; a different id later is a note, the same id changes nothing", async () => {
    const owner = await newOwner();
    const first = await seedInvoice(owner.rid, { vendorName: "Frutas Selectas S.L.", vendorTaxId: "B87654321", lineItems: lines, total: 3 });
    const approved = await approve(owner.token, first.id);
    expect(approved.status).toBe(200);
    expect(approved.body.vendorTaxId).toBe("B87654321");
    let c = await contact(owner.rid);
    expect(c.data()).toMatchObject({ name: "Frutas Selectas S.L.", email: null, phone: null, taxId: "B87654321" });

    const other = await seedInvoice(owner.rid, { vendorName: "Frutas Selectas S.L.", vendorTaxId: "A11111111", lineItems: lines, total: 3 });
    expect((await approve(owner.token, other.id)).status).toBe(200);
    c = await contact(owner.rid);
    expect(c.get("taxId")).toBe("B87654321");
    expect(c.get("taxIdConflicts")).toEqual([{ taxId: "A11111111", invoiceId: other.id }]);

    const same = await seedInvoice(owner.rid, { vendorName: "Frutas Selectas S.L.", vendorTaxId: "ES-B87654321", lineItems: lines, total: 3 });
    expect((await approve(owner.token, same.id)).status).toBe(200);
    c = await contact(owner.rid);
    expect(c.get("taxId")).toBe("B87654321");
    expect(c.get("taxIdConflicts")).toHaveLength(1);
  });

  it("keeps an existing contact's email and phone", async () => {
    const owner = await newOwner();
    await put("/vendor-contacts/frutas selectas", owner.token, { name: "Frutas Selectas", email: "p@frutas.test", phone: "+34 600 000 000" });
    const inv = await seedInvoice(owner.rid, { vendorName: "Frutas Selectas", vendorTaxId: "B87654321", lineItems: lines, total: 3 });
    expect((await approve(owner.token, inv.id, "Frutas Selectas")).status).toBe(200);
    expect((await contact(owner.rid)).data()).toMatchObject({ email: "p@frutas.test", phone: "+34 600 000 000", taxId: "B87654321" });
  });

  it("the restaurant's own id, an unsure vendor or a renamed vendor files nothing", async () => {
    const owner = await newOwner();
    await put(`/restaurants/${owner.rid}`, owner.token, { taxId: "B12345674" });
    const own = await seedInvoice(owner.rid, { vendorName: "Frutas Selectas", vendorTaxId: "ES-B12345674", lineItems: lines, total: 3 });
    expect((await approve(owner.token, own.id, "Frutas Selectas")).status).toBe(200);
    const unsure = await seedInvoice(owner.rid, { vendorName: null, vendorTaxId: "B87654321", warnings: ["vendor_unsure"], lineItems: lines, total: 3 });
    expect((await approve(owner.token, unsure.id, "Frutas Selectas")).status).toBe(200);
    const renamed = await seedInvoice(owner.rid, { vendorName: "Vius Al Ras", vendorTaxId: "B87654321", lineItems: lines, total: 3 });
    expect((await approve(owner.token, renamed.id, "Frutas Selectas")).status).toBe(200);
    expect((await contact(owner.rid)).exists).toBe(false);
  });

  it("an invoice without a tax id writes no contact", async () => {
    const owner = await newOwner();
    const inv = await seedInvoice(owner.rid, { vendorName: "Frutas Selectas", lineItems: lines, total: 3 });
    expect((await approve(owner.token, inv.id, "Frutas Selectas")).status).toBe(200);
    expect((await contact(owner.rid)).exists).toBe(false);
  });

  it("approving as an expense files it too", async () => {
    const owner = await newOwner();
    const inv = await seedInvoice(owner.rid, { vendorName: "Frutas Selectas", vendorTaxId: "B87654321", lineItems: lines, total: 3 });
    const res = await put(`/invoices/${inv.id}/expense`, owner.token, { tag: "Limpieza" });
    expect(res.status).toBe(200);
    expect((await contact(owner.rid)).get("taxId")).toBe("B87654321");
  });
});
