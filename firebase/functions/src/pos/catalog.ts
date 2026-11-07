import { FieldValue } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import {
  foldName,
  hasNoLetters,
  isTillKey,
  mayAutoSetAside,
  mayDecideAutomatically,
  posAiAllowed,
  posAiDishDecision,
  posAiWaiting,
  posArchiveAction,
  posDishName,
  posImportStep,
  posPendingCounts,
  posPriceUpdate,
  posRemovalAllowed,
  posSectionAuto,
  sectionToApply,
  type PosDecisionSource,
  type PosIgnoreReason,
  type PosPending,
  type PosSectionSource,
} from "@teremu/shared";
import { DEFAULT_CURRENCY, menuItemDocSchema, POS_PROVIDERS, type MenuItemDoc, type PosProvider } from "../models.js";
import { RequestError } from "../pipeline.js";
import { taxSettingFor } from "../countries/index.js";
import { PLAN_LIMITS, planOf, type Plan } from "../plan.js";
import { isBeverageCategory } from "./categories.js";
import { markAllDaysDirty } from "./days.js";
import { analyzeCatalog } from "./analysis.js";
import { matchItem, prepareDishes, type Candidate, type MatchDish } from "./matching.js";
import { consumeDaily } from "../helpers/dailyCap.js";
import { menuPriceMinor, toMajor, type PriceTaxes } from "./money.js";
import { connectedIntegration, db, integrationRef, withCredentials, type IntegrationDoc, type PendingDoc } from "./store.js";
import type { PosCatalogItem } from "./types.js";

/**
 * The link table (docs/pos.md §The link table): the POS catalog IS the
 * menu — every sellable product sells as a dish, imported when no dish is
 * it yet (§Import). One doc per POS catalog item, keyed by provider +
 * external id (stable across renames):
 *
 *   restaurants/{rid}/posLinks/{provider}_{externalId}
 *
 * A link counts only under the integration's current epoch: a different
 * merchant's links are archived simply by no longer matching the query.
 * Every write goes through `writeLinks` — the single place Phase 3 hooks
 * "mapping changed → mark business days dirty".
 */

export type LinkStatus = "unmapped" | "auto" | "confirmed" | "ignored";
/** How a link got its dish: an exact name, a fuzzy suggestion or the AI
 * the owner confirmed (or the AI alone, above its threshold), the owner's
 * pick, or the import (a dish of its own, made from the product). */
export type MatchedBy = "exact" | "fuzzy" | "llm" | "manual" | "import";

export interface LinkDoc {
  provider: PosProvider;
  epoch: number;
  externalId: string;
  groupExternalId: string;
  externalName: string;
  /** An item sold in several sizes: the item's and this size's names
   * (the import names the dish "Item · Size", `posDishName`). */
  itemName?: string | null;
  variationName?: string | null;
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
  /** Why it is ignored without the owner deciding ("no son platos": a
   * name with no letters, or an open price nothing matches). Null / absent
   * = the owner ignored it (or it isn't ignored). */
  ignoredReason?: PosIgnoreReason | null;
  /** The owner decided on it (confirm / ignore / unlink / restore): it is
   * never decided automatically again. */
  ownerTouched?: boolean;
  /** When its name went to the AI matcher — each link is asked once. */
  aiAskedAt?: number | null;
  /** For a catalog with no categories: the section group the AI put it
   * in (a synthetic category doc id, docs/pos.md §Section pairing). */
  aiCategoryId?: string | null;
  /** When its name went to the section grouping (a catalog without
   * categories) — each product is grouped once. */
  aiGroupedAt?: number | null;
  /** The AI's confidence in what it answered about this product (0–1;
   * docs/pos.md §The AI analysis): applied at or above
   * POS_DISH_AUTO_CONFIDENCE, asked below. Null = the AI said nothing. */
  confidence?: number | null;
  /** When a sale first named it (orders.ts) — an open price that never
   * sold is a till key (§Till keys). */
  soldAt?: number | null;
  /** AI syncs that sent it and got no answer (a failed call, left out of
   * the reply): after POS_AI_MAX_FAILURES it stops waiting for the AI. */
  aiFailures?: number;
  /** When it first waited for the AI (not created yet, docs/pos.md
   * §Import): it waits at most POS_AI_MAX_WAIT_MS from here. */
  aiPendingSince?: number | null;
  firstSeenAt: number;
  updatedAt: number;
}

export interface MatchSummary {
  items: number;
  linked: number;
  pending: number;
  /** Ignored (till keys, "no son platos", the owner's). */
  ignored: number;
  /** Distinct dishes the live products sell as. */
  dishes: number;
  /** Dishes the import created in this run. */
  created: number;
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

/** What the catalog code needs from the restaurant doc: the menu-price
 * convention its margins use — resolved by the same function `GET /me`
 * and the assistant use (countries/index.ts) — and its plan. Read here
 * rather than passed in: the daily sync, the poll's catalog refresh and
 * the post-dish-save re-match have no request context. */
async function restaurantContext(rid: string): Promise<{ inclusive: boolean; plan: Plan; currency: string }> {
  const snap = await db().doc(`restaurants/${rid}`).get();
  const inclusive = snap.get("pricesIncludeTax");
  const rate = snap.get("salesTaxRate");
  return {
    inclusive: taxSettingFor((snap.get("country") as string | undefined) ?? null, {
      pricesIncludeTax: typeof inclusive === "boolean" ? inclusive : null,
      salesTaxRate: typeof rate === "number" ? rate : null,
    }).pricesIncludeTax,
    plan: planOf(snap.get("plan")),
    // Dish prices are base-currency amounts (docs/multi-currency.md).
    currency: (snap.get("currency") as string | undefined) || DEFAULT_CURRENCY,
  };
}
const pricesIncludeTax = async (rid: string): Promise<boolean> => (await restaurantContext(rid)).inclusive;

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
 * `section`: the menu section its dishes go in (docs/pos.md §Section
 * pairing), proposed once — by the AI where the plan allows, else by name
 * — and confirmed by the owner. A catalog with no categories at all gets
 * `synthetic` ones: the groups the AI sorted its products into.
 */
export interface CategoryDoc {
  provider: PosProvider;
  epoch: number;
  externalId: string;
  name: string;
  parents: string[];
  beverage: boolean;
  /** "ai": the section pairing disagreed with the name rule (and won). */
  beverageBy: "rule" | "ai" | "owner";
  ignored?: boolean;
  /** Absent / null = not paired yet (the next sync proposes one). */
  section?: string | null;
  sectionBy?: PosSectionSource;
  /** Confirmed: by the owner, or applied without asking (the POS's own
   * category by name, the AI at or above POS_SECTION_AUTO_CONFIDENCE). It
   * is never proposed again. */
  confirmed?: boolean;
  /** The AI's confidence in `section` (0–1); 1 for a pairing by name. */
  confidence?: number | null;
  synthetic?: boolean;
  updatedAt: number;
}

export interface CategoryView {
  id: string;
  name: string;
  beverage: boolean;
  beverageBy: "rule" | "ai" | "owner";
  ignored: boolean;
  section: string | null;
  sectionBy: PosSectionSource | null;
  confirmed: boolean;
  confidence: number | null;
  /** Who settled the pairing (null = not settled yet). */
  source: PosDecisionSource | null;
  synthetic: boolean;
}

/** The review page's bucket for items the POS has no category for. The
 * app uses the same wire constant (PosLinksPage `NO_CATEGORY`). */
export const NO_CATEGORY = "none";

export const categoriesCol = (rid: string) => db().collection(`restaurants/${rid}/posCategories`);
/** The category a link is grouped under: its POS category, else the AI's
 * group (a catalog without categories), else the uncategorized bucket. */
const categoryIdOf = (provider: PosProvider, l: Pick<LinkDoc, "category" | "aiCategoryId">): string =>
  l.category ? linkIdFor(provider, l.category.externalId) : (l.aiCategoryId ?? NO_CATEGORY);
/** A synthetic category's doc id: one per section name. */
const syntheticCategoryId = (provider: PosProvider, section: string): string =>
  linkIdFor(provider, `ai:${foldName(section).replace(/[^a-z0-9]+/g, "-") || "seccion"}`);

async function currentCategories(rid: string, provider: PosProvider, epoch: number): Promise<Map<string, CategoryDoc>> {
  const snap = await categoriesCol(rid).where("provider", "==", provider).where("epoch", "==", epoch).get();
  return new Map(snap.docs.map((d) => [d.id, d.data() as CategoryDoc]));
}

/** Merge the categories this catalog pull saw into `categories` (all of
 * this epoch's); returns the changed ones, for `writeCategories`. A rename
 * re-runs the rule unless the owner (or the AI) already decided, and an
 * unconfirmed pairing is proposed again. Only real changes count. */
function syncCategories(
  provider: PosProvider,
  epoch: number,
  items: PosCatalogItem[],
  categories: Map<string, CategoryDoc>,
): Map<string, CategoryDoc> {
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
    const sameName = prev !== undefined && prev.name === c.name && stable(prev.parents) === stable(c.parents);
    const kept = prev?.beverageBy === "owner" || (prev?.beverageBy === "ai" && sameName);
    const beverage = kept ? prev!.beverage : isBeverageCategory(c);
    const beverageBy = kept ? prev!.beverageBy : "rule";
    if (prev && sameName && prev.beverage === beverage && prev.beverageBy === beverageBy) continue;
    const next: CategoryDoc = {
      ...prev,
      provider,
      epoch,
      externalId: c.externalId,
      name: c.name,
      parents: c.parents,
      beverage,
      beverageBy,
      ignored: prev?.ignored ?? false,
      // Renamed and not confirmed yet: pair it again under its new name.
      ...(prev && !sameName && !prev.confirmed ? { section: null } : {}),
      updatedAt: now,
    };
    changed.set(id, next);
    categories.set(id, next);
  }
  return changed;
}

async function writeCategories(rid: string, changed: Map<string, CategoryDoc>): Promise<void> {
  const entries = [...changed];
  for (let i = 0; i < entries.length; i += 400) {
    const batch = db().batch();
    for (const [id, doc] of entries.slice(i, i + 400)) batch.set(categoriesCol(rid).doc(id), doc);
    await batch.commit();
  }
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
    if (l.removedAt !== null || !linked(l) || !l.menuItemId) continue;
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

/** A menu item as the import reads it — every one, archived and preps too
 * (the import must know a dish it created before, even archived). */
interface MenuDish extends MatchDish {
  active: boolean;
  prep: boolean;
  section: string | null;
  origin: string | null;
  priceSource: string | null;
  posArchived: boolean;
  hasRecipe: boolean;
  /** The owner's price from before the POS first claimed the dish. */
  ownerPrice: number | null;
  /** The owner brought it back after the POS archived it: it stays. */
  posKept: boolean;
}

async function loadMenu(rid: string): Promise<Map<string, MenuDish>> {
  const snap = await db().collection(`restaurants/${rid}/menuItems`).get();
  return new Map(
    snap.docs.map((d) => [
      d.id,
      {
        id: d.id,
        name: d.get("name") as string,
        price: (d.get("price") as number) ?? 0,
        active: d.get("active") === true,
        prep: d.get("kind") === "prep",
        section: ((d.get("section") as string | null | undefined) ?? "").trim() || null,
        origin: (d.get("origin") as string | undefined) ?? null,
        priceSource: (d.get("priceSource") as string | undefined) ?? null,
        posArchived: typeof d.get("posArchivedAt") === "number",
        hasRecipe: ((d.get("recipe") as unknown[] | undefined) ?? []).length > 0,
        ownerPrice: typeof d.get("ownerPrice") === "number" ? (d.get("ownerPrice") as number) : null,
        posKept: d.get("posKept") === true,
      },
    ]),
  );
}

/** The dishes a POS item may sell as: active, never a prep (preps are never sold). */
const sellable = (menu: Map<string, MenuDish>): MenuDish[] => [...menu.values()].filter((d) => d.active && !d.prep);
/** What the matcher and the AI may offer: the sellable dishes, and the ones
 * the POS archived — a product re-created in the POS finds its old dish
 * (with its recipe) and brings it back, instead of a new empty one. */
const matchable = (menu: Map<string, MenuDish>): MenuDish[] =>
  [...menu.values()].filter((d) => !d.prep && (d.active || d.posArchived));

/** The menu's sections, as the dishes spell them (first spelling wins). */
const sectionsOf = (dishes: { section: string | null }[]): string[] => {
  const byKey = new Map<string, string>();
  for (const d of dishes) if (d.section && !byKey.has(foldName(d.section))) byKey.set(foldName(d.section), d.section);
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
};

function summarize(links: Iterable<LinkDoc>, created = 0): MatchSummary {
  const live = [...links].filter((l) => l.removedAt === null);
  const sold = live.filter(linked);
  return {
    items: live.length,
    linked: sold.length,
    pending: live.filter((l) => l.status === "unmapped").length,
    ignored: live.filter((l) => l.status === "ignored").length,
    dishes: new Set(sold.map((l) => l.menuItemId)).size,
    created,
  };
}

/** Which dish a link sells as — the only part of a link that changes what
 * a past sale is attributed to. (Unmapped and ignored both land in the
 * unattributed bucket, so moving between them changes nothing.) */
const attributionOf = (l: LinkDoc | undefined): string => (l && linked(l) && l.menuItemId ? l.menuItemId : "");

/** A dish the import creates for a link, written in the link's own batch. */
interface DishCreate {
  id: string;
  doc: MenuItemDoc;
}

/** The top-level fields that differ between two versions of a link
 * (a field gone in `next` is deleted). */
function fieldDiff(base: LinkDoc, next: LinkDoc): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const a = base as unknown as Record<string, unknown>;
  const b = next as unknown as Record<string, unknown>;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (k === "updatedAt" || stable(a[k]) === stable(b[k])) continue;
    out[k] = b[k] === undefined ? FieldValue.delete() : b[k];
  }
  return out;
}

/**
 * Persist changed links — and the dishes the import created for them, in
 * the same transaction as their link, so a retry never finds a dish
 * without its link (≤ 200 links + 200 dishes each). `base` is what each
 * change was computed from (the links as read). A link someone else wrote
 * since — an owner's decision, a concurrent sync — is skipped, with its
 * dish: theirs stands, and the next reconcile starts from it. Only the
 * fields this run changed are written, so a field written meanwhile
 * without a decision (`soldAt`, by the sales poll) is never lost.
 * THE write path for links — and therefore the one place "mapping changed
 * → business days dirty" lives: if any link's attribution changed, every
 * day with POS data is marked stale and the projector re-attributes
 * history (docs/pos.md §Projection). Returns the skipped links, each as
 * it is stored now (theirs).
 */
async function writeLinks(
  rid: string,
  changed: Map<string, LinkDoc>,
  base: Map<string, LinkDoc>,
  creates = new Map<string, DishCreate>(),
): Promise<Map<string, LinkDoc>> {
  const now = Date.now();
  const entries = [...changed];
  const dishes = db().collection(`restaurants/${rid}/menuItems`);
  let reattribute = false;
  const skipped = new Map<string, LinkDoc>();
  for (let i = 0; i < entries.length; i += 200) {
    const chunk = entries.slice(i, i + 200);
    const result = await db().runTransaction(async (tx) => {
      const snaps = await tx.getAll(...chunk.map(([id]) => linksCol(rid).doc(id)));
      let moved = false;
      const skip: [string, LinkDoc][] = [];
      chunk.forEach(([id, link], n) => {
        const cur = snaps[n].data() as LinkDoc | undefined;
        const was = base.get(id);
        const ref = linksCol(rid).doc(id);
        // Same epoch and written since our read (or created meanwhile): not ours to overwrite.
        if (cur && cur.epoch === link.epoch && (!was || cur.updatedAt !== was.updatedAt)) {
          skip.push([id, cur]);
          return;
        }
        if (attributionOf(cur?.epoch === link.epoch ? cur : undefined) !== attributionOf(link)) moved = true;
        if (!cur || cur.epoch !== link.epoch || !was) tx.set(ref, { ...link, updatedAt: now });
        else {
          const diff = fieldDiff(was, link);
          if (Object.keys(diff).length > 0) tx.update(ref, { ...diff, updatedAt: now });
        }
        // A deterministic id (`dishIdFor`): a concurrent or retried import
        // writes the same dish, never a second one.
        const dish = creates.get(id);
        if (dish) tx.set(dishes.doc(dish.id), dish.doc);
      });
      return { moved, skip };
    });
    if (result.moved) reattribute = true;
    for (const [id, cur] of result.skip) skipped.set(id, cur);
  }
  if (skipped.size > 0) logger.info("POS links changed during a reconcile: kept theirs", { rid, skipped: skipped.size });
  if (reattribute && entries.length > 0) await markAllDaysDirty(rid, entries[0][1].provider);
  return skipped;
}

/** Field updates on dishes (archive / restore / price), ≤ 400 per batch. */
async function writeDishUpdates(rid: string, updates: Map<string, Record<string, unknown>>): Promise<void> {
  const entries = [...updates];
  const dishes = db().collection(`restaurants/${rid}/menuItems`);
  for (let i = 0; i < entries.length; i += 400) {
    const batch = db().batch();
    for (const [id, update] of entries.slice(i, i + 400)) batch.update(dishes.doc(id), update);
    await batch.commit();
  }
}

/**
 * The name matcher over every eligible link (live, not ignored), in place
 * on `work`. Only dishes no other live product sells as are offered
 * (`free`): a dish the import made for one POS product is never "the
 * same" as another one. A linked dish that is gone, or became a prep,
 * sends its link back to the import; an archived one keeps it (its sales
 * wait, unattributed, until the dish is restored — `project.ts` checks the
 * dish is active). An open price set aside as "no son platos" comes back
 * when a dish matches it (or the AI may still see it: `aiCanAsk`).
 * Returns the dishes still free, for the AI.
 */
function matchLinks(
  work: Map<string, LinkDoc>,
  menu: Map<string, MenuDish>,
  opts: { inclusive: boolean; aiCanAsk: (free: number) => boolean },
): MatchDish[] {
  const claimed = new Set<string>();
  for (const l of work.values()) if (l.removedAt === null && linked(l) && l.menuItemId) claimed.add(l.menuItemId);
  let free = prepareDishes(matchable(menu).filter((d) => !claimed.has(d.id)));
  const aiCanAsk = opts.aiCanAsk(free.length);
  const touched: string[] = [];

  // Pass 1: what is decided without suggestions — exact links first, so a
  // dish one product takes is not suggested to another.
  for (const [id, link] of work) {
    if (link.removedAt !== null) continue;
    let l = link;
    if (l.status === "ignored") {
      const auto = l.ignoredReason === "auto_not_a_dish" && !l.ownerTouched;
      if (!auto) continue;
      if (!(aiCanAsk && !l.aiAskedAt)) {
        const outcome = matchItem({ name: l.externalName, price: priceOf(l, opts.inclusive) }, free, !l.noAuto);
        if (outcome.kind === "suggest" && outcome.candidates.length === 0) continue;
      }
      l = { ...l, status: "unmapped", ignoredReason: null };
    }
    if (linked(l)) {
      const dish = l.menuItemId ? menu.get(l.menuItemId) : undefined;
      if (!dish || dish.prep) l = { ...l, status: "unmapped", menuItemId: null, matchedBy: null, confidence: null };
    }
    if (l.status === "unmapped") {
      const outcome = matchItem({ name: l.externalName, price: priceOf(l, opts.inclusive) }, free, !l.noAuto);
      if (outcome.kind === "auto") {
        const dishId = outcome.menuItemId;
        l = { ...l, status: "auto", menuItemId: dishId, matchedBy: "exact", candidates: [], confidence: null };
        claimed.add(dishId);
        free = free.filter((d) => d.id !== dishId);
      } else touched.push(id);
    }
    work.set(id, l);
  }

  // Pass 2: suggestions for the rest, among the dishes still free. The
  // AI's proposal (asked once) stays first while its dish is free.
  const stillFree = new Set(free.map((d) => d.id));
  for (const id of touched) {
    const link = work.get(id)!;
    if (link.status !== "unmapped") continue;
    const outcome = matchItem({ name: link.externalName, price: priceOf(link, opts.inclusive) }, free, false);
    const found = outcome.kind === "suggest" ? outcome.candidates : [];
    const keptLlm = link.candidates.filter((c) => c.by === "llm" && stillFree.has(c.menuItemId));
    const candidates = [...keptLlm, ...found.filter((c) => !keptLlm.some((k) => k.menuItemId === c.menuItemId))].slice(0, 3);
    work.set(id, { ...link, candidates });
  }
  return free.map(({ id, name, price }) => ({ id, name, price }));
}

/**
 * Till keys (docs/pos.md §Till keys), in place on `work`: a product with
 * no letters in its name, or an open price that never sold, is filtered
 * out (`ignoredReason: "till_key"`) — never one that sells as a dish or
 * that the owner decided on (nor a product of a category the owner
 * ignored). One that stops being a till key (a lettered name, a first
 * sale) comes back to the import.
 */
function filterTillKeys(work: Map<string, LinkDoc>): void {
  for (const [id, l] of work) {
    if (l.removedAt !== null || l.ownerTouched || linked(l)) continue;
    // Ignored by the owner or with its category: theirs, not the filter's.
    if (l.status === "ignored" && l.ignoredReason !== "auto_not_a_dish" && l.ignoredReason !== "till_key") continue;
    const key = isTillKey({ name: l.externalName, openPrice: l.priceMinor === null, sold: !!l.soldAt });
    if (key && l.ignoredReason !== "till_key") {
      work.set(id, { ...l, status: "ignored", ignoredReason: "till_key", menuItemId: null, matchedBy: null, candidates: [], confidence: null });
    } else if (!key && l.ignoredReason === "till_key") {
      work.set(id, { ...l, status: "unmapped", ignoredReason: null });
    }
  }
}

/** The dish the import makes for a product: one per link, at an id derived
 * from the link's — so the same product can only ever make one dish. */
const DISH_ID_PREFIX = "pos-";
export const dishIdFor = (linkId: string): string => `${DISH_ID_PREFIX}${linkId}`;

/** A new dish's margin target (the editor's and the wizard's default). */
const DEFAULT_TARGET_MARGIN = 70;

/**
 * Import (docs/pos.md §Import): every live product still without a dish
 * after the matcher becomes one — unless the matcher found a plausible
 * dish (then the owner is asked once), the AI may still find one this or a
 * later sync (`awaitingAi`: decided then), or it is an open price nobody
 * said is a dish (asked). `createNow`: the owner's own "it is a dish of its
 * own" — created whatever the matcher says. Pure over the caller's maps:
 * returns the link changes, the dishes to create (per link) and the
 * archived dishes to bring back; `menu` is updated in place.
 */
function importProducts(
  provider: PosProvider,
  links: Map<string, LinkDoc>,
  menu: Map<string, MenuDish>,
  categories: Map<string, CategoryDoc>,
  opts: { inclusive: boolean; currency: string; awaitingAi: (l: LinkDoc) => boolean; createNow?: Set<string>; now: number },
): { changed: Map<string, LinkDoc>; creates: Map<string, DishCreate>; restores: Set<string> } {
  const changed = new Map<string, LinkDoc>();
  const creates = new Map<string, DishCreate>();
  const restores = new Set<string>();
  for (const [id, l] of links) {
    if (l.removedAt !== null || l.status !== "unmapped") continue;
    const force = opts.createNow?.has(id) === true;
    const step = force
      ? "create"
      : posImportStep({
          candidates: l.candidates.length,
          awaitingAi: opts.awaitingAi(l),
          // The owner said it is a dish ("Sí es un plato"): an open price too.
          openPrice: l.priceMinor === null && !l.ownerTouched,
        });
    // A till key becomes a dish only when the owner says so.
    if (step !== "create" || (hasNoLetters(l.externalName) && !l.ownerTouched && !force)) continue;
    // A POS price in another currency than the base can't price a dish
    // (binding refuses such a location; a base changed later lands here).
    if (l.currency && l.currency !== opts.currency) {
      logger.warn("POS import skipped: product currency differs from the base currency", { link: id, currency: l.currency, base: opts.currency });
      continue;
    }
    const dishId = dishIdFor(id);
    const existing = menu.get(dishId);
    if (existing?.prep) continue; // the owner turned it into a prep: not a dish any more
    if (existing) {
      // Made by an earlier import (a retry, or the product came back from
      // "no son platos"): link it again, and bring it back if the POS archived it.
      if (!existing.active && existing.posArchived) {
        restores.add(dishId);
        menu.set(dishId, { ...existing, active: true, posArchived: false });
      }
    } else {
      const cat = categories.get(categoryIdOf(provider, l));
      const price = priceOf(l, opts.inclusive);
      const section = cat ? (cat.section ?? cat.name).trim().slice(0, 80) || null : null;
      const doc: MenuItemDoc = menuItemDocSchema.parse({
        name: posDishName({ name: l.externalName, itemName: l.itemName, variationName: l.variationName }),
        price: price ?? 0,
        targetMarginPct: DEFAULT_TARGET_MARGIN,
        recipe: [],
        active: true,
        section,
        origin: "pos",
        // An open price keeps the Teremu price (the owner types it).
        ...(price !== null ? { priceSource: "pos", posPrice: { provider, at: opts.now, previous: null } } : {}),
        ...(cat ? { beverage: cat.beverage } : {}),
      });
      creates.set(id, { id: dishId, doc });
      menu.set(dishId, {
        id: dishId,
        name: doc.name,
        price: doc.price,
        active: true,
        prep: false,
        section,
        origin: "pos",
        priceSource: doc.priceSource ?? null,
        posArchived: false,
        hasRecipe: false,
        ownerPrice: null,
        posKept: false,
      });
    }
    changed.set(id, {
      ...l,
      status: force || l.ownerTouched ? "confirmed" : "auto",
      menuItemId: dishId,
      matchedBy: "import",
      candidates: [],
      ignoredReason: null,
    });
  }
  return { changed, creates, restores };
}

/**
 * The menu follows the POS (docs/pos.md §Price follows the POS, §Removed in
 * the POS): dishes whose products all left the POS are archived (unless
 * the owner brought them back), archived ones whose product came back are
 * restored, a dish the import made is archived once no product sells as it, and every linked dish takes the POS price (`posPriceUpdate`).
 * Returns the dish field updates; `menu` is updated in place.
 */
function followPos(
  provider: PosProvider,
  links: Map<string, LinkDoc>,
  menu: Map<string, MenuDish>,
  opts: { inclusive: boolean; currency: string; now: number },
): Map<string, Record<string, unknown>> {
  const updates = new Map<string, Record<string, unknown>>();
  // Dishes sold through a product priced in another currency: their price is left alone.
  const foreign = new Set<string>();
  const set = (id: string, fields: Record<string, unknown>) => updates.set(id, { ...updates.get(id), ...fields });

  const byDish = new Map<string, { removed: boolean }[]>();
  const prices = new Map<string, (number | null)[]>();
  for (const [id, l] of links) {
    if (!linked(l) || !l.menuItemId) continue;
    const removed = l.removedAt !== null;
    byDish.set(l.menuItemId, [...(byDish.get(l.menuItemId) ?? []), { removed }]);
    if (removed) continue;
    if (l.currency && l.currency !== opts.currency) foreign.add(l.menuItemId);
    else prices.set(l.menuItemId, [...(prices.get(l.menuItemId) ?? []), priceOf(l, opts.inclusive)]);
  }
  if (foreign.size > 0) logger.warn("POS price sync skipped: product currency differs from the base currency", { dishes: foreign.size });
  for (const dish of [...menu.values()]) {
    if (dish.prep) continue;
    const action = posArchiveAction({
      active: dish.active,
      posArchived: dish.posArchived,
      kept: dish.posKept,
      // Made by the import (its id), not just "from the POS" by origin:
      // a dish the owner created from a POS product is theirs.
      fromPos: dish.id.startsWith(DISH_ID_PREFIX),
      links: byDish.get(dish.id) ?? [],
    });
    if (action === "archive") {
      set(dish.id, { active: false, posArchivedAt: opts.now });
      menu.set(dish.id, { ...dish, active: false, posArchived: true });
    } else if (action === "restore") {
      set(dish.id, { active: true, posArchivedAt: FieldValue.delete(), posKept: FieldValue.delete() });
      menu.set(dish.id, { ...dish, active: true, posArchived: false });
    }
  }

  for (const dish of [...menu.values()]) {
    if (dish.prep || !dish.active || foreign.has(dish.id)) continue;
    const update = posPriceUpdate(dish, prices.get(dish.id) ?? []);
    if (!update) continue;
    if ("release" in update) {
      // No longer the POS's: the owner's own price comes back, if it had one.
      const back = update.price;
      set(dish.id, {
        priceSource: FieldValue.delete(),
        ownerPrice: FieldValue.delete(),
        ...(back !== null ? { price: back } : {}),
      });
      menu.set(dish.id, { ...dish, priceSource: null, ownerPrice: null, price: back ?? dish.price });
      continue;
    }
    // The POS claims a dish that was the owner's: keep their price to give back.
    const keep = update.claim && dish.origin !== "pos" && dish.ownerPrice === null ? dish.price : null;
    if (keep !== null) menu.set(dish.id, { ...dish, ownerPrice: keep });
    set(dish.id, {
      ...(keep !== null ? { ownerPrice: keep } : {}),
      price: update.price,
      priceSource: "pos",
      // When the POS last set it, and from what (null: it already matched).
      ...(update.changed || dish.priceSource !== "pos"
        ? { posPrice: { provider, at: opts.now, previous: update.changed ? dish.price : null } }
        : {}),
    });
    menu.set(dish.id, { ...dish, price: update.price, priceSource: "pos" });
  }
  return updates;
}

/** One sync's AI work: `allow` spends a call of the restaurant's daily
 * budget (helpers/dailyCap.ts `posAi`); `failed` is set when a call
 * failed or the budget ran out — then Free's setup is not counted. */
interface AiRun {
  allow: () => Promise<boolean>;
  failed: boolean;
}
const aiRunFor = (rid: string): AiRun => ({ allow: () => consumeDaily(rid, "posAi"), failed: false });

/**
 * Pairing and the AI analysis (docs/pos.md §Section pairing, §The AI
 * analysis), in place on `work` / `categories`: every POS category the
 * live catalog uses with no section yet is paired — by the AI where the
 * plan allows it this sync, else by name — and applied without asking at
 * or above POS_SECTION_AUTO_CONFIDENCE (a pairing by name always is: it is
 * the POS's own structure). A catalog with no categories at all has its
 * products grouped by the AI instead (each product once, `aiGroupedAt`).
 * Every product the name matcher left open (no exact match, a name with
 * letters, never asked: `aiAskedAt`) is asked whether it is one of the
 * `free` dishes: linked at or above POS_DISH_AUTO_CONFIDENCE, asked below.
 * Till keys are ignored by then, so they never reach the model.
 */
async function analyze(
  provider: PosProvider,
  epoch: number,
  work: Map<string, LinkDoc>,
  categories: Map<string, CategoryDoc>,
  free: MatchDish[],
  sections: string[],
  opts: { ai: boolean; run?: AiRun; now: number },
): Promise<void> {
  const live = [...work].filter(([, l]) => l.removedAt === null);
  const used = new Set(live.flatMap(([, l]) => (l.category ? [linkIdFor(provider, l.category.externalId)] : [])));
  const unpaired = [...categories].filter(([id, c]) => used.has(id) && !c.synthetic && !c.section);
  // Products that failed before go last: one that keeps failing never
  // blocks the rest (and stops being sent after POS_AI_MAX_FAILURES).
  const tries = (l: LinkDoc) => l.aiFailures ?? 0;
  const byTries = (a: [string, LinkDoc], b: [string, LinkDoc]) => tries(a[1]) - tries(b[1]) || a[1].firstSeenAt - b[1].firstSeenAt;
  const products =
    opts.ai && used.size === 0
      ? live.filter(([, l]) => l.status !== "ignored" && !l.aiCategoryId && !l.aiGroupedAt && posAiWaiting({ ...l, aiAskedAt: null }, opts.now)).sort(byTries)
      : [];
  const ambiguous =
    opts.ai && free.length > 0
      ? live.filter(([, l]) => l.status === "unmapped" && !hasNoLetters(l.externalName) && posAiWaiting(l, opts.now)).sort(byTries)
      : [];
  if (unpaired.length === 0 && products.length === 0 && ambiguous.length === 0) return;

  const result = await analyzeCatalog(
    {
      categories: unpaired.map(([id, c]) => ({ id, name: c.name, parents: c.parents })),
      products: products.map(([id, l]) => ({ id, name: l.externalName })),
      ambiguous: ambiguous.map(([id, l]) => ({ id, name: l.externalName, price: l.priceMinor === null ? null : toMajor(l.priceMinor, l.currency) })),
      dishes: free,
      sections,
    },
    { ai: opts.ai, allow: opts.run?.allow },
  );
  if (opts.run && result.failed) opts.run.failed = true;
  for (const id of result.unanswered) {
    const l = work.get(id);
    if (l) work.set(id, { ...l, aiFailures: tries(l) + 1 });
  }

  for (const [id, c] of unpaired) {
    const p = result.categories.get(id);
    if (!p) continue;
    // The drinks verdict: the owner's stands; the AI's counts only where it
    // differs from the name rule ("Tintos" with no parent), and is kept.
    const tag: Pick<CategoryDoc, "beverage" | "beverageBy"> =
      c.beverageBy === "owner"
        ? { beverage: c.beverage, beverageBy: "owner" }
        : { beverage: p.beverage, beverageBy: p.beverage === isBeverageCategory(c) ? "rule" : "ai" };
    categories.set(id, {
      ...c,
      ...tag,
      section: p.section,
      sectionBy: p.by,
      confidence: p.confidence,
      confirmed: posSectionAuto(p.confidence),
      updatedAt: opts.now,
    });
  }

  for (const [linkId] of products) {
    const l = work.get(linkId)!;
    const p = result.products.get(linkId);
    if (!p) continue; // not sent, failed or left out: next sync (counted in aiFailures)
    const catId = syntheticCategoryId(provider, p.section);
    if (!categories.has(catId)) {
      categories.set(catId, {
        provider,
        epoch,
        externalId: catId.slice(provider.length + 1),
        name: p.section,
        parents: [],
        beverage: p.beverage,
        beverageBy: "ai",
        ignored: false,
        section: p.section,
        sectionBy: "ai",
        confidence: p.confidence,
        confirmed: posSectionAuto(p.confidence),
        synthetic: true,
        updatedAt: opts.now,
      });
    }
    // A group the owner already sent to "no son platos" takes its new
    // products there too, like an ignored POS category.
    const intoIgnored = categories.get(catId)?.ignored === true && l.status === "unmapped" && !l.menuItemId;
    work.set(linkId, {
      ...l,
      aiCategoryId: catId,
      aiGroupedAt: opts.now,
      ...(intoIgnored ? { status: "ignored", ignoredReason: "category", matchedBy: null, candidates: [] } : {}),
    });
  }

  const taken = new Set<string>();
  for (const l of work.values()) if (l.removedAt === null && linked(l) && l.menuItemId) taken.add(l.menuItemId);
  for (const [linkId] of ambiguous) {
    if (!result.asked.has(linkId)) continue;
    const l = work.get(linkId)!;
    const p = result.matches.get(linkId) ?? { menuItemId: null, confidence: 0 };
    const dishId = p.menuItemId && !taken.has(p.menuItemId) ? p.menuItemId : null;
    const decision = posAiDishDecision({ menuItemId: dishId, confidence: p.confidence, similar: l.candidates.length > 0 });
    const asked = { ...l, aiAskedAt: opts.now, confidence: p.confidence };
    if (decision === "link" && dishId) {
      taken.add(dishId);
      work.set(linkId, { ...asked, status: "auto", menuItemId: dishId, matchedBy: "llm", candidates: [] });
    } else if (decision === "ask") {
      // The AI's proposal first (pre-selected on the page), then the name matcher's.
      const mine: Candidate[] = dishId ? [{ menuItemId: dishId, score: p.confidence, by: "llm" }] : [];
      const rest = l.candidates.filter((c) => c.menuItemId !== dishId);
      work.set(linkId, { ...asked, candidates: [...mine, ...rest].slice(0, 3) });
    } else {
      // Not any dish on the menu: the import makes it one of its own.
      work.set(linkId, { ...asked, candidates: [] });
    }
  }
}

/**
 * "No son platos", decided without asking but only for an untouched,
 * unlinked product: an open price (that sold — one that never did is a
 * till key) nothing on the menu matches, once nothing can match it any
 * more (`mayAutoSetAside`). In place on `work`.
 */
function setAsideNotDishes(work: Map<string, LinkDoc>, awaitingAi: (l: LinkDoc) => boolean): void {
  for (const [id, l] of work) {
    if (l.removedAt !== null || !mayDecideAutomatically(l)) continue;
    const setAside = mayAutoSetAside({
      name: l.externalName,
      openPrice: l.priceMinor === null,
      hasMatch: l.candidates.length > 0,
      // Stored before automatic decisions existed: no mark of a restore.
      legacy: l.ownerTouched === undefined,
      awaitingAi: awaitingAi(l),
    });
    if (setAside) work.set(id, { ...l, status: "ignored", ignoredReason: "auto_not_a_dish", matchedBy: null, candidates: [] });
  }
}

interface ReconcileOpts {
  inclusive: boolean;
  /** The restaurant's base currency: a product priced in another one
   * makes no dish and sets no price. */
  currency: string;
  /** The AI may run in this reconcile (the plan allows it this sync). */
  ai: boolean;
  /** The AI may still see what it hasn't, on this or a later sync: until
   * then a product it could still match waits instead of being created. */
  aiPending: boolean;
  run?: AiRun;
  /** The owner's "it is a dish of its own" (link ids). */
  createNow?: Set<string>;
}

/**
 * Everything after the POS catalog is merged into the link table — the
 * same walk for a catalog sync, a re-match after a menu change and an
 * owner's decision (docs/pos.md §Import):
 *
 *   till keys → name matcher → pairing + AI → "no son platos" → import
 *   → the menu follows the POS (archive / restore / price) → writes
 *
 * `before`: the links as stored (what "removed just now" and "dropped just
 * now" compare with); `work`: the links to reconcile (mutated);
 * `catalogChanged` / `catalogCategories`: what the catalog merge already
 * changed. Idempotent: a second run over its own output changes nothing,
 * and the dishes it creates have ids derived from their links.
 */
async function reconcile(
  rid: string,
  provider: PosProvider,
  epoch: number,
  before: Map<string, LinkDoc>,
  work: Map<string, LinkDoc>,
  categories: Map<string, CategoryDoc>,
  catalogChanged: Map<string, LinkDoc>,
  catalogCategories: Map<string, CategoryDoc>,
  opts: ReconcileOpts,
): Promise<{ created: number }> {
  const now = Date.now();
  const start = new Map(work);
  const startCategories = new Map(categories);
  const menu = await loadMenu(rid);

  filterTillKeys(work);
  const aiCanAsk = (free: number) => (opts.ai || opts.aiPending) && free > 0;
  const free = matchLinks(work, menu, { inclusive: opts.inclusive, aiCanAsk });
  await analyze(provider, epoch, work, categories, free, sectionsOf(sellable(menu)), { ai: opts.ai, run: opts.run, now });
  // The owner's own word never waits for the AI.
  const awaitingAi = (l: LinkDoc) =>
    aiCanAsk(free.length) && !l.ownerTouched && !hasNoLetters(l.externalName) && posAiWaiting(l, now);
  setAsideNotDishes(work, awaitingAi);

  const imported = importProducts(provider, work, menu, categories, {
    inclusive: opts.inclusive,
    currency: opts.currency,
    awaitingAi,
    createNow: opts.createNow,
    now,
  });
  for (const [id, l] of imported.changed) work.set(id, l);
  // Products left waiting for the AI start their clock (POS_AI_MAX_WAIT_MS).
  for (const [id, l] of work) {
    if (l.removedAt === null && l.status === "unmapped" && !l.aiPendingSince && awaitingAi(l)) work.set(id, { ...l, aiPendingSince: now });
  }
  const dishUpdates = followPos(provider, work, menu, { inclusive: opts.inclusive, currency: opts.currency, now });
  for (const id of imported.restores) dishUpdates.set(id, { ...dishUpdates.get(id), active: true, posArchivedAt: FieldValue.delete() });

  const changed = new Map(catalogChanged);
  for (const [id, l] of work) if (stable(l) !== stable(start.get(id))) changed.set(id, l);
  const changedCategories = new Map(catalogCategories);
  for (const [id, c] of categories) if (stable(c) !== stable(startCategories.get(id))) changedCategories.set(id, c);

  await writeCategories(rid, changedCategories);
  const skipped = await writeLinks(rid, changed, before, imported.creates);
  // The dish updates come after the links, and every one of them is derived
  // from the links as stored (none from a transition) — a failure between
  // the two is repaired by the next reconcile. A dish created in this run
  // has its fields in its own doc; one a skipped link touches (someone
  // else's decision won) is left for the next reconcile to derive.
  for (const c of imported.creates.values()) dishUpdates.delete(c.id);
  for (const id of skipped.keys()) {
    for (const d of [attributionOf(before.get(id)), attributionOf(changed.get(id)), imported.creates.get(id)?.id ?? ""]) dishUpdates.delete(d);
    changed.delete(id);
    const stored = before.get(id);
    if (stored) work.set(id, stored);
    else work.delete(id);
  }
  await writeDishUpdates(rid, dishUpdates);
  // A product now linked in a category whose section is settled: its dish
  // gets that section (if it has none, or only the import's). So do the
  // dishes of a category settled just now.
  const writes = new Map<string, SectionWrite>();
  for (const [id, c] of categories) {
    const w = sectionWriteOf(c);
    if (w) writes.set(id, { ...w, imported: [...w.imported, ...(startCategories.get(id)?.section ? [startCategories.get(id)!.section!] : [])] });
  }
  const newlyLinked = new Set(
    [...changed]
      .filter(([id, l]) => attributionOf(l) && (attributionOf(l) !== attributionOf(before.get(id)) || changedCategories.has(categoryIdOf(provider, l))))
      .map(([, l]) => l.menuItemId!),
  );
  if (newlyLinked.size > 0 && writes.size > 0) await applySections(rid, provider, work.values(), writes, newlyLinked);
  if (changed.size > 0 || changedCategories.size > 0) await retagDishes(rid, provider, work, categories);
  // What now waits for the owner — the links as stored (a skipped one as
  // the other writer left it) and the menu as this run leaves it.
  await writePending(rid, provider, epoch, pendingOf(provider, new Map([...work, ...skipped]).values(), categories, menu));
  return { created: [...imported.creates.keys()].filter((id) => !skipped.has(id)).length };
}

// ── What waits for the owner (docs/pos.md §The notice) ──────────────

function pendingOf(
  provider: PosProvider,
  links: Iterable<LinkDoc>,
  categories: Map<string, CategoryDoc>,
  menu: Map<string, MenuDish>,
): PosPending {
  const onMenu = (id: string) => {
    const d = menu.get(id);
    return !!d && d.active && !d.prep;
  };
  const views = [...links]
    .filter((l) => l.provider === provider)
    .map((l) => {
      const categoryId = categoryIdOf(provider, l);
      return {
        removed: l.removedAt !== null,
        status: l.status,
        candidates: l.candidates,
        openPrice: l.priceMinor === null,
        categoryId: categoryId === NO_CATEGORY ? null : categoryId,
      };
    });
  return posPendingCounts(views, [...categories].map(([id, c]) => ({ id, section: c.section, confirmed: c.confirmed })), onMenu);
}

async function writePending(rid: string, provider: PosProvider, epoch: number, pending: PosPending): Promise<void> {
  const doc: PendingDoc = { ...pending, epoch, at: Date.now() };
  await integrationRef(rid, provider).update({ pending: doc });
}

/** What waits for the owner on a connected POS (null: not connected).
 * The stored count when it is this epoch's; otherwise — a connection
 * reconciled before the count existed, or a new merchant's not counted
 * yet — counted once from the link table and stored, so the next read is
 * one field again. */
export async function pendingFor(rid: string, provider: PosProvider, integ: IntegrationDoc | undefined): Promise<PosPending | null> {
  if (integ?.status !== "active") return null;
  if (integ.pending?.epoch === integ.epoch) return { questions: integ.pending.questions, sections: integ.pending.sections };
  const [links, categories, menu] = await Promise.all([
    currentLinks(rid, provider, integ.epoch),
    currentCategories(rid, provider, integ.epoch),
    loadMenu(rid),
  ]);
  const pending = pendingOf(provider, links.values(), categories, menu);
  await writePending(rid, provider, integ.epoch, pending);
  return pending;
}

/**
 * Pull the location's catalog and reconcile the link table: new items
 * arrive (or go straight to Ignored when their category is ignored),
 * renames refresh the name (the link survives — it is keyed by id), items
 * gone from the POS are marked removed (kept), then `reconcile` matches,
 * asks the AI, imports and makes the menu follow the POS.
 *
 * The AI (section pairing, product → dish) runs when the plan allows it
 * (`PLAN_LIMITS.posAiCatalog`): every sync on paid plans, only the first
 * catalog import of a connection on Free — recorded as `aiSetup` on the
 * integration doc, so it happens once per epoch, and only when no model
 * call failed or hit the daily budget (otherwise the next sync tries
 * again, sending only what is still un-asked). Creating dishes is never
 * an AI cost and runs on every plan.
 */
export async function syncCatalog(rid: string, provider: PosProvider): Promise<MatchSummary> {
  const integ = await connectedIntegration(rid, provider);
  const location = integ.locationExternalId;
  if (integ.status !== "active" || !location) throw new RequestError("no_location", 409);
  const items = await withCredentials(integ.connectionId, (c, adapter) => adapter.fetchCatalog(c, location));
  const { inclusive, plan, currency } = await restaurantContext(rid);
  const ai = items.length > 0 && posAiAllowed(PLAN_LIMITS[plan].posAiCatalog, integ.aiSetup?.epoch, integ.epoch);
  const categories = await currentCategories(rid, provider, integ.epoch);
  const changedCategories = syncCategories(provider, integ.epoch, items, categories);

  const existing = await currentLinks(rid, provider, integ.epoch);
  // Once per epoch: which products ever sold, from the sales already
  // stored (a connection made before `soldAt` existed). New sales mark
  // their products as they arrive (orders.ts).
  const sold = integ.soldScanEpoch === integ.epoch ? null : await soldCatalogIds(rid, provider, integ.epoch);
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
      itemName: item.itemName ?? null,
      variationName: item.variationName ?? null,
      priceMinor: item.priceMinor,
      priceTaxes: item.priceTaxes ?? null,
      currency: item.currency,
      category: item.category ? { externalId: item.category.externalId, name: item.category.name } : null,
      removedAt: null,
      ...(sold?.has(item.externalId) && !prev?.soldAt ? { soldAt: now } : {}),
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
          ...(ignoredCategory ? { ignoredReason: "category" as const } : {}),
          menuItemId: null,
          matchedBy: null,
          candidates: [],
          noAuto: false,
          ownerTouched: false,
          firstSeenAt: now,
          updatedAt: now,
        };
    if (!prev || stable({ ...prev, ...catalog }) !== stable(prev)) changed.set(id, next);
    merged.set(id, next);
  }
  // Gone from the POS — unless this read would remove all of the live
  // catalog or most of it (an empty or truncated read must not archive the menu).
  const liveBefore = [...existing.values()].filter((l) => l.removedAt === null);
  const gone = liveBefore.filter((l) => !seen.has(linkIdFor(provider, l.externalId)));
  if (posRemovalAllowed(liveBefore.length, gone.length)) {
    for (const prev of gone) {
      const id = linkIdFor(provider, prev.externalId);
      const next = { ...prev, removedAt: now };
      changed.set(id, next);
      merged.set(id, next);
    }
  } else {
    logger.warn("POS catalog sync: too many products missing — nothing marked removed", {
      rid,
      provider,
      live: liveBefore.length,
      missing: gone.length,
    });
  }
  // Once per epoch: products the old matcher's AI tier asked about
  // (aiAskedAt, no confidence) get the new analysis too.
  if (integ.analysisEpoch !== integ.epoch) {
    for (const [id, l] of merged) {
      if (l.status !== "unmapped" || !l.aiAskedAt || typeof l.confidence === "number") continue;
      const next = { ...l, aiAskedAt: null };
      changed.set(id, next);
      merged.set(id, next);
    }
  }

  const run = aiRunFor(rid);
  const { created } = await reconcile(rid, provider, integ.epoch, existing, merged, categories, changed, changedCategories, {
    inclusive,
    currency,
    ai,
    aiPending: ai,
    run,
  });
  const setupDone = ai && !run.failed;
  await integrationRef(rid, provider).update({
    catalogSyncedAt: now,
    ...(sold ? { soldScanEpoch: integ.epoch } : {}),
    analysisEpoch: integ.epoch,
    ...(setupDone ? { aiSetup: { epoch: integ.epoch, at: now } } : {}),
  });
  return summarize(merged.values(), created);
}

/** Every catalog id a stored sale of this epoch names (one paged read of
 * the order lines — run once per epoch, `soldScanEpoch`). */
async function soldCatalogIds(rid: string, provider: PosProvider, epoch: number): Promise<Set<string>> {
  const ids = new Set<string>();
  const base = db()
    .collection(`restaurants/${rid}/posOrders`)
    .where("provider", "==", provider)
    .where("epoch", "==", epoch)
    .select("lines")
    .limit(1000);
  let page = await base.get();
  for (;;) {
    for (const d of page.docs) {
      for (const line of (d.get("lines") as { catalogExternalId?: string | null }[] | undefined) ?? []) {
        if (line.catalogExternalId) ids.add(line.catalogExternalId);
      }
    }
    if (page.size < 1000) return ids;
    page = await base.startAfter(page.docs[page.docs.length - 1]).get();
  }
}

/** Whether the plan lets the AI see, on a later sync, what it hasn't yet:
 * until then a product it could still match waits instead of being created. */
const aiPendingFor = (plan: Plan, integ: IntegrationDoc): boolean =>
  posAiAllowed(PLAN_LIMITS[plan].posAiCatalog, integ.aiSetup?.epoch, integ.epoch);

/** Reconcile the stored links again (no provider call): after a dish save
 * and on `POST …/links/match`. `llm`: the AI may run now (paid plans on
 * the route); otherwise what it could still match waits for the next sync
 * that runs it, where the plan allows one. */
export async function rematch(rid: string, provider: PosProvider, opts: { llm: boolean }): Promise<MatchSummary> {
  const integ = await connectedIntegration(rid, provider);
  const [links, categories, ctx] = await Promise.all([
    currentLinks(rid, provider, integ.epoch),
    currentCategories(rid, provider, integ.epoch),
    restaurantContext(rid),
  ]);
  const aiPending = aiPendingFor(ctx.plan, integ);
  const work = new Map(links);
  const { created } = await reconcile(rid, provider, integ.epoch, links, work, categories, new Map(), new Map(), {
    inclusive: ctx.inclusive,
    currency: ctx.currency,
    ai: opts.llm && aiPending,
    aiPending,
    run: opts.llm ? aiRunFor(rid) : undefined,
  });
  return summarize(work.values(), created);
}

/** After a dish is created, renamed or (de)activated: re-match every
 * connected POS so new dishes pick up their links and removed ones
 * release theirs. No AI; never fails the dish save. */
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

/**
 * PUT /menu-items replaces the whole dish: keep what the server owns (the
 * POS drinks tag, the POS price mark and archive mark) and, while the POS
 * owns the price (`priceSource: "pos"`), the stored price — whatever the
 * body says. The body may hand the price over (`priceSource: "owner"`) or
 * back (`"pos"`: the next re-match writes the POS price); absent keeps
 * the stored choice. A dish the owner brings back loses the "archived by
 * the POS" mark; a prep never has a price owner.
 */
export function keepServerOwned<T extends Partial<MenuItemDoc>>(edit: T, stored: Partial<MenuItemDoc> | undefined): T {
  const out: Partial<MenuItemDoc> = { ...edit };
  if (typeof stored?.beverage === "boolean") out.beverage = stored.beverage;
  if (stored?.posPrice) out.posPrice = stored.posPrice;
  if (typeof stored?.ownerPrice === "number") out.ownerPrice = stored.ownerPrice;
  if (typeof stored?.posArchivedAt === "number" && edit.active === false) out.posArchivedAt = stored.posArchivedAt;
  // Brought back by the owner after the POS archived it: it stays (posArchiveAction "kept").
  if ((typeof stored?.posArchivedAt === "number" && edit.active === true) || (stored?.posKept && edit.active !== false)) out.posKept = true;
  const source = edit.kind === "prep" ? undefined : (edit.priceSource ?? stored?.priceSource);
  if (source) out.priceSource = source;
  else delete out.priceSource;
  if (source === "pos" && stored?.priceSource === "pos" && typeof stored.price === "number") out.price = stored.price;
  return out as T;
}

// ── Review page ─────────────────────────────────────────────────────

export type LinkAction =
  | { action: "confirm"; menuItemId: string }
  | { action: "create" }
  | { action: "ignore" }
  | { action: "unlink" }
  | { action: "restore" };

export interface LinkView {
  id: string;
  externalId: string;
  groupExternalId: string;
  name: string;
  /** Major units of the restaurant's base currency, in its menu
   * convention (tax-inclusive or not); null = open price. */
  price: number | null;
  /** `CategoryView.id` (a POS category, or the AI's group for a catalog
   * without any); null = uncategorized. */
  categoryId: string | null;
  status: LinkStatus;
  menuItemId: string | null;
  matchedBy: MatchedBy | null;
  candidates: Candidate[];
  removed: boolean;
  /** Ignored without the owner deciding (a till key, "no son platos"); null otherwise. */
  ignoredReason: PosIgnoreReason | null;
  /** The AI's confidence in its answer about this product (null: none). */
  confidence: number | null;
  /** Who settled the link: an exact name, the AI alone, the owner; null =
   * the import (a dish of its own) or not settled. */
  source: PosDecisionSource | null;
}

const sourceOf = (l: LinkDoc): PosDecisionSource | null => {
  if (!linked(l)) return null;
  if (l.ownerTouched || l.status === "confirmed") return "owner";
  return l.matchedBy === "exact" ? "exact" : l.matchedBy === "llm" ? "ai" : null;
};

const viewOf = (id: string, l: LinkDoc, inclusive: boolean): LinkView => {
  const categoryId = categoryIdOf(l.provider, l);
  return {
    id,
    externalId: l.externalId,
    groupExternalId: l.groupExternalId,
    name: l.externalName,
    price: priceOf(l, inclusive),
    categoryId: categoryId === NO_CATEGORY ? null : categoryId,
    status: l.status,
    menuItemId: l.menuItemId,
    matchedBy: l.matchedBy,
    candidates: l.candidates,
    removed: l.removedAt !== null,
    ignoredReason: l.status === "ignored" ? (l.ignoredReason ?? null) : null,
    confidence: l.confidence ?? null,
    source: sourceOf(l),
  };
};

const categoryViewOf = (id: string, c: CategoryDoc): CategoryView => ({
  id,
  name: c.name,
  beverage: c.beverage,
  beverageBy: c.beverageBy,
  ignored: c.ignored === true,
  section: c.section ?? null,
  sectionBy: c.section ? (c.sectionBy ?? "pos") : null,
  confirmed: c.confirmed === true,
  confidence: c.confidence ?? null,
  source: !c.section || !c.confirmed ? null : c.sectionBy === "owner" ? "owner" : c.sectionBy === "ai" ? "ai" : "exact",
  synthetic: c.synthetic === true,
});

/** The links plus the dishes they sell as — the page needs dish names,
 * and an integrations-only member may not be able to read the menu
 * itself — with whether each has a recipe (the "add recipes" call to
 * action), the categories its items are in, and the menu's sections (to
 * pair a category with). */
export async function listLinks(
  rid: string,
  provider: PosProvider,
): Promise<{ links: LinkView[]; dishes: (MatchDish & { hasRecipe: boolean })[]; categories: CategoryView[]; sections: string[] }> {
  const integ = (await integrationRef(rid, provider).get()).data() as IntegrationDoc | undefined;
  if (!integ) return { links: [], dishes: [], categories: [], sections: [] };
  const [links, menu, categories, inclusive] = await Promise.all([
    currentLinks(rid, provider, integ.epoch),
    loadMenu(rid),
    currentCategories(rid, provider, integ.epoch),
    pricesIncludeTax(rid),
  ]);
  const dishes = sellable(menu);
  const used = new Set([...links.values()].map((l) => categoryIdOf(provider, l)));
  return {
    links: [...links].map(([id, l]) => viewOf(id, l, inclusive)).sort((a, b) => a.name.localeCompare(b.name)),
    dishes: dishes
      .map(({ id, name, price, hasRecipe }) => ({ id, name, price, hasRecipe }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    categories: [...categories]
      .filter(([id]) => used.has(id))
      .map(([id, c]) => categoryViewOf(id, c))
      .sort((a, b) => a.name.localeCompare(b.name)),
    sections: sectionsOf(dishes),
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

/** A settled pairing to write onto dishes: the section, and the sections
 * the import itself may have written before (replaceable). */
interface SectionWrite {
  section: string;
  imported: string[];
}

/**
 * Write a settled category's section onto the dishes its live linked
 * products sell as (docs/pos.md §Section pairing) — only where the dish
 * has no section, or still has one the import wrote (`sectionToApply`):
 * a section the owner typed is never overwritten. `only` limits it to the
 * dishes one change touched. Returns how many dishes changed.
 */
async function applySections(
  rid: string,
  provider: PosProvider,
  links: Iterable<LinkDoc>,
  writes: Map<string, SectionWrite>,
  only?: Set<string>,
): Promise<number> {
  const want = new Map<string, SectionWrite>();
  for (const l of links) {
    if (l.removedAt !== null || !linked(l) || !l.menuItemId) continue;
    if (only && !only.has(l.menuItemId)) continue;
    const w = writes.get(categoryIdOf(provider, l));
    if (w && !want.has(l.menuItemId)) want.set(l.menuItemId, w);
  }
  const dishes = db().collection(`restaurants/${rid}/menuItems`);
  const ids = [...want.keys()];
  let updated = 0;
  for (let i = 0; i < ids.length; i += 400) {
    const snaps = await db().getAll(...ids.slice(i, i + 400).map((id) => dishes.doc(id)));
    const batch = db().batch();
    let writesInBatch = 0;
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const w = want.get(snap.id)!;
      const section = sectionToApply(
        { section: snap.get("section") as string | null | undefined, origin: snap.get("origin") as string | undefined },
        w.section,
        w.imported,
      );
      if (section === null) continue;
      batch.update(snap.ref, { section });
      writesInBatch += 1;
    }
    if (writesInBatch > 0) await batch.commit();
    updated += writesInBatch;
  }
  return updated;
}

const sectionWriteOf = (c: CategoryDoc): SectionWrite | null =>
  c.confirmed && c.section ? { section: c.section, imported: [c.name] } : null;

/**
 * The owner confirms category → section pairings: the ones the page asks
 * about in one tap, or one they changed (an automatically applied one
 * too). A changed section is the owner's (`sectionBy: "owner"`). Settled
 * pairings are never proposed again, and their section reaches the linked
 * dishes at once.
 */
export async function confirmSections(
  rid: string,
  provider: PosProvider,
  pairs: { categoryId: string; section: string }[],
): Promise<{ confirmed: number; dishes: number }> {
  const integ = await connectedIntegration(rid, provider);
  const categories = await currentCategories(rid, provider, integ.epoch);
  const now = Date.now();
  const changed = new Map<string, CategoryDoc>();
  const writes = new Map<string, SectionWrite>();
  for (const { categoryId, section } of pairs) {
    const cat = categories.get(categoryId);
    if (!cat) throw new RequestError("category_not_found", 404);
    const ownerChose = cat.section !== section;
    changed.set(categoryId, {
      ...cat,
      section,
      sectionBy: ownerChose ? "owner" : (cat.sectionBy ?? "pos"),
      confirmed: true,
      updatedAt: now,
    });
    // What the import may have written: the category's name (a dish made
    // from it before pairing) and the proposal this replaces.
    writes.set(categoryId, { section, imported: [cat.name, ...(cat.section ? [cat.section] : [])] });
  }
  await writeCategories(rid, changed);
  const [links, menu] = await Promise.all([currentLinks(rid, provider, integ.epoch), loadMenu(rid)]);
  const dishes = await applySections(rid, provider, links.values(), writes);
  await writePending(rid, provider, integ.epoch, pendingOf(provider, links.values(), new Map([...categories, ...changed]), menu));
  return { confirmed: changed.size, dishes };
}

/** "No son platos" for a category: every product in it that nobody has
 * settled — still open, or a dish the import made for it — goes to Ignored
 * *through the category* (`ignoredReason: "category"`; dishes the import
 * made for them are archived), and so does any product that joins it
 * later. `restore` brings back exactly those, to the import as if new: a
 * till key, a product the owner ignored on its own, or an open price
 * nobody said is a dish stay what they were. */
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
  const [links, categories, ctx] = await Promise.all([
    currentLinks(rid, provider, integ.epoch),
    currentCategories(rid, provider, integ.epoch),
    restaurantContext(rid),
  ]);
  const cleared = { menuItemId: null, matchedBy: null, candidates: [], confidence: null };
  const changed = new Map<string, LinkDoc>();
  for (const [id, l] of links) {
    if (l.removedAt !== null || categoryIdOf(provider, l) !== categoryId) continue;
    // Not settled by anyone: still open, or a dish the import made for it.
    const unsettled = !l.ownerTouched && (l.status === "unmapped" || (l.status === "auto" && l.matchedBy === "import"));
    if (!restore && unsettled) changed.set(id, { ...l, ...cleared, status: "ignored", ignoredReason: "category" });
    // Back as if new: the import (and its till-key, open-price and AI rules) decides again.
    else if (restore && l.status === "ignored" && l.ignoredReason === "category") {
      changed.set(id, { ...l, ...cleared, status: "unmapped", ignoredReason: null, ownerTouched: false, aiAskedAt: null });
    }
  }
  const work = new Map([...links, ...changed]);
  await reconcile(rid, provider, integ.epoch, links, work, categories, changed, new Map(), {
    inclusive: ctx.inclusive,
    currency: ctx.currency,
    ai: false,
    aiPending: aiPendingFor(ctx.plan, integ),
  });
  return restore ? { ignored: 0, restored: changed.size } : { ignored: changed.size, restored: 0 };
}

/** The owner's decision on one product (docs/pos.md §The review page):
 * `confirm` it is this dish; `create` it is a dish of its own ("No, son
 * distintos" — or "Sí es un plato" for an open price); `ignore` it is not
 * a dish (a dish the import made for it is archived); `unlink` it is not
 * THAT dish (it becomes its own); `restore` it is a dish after all (the
 * import decides which). Every decision is the owner's: nothing decides
 * that product automatically again (`ownerTouched`). */
export async function updateLink(rid: string, provider: PosProvider, linkId: string, body: LinkAction): Promise<LinkView> {
  const integ = await connectedIntegration(rid, provider);
  const links = await currentLinks(rid, provider, integ.epoch);
  const link = links.get(linkId);
  if (!link) throw new RequestError("link_not_found", 404);
  const owner = { ownerTouched: true, ignoredReason: null, confidence: null };
  const createNow = new Set<string>();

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
      next = { ...link, ...owner, status: "confirmed", menuItemId: body.menuItemId, matchedBy: by ?? "manual", candidates: [] };
      break;
    }
    case "create":
    case "unlink":
      // A product that left the POS is history: nothing to make of it.
      if (link.removedAt !== null) throw new RequestError("link_not_found", 404);
      next = { ...link, ...owner, status: "unmapped", menuItemId: null, matchedBy: null, candidates: [], noAuto: true };
      createNow.add(linkId);
      break;
    case "ignore":
      next = { ...link, ...owner, status: "ignored", menuItemId: null, matchedBy: null, candidates: [] };
      break;
    case "restore":
      next = { ...link, ...owner, status: "unmapped", menuItemId: null, matchedBy: null, candidates: [] };
      break;
    default:
      throw new RequestError("bad_action", 400);
  }
  const work = new Map(links);
  work.set(linkId, next);
  const [categories, ctx] = await Promise.all([currentCategories(rid, provider, integ.epoch), restaurantContext(rid)]);
  // `catalogChanged` carries the decision itself, so it is written even if
  // the walk leaves it as is. No AI call here, but what the AI may still
  // see on a later sync keeps waiting — only the tapped product is decided
  // (`createNow`, or the owner's mark on it).
  await reconcile(rid, provider, integ.epoch, links, work, categories, new Map([[linkId, next]]), new Map(), {
    inclusive: ctx.inclusive,
    currency: ctx.currency,
    ai: false,
    aiPending: aiPendingFor(ctx.plan, integ),
    createNow,
  });
  return viewOf(linkId, work.get(linkId)!, ctx.inclusive);
}

/** Daily: re-sync every bound location (the AI only where the plan
 * allows it — and only for what is new: `aiAskedAt`, unpaired categories). */
export async function syncAllCatalogs(): Promise<{ synced: number; failed: number }> {
  let synced = 0;
  let failed = 0;
  const conns = await db().collection("posConnections").where("status", "==", "active").get();
  for (const conn of conns.docs) {
    const provider = conn.get("provider") as PosProvider;
    for (const rid of Object.values((conn.get("locations") as Record<string, string> | undefined) ?? {})) {
      try {
        await syncCatalog(rid, provider);
        synced += 1;
      } catch (err) {
        failed += 1;
        logger.warn("POS daily catalog sync failed", { rid, provider, err });
      }
    }
  }
  return { synced, failed };
}
