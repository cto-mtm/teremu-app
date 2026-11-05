import { FieldValue } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { POS_PROVIDERS, type PosProvider } from "../models.js";
import { RequestError } from "../pipeline.js";
import { taxSettingFor } from "../countries/index.js";
import { isBeverageCategory } from "./categories.js";
import { markAllDaysDirty } from "./days.js";
import { llmSuggestions, matchItem, prepareDishes, type Candidate, type MatchDish } from "./matching.js";
import { menuPriceMinor, toMajor, type PriceTaxes } from "./money.js";
import { connectedIntegration, db, integrationRef, withCredentials, type IntegrationDoc } from "./store.js";
import type { PosCatalogItem } from "./types.js";

/**
 * The link table — "menu marriage" (docs/pos.md §The link table). One
 * doc per POS catalog item, keyed by provider + external id (stable
 * across renames):
 *
 *   restaurants/{rid}/posLinks/{provider}_{externalId}
 *
 * A link counts only under the integration's current epoch: a different
 * merchant's links are archived simply by no longer matching the query.
 * Every write goes through `writeLinks` — the single place Phase 3 hooks
 * "mapping changed → mark business days dirty".
 */

export type LinkStatus = "unmapped" | "auto" | "confirmed" | "ignored";
export type MatchedBy = "exact" | "fuzzy" | "llm" | "manual";

export interface LinkDoc {
  provider: PosProvider;
  epoch: number;
  externalId: string;
  groupExternalId: string;
  externalName: string;
  /** The provider's price for this location, as the POS stores it. Read
   * through `priceOf`, which puts it in the restaurant's CURRENT menu
   * convention — so a Settings change to "prices include tax" applies at
   * once, without a catalog sync. */
  priceMinor: number | null;
  /** How the POS taxes `priceMinor` (null/absent = it doesn't say). */
  priceTaxes?: PriceTaxes | null;
  currency: string;
  /** The POS category (absent on links stored before categories). */
  category?: { externalId: string; name: string } | null;
  status: LinkStatus;
  menuItemId: string | null;
  matchedBy: MatchedBy | null;
  candidates: Candidate[];
  /** The owner unlinked it: keep suggesting, never auto-link it again. */
  noAuto: boolean;
  /** Gone from the POS catalog. Kept — past sales still point at it. */
  removedAt: number | null;
  firstSeenAt: number;
  updatedAt: number;
}

export interface MatchSummary {
  items: number;
  linked: number;
  pending: number;
}

export const linksCol = (rid: string) => db().collection(`restaurants/${rid}/posLinks`);
export const linkIdFor = (provider: PosProvider, externalId: string): string =>
  `${provider}_${externalId.replace(/\//g, "%2F")}`;

/** Major units, in the menu convention `inclusive` names (money.ts). */
const priceOf = (l: LinkDoc, inclusive: boolean): number | null => {
  const minor = menuPriceMinor(l.priceMinor, l.priceTaxes ?? undefined, inclusive);
  return minor === null ? null : toMajor(minor, l.currency);
};

/** Order-independent equality for Firestore-shaped data: a doc read back
 * from Firestore does not keep the key order it was written with. */
const stable = (x: unknown): string =>
  JSON.stringify(x, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );

/** The menu-price convention the restaurant's margins use — resolved by
 * the same function `GET /me` and the assistant use (countries/index.ts).
 * Read here rather than passed in: the daily sync, the poll's catalog
 * refresh and the post-dish-save re-match have no request context. */
async function pricesIncludeTax(rid: string): Promise<boolean> {
  const snap = await db().doc(`restaurants/${rid}`).get();
  const inclusive = snap.get("pricesIncludeTax");
  const rate = snap.get("salesTaxRate");
  return taxSettingFor((snap.get("country") as string | undefined) ?? null, {
    pricesIncludeTax: typeof inclusive === "boolean" ? inclusive : null,
    salesTaxRate: typeof rate === "number" ? rate : null,
  }).pricesIncludeTax;
}

const linked = (l: LinkDoc): boolean => l.status === "auto" || l.status === "confirmed";
export const isLinked = linked;

// ── Categories ──────────────────────────────────────────────────────

/**
 * One doc per POS category the catalog uses (docs/pos.md §Categories):
 *
 *   restaurants/{rid}/posCategories/{provider}_{externalId}
 *
 * It holds the drinks tag: set by the name rule (`categories.ts`) until
 * the owner flips it on the review page (`beverageBy: "owner"`), which
 * the rule never overrides again. The tag reaches revenue through the
 * dishes: every dish linked from a drinks category carries
 * `beverage: true` (`retagDishes`), and revenue lines name dishes.
 * `ignored`: the owner ignored the whole category — products that join
 * it later are ignored on arrival, until they restore it.
 */
export interface CategoryDoc {
  provider: PosProvider;
  epoch: number;
  externalId: string;
  name: string;
  parents: string[];
  beverage: boolean;
  beverageBy: "rule" | "owner";
  ignored?: boolean;
  updatedAt: number;
}

export interface CategoryView {
  id: string;
  name: string;
  beverage: boolean;
  beverageBy: "rule" | "owner";
  ignored: boolean;
}

/** The review page's bucket for items the POS has no category for. The
 * app uses the same wire constant (PosLinksPage `NO_CATEGORY`). */
export const NO_CATEGORY = "none";

export const categoriesCol = (rid: string) => db().collection(`restaurants/${rid}/posCategories`);
const categoryIdOf = (provider: PosProvider, l: Pick<LinkDoc, "category">): string =>
  l.category ? linkIdFor(provider, l.category.externalId) : NO_CATEGORY;

async function currentCategories(rid: string, provider: PosProvider, epoch: number): Promise<Map<string, CategoryDoc>> {
  const snap = await categoriesCol(rid).where("provider", "==", provider).where("epoch", "==", epoch).get();
  return new Map(snap.docs.map((d) => [d.id, d.data() as CategoryDoc]));
}

/** Upsert the categories this catalog pull saw; returns them all. A
 * rename re-runs the rule unless the owner already decided. Only real
 * changes are written (and bump `updatedAt`). */
async function syncCategories(
  rid: string,
  provider: PosProvider,
  epoch: number,
  items: PosCatalogItem[],
): Promise<{ categories: Map<string, CategoryDoc>; changed: number }> {
  const categories = await currentCategories(rid, provider, epoch);
  const now = Date.now();
  const changed = new Map<string, CategoryDoc>();
  const seen = new Set<string>();
  for (const item of items) {
    const c = item.category;
    if (!c) continue;
    const id = linkIdFor(provider, c.externalId);
    if (seen.has(id)) continue;
    seen.add(id);
    const prev = categories.get(id);
    const byOwner = prev?.beverageBy === "owner";
    const beverage = byOwner ? prev.beverage : isBeverageCategory(c);
    const same =
      prev &&
      prev.name === c.name &&
      stable(prev.parents) === stable(c.parents) &&
      prev.beverage === beverage &&
      prev.beverageBy === (byOwner ? "owner" : "rule");
    if (same) continue;
    const next: CategoryDoc = {
      provider,
      epoch,
      externalId: c.externalId,
      name: c.name,
      parents: c.parents,
      beverage,
      beverageBy: byOwner ? "owner" : "rule",
      ignored: prev?.ignored ?? false,
      updatedAt: now,
    };
    changed.set(id, next);
    categories.set(id, next);
  }
  const entries = [...changed];
  for (let i = 0; i < entries.length; i += 400) {
    const batch = db().batch();
    for (const [id, doc] of entries.slice(i, i + 400)) batch.set(categoriesCol(rid).doc(id), doc);
    await batch.commit();
  }
  return { categories, changed: changed.size };
}

/**
 * Carry the drinks tag onto the dishes: a dish linked from any live item
 * in a drinks category is a drink (`beverage: true`); one whose linked
 * items are all in other categories is not (`false`); one no longer linked
 * from any categorized item loses the tag (field removed). `links` is the
 * caller's current view (no re-read); `only` limits the work to the dishes
 * a single link change touched.
 */
async function retagDishes(
  rid: string,
  provider: PosProvider,
  links: Map<string, LinkDoc>,
  categories: Map<string, CategoryDoc>,
  only?: Set<string>,
): Promise<void> {
  const want = new Map<string, boolean>();
  for (const l of links.values()) {
    if (l.removedAt !== null || !linked(l) || !l.menuItemId || !l.category) continue;
    if (only && !only.has(l.menuItemId)) continue;
    const cat = categories.get(categoryIdOf(provider, l));
    if (!cat) continue;
    want.set(l.menuItemId, (want.get(l.menuItemId) ?? false) || cat.beverage);
  }
  const dishes = db().collection(`restaurants/${rid}/menuItems`);
  // Tagged dishes the links no longer vouch for.
  const stale = only
    ? [...only].filter((id) => !want.has(id))
    : (await dishes.where("beverage", "==", true).get()).docs.map((d) => d.id).filter((id) => !want.has(id));
  const ids = [...new Set([...want.keys(), ...stale])];
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const snaps = await db().getAll(...chunk.map((id) => dishes.doc(id)));
    const batch = db().batch();
    let writes = 0;
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const beverage = want.get(snap.id);
      const current = snap.get("beverage") as boolean | undefined;
      if (beverage === undefined) {
        if (current === undefined) continue;
        batch.update(snap.ref, { beverage: FieldValue.delete() });
      } else {
        if (current === beverage) continue;
        batch.update(snap.ref, { beverage });
      }
      writes += 1;
    }
    if (writes > 0) await batch.commit();
  }
}

export async function currentLinks(rid: string, provider: PosProvider, epoch: number): Promise<Map<string, LinkDoc>> {
  // Two equality filters — served by single-field indexes, no composite needed.
  const snap = await linksCol(rid).where("provider", "==", provider).where("epoch", "==", epoch).get();
  return new Map(snap.docs.map((d) => [d.id, d.data() as LinkDoc]));
}

async function activeDishes(rid: string): Promise<MatchDish[]> {
  const snap = await db().collection(`restaurants/${rid}/menuItems`).where("active", "==", true).get();
  return snap.docs
    .filter((d) => d.get("kind") !== "prep") // preps are never sold
    .map((d) => ({ id: d.id, name: d.get("name") as string, price: (d.get("price") as number) ?? 0 }));
}

function summarize(links: Iterable<LinkDoc>): MatchSummary {
  const live = [...links].filter((l) => l.removedAt === null);
  return {
    items: live.length,
    linked: live.filter(linked).length,
    pending: live.filter((l) => l.status === "unmapped").length,
  };
}

const mappingKey = (l: LinkDoc): string => JSON.stringify([l.status, l.menuItemId, l.matchedBy, l.candidates, l.noAuto]);

/** Which dish a link sells as — the only part of a link that changes what
 * a past sale is attributed to. (Unmapped and ignored both land in the
 * unattributed bucket, so moving between them changes nothing.) */
const attributionOf = (l: LinkDoc | undefined): string => (l && linked(l) && l.menuItemId ? l.menuItemId : "");

/**
 * Persist changed links (≤400 ops per batch). THE write path for links —
 * and therefore the one place "mapping changed → business days dirty"
 * lives: if any link's attribution changed, every day with POS data is
 * marked stale and the projector re-attributes history (docs/pos.md
 * §Projection). Doing it here means no caller can forget.
 */
async function writeLinks(rid: string, changed: Map<string, LinkDoc>): Promise<void> {
  const now = Date.now();
  const entries = [...changed];
  let reattribute = false;
  for (let i = 0; i < entries.length; i += 400) {
    const chunk = entries.slice(i, i + 400);
    const olds = await db().getAll(...chunk.map(([id]) => linksCol(rid).doc(id)));
    const batch = db().batch();
    chunk.forEach(([id, link], n) => {
      if (attributionOf(olds[n].data() as LinkDoc | undefined) !== attributionOf(link)) reattribute = true;
      batch.set(linksCol(rid).doc(id), { ...link, updatedAt: now });
    });
    await batch.commit();
  }
  if (reattribute && entries.length > 0) await markAllDaysDirty(rid, entries[0][1].provider);
}

/**
 * Run the matcher over every eligible link; returns only the ones whose
 * mapping changed. Eligible = live, not ignored. A linked dish that is
 * gone or inactive sends its link back to the queue (otherwise its sales
 * would silently vanish from margins — `expandUsage` drops unknown ids).
 */
async function applyMatching(
  links: Map<string, LinkDoc>,
  dishes: MatchDish[],
  opts: { llm: boolean; inclusive: boolean },
): Promise<Map<string, LinkDoc>> {
  const prepared = prepareDishes(dishes);
  const active = new Set(dishes.map((d) => d.id));
  const next = new Map<string, LinkDoc>();
  const residue: string[] = [];

  for (const [id, link] of links) {
    if (link.removedAt !== null || link.status === "ignored") continue;
    let l = link;
    if (linked(l) && !(l.menuItemId && active.has(l.menuItemId))) {
      l = { ...l, status: "unmapped", menuItemId: null, matchedBy: null };
    }
    if (l.status === "unmapped") {
      const outcome = matchItem({ name: l.externalName, price: priceOf(l, opts.inclusive) }, prepared, !l.noAuto);
      if (outcome.kind === "auto") {
        l = { ...l, status: "auto", menuItemId: outcome.menuItemId, matchedBy: "exact", candidates: [] };
      } else {
        // A cheap re-run (no LLM) must not erase the LLM's earlier hints.
        const keptLlm = l.candidates.filter((c) => c.by === "llm" && active.has(c.menuItemId));
        l = { ...l, candidates: outcome.candidates.length > 0 ? outcome.candidates : keptLlm };
        if (l.candidates.length === 0) residue.push(id);
      }
    }
    next.set(id, l);
  }

  if (opts.llm && residue.length > 0) {
    const hints = await llmSuggestions(
      residue.map((id) => next.get(id)!.externalName),
      dishes,
    );
    for (const [i, menuItemId] of hints) {
      const id = residue[i];
      next.set(id, { ...next.get(id)!, candidates: [{ menuItemId, score: 0.5, by: "llm" }] });
    }
  }

  return new Map([...next].filter(([id, l]) => mappingKey(l) !== mappingKey(links.get(id)!)));
}

/**
 * Pull the location's catalog and reconcile the link table: new items
 * enter the queue (or go straight to Ignored when their category is
 * ignored), renames refresh the name (the link survives — it is keyed by
 * id), items gone from the POS are marked removed (kept), then the
 * matcher runs. Price changes just update `priceMinor`; drift vs the dish
 * price is shown by the review page.
 */
export async function syncCatalog(
  rid: string,
  provider: PosProvider,
  opts: { llm: boolean } = { llm: true },
): Promise<MatchSummary> {
  const integ = await connectedIntegration(rid, provider);
  const location = integ.locationExternalId;
  if (integ.status !== "active" || !location) throw new RequestError("no_location", 409);
  const items = await withCredentials(integ.connectionId, (c, adapter) => adapter.fetchCatalog(c, location));
  const inclusive = await pricesIncludeTax(rid);
  const { categories, changed: categoriesChanged } = await syncCategories(rid, provider, integ.epoch, items);

  const existing = await currentLinks(rid, provider, integ.epoch);
  const now = Date.now();
  const merged = new Map(existing);
  const changed = new Map<string, LinkDoc>();
  const seen = new Set<string>();

  for (const item of items) {
    const id = linkIdFor(provider, item.externalId);
    seen.add(id);
    const prev = existing.get(id);
    const catalog = {
      groupExternalId: item.groupExternalId,
      externalName: item.name,
      priceMinor: item.priceMinor,
      priceTaxes: item.priceTaxes ?? null,
      currency: item.currency,
      category: item.category ? { externalId: item.category.externalId, name: item.category.name } : null,
      removedAt: null,
    };
    const ignoredCategory = item.category ? categories.get(linkIdFor(provider, item.category.externalId))?.ignored === true : false;
    const next: LinkDoc = prev
      ? { ...prev, ...catalog }
      : {
          provider,
          epoch: integ.epoch,
          externalId: item.externalId,
          ...catalog,
          status: ignoredCategory ? "ignored" : "unmapped",
          menuItemId: null,
          matchedBy: null,
          candidates: [],
          noAuto: false,
          firstSeenAt: now,
          updatedAt: now,
        };
    if (!prev || stable({ ...prev, ...catalog }) !== stable(prev)) changed.set(id, next);
    merged.set(id, next);
  }
  for (const [id, prev] of existing) {
    if (seen.has(id) || prev.removedAt !== null) continue;
    const next = { ...prev, removedAt: now };
    changed.set(id, next);
    merged.set(id, next);
  }

  for (const [id, l] of await applyMatching(merged, await activeDishes(rid), { ...opts, inclusive })) {
    changed.set(id, l);
    merged.set(id, l);
  }
  await writeLinks(rid, changed);
  if (changed.size > 0 || categoriesChanged > 0) await retagDishes(rid, provider, merged, categories);
  await integrationRef(rid, provider).update({ catalogSyncedAt: now });
  return summarize(merged.values());
}

/** Re-run the matcher over stored links (no provider call). */
export async function rematch(rid: string, provider: PosProvider, opts: { llm: boolean }): Promise<MatchSummary> {
  const integ = await connectedIntegration(rid, provider);
  const links = await currentLinks(rid, provider, integ.epoch);
  const changed = await applyMatching(links, await activeDishes(rid), { ...opts, inclusive: await pricesIncludeTax(rid) });
  await writeLinks(rid, changed);
  const merged = new Map([...links, ...changed]);
  if (changed.size > 0) await retagDishes(rid, provider, merged, await currentCategories(rid, provider, integ.epoch));
  return summarize(merged.values());
}

/** After a dish is created, renamed or (de)activated: re-match every
 * connected POS so new dishes pick up their links and removed ones
 * release theirs. Cheap tiers only; never fails the dish save. */
export async function rematchAfterMenuChange(rid: string): Promise<void> {
  await Promise.all(
    POS_PROVIDERS.map(async (provider) => {
      const integ = (await integrationRef(rid, provider).get()).data() as IntegrationDoc | undefined;
      if (!integ?.connectionId || integ.status !== "active") return;
      try {
        await rematch(rid, provider, { llm: false });
      } catch (err) {
        logger.warn("POS rematch after menu change failed", { rid, provider, err });
      }
    }),
  );
}

// ── Review queue ────────────────────────────────────────────────────

export type LinkAction =
  | { action: "confirm"; menuItemId: string }
  | { action: "ignore" }
  | { action: "unlink" }
  | { action: "apply_price" };

export interface LinkView {
  id: string;
  externalId: string;
  groupExternalId: string;
  name: string;
  /** Major units of the restaurant's base currency, in its menu
   * convention (tax-inclusive or not); null = open price. */
  price: number | null;
  /** `CategoryView.id`; null = the POS has no category for it. */
  categoryId: string | null;
  status: LinkStatus;
  menuItemId: string | null;
  matchedBy: MatchedBy | null;
  candidates: Candidate[];
  removed: boolean;
}

const viewOf = (id: string, l: LinkDoc, inclusive: boolean): LinkView => ({
  id,
  externalId: l.externalId,
  groupExternalId: l.groupExternalId,
  name: l.externalName,
  price: priceOf(l, inclusive),
  categoryId: l.category ? categoryIdOf(l.provider, l) : null,
  status: l.status,
  menuItemId: l.menuItemId,
  matchedBy: l.matchedBy,
  candidates: l.candidates,
  removed: l.removedAt !== null,
});

const categoryViewOf = (id: string, c: CategoryDoc): CategoryView => ({
  id,
  name: c.name,
  beverage: c.beverage,
  beverageBy: c.beverageBy,
  ignored: c.ignored === true,
});

/** The queue plus the dishes it maps to — mapping needs dish names, and
 * an integrations-only member may not be able to read the menu itself —
 * and the categories its items are in. */
export async function listLinks(
  rid: string,
  provider: PosProvider,
): Promise<{ links: LinkView[]; dishes: MatchDish[]; categories: CategoryView[] }> {
  const integ = (await integrationRef(rid, provider).get()).data() as IntegrationDoc | undefined;
  if (!integ) return { links: [], dishes: [], categories: [] };
  const [links, dishes, categories, inclusive] = await Promise.all([
    currentLinks(rid, provider, integ.epoch),
    activeDishes(rid),
    currentCategories(rid, provider, integ.epoch),
    pricesIncludeTax(rid),
  ]);
  const used = new Set([...links.values()].map((l) => categoryIdOf(provider, l)));
  return {
    links: [...links].map(([id, l]) => viewOf(id, l, inclusive)).sort((a, b) => a.name.localeCompare(b.name)),
    dishes: dishes.sort((a, b) => a.name.localeCompare(b.name)),
    categories: [...categories]
      .filter(([id]) => used.has(id))
      .map(([id, c]) => categoryViewOf(id, c))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

async function categoryFor(rid: string, provider: PosProvider, epoch: number, categoryId: string): Promise<CategoryDoc> {
  const cat = (await categoriesCol(rid).doc(categoryId).get()).data() as CategoryDoc | undefined;
  if (!cat || cat.provider !== provider || cat.epoch !== epoch) throw new RequestError("category_not_found", 404);
  return cat;
}

/** The owner says whether a POS category is drinks. Their call wins over
 * the name rule from now on, and the dishes linked from it follow. */
export async function setCategoryBeverage(
  rid: string,
  provider: PosProvider,
  categoryId: string,
  beverage: boolean,
): Promise<CategoryView> {
  const integ = await connectedIntegration(rid, provider);
  const cat = await categoryFor(rid, provider, integ.epoch, categoryId);
  const next: CategoryDoc = { ...cat, beverage, beverageBy: "owner", updatedAt: Date.now() };
  await categoriesCol(rid).doc(categoryId).set(next);
  const [links, categories] = await Promise.all([
    currentLinks(rid, provider, integ.epoch),
    currentCategories(rid, provider, integ.epoch),
  ]);
  await retagDishes(rid, provider, links, categories);
  return categoryViewOf(categoryId, next);
}

/** "Ignore category": every still-unlinked product in it (modifiers sold
 * as items, retail, fees) goes to Ignored in one tap, and so does any
 * product that joins it later. Linked ones stay. `restore` undoes it:
 * the category's ignored products go back to the queue and are matched. */
export async function ignoreCategory(
  rid: string,
  provider: PosProvider,
  categoryId: string,
  restore = false,
): Promise<{ ignored: number; restored: number }> {
  const integ = await connectedIntegration(rid, provider);
  if (categoryId !== NO_CATEGORY) {
    const cat = await categoryFor(rid, provider, integ.epoch, categoryId);
    if ((cat.ignored === true) !== !restore) {
      await categoriesCol(rid).doc(categoryId).set({ ...cat, ignored: !restore, updatedAt: Date.now() });
    }
  }
  const links = await currentLinks(rid, provider, integ.epoch);
  let changed = new Map<string, LinkDoc>();
  for (const [id, l] of links) {
    if (l.removedAt !== null || categoryIdOf(provider, l) !== categoryId) continue;
    if (!restore && l.status === "unmapped") {
      changed.set(id, { ...l, status: "ignored", menuItemId: null, matchedBy: null, candidates: [] });
    } else if (restore && l.status === "ignored") {
      changed.set(id, { ...l, status: "unmapped", menuItemId: null, matchedBy: null, candidates: [] });
    }
  }
  const count = changed.size;
  if (restore && count > 0) {
    // Back in the queue: give them the matcher's suggestions right away.
    const matched = await applyMatching(changed, await activeDishes(rid), { llm: false, inclusive: await pricesIncludeTax(rid) });
    changed = new Map([...changed, ...matched]);
  }
  await writeLinks(rid, changed);
  if (restore && [...changed.values()].some(linked)) {
    await retagDishes(rid, provider, new Map([...links, ...changed]), await currentCategories(rid, provider, integ.epoch));
  }
  return restore ? { ignored: 0, restored: count } : { ignored: count, restored: 0 };
}

/** Queue size for the Settings card — an aggregation, not a full read. */
export async function pendingLinkCount(rid: string, provider: PosProvider, epoch: number): Promise<number> {
  const agg = await linksCol(rid)
    .where("provider", "==", provider)
    .where("epoch", "==", epoch)
    .where("status", "==", "unmapped")
    .where("removedAt", "==", null)
    .count()
    .get();
  return agg.data().count;
}

/** The owner's decision on one link. Confirm and ignore are never
 * revisited by the matcher; unlink sends it back to the queue for good
 * (suggested, never auto-linked again). */
export async function updateLink(rid: string, provider: PosProvider, linkId: string, body: LinkAction): Promise<LinkView> {
  const integ = await connectedIntegration(rid, provider);
  const link = (await linksCol(rid).doc(linkId).get()).data() as LinkDoc | undefined;
  if (!link || link.provider !== provider || link.epoch !== integ.epoch) throw new RequestError("link_not_found", 404);
  const inclusive = await pricesIncludeTax(rid);

  let next: LinkDoc;
  switch (body.action) {
    case "confirm": {
      const dish = await db().doc(`restaurants/${rid}/menuItems/${body.menuItemId}`).get();
      if (!dish.exists || dish.get("active") !== true || dish.get("kind") === "prep") {
        throw new RequestError("dish_not_found", 404);
      }
      const by =
        link.menuItemId === body.menuItemId
          ? link.matchedBy
          : link.candidates.find((c) => c.menuItemId === body.menuItemId)?.by;
      next = { ...link, status: "confirmed", menuItemId: body.menuItemId, matchedBy: by ?? "manual", candidates: [] };
      break;
    }
    case "ignore":
      next = { ...link, status: "ignored", menuItemId: null, matchedBy: null, candidates: [] };
      break;
    case "unlink": {
      const outcome = matchItem(
        { name: link.externalName, price: priceOf(link, inclusive) },
        prepareDishes(await activeDishes(rid)),
        false,
      );
      next = {
        ...link,
        status: "unmapped",
        menuItemId: null,
        matchedBy: null,
        noAuto: true,
        candidates: outcome.kind === "suggest" ? outcome.candidates : [],
      };
      break;
    }
    case "apply_price": {
      // "Apply POS price" (explicit, never automatic): the linked dish's
      // menu price becomes what the POS charges. The link itself is
      // unchanged, so nothing is re-attributed.
      const price = priceOf(link, inclusive);
      if (!linked(link) || !link.menuItemId || price === null || link.removedAt !== null) {
        throw new RequestError("nothing_to_apply", 409);
      }
      const dishRef = db().doc(`restaurants/${rid}/menuItems/${link.menuItemId}`);
      const dish = await dishRef.get();
      if (!dish.exists || dish.get("active") !== true || dish.get("kind") === "prep") {
        throw new RequestError("dish_not_found", 404);
      }
      await dishRef.update({ price });
      return viewOf(linkId, link, inclusive);
    }
    default:
      throw new RequestError("bad_action", 400);
  }
  await writeLinks(rid, new Map([[linkId, next]]));
  const touched = new Set([attributionOf(link), attributionOf(next)].filter(Boolean));
  if (attributionOf(next) !== attributionOf(link) && touched.size > 0) {
    // Only the dishes this change touched: the links that sell as them.
    const [snap, categories] = await Promise.all([
      linksCol(rid).where("menuItemId", "in", [...touched]).get(),
      currentCategories(rid, provider, integ.epoch),
    ]);
    const links = new Map(
      snap.docs
        .map((d) => [d.id, d.data() as LinkDoc] as const)
        .filter(([, l]) => l.provider === provider && l.epoch === integ.epoch),
    );
    await retagDishes(rid, provider, links, categories, touched);
  }
  return viewOf(linkId, next, inclusive);
}

/** Daily: re-sync every bound location. Cheap tiers only. */
export async function syncAllCatalogs(): Promise<{ synced: number; failed: number }> {
  let synced = 0;
  let failed = 0;
  const conns = await db().collection("posConnections").where("status", "==", "active").get();
  for (const conn of conns.docs) {
    const provider = conn.get("provider") as PosProvider;
    for (const rid of Object.values((conn.get("locations") as Record<string, string> | undefined) ?? {})) {
      try {
        await syncCatalog(rid, provider, { llm: false });
        synced += 1;
      } catch (err) {
        failed += 1;
        logger.warn("POS daily catalog sync failed", { rid, provider, err });
      }
    }
  }
  return { synced, failed };
}
