import { describe, expect, it } from 'vitest'
import { addDays, axisTicks, bucketFirstDay, bucketIndex, docDay, rangeWindow, weekStartOf, windowDays } from './range'
import { bucketSeries, foodCostSeries, seriesTotals, spendTree, vendorSpendSeries } from './domain'
import type { ExpenseEntry, Invoice, RevenueEntry } from './types'

// Chart ranges (docs/client-feedback-2026-11-plan.md #9): the four tabs'
// windows and buckets, and bucketSeries over each — including the year
// boundary and the restaurant's timezone.

describe('rangeWindow', () => {
  // Wednesday 2026-11-04.
  const today = '2026-11-04'

  it('4 weeks: the last 28 days, one bucket per day', () => {
    const w = rangeWindow('4w', today)
    expect(w.bucket).toBe('day')
    expect(w.from).toBe('2026-10-08')
    expect(w.to).toBe(today)
    expect(w.starts).toHaveLength(28)
    expect(w.starts[0]).toBe('2026-10-08')
    expect(w.starts[27]).toBe(today)
    expect(windowDays(w)).toBe(28)
  })

  it('12 weeks: this week and the 11 before, by the restaurant week start', () => {
    const mon = rangeWindow('12w', today, 1)
    expect(mon.bucket).toBe('week')
    expect(mon.starts).toHaveLength(12)
    expect(mon.starts[11]).toBe('2026-11-02') // Monday
    expect(mon.from).toBe('2026-08-17')
    const sun = rangeWindow('12w', today, 0)
    expect(sun.starts[11]).toBe('2026-11-01') // Sunday (US)
    expect(sun.starts).toHaveLength(12)
  })

  it('quarter: the calendar quarter so far, weekly, the first week clipped to the quarter', () => {
    const w = rangeWindow('quarter', today, 1)
    expect(w.from).toBe('2026-10-01') // a Thursday
    expect(w.starts[0]).toBe('2026-09-28') // its week's Monday
    expect(w.starts[w.starts.length - 1]).toBe('2026-11-02')
    expect(bucketIndex(w, '2026-09-30')).toBe(-1) // Q3, though in the first week
    expect(bucketIndex(w, '2026-10-01')).toBe(0)
    // Its label is the first counted day, not the Monday before.
    expect(bucketFirstDay(w, 0)).toBe('2026-10-01')
    expect(bucketFirstDay(w, 1)).toBe('2026-10-05')
  })

  it('year: the calendar year so far, monthly', () => {
    const w = rangeWindow('year', today)
    expect(w.bucket).toBe('month')
    expect(w.from).toBe('2026-01-01')
    expect(w.starts).toHaveLength(11)
    expect(w.starts[10]).toBe('2026-11-01')
    expect(bucketIndex(w, '2026-02-28')).toBe(1)
  })

  it('crosses the year boundary: 4 and 12 weeks reach into December, Year starts over on Jan 1', () => {
    const jan3 = '2027-01-03' // a Sunday
    const d = rangeWindow('4w', jan3)
    expect(d.from).toBe('2026-12-07')
    expect(bucketIndex(d, '2026-12-31')).toBe(24)
    expect(bucketIndex(d, '2027-01-01')).toBe(25)
    const w = rangeWindow('12w', jan3, 1)
    expect(w.starts[11]).toBe('2026-12-28') // the Monday of the week spanning New Year
    expect(bucketIndex(w, '2026-12-31')).toBe(11)
    expect(bucketIndex(w, '2027-01-03')).toBe(11)
    const y = rangeWindow('year', jan3)
    expect(y.starts).toEqual(['2027-01-01'])
    expect(bucketIndex(y, '2026-12-31')).toBe(-1)
    const q = rangeWindow('quarter', jan3, 1)
    expect(q.from).toBe('2027-01-01')
    expect(q.starts).toEqual(['2026-12-28'])
  })

  it('a leap year counts Feb 29 and 366 days on Dec 31', () => {
    const y = rangeWindow('year', '2028-12-31')
    expect(windowDays(y)).toBe(366)
    expect(bucketIndex(y, '2028-02-29')).toBe(1)
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
  })

  it('ignores days after today', () => {
    expect(bucketIndex(rangeWindow('year', '2026-11-04'), '2026-11-05')).toBe(-1)
  })
})

describe('weekStartOf', () => {
  it('starts a US week on Sunday and everyone else on Monday', () => {
    expect(weekStartOf('2026-10-28', 0)).toBe('2026-10-25')
    expect(weekStartOf('2026-10-28', 1)).toBe('2026-10-26')
    expect(weekStartOf('2026-10-25', 1)).toBe('2026-10-19')
  })
})

describe('docDay: the restaurant day of a dateless document', () => {
  // 2026-11-05 03:30 UTC = the evening of Nov 4 in Los Angeles.
  const createdAt = Date.UTC(2026, 10, 5, 3, 30)
  it('uses the printed date when there is one', () => {
    expect(docDay(rangeWindow('4w', '2026-11-05', 1, 'America/Los_Angeles'), '2026-11-01', createdAt)).toBe('2026-11-01')
  })
  it("else the creation day in the restaurant's zone, not UTC", () => {
    expect(docDay(rangeWindow('4w', '2026-11-05', 1, 'America/Los_Angeles'), null, createdAt)).toBe('2026-11-04')
    expect(docDay(rangeWindow('4w', '2026-11-05', 1, 'Europe/Madrid'), null, createdAt)).toBe('2026-11-05')
  })
})

describe('axisTicks', () => {
  it('labels every bucket when they fit, else a few with the newest always in', () => {
    const y = rangeWindow('year', '2026-04-10')
    expect(axisTicks(y, 6)).toEqual([0, 1, 2, 3])
    const d = rangeWindow('4w', '2026-11-04')
    const t = axisTicks(d, 5)
    expect(t[t.length - 1]).toBe(27)
    expect(t.length).toBeLessThanOrEqual(5)
    expect(t[1] - t[0]).toBe(7)
    const w = axisTicks(rangeWindow('12w', '2026-11-04'), 4)
    expect(w[w.length - 1]).toBe(11)
    expect(w.length).toBeLessThanOrEqual(4)
  })
})

let seq = 0
const inv = (invoiceDate: string | null, total: number, over: Partial<Invoice> = {}): Invoice =>
  ({
    id: `inv-${(seq += 1)}`,
    status: 'approved',
    docType: 'invoice',
    vendorName: 'Acme Produce',
    invoiceDate,
    imagePath: 'x.jpg',
    lineItems: [],
    total,
    createdAt: Date.UTC(2026, 0, 1),
    ...over,
  }) as Invoice
const rev = (date: string, amount: number): RevenueEntry => ({ id: date, date, amount, itemsSold: [] }) as unknown as RevenueEntry
const exp = (date: string, amount: number): ExpenseEntry =>
  ({ id: date, date, amount, tag: 'Rent', tagKey: 'rent', vendorName: null, note: null }) as unknown as ExpenseEntry

describe('bucketSeries over the four ranges', () => {
  const today = '2027-01-03' // Sunday, just past New Year
  const invoices = [inv('2026-12-30', 100), inv('2027-01-02', 50), inv('2026-10-15', 70), inv('2026-06-01', 999)]
  const revenue = [rev('2026-12-30', 400), rev('2027-01-03', 200), rev('2026-10-15', 300)]
  const expenses = [exp('2027-01-01', 25)]

  it('4 weeks: by day', () => {
    const s = bucketSeries(rangeWindow('4w', today), invoices, revenue, expenses)
    expect(s).toHaveLength(28)
    expect(s.find((p) => p.start === '2026-12-30')).toEqual({ start: '2026-12-30', expenses: 100, revenue: 400 })
    expect(s.find((p) => p.start === '2027-01-01')?.expenses).toBe(25)
    expect(seriesTotals(s)).toEqual({ expenses: 175, revenue: 600 })
  })

  it('12 weeks: by week, the New Year week holding both years', () => {
    const s = bucketSeries(rangeWindow('12w', today, 1), invoices, revenue, expenses)
    expect(s).toHaveLength(12)
    expect(s[11]).toEqual({ start: '2026-12-28', expenses: 175, revenue: 600 })
    expect(seriesTotals(s)).toEqual({ expenses: 245, revenue: 900 }) // Oct 15 is inside 12 weeks
  })

  it('quarter: only this calendar quarter (Q1 2027), even inside the shared week', () => {
    const s = bucketSeries(rangeWindow('quarter', today, 1), invoices, revenue, expenses)
    expect(s).toEqual([{ start: '2026-12-28', expenses: 75, revenue: 200 }])
  })

  it('year: by month, December belongs to last year', () => {
    const s = bucketSeries(rangeWindow('year', today), invoices, revenue, expenses)
    expect(s).toEqual([{ start: '2027-01-01', expenses: 75, revenue: 200 }])
    const last = bucketSeries(rangeWindow('year', '2026-12-31'), invoices, revenue, expenses)
    expect(last).toHaveLength(12)
    expect(last[11]).toEqual({ start: '2026-12-01', expenses: 100, revenue: 400 })
    expect(last[9]).toEqual({ start: '2026-10-01', expenses: 70, revenue: 300 })
    expect(last[5].expenses).toBe(999)
  })

  it("places a dateless document on its creation day in the restaurant's zone", () => {
    // 2027-01-01 02:00 UTC: still New Year's Eve in New York.
    const dateless = inv(null, 40, { createdAt: Date.UTC(2027, 0, 1, 2) })
    const ny = bucketSeries(rangeWindow('year', '2027-01-03', 0, 'America/New_York'), [dateless], [])
    expect(ny[0].expenses).toBe(0)
    const madrid = bucketSeries(rangeWindow('year', '2027-01-03', 1, 'Europe/Madrid'), [dateless], [])
    expect(madrid[0].expenses).toBe(40)
  })
})

describe('range-aware aggregates', () => {
  const today = '2026-11-04'
  it('foodCostSeries: weeks are their own ratio; days are a trailing 7-day ratio', () => {
    const invoices = [inv('2026-11-02', 30)]
    const revenue = ['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'].map((d) => rev(d, 20))
    const weeks = foodCostSeries(rangeWindow('12w', today, 1), invoices, revenue)
    expect(weeks[11].pct).toBeCloseTo((30 / 60) * 100) // Mon–Wed of this week
    const days = foodCostSeries(rangeWindow('4w', today), invoices, revenue)
    expect(days).toHaveLength(28)
    expect(days[27].pct).toBeCloseTo((30 / 140) * 100) // Oct 29 – Nov 4
  })

  it('vendorSpendSeries: the top vendors are the top of the range', () => {
    const invoices = [inv('2026-11-03', 10, { vendorName: 'Near' }), inv('2026-01-10', 500, { vendorName: 'Old' })]
    const { buckets, vendors } = vendorSpendSeries(rangeWindow('4w', today), invoices)
    expect(vendors.map((v) => v.name)).toEqual(['Near'])
    expect(buckets[26].total).toBe(10)
  })

  it('spendTree counts only the range', () => {
    const tree = spendTree(rangeWindow('4w', today), [inv('2026-11-01', 10), inv('2026-06-01', 90)], [exp('2026-11-02', 5)], new Map())
    expect(tree.total).toBe(15)
  })
})
