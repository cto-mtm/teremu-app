import { describe, expect, it } from "vitest";
import {
  businessDayIn,
  cutoffMinutes,
  hasNoLetters,
  isNotADish,
  mayAutoSetAside,
  manualSyncRetryAt,
  mayDecideAutomatically,
  nextBusinessDayAt,
  nextDailySalesSyncAt,
  nextLocalTime,
  pairSectionByName,
  posAiAllowed,
  salesPollDue,
  sectionToApply,
} from "./pos.js";

const at = (iso: string) => Date.parse(iso);

describe("business day and the daily sales sync", () => {
  it("reads the cutoff, defaulting anything odd to 04:00", () => {
    expect(cutoffMinutes("05:30")).toBe(330);
    expect(cutoffMinutes("nope")).toBe(240);
    expect(cutoffMinutes("25:00")).toBe(240);
    expect(cutoffMinutes(undefined)).toBe(240);
  });

  it("puts service past midnight on the day it started", () => {
    // 02:30 in Madrid (CET, UTC+1) on Jan 16 still belongs to Jan 15.
    expect(businessDayIn(at("2026-01-16T01:30:00Z"), "Europe/Madrid")).toBe("2026-01-15");
    expect(businessDayIn(at("2026-01-16T03:30:00Z"), "Europe/Madrid")).toBe("2026-01-16");
    expect(businessDayIn(at("2026-01-16T03:30:00Z"), "Not/AZone")).toBe("2026-01-15"); // UTC, minus 4 h
  });

  it("schedules Free's sync the next morning, 2 h after the cutoff, in the restaurant's zone", () => {
    // Madrid in winter is UTC+1: 06:00 local = 05:00Z.
    expect(nextDailySalesSyncAt(at("2026-01-15T20:00:00Z"), "Europe/Madrid")).toBe(at("2026-01-16T05:00:00Z"));
    // Before 06:00 local it is still today's morning.
    expect(nextDailySalesSyncAt(at("2026-01-16T03:00:00Z"), "Europe/Madrid")).toBe(at("2026-01-16T05:00:00Z"));
    // Summer time (UTC+2): 06:00 local = 04:00Z.
    expect(nextDailySalesSyncAt(at("2026-07-15T20:00:00Z"), "Europe/Madrid")).toBe(at("2026-07-16T04:00:00Z"));
    // Los Angeles (UTC−8 in January) with a 05:00 cutoff: 07:00 local = 15:00Z.
    expect(nextDailySalesSyncAt(at("2026-01-15T16:00:00Z"), "America/Los_Angeles", "05:00")).toBe(at("2026-01-16T15:00:00Z"));
  });

  it("crosses a DST change on the right wall-clock time", () => {
    // Madrid springs forward on 2026-03-29 (02:00 → 03:00): 06:00 that morning is 04:00Z.
    expect(nextDailySalesSyncAt(at("2026-03-28T20:00:00Z"), "Europe/Madrid")).toBe(at("2026-03-29T04:00:00Z"));
  });

  it("is always strictly in the future", () => {
    const now = at("2026-01-16T05:00:00Z"); // exactly 06:00 in Madrid
    expect(nextLocalTime(now, "Europe/Madrid", 360)).toBe(at("2026-01-17T05:00:00Z"));
    expect(nextBusinessDayAt(now, "UTC")).toBe(at("2026-01-17T04:00:00Z"));
  });
});

describe("manual sync allowance", () => {
  const base = { perDay: 1, timeZone: "Europe/Madrid" as const };
  const now = at("2026-01-16T12:00:00Z"); // business day 2026-01-16 in Madrid

  it("lets the first manual sync of the business day run", () => {
    expect(manualSyncRetryAt({ ...base, now, state: null })).toBe(0);
    expect(manualSyncRetryAt({ ...base, now, state: { day: "2026-01-15", count: 1 } })).toBe(0);
  });

  it("holds the second one until the next business day starts", () => {
    // 04:00 Madrid on Jan 17 = 03:00Z.
    expect(manualSyncRetryAt({ ...base, now, state: { day: "2026-01-16", count: 1 } })).toBe(at("2026-01-17T03:00:00Z"));
  });

  it("counts the night after midnight with the day that started it", () => {
    const lateNight = at("2026-01-17T01:00:00Z"); // 02:00 Madrid, still business day Jan 16
    expect(manualSyncRetryAt({ ...base, now: lateNight, state: { day: "2026-01-16", count: 1 } })).toBe(at("2026-01-17T03:00:00Z"));
  });

  it("never holds an unlimited plan", () => {
    expect(manualSyncRetryAt({ ...base, perDay: Infinity, now, state: { day: "2026-01-16", count: 50 } })).toBe(0);
  });
});

describe("scheduler due check", () => {
  const max = 30 * 60_000;
  it("is due when the time has come", () => {
    expect(salesPollDue(undefined, 1000, "daily", max)).toBe(true);
    expect(salesPollDue(500, 1000, "daily", max)).toBe(true);
    expect(salesPollDue(5000, 1000, "daily", max)).toBe(false);
  });
  it("a live plan does not wait out a daily schedule left from Free", () => {
    const tomorrow = 1000 + 20 * 3_600_000;
    expect(salesPollDue(tomorrow, 1000, "daily", max)).toBe(false);
    expect(salesPollDue(tomorrow, 1000, "live", max)).toBe(true);
    expect(salesPollDue(1000 + 10 * 60_000, 1000, "live", max)).toBe(false);
  });
});

describe("AI catalog setup", () => {
  it("paid plans use it on every sync", () => {
    expect(posAiAllowed("every_sync", 3, 3)).toBe(true);
  });
  it("Free uses it once per connection epoch", () => {
    expect(posAiAllowed("first_import", undefined, 1)).toBe(true);
    expect(posAiAllowed("first_import", 1, 1)).toBe(false);
    // A different merchant (epoch bump) is a new connection: one more setup.
    expect(posAiAllowed("first_import", 1, 2)).toBe(true);
  });
});

describe("not a dish", () => {
  it("a name with no letters is a till key", () => {
    for (const name of ["0", "17", "100", " 34 ", "#3", "1.50", "--"]) expect(hasNoLetters(name), name).toBe(true);
    for (const name of ["D. Croqueta", "7up", "Ñoquis", "Café"]) expect(hasNoLetters(name), name).toBe(false);
  });

  it("digits always; an open price only when nothing on the menu matches", () => {
    expect(isNotADish({ name: "17", openPrice: true, hasMatch: false })).toBe(true);
    expect(isNotADish({ name: "17", openPrice: false, hasMatch: true })).toBe(true);
    expect(isNotADish({ name: "Copa Tintos", openPrice: true, hasMatch: false })).toBe(true);
    expect(isNotADish({ name: "Copa Tintos", openPrice: true, hasMatch: true })).toBe(false);
    expect(isNotADish({ name: "Solomillo", openPrice: false, hasMatch: false })).toBe(false);
  });

  it("never decides for the owner or over a link", () => {
    const base = { status: "unmapped", menuItemId: null };
    expect(mayDecideAutomatically(base)).toBe(true);
    expect(mayDecideAutomatically({ ...base, ownerTouched: true })).toBe(false);
    expect(mayDecideAutomatically({ ...base, noAuto: true })).toBe(false);
    expect(mayDecideAutomatically({ status: "auto", menuItemId: "d1" })).toBe(false);
    expect(mayDecideAutomatically({ status: "confirmed", menuItemId: "d1" })).toBe(false);
    expect(mayDecideAutomatically({ status: "ignored", menuItemId: null })).toBe(false);
  });
});

describe("setting aside, safely", () => {
  const base = { name: "Menú del día", openPrice: true, hasMatch: false, legacy: false, awaitingAi: false };
  it("sets aside an unmatched open price once nothing can match it", () => {
    expect(mayAutoSetAside(base)).toBe(true);
    expect(mayAutoSetAside({ ...base, hasMatch: true })).toBe(false);
  });
  it("waits while this sync's AI hasn't been asked about it (batch cap, failed call)", () => {
    expect(mayAutoSetAside({ ...base, awaitingAi: true })).toBe(false);
  });
  it("leaves products stored before automatic decisions to the owner — except till keys", () => {
    expect(mayAutoSetAside({ ...base, legacy: true })).toBe(false);
    expect(mayAutoSetAside({ ...base, name: "17", legacy: true, awaitingAi: true })).toBe(true);
  });
});

describe("section pairing", () => {
  it("pairs with an existing section by name, accents and case folded", () => {
    expect(pairSectionByName("BEBIDAS", ["Entrantes", "Bebidas"])).toBe("Bebidas");
    expect(pairSectionByName("Cafés", ["Cafes", "Postres"])).toBe("Cafes");
    expect(pairSectionByName("Postre", ["Postres"])).toBe("Postres");
  });
  it("proposes the category's own name when nothing is close", () => {
    expect(pairSectionByName(" Vermuts ", ["Entrantes"])).toBe("Vermuts");
    expect(pairSectionByName("Tapas", [])).toBe("Tapas");
  });

  it("fills an empty section and replaces only what the import wrote", () => {
    expect(sectionToApply({ section: null }, "Entrantes", ["Tapas"])).toBe("Entrantes");
    expect(sectionToApply({ section: "  " }, "Entrantes", [])).toBe("Entrantes");
    expect(sectionToApply({ section: "Tapas", origin: "pos" }, "Entrantes", ["Tapas"])).toBe("Entrantes");
    expect(sectionToApply({ section: "tapas", origin: "pos" }, "Entrantes", ["Tapas"])).toBe("Entrantes");
  });
  it("never overwrites a section the owner typed", () => {
    expect(sectionToApply({ section: "Para picar", origin: "pos" }, "Entrantes", ["Tapas"])).toBeNull();
    expect(sectionToApply({ section: "Tapas", origin: "manual" }, "Entrantes", ["Tapas"])).toBeNull();
    expect(sectionToApply({ section: "Tapas" }, "Entrantes", ["Tapas"])).toBeNull();
    expect(sectionToApply({ section: "Entrantes", origin: "pos" }, "Entrantes", ["Tapas"])).toBeNull();
  });
});
