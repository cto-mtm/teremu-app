import { beforeEach, describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { vendorKey } from "@teremu/shared";
import type { InvoiceDoc, Perms } from "../src/models";
import { packFor } from "../src/countries/index";
import { MOCK_VENDORS, mockTaxId } from "../src/ocr";
import {
  clearFirestore,
  clearStorage,
  col,
  get,
  makeOwner,
  makeUserToken,
  put,
  seedInvoice,
  seedMember,
  uniqueId,
  uniqueJpeg,
  upload,
  waitForStatus,
} from "./helpers";

/**
 * Vendor tax ids (docs/client-feedback-2026-11-plan.md #8): the vendor's id
 * on its contact, approval filing the seller's id OCR read (first wins, a
 * different one is a note), and the pipeline naming a document after the
 * vendor whose id it prints. The restaurant's own tax id is nothing the
 * owner enters or sees: extraction learns it from the buyer block.
 */
beforeEach(async () => {
  await clearFirestore();
  await clearStorage();
});

const ALL: Perms = { scan: true, triage: "edit", menu: "edit", pantry: "edit", finance: "edit", vendors: "read", integrations: "edit" };
const newOwner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
async function newMember(rid: string, perms: Perms = ALL): Promise<string> {
  const uid = `member-${uniqueId()}`;
  await seedMember(rid, uid, perms);
  return makeUserToken({ uid, email: `${uid}@test.local` });
}

describe("the restaurant has no tax id setting", () => {
  it("PUT /restaurants/:rid ignores one and /me carries none", async () => {
    const owner = await newOwner();
    const res = await put(`/restaurants/${owner.rid}`, owner.token, { taxId: "B12345674" });
    expect(res.status).toBe(400);
    expect((await getFirestore().collection("restaurants").doc(owner.rid).get()).get("taxId")).toBeUndefined();
    const me = await get<Record<string, unknown>>("/me", owner.token);
    expect(me.body).not.toHaveProperty("taxId");
    expect(me.body.countryProfile).toHaveProperty("taxIdLabel");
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

describe("the owner's word on a vendor's id wins", () => {
  it("typing an id on a vendor contact stops it counting as the restaurant's own", async () => {
    const owner = await newOwner();
    const ref = getFirestore().collection("restaurants").doc(owner.rid);
    await ref.set({ buyerTaxIds: ["B12345674", "A11111111"], buyerTaxIdSeen: { B87654321: ["x"] } }, { merge: true });
    expect((await put("/vendor-contacts/frutas selectas", owner.token, { name: "Frutas Selectas", email: null, phone: null, taxId: "ES-B12345674" })).status).toBe(200);
    expect((await put("/vendor-contacts/vius al ras", owner.token, { name: "Vius Al Ras", email: null, phone: null, taxId: "B-87654321" })).status).toBe(200);
    const rest = await ref.get();
    expect(rest.get("buyerTaxIds")).toEqual(["A11111111"]);
    expect(rest.get("buyerTaxIdSeen")).toEqual({});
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

  it("an unsure vendor or a renamed vendor files nothing", async () => {
    const owner = await newOwner();
    const unsure = await seedInvoice(owner.rid, { vendorName: null, vendorTaxId: "B87654321", warnings: ["vendor_unsure"], lineItems: lines, total: 3 });
    expect((await approve(owner.token, unsure.id, "Frutas Selectas")).status).toBe(200);
    const renamed = await seedInvoice(owner.rid, { vendorName: "Vius Al Ras", vendorTaxId: "B87654321", lineItems: lines, total: 3 });
    expect((await approve(owner.token, renamed.id, "Frutas Selectas")).status).toBe(200);
    expect((await contact(owner.rid)).exists).toBe(false);
  });

  it("never files the restaurant's own id (learned from its documents' buyer block)", async () => {
    const owner = await newOwner();
    await getFirestore().collection("restaurants").doc(owner.rid).set({ buyerTaxIds: ["B12345674"] }, { merge: true });
    const inv = await seedInvoice(owner.rid, { vendorName: "Frutas Selectas", vendorTaxId: "ES-B12345674", lineItems: lines, total: 3 });
    expect((await approve(owner.token, inv.id, "Frutas Selectas")).status).toBe(200);
    const bill = await seedInvoice(owner.rid, { vendorName: "Frutas Selectas", vendorTaxId: "B-12345674", lineItems: lines, total: 3 });
    expect((await put(`/invoices/${bill.id}/expense`, owner.token, { tag: "Limpieza" })).status).toBe(200);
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

/**
 * The pipeline names a document after the vendor whose tax id it prints
 * (pipeline.ts vendorByTaxId), on the real scan path: upload → Storage
 * trigger → offline mock OCR. The mock picks one of MOCK_VENDORS at random
 * and prints vendor i's id as mockTaxId(the pack's example, i), so every
 * case seeds a contact per mock vendor and reads back whichever was picked.
 */
describe("matching a scan to its vendor by tax id", () => {
  const ES_EXAMPLE = packFor("ES").taxIdExample;
  const mockIds = MOCK_VENDORS.map((_, i) => mockTaxId(ES_EXAMPLE, i)!);

  async function spanishOwner() {
    const owner = await newOwner();
    // The ES pack is what gives the mock its vendor ids.
    await getFirestore().collection("restaurants").doc(owner.rid).set({ country: "ES" }, { merge: true });
    return owner;
  }
  async function scan(token: string) {
    const created = await upload<{ id: string } & InvoiceDoc>("/invoices", token, uniqueJpeg());
    expect(created.status).toBe(201);
    const settled = await waitForStatus(token, created.body.id, "needs_review");
    return settled as InvoiceDoc & { id: string; vendorNamePrinted?: string | null };
  }
  const contactDoc = (name: string, taxId: string | null) => ({ name, email: null, phone: null, taxId });

  it("files the scan under the contact holding the printed id, keeping the printed name", async () => {
    const owner = await spanishOwner();
    // "FRUTAS PACO S.L." on paper, "Proveedor i" in the restaurant's book —
    // the id printed with the formatting a factura uses (ES prefix, dashes).
    await Promise.all(
      mockIds.map((id, i) => col(owner.rid, "vendorContacts").doc(`proveedor ${i}`).set(contactDoc(`Proveedor ${i}`, `ES-${id}`))),
    );
    const inv = await scan(owner.token);
    const i = MOCK_VENDORS.indexOf(inv.vendorNamePrinted ?? "");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(inv.vendorName).toBe(`Proveedor ${i}`);
    expect(inv.vendorTaxId).toBe(mockIds[i]);
    expect(inv.warnings).not.toContain("vendor_unsure");
  });

  it("keeps the name OCR read when no contact holds the id", async () => {
    const owner = await spanishOwner();
    await col(owner.rid, "vendorContacts").doc("frutas paco").set(contactDoc("Frutas Paco", "B00000000"));
    const inv = await scan(owner.token);
    expect(MOCK_VENDORS).toContain(inv.vendorName);
    expect(inv.vendorNamePrinted ?? null).toBeNull();
  });

  it("keeps the name when its own contact has a different id, and approval notes the conflict", async () => {
    const owner = await spanishOwner();
    // Each mock vendor's own contact holds some OTHER id; a second contact
    // holds the printed one. The ids conflict: no silent move.
    await Promise.all(
      MOCK_VENDORS.flatMap((name, i) => [
        col(owner.rid, "vendorContacts").doc(vendorKey(name)).set(contactDoc(name, `A0000000${i}`)),
        col(owner.rid, "vendorContacts").doc(`otro ${i}`).set(contactDoc(`Otro ${i}`, mockIds[i])),
      ]),
    );
    const inv = await scan(owner.token);
    const i = MOCK_VENDORS.indexOf(inv.vendorName ?? "");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(inv.vendorNamePrinted ?? null).toBeNull();

    const approved = await put(`/invoices/${inv.id}/approve`, owner.token, {
      vendorName: inv.vendorName,
      invoiceDate: inv.invoiceDate,
      lineItems: inv.lineItems,
    });
    expect(approved.status).toBe(200);
    const own = await col(owner.rid, "vendorContacts").doc(vendorKey(MOCK_VENDORS[i])).get();
    expect(own.get("taxId")).toBe(`A0000000${i}`);
    expect(own.get("taxIdConflicts")).toEqual([{ taxId: mockIds[i], invoiceId: inv.id }]);
  });

  it("learns the restaurant's own id from the buyer block, and never keeps or matches it as a vendor's", async () => {
    const owner = await spanishOwner();
    // The mock prints the pack's example as the buyer's id.
    // One vendor's documents only make it pending…
    const first = await scan(owner.token);
    expect(MOCK_VENDORS).toContain(first.vendorName);
    const restaurant = () => getFirestore().collection("restaurants").doc(owner.rid).get();
    let rest = await restaurant();
    expect(rest.get("buyerTaxIds") ?? []).toEqual([]);
    expect(Object.values(rest.get("buyerTaxIdSeen") as Record<string, string[]>)).toEqual([[vendorKey(first.vendorName!)]]);
    // …a second vendor printing it on the buyer side teaches it.
    await getFirestore()
      .collection("restaurants")
      .doc(owner.rid)
      .update({ buyerTaxIdSeen: { [ES_EXAMPLE!]: ["otro proveedor"] } });
    await scan(owner.token);
    rest = await restaurant();
    expect(rest.get("buyerTaxIds")).toEqual([ES_EXAMPLE]);

    // Now every mock vendor id is (wrongly) known as the restaurant's, and
    // a contact holds each: the scan keeps the name read and drops the id.
    await getFirestore().collection("restaurants").doc(owner.rid).set({ buyerTaxIds: [ES_EXAMPLE, ...mockIds] }, { merge: true });
    await Promise.all(
      mockIds.map((id, i) => col(owner.rid, "vendorContacts").doc(`proveedor ${i}`).set(contactDoc(`Proveedor ${i}`, id))),
    );
    const inv = await scan(owner.token);
    expect(MOCK_VENDORS).toContain(inv.vendorName);
    expect(inv.vendorTaxId ?? null).toBeNull();
    expect(inv.vendorNamePrinted ?? null).toBeNull();
  });
});
