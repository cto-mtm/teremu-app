// Chart time ranges (docs/client-feedback-2026-11-plan.md #9, Decision 3).
// Pure: no I/O. Shared so the app and the API agree on a range's window:
// the app's `useRange()` (app/src/composables/useRange.ts) turns the
// persisted choice into a RangeWindow every chart and stat card buckets
// through, and the demo engine pins the Pulse card it puts on camera with
// the same window (firebase/functions/src/demo/engine.ts).
//
// All dates are restaurant-day keys (YYYY-MM-DD in the restaurant's
// timezone, shared/src/dates.ts). The arithmetic below runs on those
// strings through UTC, so neither the device zone nor a DST change can
// move a day into the wrong bucket.

import { todayIn } from './dates.js'

export const RANGES = ['4w', '12w', 'quarter', 'year'] as const
export type Range = (typeof RANGES)[number]
export const DEFAULT_RANGE: Range = '4w'
/** Ranges past the Free plan's 90-day history: they show the upsell. */
export const PAID_RANGES: readonly Range[] = ['quarter', 'year']

/** i18n key segment of a range (`range.tab.*`, `range.period.*`). */
export const RANGE_KEY = { '4w': 'w4', '12w': 'w12', quarter: 'quarter', year: 'year' } as const satisfies Record<Range, string>

export type Bucket = 'day' | 'week' | 'month'
export type WeekStart = 0 | 1

export interface RangeWindow {
  range: Range
  bucket: Bucket
  /** First restaurant day counted (inclusive). */
  from: string
  /** Last restaurant day counted (inclusive): today. */
  to: string
  /** Each bucket's first day, oldest first. The first bucket may start
   * before `from` (a quarter opening mid-week); only days in
   * [from, to] are ever counted. */
  starts: string[]
  /** Restaurant IANA zone — dates derived from timestamps use it. */
  timeZone: string | null
  weekStartsOn: WeekStart
}

const DAY_MS = 86_400_000

const utc = (day: string): number => Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10))
const key = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

export const addDays = (day: string, n: number): string => key(utc(day) + n * DAY_MS)

/** First day of the week containing `day`. */
export function weekStartOf(day: string, weekStartsOn: WeekStart): string {
  const dow = new Date(utc(day)).getUTCDay()
  return addDays(day, -((dow - weekStartsOn + 7) % 7))
}

const monthStartOf = (day: string): string => `${day.slice(0, 7)}-01`
export const quarterStartOf = (day: string): string => {
  const m = +day.slice(5, 7)
  return `${day.slice(0, 4)}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}-01`
}
const nextMonth = (monthStart: string): string => {
  const y = +monthStart.slice(0, 4)
  const m = +monthStart.slice(5, 7)
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
}

/** Days from `from` to `to`, both counted. */
export const daysBetween = (from: string, to: string): number => Math.round((utc(to) - utc(from)) / DAY_MS) + 1

/** The periods an owner hands an accountant (the data exports). */
export const EXPORT_PERIODS = ['quarter', 'prevQuarter', 'year', 'prevYear'] as const
export type ExportPeriod = (typeof EXPORT_PERIODS)[number]

/**
 * The inclusive days of an export period as of `today`: this quarter or
 * year so far, or the whole previous one. Calendar periods, never a
 * rolling count of days: a rolling window would cut the start of the
 * previous quarter for anyone filing in the first weeks of the next.
 */
export function periodBounds(period: ExportPeriod, today: string): { from: string; to: string } {
  const quarter = quarterStartOf(today)
  const year = +today.slice(0, 4)
  switch (period) {
    case 'quarter':
      return { from: quarter, to: today }
    case 'prevQuarter':
      return { from: quarterStartOf(addDays(quarter, -1)), to: addDays(quarter, -1) }
    case 'year':
      return { from: `${year}-01-01`, to: today }
    case 'prevYear':
      return { from: `${year - 1}-01-01`, to: `${year - 1}-12-31` }
  }
}

/**
 * The window a range covers, ending today (a restaurant day):
 *
 * - `4w`      the last 28 days, one bucket per day
 * - `12w`     the current week and the 11 before it, one bucket per week
 * - `quarter` the calendar quarter so far, one bucket per week
 * - `year`    the calendar year so far, one bucket per month
 *
 * Quarter and Year are "this quarter" / "this year" (to date), the
 * periods an owner and their accountant talk in — the tax card's too.
 */
export function rangeWindow(
  range: Range,
  today: string,
  weekStartsOn: WeekStart = 1,
  timeZone: string | null = null,
): RangeWindow {
  const base = { range, to: today, timeZone, weekStartsOn }
  if (range === '4w') {
    const from = addDays(today, -27)
    return { ...base, bucket: 'day', from, starts: Array.from({ length: 28 }, (_, i) => addDays(from, i)) }
  }
  if (range === 'year') {
    const from = `${today.slice(0, 4)}-01-01`
    const starts: string[] = []
    for (let m = from; m <= today; m = nextMonth(m)) starts.push(m)
    return { ...base, bucket: 'month', from, starts }
  }
  const thisWeek = weekStartOf(today, weekStartsOn)
  const from = range === '12w' ? addDays(thisWeek, -77) : quarterStartOf(today)
  const starts: string[] = []
  for (let w = weekStartOf(from, weekStartsOn); w <= today; w = addDays(w, 7)) starts.push(w)
  return { ...base, bucket: 'week', from, starts }
}

/**
 * A window over any inclusive pair of restaurant days, one bucket per
 * month — for questions the range tabs do not cover ("this month", "in
 * October"; the assistant's getFoodBeverageCost). `range` is nominal
 * ('year', the other monthly-bucket window); nothing buckets on it.
 */
export function datesWindow(from: string, to: string, timeZone: string | null = null, weekStartsOn: WeekStart = 1): RangeWindow {
  const starts: string[] = []
  for (let m = monthStartOf(from); m <= to; m = nextMonth(m)) starts.push(m)
  return { range: 'year', bucket: 'month', from, to, starts, timeZone, weekStartsOn }
}

/** The first COUNTED day of bucket `i`: its start, or `from` for a first
 * bucket that opens before the window (a quarter starting mid-week). */
export const bucketFirstDay = (win: RangeWindow, i: number): string =>
  i === 0 && win.starts[0] < win.from ? win.from : win.starts[i]

/** The bucket a restaurant day falls in, or -1 outside the window. */
export function bucketIndex(win: RangeWindow, day: string | null | undefined): number {
  if (!day || day < win.from || day > win.to) return -1
  const start =
    win.bucket === 'day' ? day : win.bucket === 'week' ? weekStartOf(day, win.weekStartsOn) : monthStartOf(day)
  return win.starts.indexOf(start)
}

/** The restaurant day of a document: its printed date, else the day it
 * was created in the restaurant's zone. */
export function docDay(win: RangeWindow, date: string | null | undefined, createdAt?: number | null): string | null {
  if (date) return date.slice(0, 10)
  return createdAt ? todayIn(win.timeZone, createdAt) : null
}

/** Days of history the window needs loaded (today inclusive). */
export const windowDays = (win: RangeWindow): number => daysBetween(win.from, win.to)

/**
 * Which buckets get an x-axis label: at most `max`, evenly spaced, the
 * newest always labelled (the dataviz rule: recessive, selective axis
 * labels — never one per bar on a phone). Daily buckets step back 7 days
 * from today, so every label falls on today's weekday (not necessarily
 * the restaurant's week start).
 */
export function axisTicks(win: RangeWindow, max: number): number[] {
  const n = win.starts.length
  if (n === 0) return []
  if (n <= max) return win.starts.map((_, i) => i)
  if (win.bucket === 'day') {
    const out: number[] = []
    for (let i = n - 1; i >= 0; i -= 7) out.unshift(i)
    while (out.length > max) out.splice(0, out.length - max)
    return out
  }
  const step = Math.ceil(n / max)
  const out: number[] = []
  for (let i = n - 1; i >= 0; i -= step) out.unshift(i)
  return out
}
