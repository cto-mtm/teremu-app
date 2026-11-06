import { describe, expect, it } from "vitest";
import { flipSigns, verificationWarnings, verifyBalances, type BalanceRow } from "./verify.js";

// The deterministic balance checks (docs/bank-feeds.md §Reading
// statements): the model never adds up; this code does, to the cent.

const r = (amountMinor: number, balanceAfterMinor?: number): BalanceRow => ({ amountMinor, ...(balanceAfterMinor !== undefined ? { balanceAfterMinor } : {}) });

describe("verifyBalances", () => {
  it("reconciles opening + rows = closing exactly", () => {
    expect(verifyBalances([r(-1_000), r(-2_550), r(10_000)], 50_000, 56_450)).toMatchObject({ integrity: "reconciled", gapMinor: 0, breaks: [] });
  });

  it("a cent off is a mismatch, with the gap", () => {
    const v = verifyBalances([r(-1_000), r(-2_550)], 50_000, 46_451);
    expect(v).toMatchObject({ integrity: "mismatch", gapMinor: 1 });
  });

  it("is unverified when the document prints no balances", () => {
    expect(verifyBalances([r(-1_000), r(-2_550)])).toMatchObject({ integrity: "unverified", breaks: [] });
    expect(verifyBalances([r(-1_000)], 50_000)).toMatchObject({ integrity: "unverified" });
  });

  it("locates the exact row where a running balance breaks", () => {
    const rows = [r(-1_000, 49_000), r(-2_000, 47_500), r(-500, 47_000)];
    const v = verifyBalances(rows, 50_000);
    expect(v.integrity).toBe("mismatch");
    expect(v.breaks).toEqual([{ rows: [1], gapMinor: 500 }]);
    expect(verificationWarnings(v)).toEqual([{ code: "balance_break", row: 2 }]);
  });

  it("chains a newest-first listing backwards and derives its balances", () => {
    const rows = [r(-500, 47_000), r(-2_000, 47_500), r(-500, 49_500)];
    const v = verifyBalances(rows);
    expect(v).toMatchObject({ integrity: "reconciled", newestFirst: true, openingMinor: 50_000, closingMinor: 47_000 });
  });

  it("checks balances printed once a day across the day's rows", () => {
    const rows = [r(-1_000), r(-2_000, 47_000), r(-500), r(-500, 46_000)];
    expect(verifyBalances(rows, 50_000, 46_000).integrity).toBe("reconciled");
    const bad = [r(-1_000), r(-2_000, 47_000), r(-500), r(-600, 46_000)];
    expect(verifyBalances(bad, 50_000).breaks).toEqual([{ rows: [2, 3], gapMinor: 100 }]);
  });
});

describe("flipSigns", () => {
  it("corrects the one row whose sign the running balances prove wrong", () => {
    // A 300,00 credit the model read as a debit.
    const rows = [r(-1_000, 49_000), r(-30_000, 79_000), r(-500, 78_500)];
    const { rows: fixed, flipped } = flipSigns(rows, 50_000, 78_500);
    expect(flipped).toEqual([1]);
    expect(fixed[1].amountMinor).toBe(30_000);
    expect(verifyBalances(fixed, 50_000, 78_500).integrity).toBe("reconciled");
  });

  it("without running balances, flips only a row that alone closes the gap", () => {
    const { rows: fixed, flipped } = flipSigns([r(-1_000), r(-4_000), r(-500)], 50_000, 52_500);
    expect(flipped).toEqual([1]);
    expect(fixed.map((x) => x.amountMinor)).toEqual([-1_000, 4_000, -500]);
  });

  it("never guesses between two rows that could explain the gap", () => {
    const { flipped } = flipSigns([r(-1_000), r(-1_000)], 10_000, 10_000);
    expect(flipped).toEqual([]);
  });

  it("leaves a break no sign explains alone", () => {
    const rows = [r(-1_000, 49_000), r(-2_000, 47_500)];
    const { rows: same, flipped } = flipSigns(rows, 50_000);
    expect(flipped).toEqual([]);
    expect(same).toBe(rows);
  });

  it("a reconciled statement is untouched", () => {
    const rows = [r(-1_000, 49_000)];
    expect(flipSigns(rows, 50_000, 49_000)).toEqual({ rows, flipped: [] });
  });
});

describe("verificationWarnings", () => {
  it("names the gap, each broken row (1-based) and each corrected sign", () => {
    const v = verifyBalances([r(-1_000, 49_000), r(-2_000, 47_500)], 50_000, 47_500);
    expect(verificationWarnings(v, [0])).toEqual([
      { code: "footer_mismatch", gapMinor: 500 },
      { code: "balance_break", row: 2 },
      { code: "sign_flipped", row: 1 },
    ]);
  });
});
