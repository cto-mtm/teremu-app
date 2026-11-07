import { describe, expect, it } from "vitest";
import { todayIn } from "../dates.js";
import { accountsMissing, feedLive, periodCovered, previousMonth, statementNoticeHidden, type ReminderAccount } from "./period.js";

const account = (over: Partial<ReminderAccount> = {}): ReminderAccount => ({
  id: "a1",
  label: "BBVA ••1234",
  status: "active",
  coveredThrough: "2026-09-30",
  ...over,
});

describe("previousMonth", () => {
  it("is the month before, across a year", () => {
    expect(previousMonth("2026-11-01")).toBe("2026-10");
    expect(previousMonth("2027-01-31")).toBe("2026-12");
  });

  it("turns on the restaurant's 1st, not the server's", () => {
    // 1 Dec 03:00 UTC is still 30 Nov in New York: October is the month asked for there.
    const at = Date.UTC(2026, 11, 1, 3, 0);
    expect(previousMonth(todayIn("UTC", at))).toBe("2026-11");
    expect(previousMonth(todayIn("America/New_York", at))).toBe("2026-10");
  });
});

describe("periodCovered", () => {
  it("counts a month covered within the slack of its end", () => {
    expect(periodCovered("2026-10-31", "2026-10")).toBe(true);
    expect(periodCovered("2026-10-27", "2026-10")).toBe(true);
    expect(periodCovered("2026-10-26", "2026-10")).toBe(false);
    expect(periodCovered(null, "2026-10")).toBe(false);
  });
});

describe("feedLive", () => {
  it("is a connection that still delivers rows", () => {
    expect(feedLive(null)).toBe(false);
    expect(feedLive(undefined)).toBe(false);
    expect(feedLive({ provider: "plaid", id: "item-1", status: "active" })).toBe(true);
    expect(feedLive({ provider: "plaid", id: "item-1", status: "consent_expiring" })).toBe(true);
    expect(feedLive({ provider: "plaid", id: "item-1", status: "needs_reauth" })).toBe(false);
    expect(feedLive({ provider: "tink", id: "c-1", status: "revoked" })).toBe(false);
  });
});

describe("accountsMissing", () => {
  it("lists the active accounts last month is missing from", () => {
    expect(accountsMissing([account()], "2026-10")).toEqual([{ id: "a1", label: "BBVA ••1234" }]);
    expect(accountsMissing([account({ coveredThrough: "2026-10-31" })], "2026-10")).toEqual([]);
    expect(accountsMissing([account({ status: "archived" })], "2026-10")).toEqual([]);
  });

  it("never asks for a feed-linked account, and asks again once its feed stops", () => {
    const linked = account({ id: "a2", label: "Chase ••9876", connection: { provider: "plaid", id: "item-1", status: "active" } });
    expect(accountsMissing([linked], "2026-10")).toEqual([]);
    expect(accountsMissing([account(), linked], "2026-10")).toEqual([{ id: "a1", label: "BBVA ••1234" }]);
    expect(accountsMissing([{ ...linked, connection: { provider: "plaid", id: "item-1", status: "needs_reauth" } }], "2026-10")).toEqual([
      { id: "a2", label: "Chase ••9876" },
    ]);
  });
});

describe("statementNoticeHidden", () => {
  it("hides the month a member dismissed, and a snooze until its day", () => {
    expect(statementNoticeHidden(undefined, "2026-10", "2026-11-03")).toBe(false);
    expect(statementNoticeHidden({ period: "2026-10", dismissed: true }, "2026-10", "2026-11-03")).toBe(true);
    expect(statementNoticeHidden({ period: "2026-10", snoozedUntil: "2026-11-04" }, "2026-10", "2026-11-03")).toBe(true);
    expect(statementNoticeHidden({ period: "2026-10", snoozedUntil: "2026-11-04" }, "2026-10", "2026-11-04")).toBe(false);
  });

  it("forgets last month's choice when a new month starts", () => {
    expect(statementNoticeHidden({ period: "2026-09", dismissed: true }, "2026-10", "2026-11-01")).toBe(false);
  });
});
