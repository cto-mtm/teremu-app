import { describe, expect, it } from 'vitest'
import {
  agoParts,
  bucketOf,
  compareProductNames,
  isAutoApplied,
  notDishReason,
  questionOf,
  searchDishes,
  summarize,
  type ReviewLink,
} from './posReview'

let seq = 0
const link = (over: Partial<ReviewLink>): ReviewLink => ({
  id: `l${++seq}`,
  name: 'x',
  price: 1,
  categoryId: null,
  status: 'unmapped',
  menuItemId: null,
  matchedBy: null,
  candidates: [],
  removed: false,
  ignoredReason: null,
  confidence: null,
  source: null,
  ...over,
})
const same = (menuItemId: string, by = 'fuzzy', score = 0.7) => [{ menuItemId, score, by }]

describe('buckets', () => {
  it('puts each product in one bucket; removed ones are history', () => {
    expect(bucketOf(link({ status: 'auto', menuItemId: 'd' }))).toBe('linked')
    expect(bucketOf(link({ status: 'confirmed', menuItemId: 'd' }))).toBe('linked')
    expect(bucketOf(link({ candidates: same('d') }))).toBe('question')
    // An open price nobody said is a dish: asked.
    expect(bucketOf(link({ price: null }))).toBe('question')
    // No question and no dish yet: the next AI sync settles it.
    expect(bucketOf(link({}))).toBe('waiting')
    expect(bucketOf(link({ status: 'ignored' }))).toBe('notDish')
    expect(bucketOf(link({ status: 'ignored', ignoredReason: 'auto_not_a_dish' }))).toBe('notDish')
    expect(bucketOf(link({ status: 'ignored', ignoredReason: 'till_key' }))).toBe('tillKey')
    expect(bucketOf(link({ status: 'auto', removed: true }))).toBe('removed')
  })
})

describe('questions', () => {
  it('asks "is it this dish?" with why, and the AI its confidence', () => {
    expect(questionOf(link({ candidates: same('d', 'exact', 1) }))).toEqual({ kind: 'same', menuItemId: 'd', reason: 'sameName', confidence: null })
    expect(questionOf(link({ candidates: same('d') }))).toMatchObject({ reason: 'similarName', confidence: null })
    expect(questionOf(link({ candidates: same('d', 'llm', 0.6) }))).toEqual({ kind: 'same', menuItemId: 'd', reason: 'ai', confidence: 0.6 })
  })

  it('asks an open price with no dish whether it is one', () => {
    expect(questionOf(link({ price: null }))).toEqual({ kind: 'isDish' })
  })
})

describe('summary', () => {
  it('counts dishes (archived ones aside), those without a recipe, and what waits for the owner', () => {
    const dishes = [
      { id: 'a', name: 'A', price: 10, hasRecipe: true },
      { id: 'b', name: 'B', price: 5, hasRecipe: false },
    ]
    const links = [
      link({ status: 'auto', menuItemId: 'a', source: 'exact' }),
      link({ status: 'auto', menuItemId: 'b', matchedBy: 'import' }),
      link({ status: 'auto', menuItemId: 'b', matchedBy: 'import' }), // a second size on the same dish counts once
      link({ status: 'auto', menuItemId: 'gone', matchedBy: 'import' }), // archived: not on the menu
      link({ candidates: same('a') }),
      link({}),
      link({ status: 'ignored', ignoredReason: 'till_key' }),
      link({ status: 'ignored' }),
      link({ status: 'auto', menuItemId: 'a', removed: true }),
    ]
    expect(summarize(links, dishes)).toEqual({
      dishes: 2,
      withoutRecipe: 1,
      questions: 1,
      waiting: 1,
      notDish: 1,
      tillKeys: 1,
      removed: 1,
      autoApplied: 1,
    })
  })

  it('lists as applied automatically only what was matched without asking', () => {
    expect(isAutoApplied(link({ status: 'auto', source: 'exact' }))).toBe(true)
    expect(isAutoApplied(link({ status: 'auto', source: 'ai' }))).toBe(true)
    expect(isAutoApplied(link({ status: 'auto', source: null, matchedBy: 'import' }))).toBe(false)
    expect(isAutoApplied(link({ status: 'confirmed', source: 'owner' }))).toBe(false)
    expect(isAutoApplied(link({ status: 'auto', source: 'ai', removed: true }))).toBe(false)
  })
})

describe('reading order and search', () => {
  it('names first, then till keys, numbers in numeric order', () => {
    const names = ['100', 'tortilla', '13', 'Croquetas', '0', 'Café', '2']
    expect([...names].sort(compareProductNames)).toEqual(['Café', 'Croquetas', 'tortilla', '0', '2', '13', '100'])
  })

  it('searches dish names by words, accents folded, prefix matches first', () => {
    const dishes = [{ name: 'Tortilla de patata' }, { name: 'Croqueta de jamón' }, { name: 'Jamón ibérico' }, { name: 'Café' }]
    expect(searchDishes(dishes, 'jamon').map((d) => d.name)).toEqual(['Jamón ibérico', 'Croqueta de jamón'])
    expect(searchDishes(dishes, 'CAFE').map((d) => d.name)).toEqual(['Café'])
    expect(searchDishes(dishes, 'croqueta jam').map((d) => d.name)).toEqual(['Croqueta de jamón'])
    expect(searchDishes(dishes, '', 2)).toHaveLength(2)
  })
})

describe('not a dish: why', () => {
  it('tells an unmatched open price from the owner', () => {
    expect(notDishReason({ ignoredReason: 'auto_not_a_dish' })).toBe('openPrice')
    expect(notDishReason({ ignoredReason: 'category' })).toBe('category')
    expect(notDishReason({ ignoredReason: null })).toBe('owner')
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
