import { beforeEach, describe, expect, it } from "vitest";
import { MOCK_CATALOG } from "../src/pos/providers/mock";
import type { PosCatalogItem } from "../src/pos/types";
import { api, clearFirestore, get, makeUserToken, post, put, seedMember, seedMenuItem, uniqueId, type Owner } from "./helpers";
import { connect, db, NO_PERMS, proOwner, selectLocation } from "./pos-helpers";

// docs/client-feedback-2026-11-plan.md #13 on the mock POS: categories and
// their drinks tag, "ignore / restore category", the dish price following
// the POS (docs/pos.md §Price follows the POS) and the menu price
// convention (pricesIncludeTax) applied to catalog prices.

type Link = { id: string; externalId: string; price: number | null; categoryId: string | null; status: string; menuItemId: string | null };
type Category = { id: string; name: string; beverage: boolean; beverageBy: string; ignored: boolean };

const centro = MOCK_CATALOG["mock-loc-centro"];
const withPrice = (externalId: string, over: Partial<PosCatalogItem>) =>
  centro.map((i) => (i.externalId === externalId ? { ...i, ...over } : i));

const listing = async (owner: Owner) => {
  const { status, body } = await get<{ links: Link[]; categories: Category[] }>("/integrations/square/links", owner.token);
  expect(status).toBe(200);
  return {
    links: new Map(body.links.map((l) => [l.externalId, l])),
    categories: new Map(body.categories.map((c) => [c.name, c])),
  };
};

const dish = async (rid: string, id: string) => (await db().doc(`restaurants/${rid}/menuItems/${id}`).get()).data()!;
const imported = (externalId: string) => `pos-square_${externalId}`;
const linkPath = (l: Link) => `/integrations/square/links/${encodeURIComponent(l.id)}`;
const categoryPath = (c: Category | { id: string }) => `/integrations/square/categories/${encodeURIComponent(c.id)}`;

/** A Pro owner bound to the mock's Centro location, with a croquetas dish
 * (auto-links, in "Tapas") and a water dish (auto-links, in "Bebidas"). */
async function bound() {
  const owner = await proOwner();
  const croquetas = await seedMenuItem(owner.rid, { name: "Croquetas de jamón", price: 8.5 });
  const agua = await seedMenuItem(owner.rid, { name: "Agua mineral", price: 2 });
  expect(await connect(owner)).toBe("connected");
  expect((await selectLocation(owner, "mock-loc-centro")).status).toBe(200);
  return { owner, croquetas, agua };
}

/** A member of the owner's restaurant with exactly these perms. */
async function member(owner: Owner, perms: Partial<typeof NO_PERMS>) {
  const uid = `m-${uniqueId()}`;
  const email = `${uid}@test.local`;
  await seedMember(owner.rid, uid, { ...NO_PERMS, ...perms }, "member", email);
  return makeUserToken({ uid, email });
}

describe("POS categories", () => {
  beforeEach(async () => {
    await clearFirestore();
  });

  it("the catalog carries its categories; drinks are tagged by name and reach the linked dishes", async () => {
    const { owner, croquetas, agua } = await bound();
    const { links, categories } = await listing(owner);
    expect([...categories.keys()].sort()).toEqual(["Bebidas", "Extras", "Principales", "Tapas"]);
    expect(categories.get("Bebidas")).toMatchObject({ beverage: true, beverageBy: "rule", ignored: false });
    expect(categories.get("Tapas")).toMatchObject({ beverage: false, beverageBy: "rule" });

    expect(links.get("mock-var-agua")).toMatchObject({ categoryId: categories.get("Bebidas")!.id, status: "auto" });
    expect(links.get("mock-var-croquetas")!.categoryId).toBe(categories.get("Tapas")!.id);
    expect(links.get("mock-var-libre")!.categoryId).toBeNull();

    expect((await dish(owner.rid, agua.id)).beverage).toBe(true);
    expect((await dish(owner.rid, croquetas.id)).beverage).toBe(false);
  });

  it("a product imported from a drinks category is a drink", async () => {
    const { owner } = await bound();
    expect((await listing(owner)).links.get("mock-var-cafe")).toMatchObject({ status: "auto", menuItemId: imported("mock-var-cafe") });
    expect(await dish(owner.rid, imported("mock-var-cafe"))).toMatchObject({ beverage: true, section: "Bebidas" });
    expect((await dish(owner.rid, imported("mock-var-croquetas"))) ?? null).toBeNull(); // croquetas linked the owner's dish
  });

  it("a dish created from the POS keeps its section; the drinks tag is the server's", async () => {
    const { owner, agua } = await bound();
    // What MenuScanWizard sends for a POS seed (PosLinksPage → openWizard),
    // plus a client-sent beverage, which is ignored.
    const created = await post("/menu-items", owner.token, {
      name: "Cortado doble",
      price: 1.8,
      targetMarginPct: 70,
      recipe: [],
      active: true,
      section: "Bebidas",
      beverage: true,
      origin: "pos",
    });
    expect(created.status).toBe(201);
    const stored = await dish(owner.rid, created.body.id);
    expect(stored).toMatchObject({ section: "Bebidas", origin: "pos" });
    expect(stored.beverage).toBeUndefined();
    // The owner says the café is this dish: it is tagged, and the dish the
    // import had made for the café leaves the menu.
    const cafe = (await listing(owner)).links.get("mock-var-cafe")!;
    await put(linkPath(cafe), owner.token, { action: "confirm", menuItemId: created.body.id });
    expect((await dish(owner.rid, created.body.id)).beverage).toBe(true);
    expect(await dish(owner.rid, imported("mock-var-cafe"))).toMatchObject({ active: false });

    // A dish PUT never drops (or sets) the tag — nor the POS's price.
    const edit = { name: "Agua mineral", price: 2.2, targetMarginPct: 70, recipe: [], active: true };
    expect((await put(`/menu-items/${agua.id}`, owner.token, edit)).status).toBe(200);
    expect(await dish(owner.rid, agua.id)).toMatchObject({ price: 2, beverage: true });
    await put(`/menu-items/${agua.id}`, owner.token, { ...edit, beverage: false });
    expect((await dish(owner.rid, agua.id)).beverage).toBe(true);
  });

  it("unlinking or ignoring a drinks item clears the dish's tag", async () => {
    const { owner, agua } = await bound();
    expect((await dish(owner.rid, agua.id)).beverage).toBe(true);
    const link = (await listing(owner)).links.get("mock-var-agua")!;
    await put(linkPath(link), owner.token, { action: "unlink" });
    expect((await dish(owner.rid, agua.id)).beverage).toBeUndefined();

    await put(linkPath(link), owner.token, { action: "confirm", menuItemId: agua.id });
    expect((await dish(owner.rid, agua.id)).beverage).toBe(true);
    await put(linkPath(link), owner.token, { action: "ignore" });
    expect((await dish(owner.rid, agua.id)).beverage).toBeUndefined();
  });

  it("a catalog sync with nothing new rewrites no category", async () => {
    const { owner } = await bound();
    const col = db().collection(`restaurants/${owner.rid}/posCategories`);
    const before = await col.get();
    expect(before.size).toBe(4);
    const stamp = new Map(before.docs.map((d) => [d.id, d.get("updatedAt")]));
    expect((await post("/integrations/square/catalog/sync", owner.token)).status).toBe(200);
    for (const d of (await col.get()).docs) expect(d.get("updatedAt"), d.id).toBe(stamp.get(d.id));
  });

  it("the owner's drinks tag wins over the rule, survives a catalog sync, and retags the dishes", async () => {
    const { owner, agua } = await bound();
    const bebidas = (await listing(owner)).categories.get("Bebidas")!;
    const res = await put(categoryPath(bebidas), owner.token, { beverage: false });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: bebidas.id, beverage: false, beverageBy: "owner" });
    expect((await dish(owner.rid, agua.id)).beverage).toBe(false);

    expect((await post("/integrations/square/catalog/sync", owner.token)).status).toBe(200);
    expect((await listing(owner)).categories.get("Bebidas")).toMatchObject({ beverage: false, beverageBy: "owner" });
    expect((await dish(owner.rid, agua.id)).beverage).toBe(false);
  });

  it("refuses an unknown category and a malformed body", async () => {
    const { owner } = await bound();
    const missing = await put("/integrations/square/categories/square_nope", owner.token, { beverage: true });
    expect(missing).toMatchObject({ status: 404, body: { error: "category_not_found" } });
    const tapas = (await listing(owner)).categories.get("Tapas")!;
    expect((await put(categoryPath(tapas), owner.token, { beverage: "yes" })).status).toBe(400);
  });

  it("ignore category: every unlinked product in it, and only those", async () => {
    const { owner } = await bound();
    const { categories } = await listing(owner);
    const res = await post(`${categoryPath(categories.get("Extras")!)}/ignore`, owner.token);
    expect(res).toMatchObject({ status: 200, body: { ignored: 1 } });

    // Bebidas: agua links the owner's dish (stays); café and the two ron
    // sizes were dishes the import made (ignored, their dishes archived).
    expect((await post(`${categoryPath(categories.get("Bebidas")!)}/ignore`, owner.token)).body).toMatchObject({ ignored: 3 });
    expect(await dish(owner.rid, imported("mock-var-cafe"))).toMatchObject({ active: false });
    // The uncategorized bucket has its own id — its products (an open
    // price, two till keys) were already filtered out.
    expect((await post("/integrations/square/categories/none/ignore", owner.token)).body).toMatchObject({ ignored: 0 });

    const { links } = await listing(owner);
    expect(links.get("mock-var-queso")!.status).toBe("ignored");
    expect(links.get("mock-var-cafe")!.status).toBe("ignored");
    expect(links.get("mock-var-libre")!.status).toBe("ignored");
    expect(links.get("mock-var-agua")!.status).toBe("auto");
    expect(links.get("mock-var-burger-n")!.status).toBe("auto");

    expect((await post("/integrations/square/categories/square_nope/ignore", owner.token)).status).toBe(404);
  });

  it("restoring a category brings back only what it set aside — never a till key or the owner's own 'no es un plato'", async () => {
    const { owner } = await bound();
    const queso = centro.find((i) => i.externalId === "mock-var-queso")!;
    await db().doc("posMockCatalog/mock-merchant").set({
      items: [
        ...centro,
        { ...queso, externalId: "mock-var-pan", groupExternalId: "mock-item-pan", name: "Extra de pan" },
        { ...queso, externalId: "mock-var-99", groupExternalId: "mock-item-99", name: "99", priceMinor: null },
      ],
    });
    await post("/integrations/square/catalog/sync", owner.token);
    let { links, categories } = await listing(owner);
    expect(links.get("mock-var-99")).toMatchObject({ status: "ignored", ignoredReason: "till_key" });
    await put(linkPath(links.get("mock-var-pan")!), owner.token, { action: "ignore" });

    const extras = categories.get("Extras")!;
    expect((await post(`${categoryPath(extras)}/ignore`, owner.token)).body).toMatchObject({ ignored: 1 }); // queso
    const res = await api(`${categoryPath(extras)}/ignore`, { token: owner.token, method: "DELETE", rid: owner.rid });
    expect(res.body).toMatchObject({ restored: 1 });
    ({ links } = await listing(owner));
    expect(links.get("mock-var-queso")).toMatchObject({ status: "auto", menuItemId: imported("mock-var-queso") });
    expect(links.get("mock-var-pan")).toMatchObject({ status: "ignored", ignoredReason: null });
    expect(links.get("mock-var-99")).toMatchObject({ status: "ignored", ignoredReason: "till_key" });
    expect(await dish(owner.rid, imported("mock-var-99")) ?? null).toBeNull();
  });

  it("an ignored category ignores its new products on arrival, until restored", async () => {
    const { owner } = await bound();
    const extras = (await listing(owner)).categories.get("Extras")!;
    await post(`${categoryPath(extras)}/ignore`, owner.token);
    expect((await listing(owner)).categories.get("Extras")!.ignored).toBe(true);

    const queso = centro.find((i) => i.externalId === "mock-var-queso")!;
    await db().doc("posMockCatalog/mock-merchant").set({
      items: [...centro, { ...queso, externalId: "mock-var-bacon", groupExternalId: "mock-item-bacon", name: "Extra de bacon" }],
    });
    await post("/integrations/square/catalog/sync", owner.token);
    expect((await listing(owner)).links.get("mock-var-bacon")!.status).toBe("ignored");

    // Restore: back on the menu — bacon links the dish named like it, queso
    // gets back the dish the import had made for it.
    const bacon = await seedMenuItem(owner.rid, { name: "Extra de bacon", price: 1.5 });
    const res = await api(`${categoryPath(extras)}/ignore`, { token: owner.token, method: "DELETE", rid: owner.rid });
    expect(res).toMatchObject({ status: 200, body: { restored: 2 } });
    const after = await listing(owner);
    expect(after.categories.get("Extras")!.ignored).toBe(false);
    expect(after.links.get("mock-var-queso")).toMatchObject({ status: "auto", menuItemId: imported("mock-var-queso") });
    expect(await dish(owner.rid, imported("mock-var-queso"))).toMatchObject({ active: true });
    expect(after.links.get("mock-var-bacon")).toMatchObject({ status: "auto", menuItemId: bacon.id });
  });

  it("deny paths: unauthenticated, another restaurant, read-only member, drinks tag without menu edit", async () => {
    const { owner } = await bound();
    const extras = (await listing(owner)).categories.get("Extras")!;
    const putPath = categoryPath(extras);
    const ignorePath = `${putPath}/ignore`;

    expect((await api(putPath, { method: "PUT", rid: owner.rid, body: { beverage: true } })).status).toBe(401);
    expect((await api(ignorePath, { method: "POST", rid: owner.rid })).status).toBe(401);
    expect((await api(ignorePath, { method: "DELETE", rid: owner.rid })).status).toBe(401);

    // Another restaurant's owner naming this restaurant never reaches it.
    const stranger = await proOwner();
    expect((await api(putPath, { token: stranger.token, method: "PUT", rid: owner.rid, body: { beverage: true } })).status).not.toBe(200);
    expect((await api(ignorePath, { token: stranger.token, method: "POST", rid: owner.rid })).status).not.toBe(200);

    const reader = await member(owner, { integrations: "read", menu: "edit" });
    expect((await api(putPath, { token: reader, method: "PUT", rid: owner.rid, body: { beverage: true } })).status).toBe(403);
    expect((await api(ignorePath, { token: reader, method: "POST", rid: owner.rid })).status).toBe(403);
    expect((await api(ignorePath, { token: reader, method: "DELETE", rid: owner.rid })).status).toBe(403);
    // The drinks tag retags dishes, ignore / restore archive and make dishes: integrations alone is not enough.
    const integrationsOnly = await member(owner, { integrations: "edit" });
    expect((await api(putPath, { token: integrationsOnly, method: "PUT", rid: owner.rid, body: { beverage: true } })).status).toBe(403);
    expect((await api(ignorePath, { token: integrationsOnly, method: "POST", rid: owner.rid })).status).toBe(403);
    expect((await api(ignorePath, { token: integrationsOnly, method: "DELETE", rid: owner.rid })).status).toBe(403);

    const after = await listing(owner);
    expect(after.categories.get("Extras")).toMatchObject({ beverage: false, beverageBy: "rule", ignored: false });
    expect(after.links.get("mock-var-queso")!.status).toBe("auto");
  });
});

describe("POS price: it follows the POS, and the menu convention", () => {
  beforeEach(async () => {
    await clearFirestore();
  });

  it("every sync writes the POS price on the dish; the API keeps it read-only; the owner may take it over and hand it back", async () => {
    const { owner, croquetas } = await bound();
    await db().doc("posMockCatalog/mock-merchant").set({ items: withPrice("mock-var-croquetas", { priceMinor: 900 }) });
    expect((await post("/integrations/square/catalog/sync", owner.token)).status).toBe(200);
    expect(await dish(owner.rid, croquetas.id)).toMatchObject({ price: 9, priceSource: "pos", posPrice: { provider: "square", previous: 8.5 } });

    // An edit's price is ignored while the POS owns it.
    const edit = { name: "Croquetas de jamón", price: 20, targetMarginPct: 70, recipe: [], active: true };
    expect((await put(`/menu-items/${croquetas.id}`, owner.token, edit)).status).toBe(200);
    expect(await dish(owner.rid, croquetas.id)).toMatchObject({ price: 9, priceSource: "pos" });

    // The owner takes it over: their price stays through syncs.
    expect((await put(`/menu-items/${croquetas.id}`, owner.token, { ...edit, priceSource: "owner" })).status).toBe(200);
    await post("/integrations/square/catalog/sync", owner.token);
    expect(await dish(owner.rid, croquetas.id)).toMatchObject({ price: 20, priceSource: "owner" });

    // …and hands it back: the POS price at once.
    expect((await put(`/menu-items/${croquetas.id}`, owner.token, { ...edit, priceSource: "pos" })).status).toBe(200);
    expect(await dish(owner.rid, croquetas.id)).toMatchObject({ price: 9, priceSource: "pos", posPrice: { previous: 20 } });
  });

  it("an open price keeps the Teremu price", async () => {
    const { owner } = await bound();
    const libre = (await listing(owner)).links.get("mock-var-libre")!;
    await put(linkPath(libre), owner.token, { action: "restore" }); // "Sí es un plato"
    const id = imported("mock-var-libre");
    expect((await dish(owner.rid, id)).priceSource).toBeUndefined();
    const edit = { name: "Importe libre", price: 5, targetMarginPct: 70, recipe: [], active: true };
    expect((await put(`/menu-items/${id}`, owner.token, edit)).status).toBe(200);
    await post("/integrations/square/catalog/sync", owner.token);
    expect(await dish(owner.rid, id)).toMatchObject({ price: 5 });
  });

  it("catalog prices follow the restaurant's menu convention (pricesIncludeTax), at once", async () => {
    const { owner } = await bound();
    // A Spanish seller who configured IVA as ADDITIVE in the POS: 10 € + 10 %
    // at the till, so the menu (IVA included) says 11 €.
    await db().doc("posMockCatalog/mock-merchant").set({
      items: [
        ...withPrice("mock-var-croquetas", { priceMinor: 1000, priceTaxes: { inclusive: 0, additive: 0.1 } }).filter(
          (i) => i.externalId !== "mock-var-tortilla",
        ),
        { ...centro.find((i) => i.externalId === "mock-var-tortilla")!, priceMinor: 1100, priceTaxes: { inclusive: 0.1, additive: 0 } },
      ],
    });
    await db().doc(`restaurants/${owner.rid}`).update({ country: "ES" });
    await post("/integrations/square/catalog/sync", owner.token);
    let { links } = await listing(owner);
    expect(links.get("mock-var-croquetas")!.price).toBe(11);
    expect(links.get("mock-var-tortilla")!.price).toBe(11); // inclusive already
    // The dish takes the menu-convention price.
    expect((await dish(owner.rid, links.get("mock-var-croquetas")!.menuItemId!)).price).toBe(11)

    // The same catalog for a US restaurant (menu prices are pre-tax) — no
    // catalog sync needed: links keep the POS price and convert on read.
    await db().doc(`restaurants/${owner.rid}`).update({ country: "US" });
    ({ links } = await listing(owner));
    expect(links.get("mock-var-croquetas")!.price).toBe(10);
    expect(links.get("mock-var-tortilla")!.price).toBe(10);
    // The next sync brings the dish along.
    await post("/integrations/square/catalog/sync", owner.token);
    expect((await dish(owner.rid, links.get("mock-var-croquetas")!.menuItemId!)).price).toBe(10);

    // The owner's override wins over the pack.
    await db().doc(`restaurants/${owner.rid}`).update({ pricesIncludeTax: true });
    ({ links } = await listing(owner));
    expect(links.get("mock-var-croquetas")!.price).toBe(11);
  });
});
