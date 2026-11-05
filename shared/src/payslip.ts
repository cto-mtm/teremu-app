import { foldName } from "./utils.js";
import { bucketIndex, daysBetween, type RangeWindow } from "./range.js";
import { STAFF_TAG_KEYS } from "./vocab.js";

/**
 * Payroll as figures (docs/client-feedback-2026-11-plan.md #16, decision
 * 6): a payslip or the gestoría's monthly summary becomes ONE expense
 * tagged Staff for the employer cost, and Pulse shows Labour % beside food
 * and beverage %. No per-employee data exists anywhere — these are the
 * only fields a payslip document keeps.
 */
export interface PayslipFigures {
  /** The month the payroll covers, YYYY-MM. */
  period: string | null;
  /** Employees on the sheet (a summary sheet prints it); null = not printed. */
  employeeCount: number | null;
  /** Gross pay (devengado / gross pay). */
  gross: number | null;
  /** Net paid to the employees (líquido a percibir / net pay). */
  netPaid: number | null;
  /** Gross + the employer's social security / payroll taxes ("coste
   * empresa", "total coste empresa"; US employer taxes). What hits the P&L. */
  employerCost: number | null;
}

/** A payroll period: YYYY-MM, month 01–12. The ONE pattern every side checks. */
export const PAYSLIP_PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
export const isPayslipPeriod = (p: string | null | undefined): p is string => Boolean(p) && PAYSLIP_PERIOD.test(p!);

/** Warning: the sheet printed no employer cost, so the expense is the gross. */
export const EMPLOYER_COST_MISSING = "employer_cost_missing";
/** Warning: the figures contradict each other (net > gross, or cost < gross). */
export const PAYSLIP_MATH = "payslip_math";

/** The amount a payslip files as its Staff expense: the employer cost, or
 * the gross when the sheet prints no employer cost (with a warning). */
export function payslipAmount(p: Pick<PayslipFigures, "gross" | "employerCost"> | null | undefined): number {
  if (!p) return 0;
  if (p.employerCost != null && p.employerCost > 0) return p.employerCost;
  return p.gross != null && p.gross > 0 ? p.gross : 0;
}

/** The review warnings a set of figures earns (stable order). */
export function payslipWarnings(p: PayslipFigures): string[] {
  const out: string[] = [];
  if (!(p.employerCost != null && p.employerCost > 0)) out.push(EMPLOYER_COST_MISSING);
  const off =
    (p.gross != null && p.netPaid != null && p.netPaid > p.gross + 0.005) ||
    (p.gross != null && p.employerCost != null && p.employerCost > 0 && p.employerCost + 0.005 < p.gross);
  if (off) out.push(PAYSLIP_MATH);
  return out;
}

/** The first and last day of a YYYY-MM period. */
export const periodStart = (period: string): string => `${period}-01`;
export function periodEnd(period: string): string {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${period}-${String(last).padStart(2, "0")}`;
}

/**
 * The day a payslip's expense is dated: the last day of the period it
 * covers (never after today) when the period is known — the month it
 * belongs to, whatever day the gestoría printed — else the printed date,
 * else today.
 */
export function payslipDate(period: string | null | undefined, printed: string | null | undefined, today: string): string {
  if (isPayslipPeriod(period)) {
    const end = periodEnd(period);
    return end < today ? end : today;
  }
  return printed ?? today;
}

/** Is this free-text expense tag a staff / payroll one? Folded, so
 * "Nóminas", "NOMINAS" and "nominas" are one tag. */
export const isStaffTag = (tag: string | null | undefined): boolean =>
  Boolean(tag) && STAFF_TAG_KEYS.includes(foldName(tag!));

export interface StaffExpenseLike {
  date: string;
  amount: number;
  tag: string;
  /** A payslip's expense carries the month it covers (YYYY-MM). */
  period?: string | null;
}
export interface LabourCost {
  /** Staff spend ÷ revenue, as a percent; null without revenue. */
  pct: number | null;
  spend: number;
  revenue: number;
}

/** The share of a payroll period's days that fall inside the window. */
function periodOverlap(win: RangeWindow, period: string): number {
  const from = periodStart(period);
  const to = periodEnd(period);
  const lo = from > win.from ? from : win.from;
  const hi = to < win.to ? to : win.to;
  if (lo > hi) return 0;
  return daysBetween(lo, hi) / daysBetween(from, to);
}

/**
 * The Pulse Labour % card over a range: Staff-tagged expenses ÷ the range's
 * revenue. A payslip's expense (it carries `period`) is a MONTH of wages,
 * so it is spread evenly over that month's days and only the days inside
 * the range count — a 4-week range ending mid-month gets its share, not
 * the whole month or nothing. A staff expense typed by hand counts on its
 * date. Amounts are base currency (expenses always are).
 */
export function labourCost(win: RangeWindow, expenses: readonly StaffExpenseLike[], totalRevenue: number): LabourCost {
  let spend = 0;
  for (const e of expenses) {
    if (!isStaffTag(e.tag)) continue;
    if (isPayslipPeriod(e.period)) spend += e.amount * periodOverlap(win, e.period);
    else if (bucketIndex(win, e.date) >= 0) spend += e.amount;
  }
  spend = Math.round(spend * 100) / 100;
  return { pct: totalRevenue > 0 ? (spend / totalRevenue) * 100 : null, spend, revenue: totalRevenue };
}

