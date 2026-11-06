import { beforeEach, describe, expect, it } from "vitest";
import { FieldValue } from "firebase-admin/firestore";
import { nextDailySalesSyncAt } from "@teremu/shared";
import { MOCK_CATALOG } from "../src/pos/providers/mock";
import type { PosCatalogItem, PosOrder } from "../src/pos/types";
import { api, clearFirestore, get, makeOwner, makeUserToken, post, put, seedMember, seedMenuItem, uniqueId, type Owner } from "./helpers";
import { connect, db, integration, NO_PERMS, proOwner, selectLocation } from "./pos-helpers";

// The POS menu page's server side (docs/pos.md §Till keys, §The AI
// analysis, §Section pairing, §Plan gating) on the mock POS: till keys
// filtered out of everything, the AI's confidence deciding what is applied
// and what is asked, section pairing and its confirmation, a catalog with
// no categories, Free's AI setup exactly once per connection — and an
// existing restaurant's link table (made before the import) converging.

type Link = {
  id: string;
  externalId: string;
  groupExternalId: string;
  name: string;
  price: number | null;
  categoryId: string | null;
  status: string;
  menuItemId: string | null;
  matchedBy: string | null;
  candidates: { menuItemId: string; by: string; score: number }[];
  ignoredReason: string | null;
  confidence: number | null;
  source: string | null;
};
type Category = {
  id: string;
  name: string;
  beverage: boolean;
  beverageBy: string;
  section: string | null;
  sectionBy: string | null;
  confirmed: boolean;
  confidence: number | null;
  source: string | null;
  synthetic: boolean;
};

const centro = MOCK_CATALOG["mock-loc-centro"];
const setCatalog = (items: PosCatalogItem[], merchant = "mock-merchant") => db().doc(`posMockCatalog/${merchant}`).set({ items });
const sync = (o: Owner) => post("/integrations/square/catalog/sync", o.token);
const linkPath = (l: Link) => `/integrations/square/links/${encodeURIComponent(l.id)}`;
const imported = (externalId: string) => `pos-square_${externalId}`;
const item = (externalId: string, name: string, priceMinor: number | null, category: PosCatalogItem["category"] = null): PosCatalogItem => ({
  externalId,
  groupExternalId: `${externalId}-item`,
  name,
  priceMinor,
  currency: "EUR",
  category,
});

const listing = async (owner: Owner) => {
  const { status, body } = await get<{ links: Link[]; categories: Category[]; sections: string[] }>("/integrations/square/links", owner.token);
  expect(status).toBe(200);
  return {
    links: new Map(body.links.map((l) => [l.externalId, l])),
    categories: new Map(body.categories.map((c) => [c.name, c])),
    sections: body.sections,
  };
};
const dish = async (rid: string, id: string) => (await db().doc(`restaurants/${rid}/menuItems/${id}`).get()).data();
const linkDoc = async (rid: string, externalId: string) => (await db().doc(`restaurants/${rid}/posLinks/square_${externalId}`).get()).data()!;
const square = async (owner: Owner) =>
  (await get<{ provider: string; aiCatalog: string; salesSync: string }[]>("/integrations", owner.token)).body.find((v) => v.provider === "square")!;

async function bind(owner: Owner): Promise<void> {
  expect(await connect(owner)).toBe("connected");
  expect((await selectLocation(owner, "mock-loc-centro")).status).toBe(200);
}

async function member(owner: Owner, perms: Partial<typeof NO_PERMS>) {
  const uid = `m-${uniqueId()}`;
  const email = `${uid}@test.local`;
  await seedMember(owner.rid, uid, { ...NO_PERMS, ...perms }, "member", email);
  return makeUserToken({ uid, email });
}

/** A Free owner with one dish (something the AI could match against). */
async function freeOwner(): Promise<Owner> {
  const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
  await seedMenuItem(owner.rid, { name: "Pan con tomate", price: 3 });
  return owner;
}

/** One completed sale at the mock's Centro location, two days ago (changed
 * just now, so the next poll reads it). */
const sale = (id: string, lines: { catalogExternalId: string | null; name: string; grossMinor: number }[]): PosOrder => {
  const closedAt = Date.now() - 2 * 86_400_000;
  return {
    externalId: id,
    locationExternalId: "mock-loc-centro",
    state: "completed",
    closedAt,
    updatedAt: Date.now(),
    revision: 1,
    currency: "EUR",
    returns: [],
    refundedMinor: 0,
    lines: lines.map((l, i) => ({
      externalLineId: String(i + 1),
      catalogExternalId: l.catalogExternalId,
      name: l.name,
      qty: 1,
      grossMinor: l.grossMinor,
      discountMinor: 0,
      taxMinor: Math.round((l.grossMinor * 10) / 110),
      netMinor: l.grossMinor - Math.round((l.grossMinor * 10) / 110),
      modifiers: [],
    })),
  } as PosOrder;
};

beforeEach(async () => {
  await clearFirestore();
});

describe("till keys", () => {
  it("names without letters and open prices that never sold are filtered out — no dish, no question, never sent to the AI", async () => {
    const owner = await freeOwner();
    // An open price that never sold, named so the offline AI fails if it ever sees it.
    await setCatalog([...centro, item("mock-var-varios", "Varios #ai-fail", null)]);
    await bind(owner);
    const { links } = await listing(owner);
    for (const id of ["mock-var-17", "mock-var-34", "mock-var-libre", "mock-var-varios"]) {
      expect(links.get(id), id).toMatchObject({ status: "ignored", ignoredReason: "till_key", menuItemId: null, candidates: [] });
      expect((await linkDoc(owner.rid, id)).aiAskedAt, id).toBeUndefined();
      expect(await dish(owner.rid, imported(id)), id).toBeUndefined();
    }
    // The AI call never met "#ai-fail": Free's setup happened.
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 1 });
  });

  it("an open price comes back once it sells; a key renamed with letters comes back — never one the owner ignored", async () => {
    const owner = await proOwner();
    await db().doc("posMockOrders/mock-merchant").set({
      orders: [sale("o-1", [{ catalogExternalId: "mock-var-croquetas", name: "Croquetas de jamón", grossMinor: 850 }])],
    });
    await bind(owner);
    let { links } = await listing(owner);
    expect(links.get("mock-var-libre")!.ignoredReason).toBe("till_key");
    expect((await linkDoc(owner.rid, "mock-var-croquetas")).soldAt).toBeGreaterThan(0);
    await put(linkPath(links.get("mock-var-34")!), owner.token, { action: "ignore" });

    // "Importe libre" sells; "17" and "34" get names and prices in the POS.
    await db().doc("posMockOrders/mock-merchant").set({
      orders: [sale("o-2", [{ catalogExternalId: "mock-var-libre", name: "Importe libre", grossMinor: 500 }])],
    });
    expect((await post("/integrations/square/orders/sync", owner.token, {}, owner.rid)).status).toBe(200);
    expect((await linkDoc(owner.rid, "mock-var-libre")).soldAt).toBeGreaterThan(0);
    await setCatalog(
      centro.map((i) =>
        i.externalId === "mock-var-17" ? { ...i, name: "Chupito de hierbas", priceMinor: 200 } : i.externalId === "mock-var-34" ? { ...i, name: "Café solo", priceMinor: 150 } : i,
      ),
    );
    expect((await sync(owner)).status).toBe(200);
    ({ links } = await listing(owner));
    // A sold open price with no dish like it: "no son platos" (visible, restorable), not a till key.
    expect(links.get("mock-var-libre")).toMatchObject({ status: "ignored", ignoredReason: "auto_not_a_dish" });
    expect(links.get("mock-var-17")).toMatchObject({ status: "auto", matchedBy: "import" });
    expect(await dish(owner.rid, imported("mock-var-17"))).toMatchObject({ name: "Chupito de hierbas", price: 2 });
    expect(links.get("mock-var-34")).toMatchObject({ status: "ignored", ignoredReason: null }); // the owner's
  });

  it("'Sí es un plato' on a till key: the owner's word makes it a dish", async () => {
    const owner = await proOwner();
    await bind(owner);
    const key = (await listing(owner)).links.get("mock-var-17")!;
    const res = await put(linkPath(key), owner.token, { action: "restore" });
    expect(res.body).toMatchObject({ status: "confirmed", menuItemId: imported("mock-var-17") });
    expect(await dish(owner.rid, imported("mock-var-17"))).toMatchObject({ name: "17", price: 0 });
    expect((await dish(owner.rid, imported("mock-var-17")))!.priceSource).toBeUndefined(); // an open price: the owner prices it
    expect((await sync(owner)).status).toBe(200);
    expect((await listing(owner)).links.get("mock-var-17")!.status).toBe("confirmed");
  });
});

describe("the AI's confidence", () => {
  it("applies a confident match, asks below the threshold with the AI's proposal first, and keeps the owner's answers", async () => {
    const owner = await proOwner();
    const ron = await seedMenuItem(owner.rid, { name: "Ron Santa Teresa", price: 5 });
    await bind(owner);
    let { links } = await listing(owner);
    // "Copa" has the same long words as the dish: 0.95 ≥ 0.90, linked.
    expect(links.get("mock-var-ron-copa")).toMatchObject({ status: "auto", matchedBy: "llm", source: "ai", confidence: 0.95, menuItemId: ron.id });
    expect(await dish(owner.rid, ron.id)).toMatchObject({ price: 6.5, priceSource: "pos" });
    // "Chupito" is one more word: 0.6, asked.
    const chupito = links.get("mock-var-ron-chupito")!;
    expect(chupito).toMatchObject({ status: "unmapped", confidence: 0.6 });
    expect(chupito.candidates[0]).toMatchObject({ menuItemId: ron.id, by: "llm", score: 0.6 });

    // The POS claimed the owner's dish: their 5 € is kept to give back.
    expect(await dish(owner.rid, ron.id)).toMatchObject({ ownerPrice: 5 });

    // The owner: the chupito is a dish of its own; the copa is not "Ron Santa Teresa" either.
    await put(linkPath(chupito), owner.token, { action: "create" });
    await put(linkPath(links.get("mock-var-ron-copa")!), owner.token, { action: "unlink" });
    // The wrong link undone: the dish is the owner's again, at their own price.
    const released = (await dish(owner.rid, ron.id))!;
    expect(released.price).toBe(5);
    expect(released.priceSource).toBeUndefined();
    expect(released.ownerPrice).toBeUndefined();
    expect((await sync(owner)).status).toBe(200);
    ({ links } = await listing(owner));
    expect(links.get("mock-var-ron-chupito")).toMatchObject({ status: "confirmed", source: "owner", menuItemId: imported("mock-var-ron-chupito") });
    expect(links.get("mock-var-ron-copa")).toMatchObject({ status: "confirmed", source: "owner", menuItemId: imported("mock-var-ron-copa") });
    // Each product is asked once: nothing went back to the model.
    expect((await linkDoc(owner.rid, "mock-var-ron-copa")).aiAskedAt).toBe((await linkDoc(owner.rid, "mock-var-ron-chupito")).aiAskedAt);
  });

  it("sections: a confident pairing applies without asking, a doubtful one is asked", async () => {
    const owner = await proOwner();
    // The menu has sections of its own: "Tapas" pairs (0.95), the others are new names (0.6).
    await seedMenuItem(owner.rid, { name: "Flan casero", price: 4, section: "Postres" });
    await seedMenuItem(owner.rid, { name: "Patatas bravas", price: 6, section: "Tapas" });
    await bind(owner);
    const { categories } = await listing(owner);
    expect(categories.get("Tapas")).toMatchObject({ section: "Tapas", sectionBy: "ai", confirmed: true, confidence: 0.95, source: "ai" });
    expect(categories.get("Bebidas")).toMatchObject({ section: "Bebidas", sectionBy: "ai", confirmed: false, confidence: 0.6, source: null, beverage: true });
    // A dish made from a Tapas product lands in Tapas; one in an asked category gets the proposal for now.
    expect((await dish(owner.rid, imported("mock-var-tortilla")))!.section).toBe("Tapas");
    expect((await dish(owner.rid, imported("mock-var-agua")))!.section).toBe("Bebidas");

    // Confirming another name moves the dishes the import wrote it on.
    const res = await post("/integrations/square/categories/confirm", owner.token, {
      pairs: [{ categoryId: categories.get("Bebidas")!.id, section: "Barra" }],
    });
    expect(res.body).toMatchObject({ confirmed: 1 });
    expect((await dish(owner.rid, imported("mock-var-agua")))!.section).toBe("Barra");
    expect((await listing(owner)).categories.get("Bebidas")).toMatchObject({ confirmed: true, sectionBy: "owner", source: "owner" });
    // Settled: a later sync proposes nothing again.
    const before = (await db().collection(`restaurants/${owner.rid}/posCategories`).get()).docs.map((d) => d.get("updatedAt"));
    expect((await sync(owner)).status).toBe(200);
    const after = (await db().collection(`restaurants/${owner.rid}/posCategories`).get()).docs.map((d) => d.get("updatedAt"));
    expect(after).toEqual(before);
  });

  it("with no sections on the menu yet, the POS categories are its sections — nothing to ask", async () => {
    const owner = await proOwner();
    await bind(owner);
    const { categories } = await listing(owner);
    for (const c of categories.values()) expect(c, c.name).toMatchObject({ confirmed: true, section: c.name });
  });

  it("a product the AI's reply leaves out waits for the next sync instead of becoming a dish", async () => {
    const owner = await proOwner();
    await seedMenuItem(owner.rid, { name: "Especial de la casa", price: 12 });
    await setCatalog([...centro, item("mock-var-omit", "Croqueta #ai-omit", 300)]);
    await bind(owner);
    expect((await listing(owner)).links.get("mock-var-omit")).toMatchObject({ status: "unmapped" });
    expect(await linkDoc(owner.rid, "mock-var-omit")).toMatchObject({ aiFailures: 1 });
    expect((await linkDoc(owner.rid, "mock-var-omit")).aiAskedAt).toBeUndefined();
    expect(await dish(owner.rid, imported("mock-var-omit"))).toBeUndefined();
    expect((await listing(owner)).links.get("mock-var-agua")).toMatchObject({ status: "auto", matchedBy: "import" });
  });

  it("a batch that keeps failing blocks nothing behind it, and stops waiting after 3 tries", async () => {
    const owner = await proOwner();
    await seedMenuItem(owner.rid, { name: "Especial de la casa", price: 12 });
    const pad = (i: number) => String(i).padStart(3, "0");
    // "a-fail" sorts first: the first batch of 100 (it and p001–p099) always fails.
    await setCatalog([item("mock-var-a-fail", "Plato #ai-fail", 500), ...Array.from({ length: 150 }, (_, i) => item(`mock-var-p${pad(i + 1)}`, `Producto ${pad(i + 1)}`, 500))]);
    await bind(owner);
    expect((await linkDoc(owner.rid, "mock-var-p120")).menuItemId).toBe(imported("mock-var-p120")); // the next batch ran
    expect(await linkDoc(owner.rid, "mock-var-p010")).toMatchObject({ status: "unmapped", aiFailures: 1 });
    await sync(owner);
    await sync(owner);
    // Three failed tries: treated as asked, imported.
    expect(await linkDoc(owner.rid, "mock-var-p010")).toMatchObject({ status: "auto", matchedBy: "import", aiFailures: 3 });
    expect(await linkDoc(owner.rid, "mock-var-a-fail")).toMatchObject({ status: "auto", matchedBy: "import" });
  });

  it("products the old matcher's AI asked about get the new analysis once", async () => {
    const owner = await proOwner();
    await seedMenuItem(owner.rid, { name: "Burger", price: 12 });
    await bind(owner);
    // Rewind the burger sizes to the old matcher's shape: asked, no confidence, no suggestion.
    for (const id of ["mock-var-burger-n", "mock-var-burger-g"]) {
      await db().doc(`restaurants/${owner.rid}/posLinks/square_${id}`).update({ aiAskedAt: 1, confidence: FieldValue.delete(), candidates: [] });
    }
    await integration(owner.rid).update({ analysisEpoch: FieldValue.delete() });
    expect((await sync(owner)).status).toBe(200);
    expect((await listing(owner)).links.get("mock-var-burger-n")).toMatchObject({ status: "unmapped", confidence: 0.6 });
    expect((await integration(owner.rid).get()).get("analysisEpoch")).toBe(1);
  });

  it("asks in calls of 100: a 150-product catalog is asked whole in one sync", async () => {
    const owner = await proOwner();
    await seedMenuItem(owner.rid, { name: "Especial de la casa", price: 12 });
    await setCatalog(Array.from({ length: 150 }, (_, i) => item(`mock-var-p${i + 1}`, `Producto ${String(i + 1).padStart(3, "0")}`, 500)));
    await bind(owner);
    for (const id of ["mock-var-p1", "mock-var-p100", "mock-var-p101", "mock-var-p150"]) {
      expect((await linkDoc(owner.rid, id)).aiAskedAt, id).toBeGreaterThan(0);
      expect((await linkDoc(owner.rid, id)).menuItemId, id).toBe(imported(id));
    }
  });
});

describe("section pairing routes", () => {
  it("confirm writes the section on linked dishes — empty or import-written only, never the owner's", async () => {
    const owner = await proOwner();
    const croquetas = await seedMenuItem(owner.rid, { name: "Croquetas de jamón", price: 8.5 });
    const tortilla = await seedMenuItem(owner.rid, { name: "Tortilla española", price: 9, section: "Picoteo", origin: "pos" });
    const queso = await seedMenuItem(owner.rid, { name: "Extra de queso", price: 1.5, section: "Para compartir" });
    await bind(owner);
    const { categories } = await listing(owner);
    const tapas = categories.get("Tapas")!;
    expect(tapas.confirmed).toBe(false); // "Tapas" is new while the menu has sections: asked

    const res = await post("/integrations/square/categories/confirm", owner.token, {
      pairs: [
        { categoryId: tapas.id, section: "Picoteo" },
        { categoryId: categories.get("Extras")!.id, section: "Extras" },
      ],
    });
    expect(res).toMatchObject({ status: 200, body: { confirmed: 2, dishes: 1 } });
    expect((await dish(owner.rid, croquetas.id))!.section).toBe("Picoteo");
    expect((await dish(owner.rid, tortilla.id))!.section).toBe("Picoteo");
    expect((await dish(owner.rid, queso.id))!.section).toBe("Para compartir");
    expect((await listing(owner)).categories.get("Tapas")).toMatchObject({ section: "Picoteo", sectionBy: "owner", confirmed: true });
  });

  it("confirm: 404 for an unknown category, 400 for a malformed body, deny paths", async () => {
    const owner = await proOwner();
    await seedMenuItem(owner.rid, { name: "Flan casero", price: 4, section: "Postres" });
    await bind(owner);
    const tapas = (await listing(owner)).categories.get("Tapas")!;
    const path = "/integrations/square/categories/confirm";
    const body = { pairs: [{ categoryId: tapas.id, section: "Entrantes" }] };

    expect(await post(path, owner.token, { pairs: [{ categoryId: "square_nope", section: "X" }] })).toMatchObject({
      status: 404,
      body: { error: "category_not_found" },
    });
    expect((await post(path, owner.token, { pairs: [] })).status).toBe(400);
    expect((await post(path, owner.token, { pairs: [{ categoryId: tapas.id, section: "" }] })).status).toBe(400);

    expect((await api(path, { method: "POST", rid: owner.rid, body })).status).toBe(401);
    const stranger = await proOwner();
    expect((await api(path, { token: stranger.token, method: "POST", rid: owner.rid, body })).status).not.toBe(200);
    const reader = await member(owner, { integrations: "read", menu: "edit" });
    expect((await api(path, { token: reader, method: "POST", rid: owner.rid, body })).status).toBe(403);
    const integrationsOnly = await member(owner, { integrations: "edit" });
    expect((await api(path, { token: integrationsOnly, method: "POST", rid: owner.rid, body })).status).toBe(403);
    expect((await listing(owner)).categories.get("Tapas")!.confirmed).toBe(false);

    const both = await member(owner, { integrations: "edit", menu: "edit" });
    expect((await api(path, { token: both, method: "POST", rid: owner.rid, body })).status).toBe(200);
  });

  it("a catalog with no categories: the AI groups its products into sections, asked (0.7)", async () => {
    const owner = await proOwner();
    await setCatalog(centro.map((i) => ({ ...i, category: null })));
    await bind(owner);
    const { links, categories } = await listing(owner);
    expect([...categories.keys()].sort()).toEqual(["Bebidas", "Platos"]);
    expect(categories.get("Bebidas")).toMatchObject({ synthetic: true, beverage: true, section: "Bebidas", sectionBy: "ai", confirmed: false, confidence: 0.7 });
    expect(links.get("mock-var-cafe")!.categoryId).toBe(categories.get("Bebidas")!.id);
    expect(links.get("mock-var-croquetas")!.categoryId).toBe(categories.get("Platos")!.id);
    expect((await dish(owner.rid, imported("mock-var-croquetas")))!.section).toBe("Platos");
    // Till keys are nobody's section.
    expect(links.get("mock-var-17")!.categoryId).toBeNull();
    // Each product is grouped once.
    for (const d of (await db().collection(`restaurants/${owner.rid}/posLinks`).get()).docs) {
      if (d.get("status") !== "ignored") expect(d.get("aiGroupedAt"), d.id).toBeGreaterThan(0);
    }
    // "No son platos" on a whole group: its imported dishes go, and so do new products in it.
    const bebidas = categories.get("Bebidas")!;
    expect((await post(`/integrations/square/categories/${encodeURIComponent(bebidas.id)}/ignore`, owner.token)).body).toMatchObject({ ignored: 4 });
    expect(await dish(owner.rid, imported("mock-var-cafe"))).toMatchObject({ active: false });
    await setCatalog([...centro.map((i) => ({ ...i, category: null })), item("mock-var-zumo", "Zumo de piña", 300)]);
    expect((await sync(owner)).status).toBe(200);
    expect((await listing(owner)).links.get("mock-var-zumo")).toMatchObject({ categoryId: bebidas.id, status: "ignored" });
  });
});

describe("AI catalog setup by plan", () => {
  const withNewCategory = () => [...centro, item("mock-var-vermut", "Vermut de grifo", 300, { externalId: "mock-cat-vermut", name: "Vermut", parents: [] })];

  it("Free: the AI sets up the first import only — later categories are the POS's own, applied as is", async () => {
    const owner = await freeOwner();
    expect((await square(owner)).aiCatalog).toBe("first_import");
    await bind(owner);
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 1 });
    expect(await square(owner)).toMatchObject({ aiCatalog: "used", salesSync: "daily" });
    expect((await listing(owner)).categories.get("Tapas")!.sectionBy).toBe("ai");

    await setCatalog(withNewCategory());
    expect((await sync(owner)).status).toBe(200);
    expect((await listing(owner)).categories.get("Vermut")).toMatchObject({ section: "Vermut", sectionBy: "rule", confirmed: true, source: "exact", beverage: true });
    // Creating dishes is never an AI cost: the new product is on the menu.
    expect(await dish(owner.rid, imported("mock-var-vermut"))).toMatchObject({ name: "Vermut de grifo", price: 3, section: "Vermut" });
  });

  it("Free: a different merchant is a new connection — one more setup", async () => {
    const owner = await freeOwner();
    await bind(owner);
    expect(await connect(owner, { code: "mock:other-merchant" })).toBe("connected");
    expect((await square(owner)).aiCatalog).toBe("first_import");
    expect((await selectLocation(owner, "mock-loc-centro")).status).toBe(200);
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 2 });
  });

  it("Free: a failed model call is not the setup — what it never saw waits instead of becoming a dish", async () => {
    const owner = await freeOwner();
    await setCatalog([...centro, item("mock-var-p1", "Plato #ai-fail", 500)]);
    await bind(owner);
    expect((await integration(owner.rid).get()).get("aiSetup")).toBeUndefined();
    expect((await square(owner)).aiCatalog).toBe("first_import");
    // Not asked (the call failed), and "Pan con tomate" could still be it: no dish yet.
    expect((await listing(owner)).links.get("mock-var-agua")).toMatchObject({ status: "unmapped", candidates: [] });
    expect(await dish(owner.rid, imported("mock-var-agua"))).toBeUndefined();

    await setCatalog(centro);
    expect((await sync(owner)).status).toBe(200);
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 1 });
    expect((await listing(owner)).links.get("mock-var-agua")).toMatchObject({ status: "auto", matchedBy: "import" });
  });

  it("Free: an empty menu — the import is the setup (sections paired once, every product a dish)", async () => {
    const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
    await bind(owner);
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 1 });
    expect((await listing(owner)).links.get("mock-var-croquetas")).toMatchObject({ status: "auto", matchedBy: "import" });
  });

  it("Pro: the AI works on every sync — a new category gets its proposal", async () => {
    const owner = await proOwner();
    await bind(owner);
    expect((await square(owner)).aiCatalog).toBe("every_sync");
    await setCatalog(withNewCategory());
    expect((await sync(owner)).status).toBe(200);
    // The menu now has sections (the imported ones): "Vermut" is a new name, asked.
    expect((await listing(owner)).categories.get("Vermut")).toMatchObject({ sectionBy: "ai", confirmed: false });
  });
});

describe("an existing restaurant's first sync after the import shipped", () => {
  it("converges: exact names link and take the POS price, similar names are asked, the rest become dishes, the owner's decisions stand", async () => {
    const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
    // A menu from the website import: every price misread as 3 €.
    const listed = {
      oreja: await seedMenuItem(owner.rid, { name: "Oreja", price: 3, origin: "listing" }),
      caballa: await seedMenuItem(owner.rid, { name: "Caballa", price: 3, origin: "listing" }),
      burrata: await seedMenuItem(owner.rid, { name: "Burrata", price: 3, origin: "listing" }),
      xarello: await seedMenuItem(owner.rid, { name: "Xarel·lo", price: 3, origin: "listing" }),
      croquetes: await seedMenuItem(owner.rid, { name: "Croquetes casolanes", price: 3, origin: "listing" }),
    };
    // A catalog with no categories, like the real bar's.
    await setCatalog([
      item("v-oreja", "Oreja", 1400),
      item("v-caballa", "Caballa", 1600),
      item("v-burrata", "Burrata", 1300),
      item("v-xarel", "Xarel.lo Domaine", 2200),
      item("v-bravas", "Patatas bravas", 650),
      item("v-croquetas", "Croquetas caseras", 900),
      item("v-bolsa", "Bolsa", 10),
      item("v-0", "0", null),
      item("v-13", "13", null),
      item("v-varios", "Varios", null),
      item("v-cava", "Copa de cava", null),
    ]);
    await db().doc("posMockOrders/mock-merchant").set({ orders: [sale("o-cava", [{ catalogExternalId: "v-cava", name: "Copa de cava", grossMinor: 450 }])] });
    await bind(owner); // Free: this was the AI setup

    // Rewind to what the code before the import stored: no dishes made from
    // products, every product unmapped (but one the owner linked and one they
    // ignored), no owner/AI/sale marks, no categories, prices untouched.
    for (const d of (await db().collection(`restaurants/${owner.rid}/menuItems`).get()).docs) {
      if (d.id.startsWith("pos-")) await d.ref.delete();
      else await d.ref.update({ price: 3, priceSource: FieldValue.delete(), posPrice: FieldValue.delete() });
    }
    for (const d of (await db().collection(`restaurants/${owner.rid}/posLinks`).get()).docs) {
      const { ownerTouched: _o, ignoredReason: _r, aiAskedAt: _a, aiGroupedAt: _g, aiCategoryId: _c, soldAt: _s, confidence: _f, itemName: _i, variationName: _v, ...old } = d.data();
      const legacy =
        d.id === "square_v-croquetas"
          ? { status: "confirmed", menuItemId: listed.croquetes.id, matchedBy: "manual" }
          : d.id === "square_v-bolsa"
            ? { status: "ignored", menuItemId: null, matchedBy: null }
            : { status: "unmapped", menuItemId: null, matchedBy: null };
      await d.ref.set({ ...old, ...legacy, candidates: [] });
    }
    for (const d of (await db().collection(`restaurants/${owner.rid}/posCategories`).get()).docs) await d.ref.delete();
    await integration(owner.rid).update({ soldScanEpoch: FieldValue.delete() });

    const first = await sync(owner);
    expect(first.status).toBe(200);
    const { links } = await listing(owner);
    for (const [key, externalId, price] of [["oreja", "v-oreja", 14], ["caballa", "v-caballa", 16], ["burrata", "v-burrata", 13]] as const) {
      expect(links.get(externalId), externalId).toMatchObject({ status: "auto", matchedBy: "exact", menuItemId: listed[key].id });
      expect(await dish(owner.rid, listed[key].id), key).toMatchObject({ price, priceSource: "pos", posPrice: { previous: 3 } });
    }
    // Similar, not the same name: asked, not duplicated.
    expect(links.get("v-xarel")).toMatchObject({ status: "unmapped" });
    expect(links.get("v-xarel")!.candidates[0]).toMatchObject({ menuItemId: listed.xarello.id });
    expect(await dish(owner.rid, imported("v-xarel"))).toBeUndefined();
    // Nothing like it: a dish of its own.
    expect(links.get("v-bravas")).toMatchObject({ status: "auto", matchedBy: "import" });
    expect(await dish(owner.rid, imported("v-bravas"))).toMatchObject({ name: "Patatas bravas", price: 6.5, origin: "pos", section: null });
    // The owner's link and their "no es un plato" stand; the linked dish takes the POS price.
    expect(links.get("v-croquetas")).toMatchObject({ status: "confirmed", menuItemId: listed.croquetes.id });
    expect(await dish(owner.rid, listed.croquetes.id)).toMatchObject({ price: 9 });
    expect(links.get("v-bolsa")).toMatchObject({ status: "ignored", ignoredReason: null });
    // Till keys and an open price that never sold: filtered. The open price
    // that sold (found in the stored sales) is asked whether it is a dish.
    for (const id of ["v-0", "v-13", "v-varios"]) expect(links.get(id), id).toMatchObject({ status: "ignored", ignoredReason: "till_key" });
    expect(links.get("v-cava")).toMatchObject({ status: "unmapped", candidates: [], price: null });
    expect((await integration(owner.rid).get()).get("soldScanEpoch")).toBe(1);

    // Idempotent: a second sync changes nothing.
    const dishes = (await db().collection(`restaurants/${owner.rid}/menuItems`).get()).size;
    expect((await sync(owner)).body).toMatchObject({ created: 0 });
    expect((await db().collection(`restaurants/${owner.rid}/menuItems`).get()).size).toBe(dishes);
  });
});

describe("sales sync edges", () => {
  it("Free: a manual sync with no location bound costs nothing", async () => {
    const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
    expect(await connect(owner)).toBe("connected"); // two mock locations: still picking one
    for (let i = 0; i < 2; i++) {
      const res = await post("/integrations/square/orders/sync", owner.token, {}, owner.rid);
      expect(res.status).toBe(200);
      expect(res.body.ran).toBe(false);
    }
  });

  it("Free: with no restaurant zone, the morning follows the POS location's zone", async () => {
    const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
    await bind(owner);
    expect((await integration(owner.rid).get()).get("locationTimezone")).toBe("Europe/Madrid");
    await db().doc(`restaurants/${owner.rid}`).update({ timezone: FieldValue.delete() });
    const res = await post("/integrations/square/orders/sync", owner.token, {}, owner.rid);
    expect(res.status).toBe(200);
    expect(Math.abs(res.body.nextPollAt - nextDailySalesSyncAt(Date.now(), "Europe/Madrid"))).toBeLessThan(60_000);
  });
});
