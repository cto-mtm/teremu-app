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
  isTillKey,
  POS_DISH_AUTO_CONFIDENCE,
  POS_SECTION_AUTO_CONFIDENCE,
  posAiAllowed,
  posAiDishDecision,
  posAiWaiting,
  posAsks,
  posNoticeHidden,
  posPendingCounts,
  posRemovalAllowed,
  posSectionAuto,
  posArchiveAction,
  posDishName,
  posImportStep,
  posPriceUpdate,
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

describe("import: the POS catalog is the menu", () => {
  it("names one dish per size: the item, or Item · Size", () => {
    expect(posDishName({ name: "Croquetas de jamón" })).toBe("Croquetas de jamón");
    expect(posDishName({ name: "Burger — Grande", itemName: "Burger", variationName: "Grande" })).toBe("Burger · Grande");
    // A single-size item has no size in its name, whatever Square calls the variation.
    expect(posDishName({ name: "Caña", itemName: "Caña", variationName: null })).toBe("Caña");
    expect(posDishName({ name: "  Oreja  " })).toBe("Oreja");
  });

  it("asks when the matcher found a dish, waits for an unasked AI, never creates an open price", () => {
    expect(posImportStep({ candidates: 1, awaitingAi: true, openPrice: true })).toBe("ask");
    expect(posImportStep({ candidates: 0, awaitingAi: true, openPrice: false })).toBe("wait");
    expect(posImportStep({ candidates: 0, awaitingAi: false, openPrice: true })).toBe("ask_open");
    expect(posImportStep({ candidates: 0, awaitingAi: false, openPrice: false })).toBe("create");
  });
});

describe("price follows the POS", () => {
  it("overwrites the dish price with the POS price and marks it the POS's", () => {
    expect(posPriceUpdate({ price: 3 }, [14])).toEqual({ price: 14, changed: true, claim: true });
    expect(posPriceUpdate({ price: 3, priceSource: "pos" }, [14])).toEqual({ price: 14, changed: true, claim: false });
    // Same price, not marked yet: mark it (no change of price).
    expect(posPriceUpdate({ price: 14 }, [14])).toEqual({ price: 14, changed: false, claim: true });
    // Same price, already the POS's: nothing to write (sub-cent float noise too).
    expect(posPriceUpdate({ price: 14, priceSource: "pos" }, [14.001])).toBeNull();
  });

  it("a released dish gets back the owner's price from before the POS claimed it", () => {
    // A wrong link set 3 € to 14 €; the link went: back to 3 €.
    expect(posPriceUpdate({ price: 14, priceSource: "pos", ownerPrice: 3 }, [])).toEqual({ release: true, price: 3 });
    // A dish the import made has no owner's price: it keeps the last POS one.
    expect(posPriceUpdate({ price: 14, priceSource: "pos", ownerPrice: null }, [])).toEqual({ release: true, price: null });
  });

  it("never touches a price the owner took over", () => {
    expect(posPriceUpdate({ price: 3, priceSource: "owner" }, [14])).toBeNull();
  });

  it("an open price keeps the Teremu price; sizes that disagree release it", () => {
    expect(posPriceUpdate({ price: 9 }, [null])).toBeNull();
    expect(posPriceUpdate({ price: 9, priceSource: "pos" }, [null])).toEqual({ release: true, price: null });
    expect(posPriceUpdate({ price: 12, priceSource: "pos" }, [12, 15])).toEqual({ release: true, price: null });
    expect(posPriceUpdate({ price: 12 }, [12, 15])).toBeNull();
    // An open price next to a fixed one: the fixed one is the price.
    expect(posPriceUpdate({ price: 2 }, [null, 6.5])).toEqual({ price: 6.5, changed: true, claim: true });
  });

  it("works on the menu-convention price the caller converted (tax included or not)", () => {
    // 10 € + 10 % added in the POS, on an IVA-inclusive menu, is 11 € (money.ts menuPriceMinor).
    expect(posPriceUpdate({ price: 10 }, [11])).toEqual({ price: 11, changed: true, claim: true });
  });
});

describe("removed in the POS", () => {
  const link = (removed: boolean) => ({ removed });

  it("archives a dish when every product it sells as left the POS — unless the owner brought it back", () => {
    expect(posArchiveAction({ active: true, posArchived: false, links: [link(true)] })).toBe("archive");
    expect(posArchiveAction({ active: true, posArchived: false, kept: true, links: [link(true)] })).toBeNull();
    // A dish no product ever sold as (the owner's own): never.
    expect(posArchiveAction({ active: true, posArchived: false, links: [] })).toBeNull();
  });

  it("never archives a dish another live product still sells as", () => {
    expect(posArchiveAction({ active: true, posArchived: false, links: [link(true), link(false)] })).toBeNull();
  });

  it("archives a dish the import made once no product sells as it", () => {
    expect(posArchiveAction({ active: true, posArchived: false, fromPos: true, links: [] })).toBe("archive");
    expect(posArchiveAction({ active: true, posArchived: false, fromPos: true, links: [link(false)] })).toBeNull();
  });

  it("restores a dish the POS archived when a product comes back — never one the owner archived", () => {
    expect(posArchiveAction({ active: false, posArchived: true, links: [link(false)] })).toBe("restore");
    expect(posArchiveAction({ active: false, posArchived: false, links: [link(false)] })).toBeNull();
    expect(posArchiveAction({ active: false, posArchived: true, links: [link(true)] })).toBeNull();
  });
});

describe("till keys", () => {
  it("filters names without letters, sold or not", () => {
    expect(isTillKey({ name: "13", openPrice: true, sold: false })).toBe(true);
    expect(isTillKey({ name: "100", openPrice: false, sold: true })).toBe(true);
  });

  it("filters an open price that never sold; one that sold comes back", () => {
    expect(isTillKey({ name: "Importe libre", openPrice: true, sold: false })).toBe(true);
    expect(isTillKey({ name: "Importe libre", openPrice: true, sold: true })).toBe(false);
  });

  it("never filters a fixed-price product with a name", () => {
    expect(isTillKey({ name: "Caña", openPrice: false, sold: false })).toBe(false);
  });
});

describe("AI confidence thresholds", () => {
  it("links a named dish only at or above the dish threshold", () => {
    expect(posAiDishDecision({ menuItemId: "d1", confidence: POS_DISH_AUTO_CONFIDENCE, similar: false })).toBe("link");
    expect(posAiDishDecision({ menuItemId: "d1", confidence: 0.89, similar: true })).toBe("ask");
  });

  it("'no dish' creates — unless the name matcher sees a similar one and the AI isn't sure", () => {
    expect(posAiDishDecision({ menuItemId: null, confidence: 0.95, similar: true })).toBe("create");
    expect(posAiDishDecision({ menuItemId: null, confidence: 0.4, similar: false })).toBe("create");
    expect(posAiDishDecision({ menuItemId: null, confidence: 0.4, similar: true })).toBe("ask");
  });

  it("applies a section at or above its own, lower, threshold", () => {
    expect(POS_SECTION_AUTO_CONFIDENCE).toBeLessThan(POS_DISH_AUTO_CONFIDENCE);
    expect(posSectionAuto(0.85)).toBe(true);
    expect(posSectionAuto(0.84)).toBe(false);
  });
});

describe("waiting for the AI, and removals", () => {
  const now = Date.parse("2026-11-06T12:00:00Z");
  it("a product waits for the AI until asked, 3 failed syncs, or 48 h of waiting", () => {
    expect(posAiWaiting({}, now)).toBe(true); // never waited yet: starts now
    expect(posAiWaiting({ aiPendingSince: now - 3_600_000 }, now)).toBe(true);
    expect(posAiWaiting({ aiAskedAt: now }, now)).toBe(false);
    expect(posAiWaiting({ aiFailures: 2 }, now)).toBe(true);
    expect(posAiWaiting({ aiFailures: 3 }, now)).toBe(false);
    expect(posAiWaiting({ aiPendingSince: now - 49 * 3_600_000 }, now)).toBe(false);
  });

  it("never removes every live product, nor more than half", () => {
    expect(posRemovalAllowed(270, 0)).toBe(true);
    expect(posRemovalAllowed(270, 3)).toBe(true);
    expect(posRemovalAllowed(10, 5)).toBe(true);
    expect(posRemovalAllowed(10, 6)).toBe(false);
    expect(posRemovalAllowed(270, 270)).toBe(false);
    expect(posRemovalAllowed(1, 1)).toBe(false);
  });
});

describe("what waits for the owner (the POS notice)", () => {
  const onMenu = (id: string) => id === "d1";
  type Link = { removed: boolean; status: "unmapped" | "auto" | "confirmed" | "ignored"; candidates: { menuItemId: string }[]; openPrice: boolean; categoryId: string | null };
  const link = (over: Partial<Link> = {}): Link => ({
    removed: false,
    status: "unmapped",
    candidates: [],
    openPrice: false,
    categoryId: null,
    ...over,
  });

  it("a question is a candidate still on the menu, or an open price with none", () => {
    expect(posAsks({ candidates: [{ menuItemId: "d1" }], openPrice: false }, onMenu)).toBe(true);
    expect(posAsks({ candidates: [{ menuItemId: "gone" }], openPrice: true }, onMenu)).toBe(false);
    expect(posAsks({ candidates: [], openPrice: true }, onMenu)).toBe(true);
    // No candidate, a fixed price: waiting for the AI, nothing to answer.
    expect(posAsks({ candidates: [], openPrice: false }, onMenu)).toBe(false);
  });

  it("counts live unmapped questions and the asked pairings of categories still in use", () => {
    const counts = posPendingCounts(
      [
        link({ candidates: [{ menuItemId: "d1" }], categoryId: "tapas" }),
        link({ openPrice: true }),
        link({ categoryId: "bebidas" }), // waiting
        link({ removed: true, candidates: [{ menuItemId: "d1" }], categoryId: "old" }),
        link({ status: "ignored", categoryId: "extras" }),
        link({ status: "auto", categoryId: "principales" }),
      ],
      [
        { id: "tapas", section: "Tapas", confirmed: false },
        { id: "bebidas", section: "Bebidas", confirmed: true },
        { id: "principales", section: "Platos", confirmed: false },
        { id: "extras", section: "Extras", confirmed: false }, // only ignored products
        { id: "old", section: "Viejo", confirmed: false }, // only removed products
        { id: "unused", section: "Nada", confirmed: false },
      ],
      onMenu,
    );
    expect(counts).toEqual({ questions: 2, sections: 2 });
  });

  it("a category without a proposal yet is not asked", () => {
    expect(posPendingCounts([link({ status: "auto", categoryId: "c" })], [{ id: "c", section: null }], onMenu).sections).toBe(0);
  });

  it("'Más tarde' hides it for that business day, unless more is waiting than when it was put off", () => {
    const dismissed = { day: "2026-11-06", questions: 3, sections: 1 };
    expect(posNoticeHidden(null, "2026-11-06", { questions: 3, sections: 1 })).toBe(false);
    expect(posNoticeHidden(dismissed, "2026-11-06", { questions: 3, sections: 1 })).toBe(true);
    expect(posNoticeHidden(dismissed, "2026-11-06", { questions: 1, sections: 0 })).toBe(true);
    expect(posNoticeHidden(dismissed, "2026-11-06", { questions: 4, sections: 1 })).toBe(false);
    expect(posNoticeHidden(dismissed, "2026-11-06", { questions: 3, sections: 2 })).toBe(false);
    expect(posNoticeHidden(dismissed, "2026-11-07", { questions: 1, sections: 0 })).toBe(false);
  });
});
