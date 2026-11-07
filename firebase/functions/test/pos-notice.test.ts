import { beforeEach, describe, expect, it } from "vitest";
import { FieldValue } from "firebase-admin/firestore";
import { businessDayIn } from "@teremu/shared";
import { MOCK_CATALOG } from "../src/pos/providers/mock";
import type { PosCatalogItem } from "../src/pos/types";
import { api, clearFirestore, del, get, makeUserToken, post, put, seedMember, seedMenuItem, uniqueId, type Owner } from "./helpers";
import { connect, db, NO_PERMS, proOwner, selectLocation } from "./pos-helpers";

// The app-wide "POS products to confirm" notice (docs/pos.md §The notice):
// GET /me `posPending` = the review page's questions + asked section
// pairings, kept on the integration doc by every path that changes a link
// or a pairing; only for members who can answer (integrations:edit AND
// menu:edit); "Más tarde" per member until the next business day, back at
// once when more is waiting. Mock POS only.

type Link = {
  id: string;
  externalId: string;
  name: string;
  price: number | null;
  categoryId: string | null;
  status: string;
  candidates: { menuItemId: string }[];
  removed: boolean;
};
type Category = { id: string; name: string; section: string | null; confirmed: boolean };
type Pending = { provider: string; questions: number; sections: number } | null;

const centro = MOCK_CATALOG["mock-loc-centro"];
const setCatalog = (items: PosCatalogItem[]) => db().doc("posMockCatalog/mock-merchant").set({ items });
const me = async (token: string, rid?: string): Promise<Pending> => {
  const { status, body } = await get<{ posPending: Pending }>("/me", token, rid);
  expect(status).toBe(200);
  return body.posPending;
};
const dismiss = (token: string, seen: unknown, rid?: string) => put<{ posPending: Pending }>("/me/notices/pos-pending", token, seen, rid);
/** A third burger size, added to the mock catalog. "Doble" (five letters)
 * keeps the offline AI unsure (0.6) about the menu's "Burger": asked. */
const burgerDoble = (externalId: string, name = "Burger — Doble"): PosCatalogItem => ({
  ...centro.find((i) => i.externalId === "mock-var-burger-g")!,
  externalId,
  name,
  variationName: "Doble",
  priceMinor: 1800,
});
const linkPath = (l: Link) => `/integrations/square/links/${encodeURIComponent(l.id)}`;

/** What the review page counts, from its own response (PosLinksPage's
 * questions and asked sections) — the notice must always agree. */
async function page(owner: Owner) {
  const { status, body } = await get<{ links: Link[]; dishes: { id: string }[]; categories: Category[] }>("/integrations/square/links", owner.token);
  expect(status).toBe(200);
  const onMenu = new Set(body.dishes.map((d) => d.id));
  const live = body.links.filter((l) => !l.removed);
  const questions = live.filter(
    (l) => l.status === "unmapped" && (l.candidates.length > 0 ? onMenu.has(l.candidates[0].menuItemId) : l.price === null),
  );
  const used = new Set(live.filter((l) => l.status !== "ignored" && l.categoryId).map((l) => l.categoryId!));
  const sections = body.categories.filter((c) => used.has(c.id) && c.section && !c.confirmed);
  return {
    links: new Map(body.links.map((l) => [l.externalId, l])),
    categories: new Map(body.categories.map((c) => [c.name, c])),
    counts: { questions: questions.length, sections: sections.length },
  };
}

/** The notice, the Settings card and the page say the same thing. */
async function expectPending(owner: Owner, counts: { questions: number; sections: number }) {
  expect((await page(owner)).counts).toEqual(counts);
  const total = counts.questions + counts.sections;
  expect(await me(owner.token)).toEqual(total > 0 ? { provider: "square", ...counts } : null);
  const card = (await get<{ provider: string; pendingLinks: number }[]>("/integrations", owner.token)).body.find((i) => i.provider === "square");
  expect(card?.pendingLinks).toBe(total);
}

/** A Pro owner whose menu has a Burger in "Principales": the mock's two
 * burger sizes are asked (the offline AI: 0.6), "Principales" pairs with
 * the menu's own section (0.95) and Tapas / Bebidas / Extras are new names
 * next to it (0.6) — asked. The open price never sold: a till key. */
async function bound(): Promise<Owner> {
  const owner = await proOwner();
  await seedMenuItem(owner.rid, { name: "Burger", price: 12, section: "Principales" });
  expect(await connect(owner)).toBe("connected");
  expect((await selectLocation(owner, "mock-loc-centro")).status).toBe(200);
  return owner;
}

async function member(owner: Owner, perms: Partial<typeof NO_PERMS>): Promise<string> {
  const uid = `m-${uniqueId()}`;
  const email = `${uid}@test.local`;
  await seedMember(owner.rid, uid, { ...NO_PERMS, ...perms }, "member", email);
  return makeUserToken({ uid, email });
}

beforeEach(async () => {
  await clearFirestore();
});

describe("GET /me posPending", () => {
  it("is null before a POS is connected, and while a location is not bound yet", async () => {
    const owner = await proOwner();
    expect(await me(owner.token)).toBeNull();
    expect(await connect(owner)).toBe("connected");
    expect(await me(owner.token)).toBeNull();
  });

  it("counts the questions and the asked sections, like the review page and the Settings card", async () => {
    const owner = await bound();
    await expectPending(owner, { questions: 2, sections: 3 });
    const stored = (await db().doc(`restaurants/${owner.rid}/integrations/square`).get()).get("pending");
    expect(stored).toMatchObject({ epoch: 1, questions: 2, sections: 3 });
  });

  it("a connection reconciled before the count existed is counted on its first read, then stored", async () => {
    const owner = await bound();
    const integ = db().doc(`restaurants/${owner.rid}/integrations/square`);
    await integ.update({ pending: FieldValue.delete() });
    expect(await me(owner.token)).toEqual({ provider: "square", questions: 2, sections: 3 });
    expect((await integ.get()).get("pending")).toMatchObject({ epoch: 1, questions: 2, sections: 3 });
    // A count from another merchant's epoch is not this connection's.
    await integ.update({ pending: { epoch: 0, questions: 9, sections: 9, at: 0 } });
    expect(await me(owner.token)).toEqual({ provider: "square", questions: 2, sections: 3 });
  });

  it("follows every owner decision, category ignore / restore, a sync and a disconnect", async () => {
    const owner = await bound();
    let p = await page(owner);
    // "No, son distintos": one question fewer.
    expect((await put(linkPath(p.links.get("mock-var-burger-g")!), owner.token, { action: "create" })).status).toBe(200);
    await expectPending(owner, { questions: 1, sections: 3 });
    // "Ninguno es un plato" for Extras: its product is set aside, its pairing is no longer asked…
    const extras = p.categories.get("Extras")!;
    expect((await post(`/integrations/square/categories/${encodeURIComponent(extras.id)}/ignore`, owner.token)).status).toBe(200);
    await expectPending(owner, { questions: 1, sections: 2 });
    // …and "Recuperar categoría" asks it again.
    expect((await del(`/integrations/square/categories/${encodeURIComponent(extras.id)}/ignore`, owner.token)).status).toBe(200);
    await expectPending(owner, { questions: 1, sections: 3 });
    // A new product like a menu dish arrives with the next sync: one more question.
    await setCatalog([...centro, burgerDoble("mock-var-burger-doble")]);
    expect((await post("/integrations/square/catalog/sync", owner.token)).status).toBe(200);
    await expectPending(owner, { questions: 2, sections: 3 });
    // "Confirmar secciones": every asked pairing at once.
    p = await page(owner);
    const pairs = [...p.categories.values()].filter((c) => c.section && !c.confirmed).map((c) => ({ categoryId: c.id, section: c.section }));
    expect((await post("/integrations/square/categories/confirm", owner.token, { pairs })).status).toBe(200);
    await expectPending(owner, { questions: 2, sections: 0 });
    // Answered both ("Sí, es el mismo"): nothing left — the notice goes.
    for (const id of ["mock-var-burger-n", "mock-var-burger-doble"]) {
      const l = (await page(owner)).links.get(id)!;
      if (l.status !== "unmapped") continue; // the first answer may have settled the other
      const answer = l.candidates[0] ? { action: "confirm", menuItemId: l.candidates[0].menuItemId } : { action: "create" };
      expect((await put(linkPath(l), owner.token, answer)).status).toBe(200);
    }
    await expectPending(owner, { questions: 0, sections: 0 });
    // "No es este plato" on a linked one: it becomes a dish of its own, and
    // whatever that frees up, the notice agrees with the page.
    const normal = (await page(owner)).links.get("mock-var-burger-n")!;
    expect((await put(linkPath(normal), owner.token, { action: "unlink" })).status).toBe(200);
    await expectPending(owner, (await page(owner)).counts);
    // Disconnected: nothing to confirm.
    expect((await del("/integrations/square", owner.token)).status).toBe(200);
    expect(await me(owner.token)).toBeNull();
  });

  it("a product the AI could not answer waits — not a question — until it is asked", async () => {
    const owner = await bound();
    await setCatalog([...centro, burgerDoble("mock-var-burger-fail", "Burger #ai-fail — Doble")]);
    expect((await post("/integrations/square/catalog/sync", owner.token)).status).toBe(200);
    // The failed call: it waits for the next sync, the count agrees with the page.
    expect((await page(owner)).links.get("mock-var-burger-fail")).toMatchObject({ status: "unmapped" });
    await expectPending(owner, (await page(owner)).counts);
    // Past its tries it is asked (similar name) or created — the count follows either way.
    for (let i = 0; i < 3; i += 1) expect((await post("/integrations/square/catalog/sync", owner.token)).status).toBe(200);
    await expectPending(owner, (await page(owner)).counts);
  });

  it("only members who can answer see it: integrations:edit AND menu:edit", async () => {
    const owner = await bound();
    const both = await member(owner, { integrations: "edit", menu: "edit" });
    const posOnly = await member(owner, { integrations: "edit", menu: "read" });
    const menuOnly = await member(owner, { integrations: "read", menu: "edit" });
    expect(await me(both, owner.rid)).toEqual({ provider: "square", questions: 2, sections: 3 });
    expect(await me(posOnly, owner.rid)).toBeNull();
    expect(await me(menuOnly, owner.rid)).toBeNull();
    const seen = { provider: "square", questions: 2, sections: 3 };
    expect((await dismiss(posOnly, seen, owner.rid)).status).toBe(403);
    expect((await dismiss(menuOnly, seen, owner.rid)).status).toBe(403);
    expect((await api("/me/notices/pos-pending", { method: "PUT", body: seen })).status).toBe(401);
    // The count alone (what the review page re-reads after each answer): same gate.
    expect((await get("/me/notices/pos-pending", both, owner.rid)).body).toEqual({ posPending: seen });
    expect((await get("/me/notices/pos-pending", posOnly, owner.rid)).body).toEqual({ posPending: null });
    expect((await get("/me/notices/pos-pending")).status).toBe(401);
  });

  it("another restaurant's owner never sees or puts off this one's notice", async () => {
    const owner = await bound();
    const stranger = await proOwner();
    // A header naming a restaurant they are not a member of falls back to
    // their own (tenancy.ts): nothing connected there, nothing to see.
    expect((await get("/me/notices/pos-pending", stranger.token, owner.rid)).body).toEqual({ posPending: null });
    expect(await me(stranger.token, owner.rid)).toBeNull();
    expect((await dismiss(stranger.token, { provider: "square", questions: 2, sections: 3 }, owner.rid)).body).toEqual({ posPending: null });
    expect(await me(owner.token)).toEqual({ provider: "square", questions: 2, sections: 3 });
  });
});

describe("PUT /me/notices/pos-pending (Más tarde)", () => {
  it("hides it for that member until the next business day; others still see it", async () => {
    const owner = await bound();
    const other = await member(owner, { integrations: "edit", menu: "edit" });
    const res = await dismiss(owner.token, { provider: "square", questions: 2, sections: 3 });
    expect(res.status).toBe(200);
    expect(res.body.posPending).toBeNull();
    expect(await me(owner.token)).toBeNull();
    expect(await me(other, owner.rid)).toEqual({ provider: "square", questions: 2, sections: 3 });
    // Stored server-side, per member, on today's business day (the POS's zone, 04:00 cutoff).
    const notice = (await db().doc(`restaurants/${owner.rid}/memberNotices/${await uidOf(owner)}`).get()).get("posPending");
    const zone = ((await db().doc(`restaurants/${owner.rid}`).get()).get("timezone") as string | undefined) || "Europe/Madrid";
    expect(notice).toEqual({ provider: "square", day: businessDayIn(Date.now(), zone, "04:00"), questions: 2, sections: 3 });
    // Fewer waiting (an answer elsewhere) keeps it hidden.
    const p = await page(owner);
    expect((await put(linkPath(p.links.get("mock-var-burger-g")!), owner.token, { action: "create" })).status).toBe(200);
    expect(await me(owner.token)).toBeNull();
    // The next business day it is back.
    await db().doc(`restaurants/${owner.rid}/memberNotices/${await uidOf(owner)}`).set({ posPending: { ...notice, day: "2000-01-01" } }, { merge: true });
    expect(await me(owner.token)).toEqual({ provider: "square", questions: 1, sections: 3 });
  });

  it("comes back at once when more is waiting than when it was put off", async () => {
    const owner = await bound();
    expect((await dismiss(owner.token, { provider: "square", questions: 2, sections: 3 })).body.posPending).toBeNull();
    await setCatalog([...centro, burgerDoble("mock-var-burger-doble")]);
    expect((await post("/integrations/square/catalog/sync", owner.token)).status).toBe(200);
    expect(await me(owner.token)).toEqual({ provider: "square", questions: 3, sections: 3 });
    // Put off with what the member SAW: a count that grew meanwhile shows at once.
    expect((await dismiss(owner.token, { provider: "square", questions: 2, sections: 3 })).body.posPending).toEqual({
      provider: "square",
      questions: 3,
      sections: 3,
    });
  });

  it("refuses a malformed body", async () => {
    const owner = await bound();
    expect((await dismiss(owner.token, { provider: "square", questions: -1, sections: 0 })).status).toBe(400);
    expect((await dismiss(owner.token, { provider: "toast", questions: 1, sections: 0 })).status).toBe(400);
    expect((await dismiss(owner.token, { provider: "square", questions: 1, sections: 0, extra: true })).status).toBe(400);
  });
});

/** The owner's uid, as the server sees it (the token's subject). */
async function uidOf(owner: Owner): Promise<string> {
  const snap = await db().collection(`restaurants/${owner.rid}/members`).where("role", "==", "owner").limit(1).get();
  return snap.docs[0].id;
}
