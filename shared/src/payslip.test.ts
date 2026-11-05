import { describe, expect, it } from "vitest";
import {
  EMPLOYER_COST_MISSING,
  isStaffTag,
  labourCost,
  PAYSLIP_MATH,
  payslipAmount,
  payslipDate,
  payslipWarnings,
  periodEnd,
} from "./payslip.js";
import { rangeWindow } from "./range.js";
import { docTypeSchema, STAFF_TAG } from "./vocab.js";

// docs/client-feedback-2026-11-plan.md #16 — payroll as figures.

describe("payslip vocabulary", () => {
  it("is a document type", () => {
    expect(docTypeSchema.parse("payslip")).toBe("payslip");
  });

  it("files under a localized Staff tag that Labour % recognises", () => {
    expect(isStaffTag(STAFF_TAG.es)).toBe(true);
    expect(isStaffTag(STAFF_TAG.en)).toBe(true);
    for (const t of ["Nóminas", "NOMINA", "Payroll", "staff ", "Sueldos y salarios"]) expect(isStaffTag(t)).toBe(true);
    for (const t of ["Rent", "Marketing", "Personal trainer", "", null]) expect(isStaffTag(t)).toBe(false);
    // Already inside the employer cost: counting the TC1 payment would double it.
    for (const t of ["Seguridad Social", "Seguros sociales"]) expect(isStaffTag(t)).toBe(false);
  });
});

describe("payslipAmount", () => {
  it("is the employer cost, else the gross", () => {
    expect(payslipAmount({ gross: 9800, employerCost: 13034 })).toBe(13034);
    expect(payslipAmount({ gross: 9800, employerCost: null })).toBe(9800);
    expect(payslipAmount({ gross: null, employerCost: null })).toBe(0);
    expect(payslipAmount(null)).toBe(0);
  });
});

describe("payslipWarnings", () => {
  const ok = { period: "2026-10", employeeCount: 4, gross: 9800, netPaid: 7900, employerCost: 13034 };
  it("is clean for consistent figures", () => {
    expect(payslipWarnings(ok)).toEqual([]);
  });
  it("flags a missing employer cost and contradictory figures", () => {
    expect(payslipWarnings({ ...ok, employerCost: null })).toEqual([EMPLOYER_COST_MISSING]);
    expect(payslipWarnings({ ...ok, netPaid: 10000 })).toEqual([PAYSLIP_MATH]);
    expect(payslipWarnings({ ...ok, employerCost: 9000 })).toEqual([PAYSLIP_MATH]);
  });
});

describe("periodEnd", () => {
  it("is the last day of the month", () => {
    expect(periodEnd("2026-02")).toBe("2026-02-28");
    expect(periodEnd("2028-02")).toBe("2028-02-29");
    expect(periodEnd("2026-10")).toBe("2026-10-31");
  });
});

describe("payslipDate", () => {
  it("is the period's last day, never after today; else the printed date", () => {
    expect(payslipDate("2026-10", "2026-11-03", "2026-11-05")).toBe("2026-10-31");
    expect(payslipDate("2026-11", null, "2026-11-05")).toBe("2026-11-05");
    expect(payslipDate(null, "2026-10-28", "2026-11-05")).toBe("2026-10-28");
    expect(payslipDate("2026-13", null, "2026-11-05")).toBe("2026-11-05");
  });
});

describe("labourCost", () => {
  const win = rangeWindow("quarter", "2026-11-05");
  const expenses = [
    { date: "2026-10-31", amount: 13034, tag: "Personal", period: "2026-10" },
    { date: "2026-10-15", amount: 400, tag: "Staff" },
    { date: "2026-10-20", amount: 2000, tag: "Rent" },
    // Outside the quarter, typed by hand.
    { date: "2026-09-30", amount: 12000, tag: "Personal" },
  ];
  it("sums Staff-tagged expenses in the range over revenue", () => {
    const c = labourCost(win, expenses, 40000);
    expect(c.spend).toBe(13434);
    expect(c.pct).toBeCloseTo(33.585, 3);
  });
  it("spreads a payslip over its month and counts the days inside the range", () => {
    // 4 weeks ending 2026-11-05 = 2026-10-09 .. 2026-11-05: 23 of October's 31 days.
    const w4 = rangeWindow("4w", "2026-11-05");
    const c = labourCost(w4, [{ date: "2026-10-31", amount: 3100, tag: "Personal", period: "2026-10" }], 10000);
    expect(c.spend).toBe(2300);
    // A September payslip is wholly outside; a hand-typed staff expense counts on its day.
    const d = labourCost(w4, [
      { date: "2026-09-30", amount: 3000, tag: "Staff", period: "2026-09" },
      { date: "2026-11-01", amount: 50, tag: "Staff" },
    ], 10000);
    expect(d.spend).toBe(50);
  });
  it("has no percentage without revenue", () => {
    expect(labourCost(win, expenses, 0).pct).toBeNull();
  });
});
