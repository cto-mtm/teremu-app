import { beforeEach, describe, expect, it } from "vitest";
import { FieldValue } from "firebase-admin/firestore";
import { nextDailySalesSyncAt } from "@teremu/shared";
import { MOCK_CATALOG } from "../src/pos/providers/mock";
import type { PosCatalogItem } from "../src/pos/types";
import { api, clearFirestore, get, makeOwner, makeUserToken, post, put, seedMember, seedMenuItem, uniqueId, type Owner } from "./helpers";
import { connect, db, integration, NO_PERMS, proOwner, selectLocation } from "./pos-helpers";

// The guided review page's server side (docs/pos.md §The review page,
// §Section pairing, §Plan gating) on the mock POS: "no son platos" set
// aside without asking, category → menu section pairing (AI where the plan
// allows it, by name otherwise) and its confirmation, a catalog with no
// categories, and Free's AI catalog setup exactly once per connection.

type Link = {
  id: string;
  externalId: string;
  groupExternalId: string;
  name: string;
  price: number | null;
  categoryId: string | null;
  status: string;
  menuItemId: string | null;
  candidates: { menuItemId: string; by: string }[];
  ignoredReason: string | null;
};
type Category = {
  id: string;
  name: string;
  beverage: boolean;
  beverageBy: string;
  section: string | null;
  sectionBy: string | null;
  confirmed: boolean;
  synthetic: boolean;
};

const centro = MOCK_CATALOG["mock-loc-centro"];
const setCatalog = (items: PosCatalogItem[], merchant = "mock-merchant") => db().doc(`posMockCatalog/${merchant}`).set({ items });
const sync = (o: Owner) => post("/integrations/square/catalog/sync", o.token);
const linkPath = (l: Link) => `/integrations/square/links/${encodeURIComponent(l.id)}`;

const listing = async (owner: Owner) => {
  const { status, body } = await get<{ links: Link[]; categories: Category[]; sections: string[] }>("/integrations/square/links", owner.token);
  expect(status).toBe(200);
  return {
    links: new Map(body.links.map((l) => [l.externalId, l])),
    categories: new Map(body.categories.map((c) => [c.name, c])),
    sections: body.sections,
  };
};
const dish = async (rid: string, id: string) => (await db().doc(`restaurants/${rid}/menuItems/${id}`).get()).data()!;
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

/** A Free owner with one dish: the AI setup only counts once the menu has
 * something to match against (catalog.ts syncCatalog). */
async function freeOwner(): Promise<Owner> {
  const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
  await seedMenuItem(owner.rid, { name: "Pan con tomate", price: 3 });
  return owner;
}

beforeEach(async () => {
  await clearFirestore();
});

describe("no son platos", () => {
  it("sets aside till keys and unmatched open prices without asking; variations stay together", async () => {
    const owner = await proOwner();
    await bind(owner);
    const { links } = await listing(owner);
    expect(links.get("mock-var-17")).toMatchObject({ status: "ignored", ignoredReason: "auto_not_a_dish", price: null });
    expect(links.get("mock-var-34")).toMatchObject({ status: "ignored", ignoredReason: "auto_not_a_dish" });
    expect(links.get("mock-var-libre")).toMatchObject({ status: "ignored", ignoredReason: "auto_not_a_dish" });
    // A real product with a price is asked about, even with no match.
    expect(links.get("mock-var-agua")).toMatchObject({ status: "unmapped", ignoredReason: null });
    // An item sold in two sizes: two products, one item.
    const chupito = links.get("mock-var-ron-chupito")!;
    const copa = links.get("mock-var-ron-copa")!;
    expect(chupito.groupExternalId).toBe(copa.groupExternalId);
    expect([chupito.status, copa.status]).toEqual(["unmapped", "unmapped"]);
  });

  it("an open price that a dish matches is asked about; one set aside comes back when a dish matches it", async () => {
    const owner = await proOwner();
    const varios = await seedMenuItem(owner.rid, { name: "Importe libre", price: 5 });
    await bind(owner);
    expect((await listing(owner)).links.get("mock-var-libre")).toMatchObject({ status: "auto", menuItemId: varios.id });

    // Another restaurant, on another POS merchant (one location feeds one restaurant).
    const other = await proOwner();
    expect(await connect(other, { code: "mock:second-merchant" })).toBe("connected");
    expect((await selectLocation(other, "mock-loc-centro")).status).toBe(200);
    expect((await listing(other)).links.get("mock-var-libre")!.status).toBe("ignored");
    const created = await post("/menu-items", other.token, { name: "Importe libre", price: 5, targetMarginPct: 70, recipe: [], active: true });
    expect(created.status).toBe(201);
    expect((await listing(other)).links.get("mock-var-libre")).toMatchObject({ status: "auto", menuItemId: created.body.id, ignoredReason: null });
    // A till key never comes back by itself, whatever the menu holds.
    expect((await listing(other)).links.get("mock-var-17")!.status).toBe("ignored");
  });

  it("never decides over a link or the owner: restored stays restored, linked stays linked", async () => {
    const owner = await proOwner();
    await bind(owner);
    let { links } = await listing(owner);
    // "Sí es un plato": back in review as the owner's decision.
    const restored = await put(linkPath(links.get("mock-var-17")!), owner.token, { action: "restore" });
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ status: "unmapped", ignoredReason: null });
    // The owner links an open price to a dish: a later sync leaves it alone.
    const varios = await seedMenuItem(owner.rid, { name: "Varios", price: 5 });
    await put(linkPath(links.get("mock-var-34")!), owner.token, { action: "confirm", menuItemId: varios.id });
    expect((await sync(owner)).status).toBe(200);
    ({ links } = await listing(owner));
    expect(links.get("mock-var-17")!.status).toBe("unmapped");
    expect(links.get("mock-var-34")).toMatchObject({ status: "confirmed", menuItemId: varios.id });
    // The owner's own "no es un plato" carries no automatic reason.
    const agua = await put(linkPath(links.get("mock-var-agua")!), owner.token, { action: "ignore" });
    expect(agua.body).toMatchObject({ status: "ignored", ignoredReason: null });
  });

  it("the catalog summary counts what was set aside", async () => {
    const owner = await proOwner();
    await bind(owner);
    const res = await sync(owner);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ items: centro.length, ignored: 3 });
    expect(res.body.linked + res.body.pending + res.body.ignored).toBe(centro.length);
  });
});

describe("section pairing", () => {
  it("proposes a menu section per category, pairing with the menu's own spelling", async () => {
    const owner = await proOwner();
    // The menu already has a "Bebida" section (singular): the category pairs with it.
    await seedMenuItem(owner.rid, { name: "Zumo de naranja", price: 3, section: "Bebida" });
    await bind(owner);
    const { categories, sections } = await listing(owner);
    expect(sections).toEqual(["Bebida"]);
    // Pro: the AI proposes (its offline stand-in in the emulator).
    expect(categories.get("Bebidas")).toMatchObject({ section: "Bebida", sectionBy: "ai", confirmed: false, beverage: true, beverageBy: "rule" });
    expect(categories.get("Tapas")).toMatchObject({ section: "Tapas", sectionBy: "ai", confirmed: false });
    // Proposed once: a sync with nothing new doesn't ask again.
    const before = (await db().collection(`restaurants/${owner.rid}/posCategories`).get()).docs.map((d) => d.get("updatedAt"));
    expect((await sync(owner)).status).toBe(200);
    const after = (await db().collection(`restaurants/${owner.rid}/posCategories`).get()).docs.map((d) => d.get("updatedAt"));
    expect(after).toEqual(before);
  });

  it("confirming writes the section on linked dishes — empty or import-written only, never the owner's", async () => {
    const owner = await proOwner();
    // Auto-links (exact names), in Tapas: one with no section, one the
    // import named after the category, one whose section the owner typed.
    const croquetas = await seedMenuItem(owner.rid, { name: "Croquetas de jamón", price: 8.5 });
    const tortilla = await seedMenuItem(owner.rid, { name: "Tortilla española", price: 9, section: "Tapas", origin: "pos" });
    const queso = await seedMenuItem(owner.rid, { name: "Extra de queso", price: 1.5, section: "Para compartir" });
    await bind(owner);
    const { categories, links } = await listing(owner);
    expect(links.get("mock-var-tortilla")!.status).toBe("auto");
    const tapas = categories.get("Tapas")!;
    const extras = categories.get("Extras")!;

    const res = await post("/integrations/square/categories/confirm", owner.token, {
      pairs: [
        { categoryId: tapas.id, section: "Entrantes" },
        { categoryId: extras.id, section: extras.section },
      ],
    });
    expect(res).toMatchObject({ status: 200, body: { confirmed: 2, dishes: 2 } });
    expect((await dish(owner.rid, croquetas.id)).section).toBe("Entrantes");
    expect((await dish(owner.rid, tortilla.id)).section).toBe("Entrantes");
    expect((await dish(owner.rid, queso.id)).section).toBe("Para compartir");

    const after = (await listing(owner)).categories;
    expect(after.get("Tapas")).toMatchObject({ section: "Entrantes", sectionBy: "owner", confirmed: true });
    expect(after.get("Extras")).toMatchObject({ section: "Extras", sectionBy: "ai", confirmed: true });

    // A product linked later in a confirmed category: its dish gets the section.
    const burger = await seedMenuItem(owner.rid, { name: "Hamburguesa", price: 12 });
    await post("/integrations/square/categories/confirm", owner.token, {
      pairs: [{ categoryId: after.get("Principales")!.id, section: "Principales" }],
    });
    const normal = (await listing(owner)).links.get("mock-var-burger-n")!;
    expect((await put(linkPath(normal), owner.token, { action: "confirm", menuItemId: burger.id })).status).toBe(200);
    expect((await dish(owner.rid, burger.id)).section).toBe("Principales");
  });

  it("confirm: 404 for an unknown category, 400 for a malformed body, deny paths", async () => {
    const owner = await proOwner();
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
    // It writes dish sections: integrations alone is not enough.
    const integrationsOnly = await member(owner, { integrations: "edit" });
    expect((await api(path, { token: integrationsOnly, method: "POST", rid: owner.rid, body })).status).toBe(403);
    expect((await listing(owner)).categories.get("Tapas")!.confirmed).toBe(false);

    const both = await member(owner, { integrations: "edit", menu: "edit" });
    expect((await api(path, { token: both, method: "POST", rid: owner.rid, body })).status).toBe(200);
  });

  it("a catalog with no categories: the AI groups its products into sections", async () => {
    const owner = await proOwner();
    await setCatalog(centro.map((i) => ({ ...i, category: null })));
    await bind(owner);
    const { links, categories } = await listing(owner);
    // The offline stand-in groups drinks and food.
    expect([...categories.keys()].sort()).toEqual(["Bebidas", "Platos"]);
    expect(categories.get("Bebidas")).toMatchObject({ synthetic: true, beverage: true, section: "Bebidas", sectionBy: "ai", confirmed: false });
    expect(links.get("mock-var-cafe")!.categoryId).toBe(categories.get("Bebidas")!.id);
    expect(links.get("mock-var-ron-copa")!.categoryId).toBe(categories.get("Bebidas")!.id);
    expect(links.get("mock-var-croquetas")!.categoryId).toBe(categories.get("Platos")!.id);
    // Set aside before grouping: till keys are nobody's section.
    expect(links.get("mock-var-17")!.categoryId).toBeNull();
    // A group can be confirmed like a category, and "none are dishes" works on it.
    const confirm = await post("/integrations/square/categories/confirm", owner.token, {
      pairs: [{ categoryId: categories.get("Platos")!.id, section: "Carta" }],
    });
    expect(confirm.status).toBe(200);
    expect((await post(`/integrations/square/categories/${encodeURIComponent(categories.get("Bebidas")!.id)}/ignore`, owner.token)).body).toMatchObject({
      ignored: 4,
    });
  });
});

describe("AI catalog setup by plan", () => {
  const withNewCategory = () => [
    ...centro,
    { externalId: "mock-var-vermut", groupExternalId: "mock-item-vermut", name: "Vermut de grifo", priceMinor: 300, currency: "EUR", category: { externalId: "mock-cat-vermut", name: "Vermut", parents: [] } },
  ];

  it("Free: the AI sets up the first catalog import only — later categories are paired by name", async () => {
    const owner = await freeOwner();
    expect((await square(owner)).aiCatalog).toBe("first_import");
    await bind(owner);
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 1 });
    expect(await square(owner)).toMatchObject({ aiCatalog: "used", salesSync: "daily" });
    expect((await listing(owner)).categories.get("Tapas")!.sectionBy).toBe("ai");

    await setCatalog(withNewCategory());
    expect((await sync(owner)).status).toBe(200);
    expect((await listing(owner)).categories.get("Vermut")).toMatchObject({ section: "Vermut", sectionBy: "rule", beverage: true });
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 1 });
  });

  it("Free: a different merchant is a new connection — one more setup", async () => {
    const owner = await freeOwner();
    await bind(owner);
    expect(await connect(owner, { code: "mock:other-merchant" })).toBe("connected");
    expect((await square(owner)).aiCatalog).toBe("first_import");
    expect((await selectLocation(owner, "mock-loc-centro")).status).toBe(200);
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 2 });
    expect((await listing(owner)).categories.get("Tapas")!.sectionBy).toBe("ai");
  });

  it("Free: without categories, products are grouped on the first import; new ones later are not", async () => {
    const owner = await freeOwner();
    await setCatalog(centro.map((i) => ({ ...i, category: null })));
    await bind(owner);
    expect((await listing(owner)).links.get("mock-var-cafe")!.categoryId).not.toBeNull();
    await setCatalog([
      ...centro.map((i) => ({ ...i, category: null })),
      { externalId: "mock-var-te", groupExternalId: "mock-item-te", name: "Té verde", priceMinor: 200, currency: "EUR", category: null },
    ]);
    expect((await sync(owner)).status).toBe(200);
    expect((await listing(owner)).links.get("mock-var-te")).toMatchObject({ status: "unmapped", categoryId: null });
  });

  it("Pro: the AI works on every sync — a new category gets its proposal", async () => {
    const owner = await proOwner();
    await bind(owner);
    expect((await square(owner)).aiCatalog).toBe("every_sync");
    await setCatalog(withNewCategory());
    expect((await sync(owner)).status).toBe(200);
    expect((await listing(owner)).categories.get("Vermut")).toMatchObject({ sectionBy: "ai", confirmed: false });
  });
});

describe("AI setup counts only when it happened", () => {
  const priced = (i: number): PosCatalogItem => ({
    externalId: `mock-var-p${i}`,
    groupExternalId: `mock-item-p${i}`,
    name: `Producto ${String(i).padStart(3, "0")}`,
    priceMinor: 500,
    currency: "EUR",
    category: null,
  });
  const linkDoc = async (rid: string, externalId: string) => (await db().doc(`restaurants/${rid}/posLinks/square_${externalId}`).get()).data()!;

  it("asks the matcher in batches of 80 — a 100-product catalog is asked whole in one sync", async () => {
    const owner = await proOwner();
    await seedMenuItem(owner.rid, { name: "Especial de la casa", price: 12 });
    await setCatalog([
      ...Array.from({ length: 100 }, (_, i) => priced(i + 1)),
      { externalId: "mock-var-menu", groupExternalId: "mock-item-menu", name: "Menú especial", priceMinor: null, currency: "EUR", category: null },
    ]);
    await bind(owner);
    for (const id of ["mock-var-p1", "mock-var-p80", "mock-var-p81", "mock-var-p100"]) {
      expect((await linkDoc(owner.rid, id)).aiAskedAt, id).toBeGreaterThan(0);
    }
    // An open price the AI matched stays in review, with its suggestion.
    const menu = (await listing(owner)).links.get("mock-var-menu")!;
    expect(menu.status).toBe("unmapped");
    expect(menu.candidates.length).toBeGreaterThan(0);
  });

  it("Free: a failed model call is not the setup — and an open price it never saw stays in review", async () => {
    const owner = await freeOwner();
    await setCatalog([...centro, { ...priced(1), name: "Plato #ai-fail" }]);
    await bind(owner);
    expect((await integration(owner.rid).get()).get("aiSetup")).toBeUndefined();
    expect((await square(owner)).aiCatalog).toBe("first_import");
    // The AI never answered for "Importe libre": it is not hidden.
    expect((await listing(owner)).links.get("mock-var-libre")).toMatchObject({ status: "unmapped" });
    // Till keys never need the AI.
    expect((await listing(owner)).links.get("mock-var-17")!.status).toBe("ignored");

    // The next sync that works is the setup — and now it is set aside.
    await setCatalog(centro);
    expect((await sync(owner)).status).toBe(200);
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 1 });
    expect((await listing(owner)).links.get("mock-var-libre")).toMatchObject({ status: "ignored", ignoredReason: "auto_not_a_dish" });
  });

  it("Free: an empty menu doesn't spend the setup (nothing to match against yet)", async () => {
    const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
    await bind(owner);
    expect((await integration(owner.rid).get()).get("aiSetup")).toBeUndefined();
    await seedMenuItem(owner.rid, { name: "Pan con tomate", price: 3 });
    expect((await sync(owner)).status).toBe(200);
    expect((await integration(owner.rid).get()).get("aiSetup")).toMatchObject({ epoch: 1 });
  });
});

describe("links stored before this page existed", () => {
  it("keep the owner's decisions, links and dish sections on the first sync", async () => {
    const owner = await proOwner();
    const croquetas = await seedMenuItem(owner.rid, { name: "Croquetas de jamón", price: 8.5, section: "Mi sección" });
    await bind(owner);
    // Rewrite every link and category into the shape the old code stored:
    // no ownerTouched / ignoredReason / aiAskedAt / category, no pairing.
    const linksCol = db().collection(`restaurants/${owner.rid}/posLinks`);
    for (const d of (await linksCol.get()).docs) {
      const { ownerTouched: _o, ignoredReason: _r, aiAskedAt: _a, aiGroupedAt: _g, aiCategoryId: _c, category: _cat, ...old } = d.data();
      const status = d.id === "square_mock-var-agua" ? "ignored" : old.status === "ignored" ? "unmapped" : old.status;
      await d.ref.set({ ...old, status, candidates: [] });
    }
    for (const d of (await db().collection(`restaurants/${owner.rid}/posCategories`).get()).docs) await d.ref.delete();
    await integration(owner.rid).update({ aiSetup: null });

    expect((await sync(owner)).status).toBe(200);
    const { links } = await listing(owner);
    expect(links.get("mock-var-agua")).toMatchObject({ status: "ignored", ignoredReason: null }); // the owner's
    expect(links.get("mock-var-croquetas")).toMatchObject({ status: "auto", menuItemId: croquetas.id });
    // An old open price may have been restored by the owner: left in review.
    expect(links.get("mock-var-libre")!.status).toBe("unmapped");
    // A till key is set aside whatever its history.
    expect(links.get("mock-var-17")).toMatchObject({ status: "ignored", ignoredReason: "auto_not_a_dish" });
    expect((await dish(owner.rid, croquetas.id)).section).toBe("Mi sección");
  });
});

describe("AI groups (catalog without categories)", () => {
  it("each product is grouped once, and an ignored group takes its new products", async () => {
    const owner = await proOwner();
    const flat = centro.map((i) => ({ ...i, category: null }));
    await setCatalog(flat);
    await bind(owner);
    const linkDocs = (await db().collection(`restaurants/${owner.rid}/posLinks`).get()).docs.map((d) => d.data());
    for (const l of linkDocs.filter((l) => l.status !== "ignored")) expect(l.aiGroupedAt, l.externalId).toBeGreaterThan(0);

    const bebidas = (await listing(owner)).categories.get("Bebidas")!;
    await post(`/integrations/square/categories/${encodeURIComponent(bebidas.id)}/ignore`, owner.token);
    await setCatalog([...flat, { externalId: "mock-var-zumo", groupExternalId: "mock-item-zumo", name: "Zumo de piña", priceMinor: 300, currency: "EUR", category: null }]);
    expect((await sync(owner)).status).toBe(200);
    expect((await listing(owner)).links.get("mock-var-zumo")).toMatchObject({ categoryId: bebidas.id, status: "ignored" });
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
