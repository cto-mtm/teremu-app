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
