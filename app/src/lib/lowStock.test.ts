import { describe, expect, it } from 'vitest'
import type { GroceryRow } from './domain'
import { bannerRows, EMPTY_LOW_STOCK, localDay, lowRows, markDone, parseLowStock, pruneDone, snooze } from './lowStock'

const row = (id: string, daysLeft: number, usagePerDay = 1): GroceryRow =>
  ({ ingredient: { id } as GroceryRow['ingredient'], usagePerDay, daysLeft, suggestedQty: 5 })

const TODAY = '2026-11-10'

describe('low stock banner', () => {
  it('only counts ingredients with real usage that run out within 3 days', () => {
    const rows = [row('a', 1), row('b', 2.9), row('c', 3), row('d', 0, 0)]
    expect(lowRows(rows).map((r) => r.ingredient.id)).toEqual(['a', 'b'])
  })

  it('"done" hides those ingredients but a new one still shows', () => {
    const first = [row('a', 1)]
    const state = markDone(EMPTY_LOW_STOCK, bannerRows(first, EMPTY_LOW_STOCK, TODAY))
    expect(bannerRows([row('a', 1), row('b', 2)], state, TODAY).map((r) => r.ingredient.id)).toEqual(['b'])
  })

  it('"done" is forgotten once the ingredient is no longer low', () => {
    const state = markDone(EMPTY_LOW_STOCK, [row('a', 1)])
    const restocked = pruneDone(state, [row('a', 10)])
    expect(restocked.done).toEqual([])
    expect(bannerRows([row('a', 1)], restocked, TODAY)).toHaveLength(1)
  })

  it('"later" hides everything for the day only', () => {
    const state = snooze(EMPTY_LOW_STOCK, TODAY)
    expect(bannerRows([row('a', 1)], state, TODAY)).toEqual([])
    expect(bannerRows([row('a', 1)], state, '2026-11-11')).toHaveLength(1)
  })

  it('reads the local day and survives bad storage', () => {
    expect(localDay(new Date(2026, 10, 3, 23, 59))).toBe('2026-11-03')
    expect(parseLowStock('not json')).toEqual(EMPTY_LOW_STOCK)
    expect(parseLowStock('{"done":["a",3],"snoozedOn":5}')).toEqual({ done: ['a'], snoozedOn: null })
  })
})
