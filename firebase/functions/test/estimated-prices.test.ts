import { beforeEach, describe, expect, it } from "vitest";
import { api, clearFirestore, get, makeOwner, makeUserToken, post, seedMember, uniqueId } from "./helpers";

/**
 * Estimated prices before the first receipt (docs/prep-recipes.md
 * § Estimated prices): the recipe drafts carry a typical supplier price
 * per line, a new ingredient keeps it as `estUnitPrice`, and the listing
 * import says which currency the place's own prices are in. Mock model
 * (TEREMU_TEST_MOCKS): the offline drafts price their placeholder line.
 */
beforeEach(async () => {
  await clearFirestore();
});

const newOwner = () => {
  const uid = `owner-${uniqueId()}`;
  return makeOwner({ uid, email: `${uid}@example.com` });
};

const NO_PERMS = { triage: "none", menu: "none", pantry: "none", finance: "none", vendors: "none", integrations: "none", scan: false } as const;

describe("estimated prices", () => {
  it("POST /ingredients keeps the drafts' estimate next to a null price", async () => {
    const owner = await newOwner();
    const created = await post<{ id: string; lastUnitPrice: number | null; estUnitPrice?: number }>("/ingredients", owner.token, {
      name: "Ahi Tuna Loin",
      unit: "kg",
      category: "seafood",
      estUnitPrice: 22,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ lastUnitPrice: null, estUnitPrice: 22 });

    const list = await get<{ id: string; estUnitPrice?: number }[]>("/ingredients", owner.token, owner.rid);
    expect(list.body.find((i) => i.id === created.body.id)?.estUnitPrice).toBe(22);

    // No estimate sent: none stored.
    const plain = await post<Record<string, unknown>>("/ingredients", owner.token, { name: "Limes", unit: "kg", category: "produce" });
    expect(plain.status).toBe(201);
    expect(plain.body.estUnitPrice).toBeUndefined();

    // A nonsense estimate is refused like any other bad body.
    expect((await post("/ingredients", owner.token, { name: "Rice", unit: "kg", category: "dry", estUnitPrice: -3 })).status).toBe(400);
  });

  it("POST /ingredients: 401 without a token, 403 without pantry or menu edit", async () => {
    const owner = await newOwner();
    const body = { name: "Tofu", unit: "kg", category: "dry", estUnitPrice: 4.5 };
    expect((await post("/ingredients", undefined, body)).status).toBe(401);

    const uid = `reader-${uniqueId()}`;
    await seedMember(owner.rid, uid, { ...NO_PERMS, menu: "read", pantry: "read" });
    const reader = await makeUserToken({ uid, email: `${uid}@test.local` });
    expect((await post("/ingredients", reader, body, owner.rid)).status).toBe(403);
  });

  it("POST /menu/draft-recipes returns a priced line for a new ingredient", async () => {
    const owner = await newOwner();
    // Empty catalog: the mock proposes one new ingredient, priced.
    const res = await post<{ drafts: { dish: string; lines: { ingredientId: string | null; estPrice: number | null; estPriceUnit: string | null }[] }[] }>(
      "/menu/draft-recipes",
      owner.token,
      { dishes: ["Spicy Salmon Poke Bowl"] },
    );
    expect(res.status).toBe(200);
    const line = res.body.drafts[0].lines[0];
    expect(line.ingredientId).toBeNull();
    expect(line.estPrice).toBeGreaterThan(0);
    expect(line.estPriceUnit).toBe("kg");
  });

  it("POST /menu/draft-recipes: 401 without a token, 403 without menu edit", async () => {
    const owner = await newOwner();
    const body = { dishes: ["Tofu Poke Bowl"] };
    expect((await api("/menu/draft-recipes", { method: "POST", body })).status).toBe(401);

    const uid = `reader-${uniqueId()}`;
    await seedMember(owner.rid, uid, { ...NO_PERMS, menu: "read" });
    const reader = await makeUserToken({ uid, email: `${uid}@test.local` });
    expect((await post("/menu/draft-recipes", reader, body, owner.rid)).status).toBe(403);
  });

  it("a listing import says which currency the place's prices are in", async () => {
    const owner = await newOwner();
    const us = await post<{ id: string; currency: string | null }>("/listing/imports", owner.token, { placeId: "fake-ohana" }, owner.rid);
    expect(us.status).toBe(201);
    expect(us.body.currency).toBe("USD");

    // The Louisville menu is in dollars: the offline reader finds the bowls.
    await post(`/listing/imports/${us.body.id}/website`, owner.token, {}, owner.rid);
    const menu = await post<{ steps: { menu: { state: string; count?: number } } }>(`/listing/imports/${us.body.id}/menu`, owner.token, {}, owner.rid);
    expect(menu.status).toBe(200);
    expect(menu.body.steps.menu.count ?? 0).toBeGreaterThanOrEqual(6);

    const es = await post<{ currency: string | null }>("/listing/imports", owner.token, { placeId: "fake-faro" }, owner.rid);
    expect(es.body.currency).toBe("EUR");
  });
});
