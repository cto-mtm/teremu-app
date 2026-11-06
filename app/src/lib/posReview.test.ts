import { describe, expect, it } from 'vitest'
import {
  agoParts,
  bucketOf,
  compareProductNames,
  driftCount,
  groupForReview,
  notDishReason,
  progress,
  searchDishes,
  splitVariation,
  suggestionOf,
  type ReviewLink,
} from './posReview'

let seq = 0
const link = (over: Partial<ReviewLink>): ReviewLink => ({
  id: `l${++seq}`,
  groupExternalId: `g${seq}`,
  name: 'x',
  price: 1,
  categoryId: null,
  status: 'unmapped',
  menuItemId: null,
  candidates: [],
  removed: false,
  ignoredReason: null,
  ...over,
})

describe('buckets and progress', () => {
  it('puts each product in one bucket; removed ones are history', () => {
    expect(bucketOf(link({ status: 'auto' }))).toBe('linked')
    expect(bucketOf(link({ status: 'confirmed' }))).toBe('linked')
    expect(bucketOf(link({ status: 'unmapped' }))).toBe('review')
    expect(bucketOf(link({ status: 'ignored' }))).toBe('notDish')
    expect(bucketOf(link({ status: 'auto', removed: true }))).toBe('removed')
    const p = progress([link({ status: 'auto' }), link({}), link({ status: 'ignored' }), link({ removed: true })])
    expect(p).toEqual({ linked: 1, review: 1, notDish: 1, total: 3 })
  })
})

describe('reading order', () => {
  it('names first, then till keys, numbers in numeric order', () => {
    const names = ['100', 'tortilla', '13', 'Croquetas', '0', 'Café', '2']
    expect([...names].sort(compareProductNames)).toEqual(['Café', 'Croquetas', 'tortilla', '0', '2', '13', '100'])
  })

  it('splits a variation off its item', () => {
    expect(splitVariation('Ron Santa Teresa — Copa')).toEqual({ item: 'Ron Santa Teresa', variation: 'Copa' })
    expect(splitVariation('Solomillo')).toEqual({ item: 'Solomillo', variation: null })
  })
})

describe('groupForReview', () => {
  const categories = [
    { id: 'c-vinos', name: 'Vinos' },
    { id: 'c-bebidas', name: 'Bebidas' },
  ]

  it('groups by category name, uncategorized last, items by name with variations together', () => {
    const groups = groupForReview(
      [
        link({ name: '17', categoryId: null }),
        link({ name: 'Ron Santa Teresa — Copa', groupExternalId: 'ron', price: 6.5, categoryId: 'c-bebidas' }),
        link({ name: 'Agua', categoryId: 'c-bebidas' }),
        link({ name: 'Ron Santa Teresa — Chupito', groupExternalId: 'ron', price: 3, categoryId: 'c-bebidas' }),
        link({ name: 'Albariño', categoryId: 'c-vinos' }),
        link({ name: 'Tamal De Elote', categoryId: null }),
        link({ name: 'Mystery', categoryId: 'c-gone' }), // a category the list doesn't have: uncategorized
      ],
      categories,
    )
    expect(groups.map((g) => g.id)).toEqual(['c-bebidas', 'c-vinos', 'none'])
    const bebidas = groups[0]
    expect(bebidas.items.map((i) => i.title)).toEqual(['Agua', 'Ron Santa Teresa'])
    // Variations under their item, cheapest first.
    expect(bebidas.items[1].links.map((l) => l.name)).toEqual(['Ron Santa Teresa — Chupito', 'Ron Santa Teresa — Copa'])
    expect(bebidas.links.map((l) => l.name)).toEqual(['Agua', 'Ron Santa Teresa — Chupito', 'Ron Santa Teresa — Copa'])
    expect(groups[2].items.map((i) => i.title)).toEqual(['Mystery', 'Tamal De Elote', '17'])
  })
})

describe('suggestions, search and drift', () => {
  it('says why a dish is suggested', () => {
    expect(suggestionOf(link({ candidates: [{ menuItemId: 'd', score: 1, by: 'exact' }] }))).toEqual({ menuItemId: 'd', reason: 'sameName' })
    expect(suggestionOf(link({ candidates: [{ menuItemId: 'd', score: 0.7, by: 'fuzzy' }] }))?.reason).toBe('similarName')
    expect(suggestionOf(link({ candidates: [{ menuItemId: 'd', score: 0.5, by: 'llm' }] }))?.reason).toBe('ai')
    expect(suggestionOf(link({}))).toBeNull()
  })

  it('searches dish names by words, accents folded, prefix matches first', () => {
    const dishes = [{ name: 'Tortilla de patata' }, { name: 'Croqueta de jamón' }, { name: 'Jamón ibérico' }, { name: 'Café' }]
    expect(searchDishes(dishes, 'jamon').map((d) => d.name)).toEqual(['Jamón ibérico', 'Croqueta de jamón'])
    expect(searchDishes(dishes, 'CAFE').map((d) => d.name)).toEqual(['Café'])
    expect(searchDishes(dishes, 'croqueta jam').map((d) => d.name)).toEqual(['Croqueta de jamón'])
    expect(searchDishes(dishes, '', 2)).toHaveLength(2)
  })

  it('counts linked products whose price differs from their dish', () => {
    const dishes = new Map([
      ['a', { id: 'a', name: 'A', price: 10 }],
      ['b', { id: 'b', name: 'B', price: 5 }],
    ])
    const links = [
      link({ status: 'auto', menuItemId: 'a', price: 11 }),
      link({ status: 'confirmed', menuItemId: 'b', price: 5 }),
      link({ status: 'confirmed', menuItemId: 'b', price: null }), // open price: no drift
      link({ status: 'auto', menuItemId: 'a', price: 12, removed: true }),
    ]
    expect(driftCount(links, dishes)).toBe(1)
  })
})

describe('not a dish: why', () => {
  it('tells a till key from an unmatched open price from the owner', () => {
    expect(notDishReason({ name: '34', ignoredReason: 'auto_not_a_dish' })).toBe('tillKey')
    expect(notDishReason({ name: 'Copa Tintos', ignoredReason: 'auto_not_a_dish' })).toBe('openPrice')
    expect(notDishReason({ name: 'Agua', ignoredReason: null })).toBe('owner')
  })
})

describe('agoParts', () => {
  it('rounds down to the coarsest useful unit', () => {
    expect(agoParts(20_000)).toEqual({ unit: 'now', n: 0 })
    expect(agoParts(5 * 60_000 + 59_000)).toEqual({ unit: 'min', n: 5 })
    expect(agoParts(3 * 3_600_000)).toEqual({ unit: 'hour', n: 3 })
    expect(agoParts(50 * 3_600_000)).toEqual({ unit: 'day', n: 2 })
    expect(agoParts(-5)).toEqual({ unit: 'now', n: 0 })
  })
})
