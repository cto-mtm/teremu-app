import { todayIn, DEFAULT_TIMEZONE } from "./dates.js";
import { foldName } from "./utils.js";
import { nameSimilarity } from "./similarity.js";
import type { PosAiCatalog, PosSalesSync } from "./vocab.js";

/**
 * POS rules both sides rely on (docs/pos.md §Plan gating, §The review
 * page, §Section pairing). Pure: no I/O, no clock — `now` is passed in.
 */

// ── Business days and the daily sales sync ──────────────────────────

/** "HH:MM" → minutes after midnight; anything unreadable is 04:00. */
export function cutoffMinutes(cutoff: string | null | undefined): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(cutoff ?? "");
  const minutes = m ? Number(m[1]) * 60 + Number(m[2]) : 240;
  return Number.isFinite(minutes) && minutes >= 0 && minutes < 24 * 60 ? minutes : 240;
}

/** The business day an instant belongs to: its local date after pulling
 * the clock back by the cutoff (service past midnight belongs to the day
 * it started). An unknown zone is UTC, like `todayIn`. */
export function businessDayIn(ms: number, timeZone: string | null | undefined, cutoff?: string | null): string {
  return todayIn(timeZone, ms - cutoffMinutes(cutoff) * 60_000);
}

/** Free's daily sales sync runs this long after the business day ends
 * (default cutoff 04:00 → 06:00 local): yesterday's service is closed. */
export const DAILY_SALES_SYNC_DELAY_MIN = 120;

const zoneOk = (timeZone: string | null | undefined): string => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timeZone || DEFAULT_TIMEZONE });
    return timeZone || DEFAULT_TIMEZONE;
  } catch {
    return DEFAULT_TIMEZONE;
  }
};

/** How far the zone's wall clock is ahead of UTC at instant `ms`. */
function zoneOffsetMs(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return wall - Math.floor(ms / 1000) * 1000;
}

/** The instant the zone's wall clock reads `date` at `minuteOfDay`. */
function localToUtc(date: string, minuteOfDay: number, timeZone: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, minuteOfDay);
  const first = guess - zoneOffsetMs(guess, timeZone);
  return guess - zoneOffsetMs(first, timeZone); // second pass settles a DST edge
}

const nextDate = (date: string): string => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
};

/** The next instant after `now` at which the restaurant's clock reads
 * `minuteOfDay` (0–1439). */
export function nextLocalTime(now: number, timeZone: string | null | undefined, minuteOfDay: number): number {
  const tz = zoneOk(timeZone);
  const today = todayIn(tz, now);
  const at = localToUtc(today, minuteOfDay, tz);
  return at > now ? at : localToUtc(nextDate(today), minuteOfDay, tz);
}

/** When Free's next daily sales sync is due: the next morning, after the
 * business-day cutoff, in the restaurant's zone. */
export const nextDailySalesSyncAt = (now: number, timeZone: string | null | undefined, cutoff?: string | null): number =>
  nextLocalTime(now, timeZone, (cutoffMinutes(cutoff) + DAILY_SALES_SYNC_DELAY_MIN) % (24 * 60));

/** When the next business day starts — when a spent daily allowance of
 * manual syncs comes back. */
export const nextBusinessDayAt = (now: number, timeZone: string | null | undefined, cutoff?: string | null): number =>
  nextLocalTime(now, timeZone, cutoffMinutes(cutoff));

/** Manual "sync now" runs used today (the counter resets with the business day). */
export const manualSyncsUsed = (state: { day: string; count: number } | null | undefined, today: string): number =>
  state?.day === today ? state.count : 0;

/** When a held "sync now" may run again; 0 = it may run now. */
export function manualSyncRetryAt(opts: {
  state: { day: string; count: number } | null | undefined;
  perDay: number;
  now: number;
  timeZone: string | null | undefined;
  cutoff?: string | null;
}): number {
  if (!Number.isFinite(opts.perDay)) return 0;
  const today = businessDayIn(opts.now, opts.timeZone, opts.cutoff);
  return manualSyncsUsed(opts.state, today) < opts.perDay ? 0 : nextBusinessDayAt(opts.now, opts.timeZone, opts.cutoff);
}

/** Whether the scheduler should poll now. A live plan also polls when the
 * stored schedule is further out than its own longest wait — a Free
 * restaurant that just upgraded must not wait for tomorrow morning. */
export function salesPollDue(nextPollAt: number | null | undefined, now: number, mode: PosSalesSync, liveMaxMs: number): boolean {
  const at = nextPollAt ?? 0;
  return at <= now || (mode === "live" && at - now > liveMaxMs);
}

// ── AI catalog setup ────────────────────────────────────────────────

/** Whether this catalog sync may use the AI: always on paid plans; on
 * Free only until it has run once under this connection epoch. */
export const posAiAllowed = (mode: PosAiCatalog, setupEpoch: number | null | undefined, epoch: number): boolean =>
  mode === "every_sync" || setupEpoch !== epoch;

// ── Not a dish ──────────────────────────────────────────────────────

/** A name with no letters at all ("17", "100", "#3") — a table or amount
 * key on the till, never a dish. */
export const hasNoLetters = (name: string): boolean => !/\p{L}/u.test(name);

/** Products sent to "no son platos" without asking: a name with no
 * letters, or an open price (an amount typed at the till) that nothing on
 * the menu matches. */
export const isNotADish = (p: { name: string; openPrice: boolean; hasMatch: boolean }): boolean =>
  hasNoLetters(p.name) || (p.openPrice && !p.hasMatch);

/** Only an untouched, unlinked product may be decided automatically:
 * never one that has a link, or that the owner already decided on. */
export const mayDecideAutomatically = (l: {
  status: string;
  menuItemId: string | null;
  ownerTouched?: boolean;
  noAuto?: boolean;
}): boolean => l.status === "unmapped" && !l.menuItemId && !l.ownerTouched && !l.noAuto;

/**
 * Whether the "no son platos" pass may set this product aside now
 * (docs/pos.md §The review page). A name with no letters always may. An
 * open price only once nothing can match it any more: never while this
 * sync's AI could still suggest a dish but hasn't been asked about it
 * (`awaitingAi`: the batch cap, a failed call), and never for a product
 * stored before automatic decisions existed (`ownerTouched` absent): the
 * old page could restore products without leaving a mark, so those are
 * left to the owner.
 */
export function mayAutoSetAside(p: {
  name: string;
  openPrice: boolean;
  hasMatch: boolean;
  legacy: boolean;
  awaitingAi: boolean;
}): boolean {
  if (hasNoLetters(p.name)) return true;
  if (p.legacy || p.awaitingAi) return false;
  return isNotADish(p);
}

/**
 * A till key (docs/pos.md §Till keys): a product with no letters in its
 * name ("0", "13", "100" — table and amount keys), or an open price that
 * never sold in the imported sales history. Filtered out entirely: not a
 * dish, not in any review list, never sent to the AI. It comes back on its
 * own when it stops being one (a lettered name, a real sale) — unless the
 * owner decided on it.
 */
export const isTillKey = (p: { name: string; openPrice: boolean; sold: boolean }): boolean =>
  hasNoLetters(p.name) || (p.openPrice && !p.sold);

// ── The AI's confidence (docs/pos.md §The AI analysis) ──────────────

/**
 * At or above these the AI's answer is applied without asking; below, the
 * owner is asked with the AI's proposal pre-selected.
 *
 * Dish ≥ 0.90: a wrong product → dish link silently moves sales to another
 * dish's margin AND overwrites that dish's price with the POS's, so only a
 * near-certain answer may act alone. Section ≥ 0.85: a wrong section is
 * cosmetic — visible on the Menu page and fixed in one tap — so a slightly
 * lower bar keeps the owner from confirming the obvious ("Vinos" → "Vinos").
 */
export const POS_DISH_AUTO_CONFIDENCE = 0.9;
export const POS_SECTION_AUTO_CONFIDENCE = 0.85;

/** What the AI's answer about one product does: link it to the dish it
 * named (confident), ask the owner (a dish named, not confident — or "no
 * dish" while the name matcher still sees a similar one, not confident),
 * or let the import create its own dish. */
export function posAiDishDecision(p: { menuItemId: string | null; confidence: number; similar: boolean }): "link" | "ask" | "create" {
  if (p.menuItemId) return p.confidence >= POS_DISH_AUTO_CONFIDENCE ? "link" : "ask";
  return p.similar && p.confidence < POS_DISH_AUTO_CONFIDENCE ? "ask" : "create";
}

/** A product the AI has not answered for waits (is not created yet) at
 * most this many failed AI syncs, or this long after it started waiting
 * (`aiPendingSince`, stamped the first time it waits) — then it is treated
 * as asked and imported, so one batch that keeps failing can never hold
 * products back for good. */
export const POS_AI_MAX_FAILURES = 3;
export const POS_AI_MAX_WAIT_MS = 48 * 3_600_000;

/** Whether a product still waits for the AI (docs/pos.md §Import). */
export const posAiWaiting = (
  l: { aiAskedAt?: number | null; aiFailures?: number | null; aiPendingSince?: number | null },
  now: number,
): boolean => !l.aiAskedAt && (l.aiFailures ?? 0) < POS_AI_MAX_FAILURES && now - (l.aiPendingSince ?? now) < POS_AI_MAX_WAIT_MS;

/**
 * Whether a catalog sync may mark products as removed (and archive their
 * dishes): never when it would remove every live product, nor more than
 * half of them — an empty or truncated catalog read (a POS hiccup, a
 * location mix-up) must not empty the menu. Then nothing is removed and
 * the sync logs it; a real mass removal shows on the next syncs too and
 * needs a look.
 */
export const posRemovalAllowed = (live: number, removing: number): boolean =>
  removing === 0 || (removing < live && removing <= live / 2);

/** Whether a section proposal is applied without asking. */
export const posSectionAuto = (confidence: number): boolean => confidence >= POS_SECTION_AUTO_CONFIDENCE;

// ── Import: the POS catalog IS the menu ─────────────────────────────

/** The dish a POS product becomes (docs/pos.md §Import): the item's name,
 * or "Item · Size" for an item sold in several sizes — one dish per size,
 * since each size has its own plate cost. */
export function posDishName(p: { name: string; itemName?: string | null; variationName?: string | null }): string {
  const item = p.itemName?.trim();
  const size = p.variationName?.trim();
  return (item && size ? `${item} · ${size}` : p.name.trim()).slice(0, 200);
}

/**
 * What the import does with one live, unlinked, not-set-aside product
 * after the matcher ran (docs/pos.md §Import):
 *
 *   ask   the matcher found a plausible dish the product is not linked to
 *         yet: ONE question to the owner ("¿es tu plato X?")
 *   wait  this sync's AI could still find one but hasn't seen it (the batch
 *         cap, a failed call): decided on a later sync
 *   ask_open  an open price with no match: never a dish on its own (it may
 *         be a custom amount) — the owner says whether it is one
 *   create    otherwise: the product becomes a dish of its own
 */
export type PosImportStep = "ask" | "wait" | "ask_open" | "create";
export function posImportStep(p: { candidates: number; awaitingAi: boolean; openPrice: boolean }): PosImportStep {
  if (p.candidates > 0) return "ask";
  if (p.awaitingAi) return "wait";
  return p.openPrice ? "ask_open" : "create";
}

const PRICE_EPSILON = 0.005;

/**
 * The menu price a POS sync writes on a linked dish (docs/pos.md §Price
 * follows the POS), or null to leave the dish alone. `posPrices` are the
 * menu-convention prices (tax already converted, money.ts) of every live
 * product linked to the dish; null = an open price.
 *
 *   - the owner took the price over (`priceSource: "owner"`): never
 *   - no fixed price (only open prices), or sizes that disagree (one dish
 *     for several prices — a link made before one-dish-per-size), or no
 *     product any more: the dish is released — no longer the POS's — and
 *     gets back the price it had before the POS first claimed it
 *     (`ownerPrice`, null when there was none to keep: a dish the import
 *     made keeps the last POS price)
 *   - otherwise the POS price, and the dish is marked as the POS's; when
 *     the POS claims a dish that was the owner's (`claim`), the caller
 *     keeps its current price as `ownerPrice`
 */
export function posPriceUpdate(
  dish: { price: number; priceSource?: string | null; ownerPrice?: number | null },
  posPrices: (number | null)[],
): { price: number; changed: boolean; claim: boolean } | { release: true; price: number | null } | null {
  if (dish.priceSource === "owner") return null;
  const fixed = posPrices.filter((p): p is number => p !== null);
  const one = fixed.length > 0 && fixed.every((p) => Math.abs(p - fixed[0]) < PRICE_EPSILON) ? fixed[0] : null;
  if (one === null) return dish.priceSource === "pos" ? { release: true, price: dish.ownerPrice ?? null } : null;
  const changed = Math.abs(dish.price - one) >= PRICE_EPSILON;
  if (!changed && dish.priceSource === "pos") return null;
  return { price: one, changed, claim: dish.priceSource !== "pos" };
}

/**
 * Whether a dish follows its POS products in and out of the menu
 * (docs/pos.md §Removed in the POS). Derived from state only, so a sync
 * that failed half-way decides the same on its retry. `links` are the
 * dish's links that sell as it (removed ones too); `kept` = the owner
 * brought it back after the POS archived it (`posKept`) — then it stays;
 * `fromPos` = the import made it.
 *
 *   archive  every product it sells as left the POS (never while another
 *            is still there), or the import made it and no product sells
 *            as it any more (the owner said it is not a dish, or is another one)
 *   restore  the POS archived it and one of its products is back
 */
export function posArchiveAction(p: {
  active: boolean;
  posArchived: boolean;
  kept?: boolean;
  fromPos?: boolean;
  links: { removed: boolean }[];
}): "archive" | "restore" | null {
  const live = p.links.some((l) => !l.removed);
  if (p.active && !p.kept && !live && (p.links.length > 0 || p.fromPos)) return "archive";
  if (!p.active && p.posArchived && live) return "restore";
  return null;
}

// ── Sections ────────────────────────────────────────────────────────

/** A POS category's menu section without asking anyone: an existing
 * section with (nearly) the same name, else the category's own name. */
export function pairSectionByName(category: string, sections: string[]): string {
  const name = category.trim();
  // Folded, and singular/plural alike ("Postre" is "Postres").
  const keyOf = (s: string) =>
    foldName(s)
      .split(" ")
      .map((w) => w.replace(/s$/, ""))
      .join(" ");
  const key = keyOf(name);
  const same = sections.find((s) => keyOf(s) === key);
  if (same) return same;
  let best: { s: string; score: number } | null = null;
  for (const s of sections) {
    const score = nameSimilarity(name, s);
    if (score >= 0.8 && (!best || score > best.score)) best = { s, score };
  }
  return best?.s ?? name;
}

/** The section a category's pairing writes on a linked dish, or null to
 * leave it: an empty section is filled, and one the import itself wrote
 * (a dish created from the POS whose section is still one of `imported`)
 * is replaced. A section the owner typed is never overwritten. */
export function sectionToApply(
  dish: { section?: string | null; origin?: string | null },
  next: string,
  imported: string[],
): string | null {
  const current = (dish.section ?? "").trim();
  if (current === next) return null;
  if (!current) return next;
  if (dish.origin === "pos" && imported.some((s) => foldName(s) === foldName(current))) return next;
  return null;
}

// ── What waits for the owner: the shell notice (docs/pos.md §The notice) ─

/** What the POS asks the owner: the review page's "¿Es el mismo plato?" /
 * "¿Es un plato?" questions and the section pairings below the AI's
 * threshold. Shown app-wide (the notice), on the Settings card and on
 * the review page — one count, kept on the integration doc. */
export interface PosPending {
  questions: number;
  sections: number;
}

/** Whether a live, unmapped product is one of the review page's questions:
 * "is it your dish X?" while X is still on the menu, or — no candidate —
 * "is this open price a dish?". Otherwise it waits for the AI (or for the
 * next reconcile, once its candidate left the menu): nothing to answer. */
export function posAsks(
  l: { candidates: readonly { menuItemId: string }[]; openPrice: boolean },
  onMenu: (dishId: string) => boolean,
): boolean {
  const top = l.candidates[0];
  return top ? onMenu(top.menuItemId) : l.openPrice;
}

/** The pending counts of one POS: questions (above) and the asked section
 * pairings — a category a live, not ignored product is in, with a proposal
 * nobody has settled. `categoryId` of a link: its POS category or AI group
 * (null = uncategorized, never paired). */
export function posPendingCounts(
  links: Iterable<{
    removed: boolean;
    status: "unmapped" | "auto" | "confirmed" | "ignored";
    candidates: readonly { menuItemId: string }[];
    openPrice: boolean;
    categoryId: string | null;
  }>,
  categories: Iterable<{ id: string; section?: string | null; confirmed?: boolean }>,
  onMenu: (dishId: string) => boolean,
): PosPending {
  let questions = 0;
  const used = new Set<string>();
  for (const l of links) {
    if (l.removed) continue;
    if (l.status !== "ignored" && l.categoryId) used.add(l.categoryId);
    if (l.status === "unmapped" && posAsks(l, onMenu)) questions += 1;
  }
  let sections = 0;
  for (const c of categories) if (used.has(c.id) && c.section && !c.confirmed) sections += 1;
  return { questions, sections };
}

/** A member's "Más tarde" on the POS notice (`memberNotices/{uid}.posPending`):
 * hidden for the rest of that business day — unless more is waiting now
 * than when they put it off, which shows it again at once. */
export function posNoticeHidden(
  dismissed: ({ day: string } & PosPending) | null | undefined,
  today: string,
  now: PosPending,
): boolean {
  return !!dismissed && dismissed.day === today && now.questions <= dismissed.questions && now.sections <= dismissed.sections;
}
