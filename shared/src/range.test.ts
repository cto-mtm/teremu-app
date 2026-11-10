import { describe, expect, it } from "vitest";
import { periodBounds, quarterStartOf } from "./range.js";

describe("periodBounds", () => {
  it("covers this quarter so far and the whole previous one", () => {
    expect(periodBounds("quarter", "2026-11-10")).toEqual({ from: "2026-10-01", to: "2026-11-10" });
    expect(periodBounds("prevQuarter", "2026-11-10")).toEqual({ from: "2026-07-01", to: "2026-09-30" });
  });

  it("crosses the year: the quarter before January is Q4", () => {
    expect(periodBounds("prevQuarter", "2027-02-03")).toEqual({ from: "2026-10-01", to: "2026-12-31" });
  });

  it("is calendar, not a rolling count: filing day 20 of the new quarter still reaches back to July 1", () => {
    // 20 Oct minus 90 days would start on 22 Jul and lose 1-21 Jul.
    expect(periodBounds("prevQuarter", "2026-10-20").from).toBe("2026-07-01");
  });

  it("year and previous year", () => {
    expect(periodBounds("year", "2026-11-10")).toEqual({ from: "2026-01-01", to: "2026-11-10" });
    expect(periodBounds("prevYear", "2026-11-10")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
  });

  it("quarterStartOf snaps to the first day of the quarter", () => {
    expect(quarterStartOf("2026-03-31")).toBe("2026-01-01");
    expect(quarterStartOf("2026-04-01")).toBe("2026-04-01");
  });
});
