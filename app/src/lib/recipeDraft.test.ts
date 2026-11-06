import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetSuggestion, rankRecipeComponents, readSuggestion, suggestionLines, writeSuggestion } from './recipeDraft'
import type { DraftLine, Ingredient, MenuItem } from './types'

const ing = (id: string, name: string, over: Partial<Ingredient> = {}): Ingredient =>
  ({ id, name, unit: 'kg', lastUnitPrice: null, prevUnitPrice: null, lastPriceAt: null, theoreticalQty: 0, ...over }) as Ingredient
const item = (id: string, over: Partial<MenuItem> = {}): MenuItem =>
  ({ id, name: id, price: 10, targetMarginPct: 70, recipe: [], active: true, ...over }) as MenuItem

describe('rankRecipeComponents', () => {
  const pantry = [
    ing('salmon', 'Salmón noruego'),
    ing('oil', 'Aceite de oliva'),
    ing('salt', 'Sal'),
    ing('flour', 'Harina', { lastPriceAt: 100 }),
    ing('butter', 'Mantequilla', { lastPriceAt: 200 }),
    ing('zest', 'Azúcar'),
    ing('old', 'Salmón ahumado', { archived: true }),
  ]
  const menu = [
    item('a', { recipe: [{ ingredientId: 'oil', qty: 1 }, { subItemId: 'demi', qty: 1 }] }),
    item('b', { recipe: [{ ingredientId: 'oil', qty: 1 }, { ingredientId: 'salt', qty: 1 }, { subItemId: 'demi', qty: 1 }] }),
    item('c', { recipe: [{ ingredientId: 'salt', qty: 1 }, { subItemId: 'pico', qty: 1 }] }),
    item('demi', { kind: 'prep', yield: { qty: 2, unit: 'L' } }),
    item('pico', { kind: 'prep', yield: { qty: 1, unit: 'kg' } }),
    item('dough', { kind: 'prep', yield: { qty: 1, unit: 'kg' }, recipe: [{ subItemId: 'me', qty: 1 }] }),
    item('me', { name: 'Salmón a la plancha' }),
  ]

  it('name matches, then most used, then preps, then last bought, then by name', () => {
    const got = rankRecipeComponents('Salmón a la plancha', 'me', menu, pantry).map((e) => e.key)
    expect(got).toEqual([
      'ing:salmon', // shares a word with the dish
      'ing:oil', // used by 2 recipes (tie with salt → by name)
      'ing:salt',
      'sub:demi', // used by 2 recipes
      'sub:pico', // used by 1
      'ing:butter', // bought most recently
      'ing:flour',
      'ing:zest', // never bought: by name
    ])
  })

  it('never offers the item itself, a recipe that uses it (cycle), dishes or archived ingredients', () => {
    const keys = rankRecipeComponents('Salmón a la plancha', 'me', menu, pantry).map((e) => e.key)
    expect(keys).not.toContain('sub:me')
    expect(keys).not.toContain('sub:dough')
    expect(keys).not.toContain('sub:a')
    expect(keys).not.toContain('ing:old')
  })
})

describe('suggestionLines', () => {
  const map = new Map(
    [ing('hake', 'Merluza'), ing('egg', 'Huevo', { unit: 'each' }), ing('gone', 'Viejo', { archived: true })].map((i) => [i.id, i]),
  )
  const line = (over: Partial<DraftLine>): DraftLine => ({ ingredientId: null, name: '', qty: 1, unit: 'g', category: 'other', ...over })

  it('keeps pantry matches once, fixes incompatible units, lists the rest by name', () => {
    const got = suggestionLines(
      [
        line({ ingredientId: 'hake', name: 'Merluza', qty: 180, unit: 'g' }),
        line({ ingredientId: 'hake', name: 'Merluza', qty: 50, unit: 'g' }),
        line({ ingredientId: 'egg', name: 'Huevo', qty: 1, unit: 'g' }),
        line({ name: 'Perejil', qty: 5 }),
        line({ ingredientId: 'gone', name: 'Viejo' }),
        line({ name: 'Perejil', qty: 3 }),
      ],
      map,
    )
    expect(got.lines).toEqual([
      { ingredientId: 'hake', qty: 180, unit: 'g' },
      { ingredientId: 'egg', qty: 1, unit: 'each' },
    ])
    expect(got.unmatched).toEqual(['Perejil', 'Viejo'])
  })
})

describe('suggestion cache', () => {
  const store = new Map<string, string>()
  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  const lines: DraftLine[] = [{ ingredientId: 'hake', name: 'Merluza', qty: 180, unit: 'g', category: 'seafood' }]

  it('remembers a draft per restaurant and dish, until renamed or forgotten', () => {
    writeSuggestion('r1', 'd1', 'Merluza', lines)
    expect(readSuggestion('r1', 'd1', 'Merluza')).toEqual(lines)
    expect(readSuggestion('r2', 'd1', 'Merluza')).toBeNull()
    expect(readSuggestion('r1', 'd1', 'Merluza en salsa')).toBeNull()
    forgetSuggestion('r1', 'd1')
    expect(readSuggestion('r1', 'd1', 'Merluza')).toBeNull()
  })

  it('reads nothing (never throws) from unreadable or blocked storage', () => {
    store.set('teremu-recipe-suggestion:r1:d1', '{not json')
    expect(readSuggestion('r1', 'd1', 'Merluza')).toBeNull()
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => {
        throw new Error('blocked')
      },
    })
    expect(() => writeSuggestion('r1', 'd1', 'Merluza', lines)).not.toThrow()
    expect(readSuggestion('r1', 'd1', 'Merluza')).toBeNull()
    expect(() => forgetSuggestion('r1', 'd1')).not.toThrow()
  })
})
