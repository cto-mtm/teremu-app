import { beforeEach, describe, expect, it } from "vitest";
import { matchItem, prepareDishes, tokens } from "../src/pos/matching";
import { MOCK_CATALOG } from "../src/pos/providers/mock";
import type { PosCatalogItem } from "../src/pos/types";
import { api, clearFirestore, get, makeUserToken, post, put, seedMember, seedMenuItem, setPlan, uniqueId, type Owner } from "./helpers";
import { connect, db, NO_PERMS, proOwner, selectLocation } from "./pos-helpers";

// The POS catalog IS the menu (docs/pos.md §Import, §Price follows the
// POS, §Removed in the POS): on every catalog sync each sellable product
// sells as a dish — an exact name links, a confident AI match links, a
// doubtful one is asked once, the rest become dishes of their own at the
// POS price. On the deterministic mock catalog (pos/providers/mock.ts) and
// the offline AI stand-in (pos/analysis.ts).

type Link = {
  id: string;
  externalId: string;
  name: string;
  price: number | null;
  status: string;
  menuItemId: string | null;
  matchedBy: string | null;
  candidates: { menuItemId: string; by: string; score: number }[];
  removed: boolean;
  ignoredReason: string | null;
  confidence: number | null;
  source: string | null;
};

const centro = MOCK_CATALOG["mock-loc-centro"];
const setCatalog = (items: PosCatalogItem[]) => db().doc("posMockCatalog/mock-merchant").set({ items });
const sync = (o: Owner) => post("/integrations/square/catalog/sync", o.token);
/** The dish the import makes for a mock product (catalog.ts `dishIdFor`). */
const imported = (externalId: string) => `pos-square_${externalId}`;
const dish = async (rid: string, id: string) => (await db().doc(`restaurants/${rid}/menuItems/${id}`).get()).data();
const dishCount = async (rid: string) => (await db().collection(`restaurants/${rid}/menuItems`).get()).size;

const links = async (owner: Owner): Promise<Map<string, Link>> => {
  const { status, body } = await get<{ links: Link[] }>("/integrations/square/links", owner.token);
  expect(status).toBe(200);
  return new Map(body.links.map((l) => [l.externalId, l]));
};

const decide = (owner: Owner, link: Link, body: unknown, token = owner.token) =>
  api(`/integrations/square/links/${encodeURIComponent(link.id)}`, { token, method: "PUT", rid: owner.rid, body });

/** Pro owner with a small menu, connected and bound to the EUR location
 * (binding runs the first catalog sync — the import). */
async function connectedWithMenu() {
  const owner = await proOwner();
  const dishes = {
    croquetas: await seedMenuItem(owner.rid, { name: "Croquetas de Jamon", price: 8.5 }),
    tortilla: await seedMenuItem(owner.rid, { name: "Tortilla Española", price: 9 }),
    // An abandoned twin: inactive dishes are never candidates.
    tortillaOld: await seedMenuItem(owner.rid, { name: "Tortilla española", price: 7, active: false }),
    burger: await seedMenuItem(owner.rid, { name: "Burger", price: 12 }),
    // Two active dishes with the same name: the name matcher never picks one.
    cafeA: await seedMenuItem(owner.rid, { name: "Café con leche", price: 1.8 }),
    cafeB: await seedMenuItem(owner.rid, { name: "Cafe con Leche", price: 2 }),
  };
  expect(await connect(owner)).toBe("connected");
  expect((await selectLocation(owner, "mock-loc-centro")).status).toBe(200);
  return { owner, dishes };
}

async function member(owner: Owner, perms: Partial<typeof NO_PERMS>) {
  const uid = `m-${uniqueId()}`;
  const email = `${uid}@test.local`;
  await seedMember(owner.rid, uid, { ...NO_PERMS, ...perms }, "member", email);
  return makeUserToken({ uid, email });
}

describe("matcher (pure)", () => {
  const dishes = prepareDishes([
    { id: "croq", name: "Croquetas de jamón", price: 8.5 },
    { id: "burger", name: "Burger", price: 12 },
    { id: "salad", name: "Ensalada mixta", price: 9 },
  ]);

  it("folds accents, case and stopwords before comparing", () => {
    expect(tokens("Croquetas de jamón")).toEqual(tokens("CROQUETAS JAMON"));
  });

  it("auto-links an exact match with exactly one active dish", () => {
    expect(matchItem({ name: "croquetas jamon", price: 8.5 }, dishes)).toEqual({ kind: "auto", menuItemId: "croq" });
  });

  it("never auto-links when told not to (owner unlinked it) — suggests instead", () => {
    const out = matchItem({ name: "croquetas jamon", price: 8.5 }, dishes, false);
    expect(out).toEqual({ kind: "suggest", candidates: [{ menuItemId: "croq", score: 1, by: "exact" }] });
  });

  it("never auto-links an ambiguous name", () => {
    const twins = prepareDishes([
      { id: "a", name: "Café con leche", price: 1.8 },
      { id: "b", name: "cafe con leche", price: 2 },
    ]);
    const out = matchItem({ name: "Café con leche", price: 1.8 }, twins);
    expect(out.kind).toBe("suggest");
    expect(out.kind === "suggest" && out.candidates.map((c) => c.menuItemId).sort()).toEqual(["a", "b"]);
  });

  it("suggests a size variant's base dish, name first", () => {
    const out = matchItem({ name: "Burger — Grande", price: 15 }, dishes);
    expect(out.kind === "suggest" && out.candidates[0]).toMatchObject({ menuItemId: "burger", by: "fuzzy" });
  });

  it("uses price only to break a tie between equally good names", () => {
    const twins = prepareDishes([
      { id: "cheap", name: "Burger Grande", price: 9 },
      { id: "right", name: "Burger Grande", price: 15 },
    ]);
    const out = matchItem({ name: "Burger Grandes", price: 15 }, twins);
    expect(out.kind === "suggest" && out.candidates.map((c) => c.menuItemId)).toEqual(["right", "cheap"]);
  });

  it("suggests nothing for an unrelated name", () => {
    expect(matchItem({ name: "Agua mineral", price: 2 }, dishes)).toEqual({ kind: "suggest", candidates: [] });
  });
});

describe("import: the POS catalog is the menu", () => {
  beforeEach(async () => {
    await clearFirestore();
  });

  it("binding imports every product: exact names link, a confident AI match links, a doubtful one is asked, the rest become dishes", async () => {
    const { owner, dishes } = await connectedWithMenu();
    const l = await links(owner);
    expect(l.size).toBe(centro.length);

    expect(l.get("mock-var-croquetas")).toMatchObject({ status: "auto", matchedBy: "exact", source: "exact", menuItemId: dishes.croquetas.id, price: 8.5 });
    expect(l.get("mock-var-tortilla")).toMatchObject({ status: "auto", menuItemId: dishes.tortilla.id });
    // Two dishes with the same name: the AI (offline stand-in, 0.95) picks one.
    expect(l.get("mock-var-cafe")).toMatchObject({ status: "auto", matchedBy: "llm", source: "ai", confidence: 0.95 });
    expect([dishes.cafeA.id, dishes.cafeB.id]).toContain(l.get("mock-var-cafe")!.menuItemId);
    // "Burger — Grande" may be "Burger" (0.6): asked, with the AI's proposal first.
    for (const id of ["mock-var-burger-n", "mock-var-burger-g"]) {
      expect(l.get(id), id).toMatchObject({ status: "unmapped", menuItemId: null, confidence: 0.6 });
      expect(l.get(id)!.candidates[0], id).toMatchObject({ menuItemId: dishes.burger.id, by: "llm", score: 0.6 });
    }
    // No dish is it: a dish of its own, at the POS price, in the POS category's section.
    expect(l.get("mock-var-agua")).toMatchObject({ status: "auto", matchedBy: "import", source: null, menuItemId: imported("mock-var-agua") });
    expect(await dish(owner.rid, imported("mock-var-agua"))).toMatchObject({
      name: "Agua mineral",
      price: 2,
      section: "Bebidas",
      origin: "pos",
      priceSource: "pos",
      posPrice: { provider: "square", previous: null },
      beverage: true,
      active: true,
      recipe: [],
      targetMarginPct: 70,
    });
    // One dish per size, named "Item · Size".
    expect(await dish(owner.rid, imported("mock-var-ron-copa"))).toMatchObject({ name: "Ron Santa Teresa · Copa", price: 6.5 });
    expect(await dish(owner.rid, imported("mock-var-ron-chupito"))).toMatchObject({ name: "Ron Santa Teresa · Chupito", price: 3 });
    // Till keys and an open price that never sold: filtered, no dish.
    for (const id of ["mock-var-libre", "mock-var-17", "mock-var-34"]) {
      expect(l.get(id), id).toMatchObject({ status: "ignored", ignoredReason: "till_key", menuItemId: null });
      expect(await dish(owner.rid, imported(id)), id).toBeUndefined();
    }

    const card = await get("/integrations", owner.token);
    expect(card.body[0]).toMatchObject({ status: "active", pendingLinks: 2 }); // the two burger sizes
    // A second sync makes nothing new.
    const again = await sync(owner);
    // croquetas, tortilla, café, agua, queso, ron ×2
    expect(again.body).toMatchObject({ created: 0, dishes: 7, pending: 2, ignored: 3 });
  });

  it("an exact name links a listing dish and corrects its price to the POS's, recording the old one", async () => {
    const owner = await proOwner();
    const oreja = await seedMenuItem(owner.rid, { name: "Croquetas de jamón", price: 3, origin: "listing" });
    expect(await connect(owner)).toBe("connected");
    expect((await selectLocation(owner, "mock-loc-centro")).status).toBe(200);
    expect((await links(owner)).get("mock-var-croquetas")).toMatchObject({ status: "auto", menuItemId: oreja.id });
    const stored = await dish(owner.rid, oreja.id);
    expect(stored).toMatchObject({ price: 8.5, priceSource: "pos", posPrice: { provider: "square", previous: 3 }, origin: "listing" });
    expect(stored!.posPrice.at).toBeGreaterThan(0);
  });

  it("follows the POS: a rename keeps the dish, a new price overwrites it, a new product becomes a dish", async () => {
    const { owner, dishes } = await connectedWithMenu();
    await setCatalog([
      { ...centro.find((i) => i.externalId === "mock-var-croquetas")!, name: "Croquetas caseras de jamón", priceMinor: 900 },
      ...centro.filter((i) => i.externalId !== "mock-var-croquetas"),
      { externalId: "mock-var-flan", groupExternalId: "mock-item-flan", name: "Flan", priceMinor: 450, currency: "EUR" },
    ]);
    const res = await sync(owner);
    expect(res).toMatchObject({ status: 200, body: { created: 1 } });

    const l = await links(owner);
    expect(l.get("mock-var-croquetas")).toMatchObject({ name: "Croquetas caseras de jamón", price: 9, status: "auto", menuItemId: dishes.croquetas.id });
    expect(await dish(owner.rid, dishes.croquetas.id)).toMatchObject({ name: "Croquetas de Jamon", price: 9, posPrice: { previous: 8.5 } });
    expect(l.get("mock-var-flan")).toMatchObject({ status: "auto", matchedBy: "import" });
    expect(await dish(owner.rid, imported("mock-var-flan"))).toMatchObject({ name: "Flan", price: 4.5, section: null });
  });

  it("removed in the POS: its dish is archived — never while another live size sells as it — and comes back with it", async () => {
    const { owner, dishes } = await connectedWithMenu();
    // Both burger sizes on one dish (a link made before one dish per size).
    let l = await links(owner);
    await decide(owner, l.get("mock-var-burger-n")!, { action: "confirm", menuItemId: dishes.burger.id });
    await decide(owner, l.get("mock-var-burger-g")!, { action: "confirm", menuItemId: dishes.burger.id });

    const gone = ["mock-var-tortilla", "mock-var-ron-copa", "mock-var-burger-g"];
    await setCatalog(centro.filter((i) => !gone.includes(i.externalId)));
    expect((await sync(owner)).status).toBe(200);
    l = await links(owner);
    expect(l.get("mock-var-tortilla")).toMatchObject({ removed: true, status: "auto", menuItemId: dishes.tortilla.id });
    const tortilla = await dish(owner.rid, dishes.tortilla.id);
    expect(tortilla).toMatchObject({ active: false });
    expect(tortilla!.posArchivedAt).toBeGreaterThan(0);
    expect(await dish(owner.rid, imported("mock-var-ron-copa"))).toMatchObject({ active: false });
    expect(await dish(owner.rid, dishes.burger.id)).toMatchObject({ active: true }); // "Normal" still sells as it
    // The sizes disagreed (12 / 15): the dish kept its own price; now one size is left, it follows it.
    expect(await dish(owner.rid, dishes.burger.id)).toMatchObject({ price: 12, priceSource: "pos" });

    await setCatalog(centro);
    expect((await sync(owner)).status).toBe(200);
    const back = await dish(owner.rid, dishes.tortilla.id);
    expect(back).toMatchObject({ active: true });
    expect(back!.posArchivedAt).toBeUndefined();
    expect(await dish(owner.rid, imported("mock-var-ron-copa"))).toMatchObject({ active: true });
    // Two sizes, two prices again: the dish is the owner's to price.
    expect((await dish(owner.rid, dishes.burger.id))!.priceSource).toBeUndefined();
  });

  it("a dish the owner restored after its product left the POS stays on the menu", async () => {
    const { owner, dishes } = await connectedWithMenu();
    await setCatalog(centro.filter((i) => i.externalId !== "mock-var-tortilla"));
    await sync(owner);
    const t = (await dish(owner.rid, dishes.tortilla.id))!;
    const edit = { name: t.name, price: t.price, targetMarginPct: t.targetMarginPct, recipe: [], active: true };
    expect((await put(`/menu-items/${dishes.tortilla.id}`, owner.token, edit)).status).toBe(200);
    expect((await dish(owner.rid, dishes.tortilla.id))!.posArchivedAt).toBeUndefined();
    await sync(owner);
    expect(await dish(owner.rid, dishes.tortilla.id)).toMatchObject({ active: true });
  });

  it("concurrent and retried syncs create each dish once", async () => {
    const owner = await proOwner();
    expect(await connect(owner)).toBe("connected");
    expect((await selectLocation(owner, "mock-loc-centro")).status).toBe(200);
    const count = await dishCount(owner.rid);
    expect(count).toBe(centro.length - 3); // every product but the till keys

    const runs = await Promise.all([sync(owner), sync(owner), sync(owner)]);
    for (const r of runs) expect(r.status).toBe(200);
    expect(await dishCount(owner.rid)).toBe(count);

    // A retry after a crash that lost a link but kept its dish: relinked to the same dish.
    const ref = db().doc(`restaurants/${owner.rid}/posLinks/square_mock-var-agua`);
    await ref.update({ status: "unmapped", menuItemId: null, matchedBy: null });
    expect((await sync(owner)).status).toBe(200);
    expect((await links(owner)).get("mock-var-agua")).toMatchObject({ status: "auto", menuItemId: imported("mock-var-agua") });
    expect(await dishCount(owner.rid)).toBe(count);
  });

  it("an archived dish keeps its link (its sales wait); a dish turned into a prep sends its product back to the import", async () => {
    const { owner, dishes } = await connectedWithMenu();
    const c = dishes.croquetas;
    const edit = { name: c.name, price: 8.5, targetMarginPct: c.targetMarginPct, recipe: [] };
    await put(`/menu-items/${c.id}`, owner.token, { ...edit, active: false });
    expect((await links(owner)).get("mock-var-croquetas")).toMatchObject({ status: "auto", menuItemId: c.id });
    expect(await dish(owner.rid, imported("mock-var-croquetas"))).toBeUndefined();

    await put(`/menu-items/${c.id}`, owner.token, { ...edit, active: true, kind: "prep", yield: { qty: 1, unit: "kg" } });
    // Back to the import: the next sync (its AI first, on Pro) makes it a dish of its own.
    expect((await sync(owner)).status).toBe(200);
    expect((await links(owner)).get("mock-var-croquetas")).toMatchObject({ status: "auto", matchedBy: "import", menuItemId: imported("mock-var-croquetas") });
  });

  it("a different merchant's catalog starts empty — old links are archived by epoch", async () => {
    const { owner } = await connectedWithMenu();
    expect((await links(owner)).size).toBeGreaterThan(0);
    await connect(owner, { code: "mock:other-merchant" });
    expect((await links(owner)).size).toBe(0);
  });
});

describe("the owner's answers", () => {
  beforeEach(async () => {
    await clearFirestore();
  });

  it("'Sí, es el mismo' links it; 'No, son distintos' makes a dish of its own; a later sync keeps both", async () => {
    const { owner, dishes } = await connectedWithMenu();
    const l = await links(owner);
    expect((await decide(owner, l.get("mock-var-burger-n")!, { action: "confirm", menuItemId: dishes.burger.id })).body).toMatchObject({
      status: "confirmed",
      menuItemId: dishes.burger.id,
      matchedBy: "llm",
      source: "owner",
    });
    expect((await decide(owner, l.get("mock-var-burger-g")!, { action: "create" })).body).toMatchObject({
      status: "confirmed",
      matchedBy: "import",
      menuItemId: imported("mock-var-burger-g"),
    });
    expect(await dish(owner.rid, imported("mock-var-burger-g"))).toMatchObject({ name: "Burger · Grande", price: 15, section: "Principales" });

    expect((await sync(owner)).body).toMatchObject({ pending: 0, created: 0 });
    const after = await links(owner);
    expect(after.get("mock-var-burger-n")).toMatchObject({ status: "confirmed", menuItemId: dishes.burger.id });
    expect(after.get("mock-var-burger-g")).toMatchObject({ status: "confirmed", menuItemId: imported("mock-var-burger-g") });
  });

  it("'No es un plato' archives the dish the import made; 'Sí es un plato' brings it back", async () => {
    const { owner } = await connectedWithMenu();
    const agua = (await links(owner)).get("mock-var-agua")!;
    expect((await decide(owner, agua, { action: "ignore" })).body).toMatchObject({ status: "ignored", ignoredReason: null });
    expect(await dish(owner.rid, imported("mock-var-agua"))).toMatchObject({ active: false });
    // Back: it finds the dish the import had made (archived) and brings it back.
    expect((await decide(owner, agua, { action: "restore" })).body).toMatchObject({ menuItemId: imported("mock-var-agua") });
    expect(await dish(owner.rid, imported("mock-var-agua"))).toMatchObject({ active: true });
  });

  it("unlink: not that dish — the product becomes its own, the owner's dish stays", async () => {
    const { owner, dishes } = await connectedWithMenu();
    const croquetas = (await links(owner)).get("mock-var-croquetas")!;
    expect((await decide(owner, croquetas, { action: "unlink" })).body).toMatchObject({
      status: "confirmed",
      menuItemId: imported("mock-var-croquetas"),
    });
    expect(await dish(owner.rid, imported("mock-var-croquetas"))).toMatchObject({ name: "Croquetas de jamón", active: true });
    expect(await dish(owner.rid, dishes.croquetas.id)).toMatchObject({ active: true });
    expect((await post("/integrations/square/links/match", owner.token)).status).toBe(200);
    expect((await links(owner)).get("mock-var-croquetas")!.menuItemId).toBe(imported("mock-var-croquetas"));
  });

  it("refuses to link to a dish that doesn't exist or is inactive", async () => {
    const { owner, dishes } = await connectedWithMenu();
    const l = await links(owner);
    expect((await decide(owner, l.get("mock-var-burger-n")!, { action: "confirm", menuItemId: "nope" })).status).toBe(404);
    expect((await decide(owner, l.get("mock-var-burger-n")!, { action: "confirm", menuItemId: dishes.tortillaOld.id })).status).toBe(404);
    // A prep is never sold.
    const prep = await seedMenuItem(owner.rid, { name: "Fondo", kind: "prep", price: 0, yield: { qty: 1, unit: "L" } });
    expect((await decide(owner, l.get("mock-var-burger-n")!, { action: "confirm", menuItemId: prep.id })).status).toBe(404);
    const { body } = await get("/integrations/square/links", owner.token);
    const ids = body.dishes.map((d: { id: string }) => d.id);
    expect(ids).toContain(dishes.burger.id);
    expect(ids).not.toContain(dishes.tortillaOld.id);
    expect(ids).not.toContain(prep.id);
  });
});

describe("safety on real accounts", () => {
  beforeEach(async () => {
    await clearFirestore();
  });

  it("an empty or mostly missing catalog read removes nothing and archives no dish", async () => {
    const { owner, dishes } = await connectedWithMenu();
    await setCatalog([]);
    expect((await sync(owner)).status).toBe(200);
    expect([...(await links(owner)).values()].filter((l) => l.removed)).toHaveLength(0);
    expect(await dish(owner.rid, dishes.croquetas.id)).toMatchObject({ active: true });

    await setCatalog(centro.slice(0, 3)); // 9 of 12 missing: more than half
    expect((await sync(owner)).status).toBe(200);
    expect([...(await links(owner)).values()].filter((l) => l.removed)).toHaveLength(0);
    expect(await dish(owner.rid, imported("mock-var-agua"))).toMatchObject({ active: true });
  });

  it("a product re-created in the POS finds its archived dish (and recipe) instead of a new empty one", async () => {
    const { owner, dishes } = await connectedWithMenu();
    await setCatalog(centro.filter((i) => i.externalId !== "mock-var-croquetas"));
    await sync(owner);
    expect(await dish(owner.rid, dishes.croquetas.id)).toMatchObject({ active: false });

    const old = centro.find((i) => i.externalId === "mock-var-croquetas")!;
    await setCatalog([...centro.filter((i) => i.externalId !== "mock-var-croquetas"), { ...old, externalId: "mock-var-croquetas-2", groupExternalId: "mock-item-croquetas-2" }]);
    expect((await sync(owner)).body).toMatchObject({ created: 0 });
    expect((await links(owner)).get("mock-var-croquetas-2")).toMatchObject({ status: "auto", matchedBy: "exact", menuItemId: dishes.croquetas.id });
    const back = await dish(owner.rid, dishes.croquetas.id);
    expect(back).toMatchObject({ active: true });
    expect(back!.posArchivedAt).toBeUndefined();
    expect(await dish(owner.rid, imported("mock-var-croquetas-2"))).toBeUndefined();
  });

  it("a product priced in another currency than the base makes no dish and sets no price", async () => {
    const { owner, dishes } = await connectedWithMenu();
    await db().doc(`restaurants/${owner.rid}`).update({ currency: "USD" });
    await setCatalog([
      ...centro.map((i) => (i.externalId === "mock-var-croquetas" ? { ...i, priceMinor: 900 } : i)),
      { externalId: "mock-var-flan", groupExternalId: "mock-item-flan", name: "Flan", priceMinor: 450, currency: "EUR" },
    ]);
    expect((await sync(owner)).status).toBe(200);
    expect(await dish(owner.rid, dishes.croquetas.id)).toMatchObject({ price: 8.5 });
    expect((await links(owner)).get("mock-var-flan")!.status).toBe("unmapped");
    expect(await dish(owner.rid, imported("mock-var-flan"))).toBeUndefined();
  });

  it("an owner's decision and a sale's mark written during a sync survive it", async () => {
    const { owner } = await connectedWithMenu();
    // This sync changes two prices and has a slow AI call (offline "#ai-slow": 4 s).
    await setCatalog([
      ...centro.map((i) =>
        i.externalId === "mock-var-croquetas" ? { ...i, priceMinor: 900 } : i.externalId === "mock-var-tortilla" ? { ...i, priceMinor: 950 } : i,
      ),
      { externalId: "mock-var-tarta", groupExternalId: "mock-item-tarta", name: "Tarta #ai-slow", priceMinor: 500, currency: "EUR" },
    ]);
    const running = sync(owner);
    await new Promise((r) => setTimeout(r, 1500));
    // Meanwhile: the owner says the croquetas are not that dish, and a sale marks the tortilla.
    const croquetas = (await links(owner)).get("mock-var-croquetas")!;
    expect((await decide(owner, croquetas, { action: "unlink" })).status).toBe(200);
    await db().doc(`restaurants/${owner.rid}/posLinks/square_mock-var-tortilla`).update({ soldAt: 123 });
    expect((await running).status).toBe(200);

    const l = await links(owner);
    expect(l.get("mock-var-croquetas")).toMatchObject({ status: "confirmed", menuItemId: imported("mock-var-croquetas") });
    const tortilla = (await db().doc(`restaurants/${owner.rid}/posLinks/square_mock-var-tortilla`).get()).data()!;
    expect(tortilla).toMatchObject({ soldAt: 123, priceMinor: 950 });
  });

  it("an owner's tap decides that product only — products waiting for the AI keep waiting", async () => {
    const owner = await proOwner();
    await seedMenuItem(owner.rid, { name: "Especial de la casa", price: 12 });
    // Every product goes in one AI call that fails: they all wait (Pro: the next sync asks again).
    await setCatalog([...centro, { externalId: "mock-var-x", groupExternalId: "mock-item-x", name: "Plato #ai-fail", priceMinor: 500, currency: "EUR" }]);
    expect(await connect(owner)).toBe("connected");
    expect((await selectLocation(owner, "mock-loc-centro")).status).toBe(200);
    let l = await links(owner);
    expect(l.get("mock-var-agua")).toMatchObject({ status: "unmapped", candidates: [] });
    const created = await dishCount(owner.rid);

    // The owner answers one: "Croquetas" is a dish of its own.
    expect((await decide(owner, l.get("mock-var-croquetas")!, { action: "create" })).status).toBe(200);
    l = await links(owner);
    expect(l.get("mock-var-croquetas")).toMatchObject({ status: "confirmed", menuItemId: imported("mock-var-croquetas") });
    expect(l.get("mock-var-agua")).toMatchObject({ status: "unmapped" });
    expect(await dishCount(owner.rid)).toBe(created + 1);
  });
});

describe("POS catalog gating", () => {
  beforeEach(async () => {
    await clearFirestore();
  });

  it("read can list; edit decides; making a dish needs menu edit too; Free still imports", async () => {
    const { owner } = await connectedWithMenu();
    const reader = await member(owner, { integrations: "read" });
    const list = await api("/integrations/square/links", { token: reader, rid: owner.rid });
    expect(list.status).toBe(200);
    const burgerG = (await links(owner)).get("mock-var-burger-g")!;
    expect((await decide(owner, burgerG, { action: "ignore" }, reader)).status).toBe(403);

    // Every decision edits the menu (makes, archives or reprices a dish).
    const integrationsOnly = await member(owner, { integrations: "edit" });
    for (const body of [{ action: "create" }, { action: "unlink" }, { action: "restore" }, { action: "ignore" }, { action: "confirm", menuItemId: burgerG.candidates[0].menuItemId }]) {
      expect((await decide(owner, burgerG, body, integrationsOnly)).status, body.action).toBe(403);
    }
    const menuOnly = await member(owner, { menu: "edit" });
    expect((await decide(owner, burgerG, { action: "create" }, menuOnly)).status).toBe(403);
    expect((await api(`/integrations/square/links/${encodeURIComponent(burgerG.id)}`, { method: "PUT", rid: owner.rid, body: { action: "create" } })).status).toBe(401);
    const stranger = await proOwner();
    expect((await decide(owner, burgerG, { action: "create" }, stranger.token)).status).not.toBe(200);
    expect((await links(owner)).get("mock-var-burger-g")!.status).toBe("unmapped");

    const both = await member(owner, { integrations: "edit", menu: "edit" });
    expect((await decide(owner, burgerG, { action: "create" }, both)).status).toBe(200);
    // The old "apply POS price" action is gone: prices follow the POS on their own.
    expect((await decide(owner, burgerG, { action: "apply_price" })).status).toBe(400);

    await setPlan(owner.rid, "free");
    expect((await sync(owner)).status).toBe(200);
  });
});
