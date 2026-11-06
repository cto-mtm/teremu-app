import { describe, expect, it } from 'vitest'
import { useRecipeDraft } from './useRecipeDraft'
import type { Ingredient, MenuItem } from '../lib/types'

// The recipe-line rules shared by the Menu editor and the dish page's
// builder: natural units, the qty that blocks Save, the saved shape.

const ing = (id: string, unit: Ingredient['unit']): Ingredient =>
  ({ id, name: id.toUpperCase(), unit, lastUnitPrice: 1, prevUnitPrice: null, theoreticalQty: 0 }) as Ingredient
const item = (id: string, over: Partial<MenuItem> = {}): MenuItem =>
  ({ id, name: id, price: 0, targetMarginPct: 0, recipe: [], active: true, ...over }) as MenuItem

const ingredients = new Map([ing('hake', 'kg'), ing('oil', 'L'), ing('egg', 'each')].map((i) => [i.id, i]))
const menuItems = new Map(
  [item('stock', { kind: 'prep', yield: { qty: 2, unit: 'L' } }), item('fries')].map((m) => [m.id, m]),
)
const draft = () => useRecipeDraft({ ingredients: () => ingredients, menuItems: () => menuItems })

describe('useRecipeDraft', () => {
  it('adds lines with the stock / yield unit and a blank qty', () => {
    const d = draft()
    expect(d.addKeys(['ing:hake', 'sub:stock', 'sub:fries'])).toBe(0)
    expect(d.lines.value).toEqual([
      { qty: '', ingredientId: 'hake', subItemId: undefined, unit: 'kg' },
      { qty: '', subItemId: 'stock', ingredientId: undefined, unit: 'L' },
      { qty: '', subItemId: 'fries', ingredientId: undefined, unit: undefined },
    ])
    expect(d.lineName(d.lines.value[0]!)).toBe('HAKE')
    expect(d.keys.value).toEqual(['ing:hake', 'sub:stock', 'sub:fries'])
  })

  it('offers units of the same dimension, or none (portions) for a sub without a yield', () => {
    const d = draft()
    d.addKeys(['ing:hake', 'sub:stock', 'sub:fries', 'ing:egg'])
    const [hake, stock, fries, egg] = d.lines.value
    expect(d.unitChoices(hake!)).toEqual(expect.arrayContaining(['g', 'kg', 'lb', 'oz']))
    expect(d.unitChoices(hake!)).not.toContain('L')
    expect(d.unitChoices(stock!)).toEqual(expect.arrayContaining(['ml', 'L']))
    expect(d.unitChoices(fries!)).toBeNull()
    expect(d.unitChoices(egg!)).toEqual(['each', 'dozen'])
  })

  it('blocks save on a picked line without a qty', () => {
    const d = draft()
    d.addKeys(['ing:hake'])
    expect(d.missingQty.value).toBe(true)
    d.lines.value[0]!.qty = 0
    expect(d.missingQty.value).toBe(true)
    d.lines.value[0]!.qty = 0.2
    expect(d.missingQty.value).toBe(false)
    // A blank line (no component yet) never blocks — it is dropped.
    d.lines.value.push({ qty: '' })
    expect(d.missingQty.value).toBe(false)
  })

  it('toggles a component in and out, returning the new index', () => {
    const d = draft()
    expect(d.toggle('ing:oil')).toBe(0)
    expect(d.toggle('ing:hake')).toBe(1)
    expect(d.toggle('ing:oil')).toBeNull()
    expect(d.keys.value).toEqual(['ing:hake'])
    d.remove(0)
    expect(d.lines.value).toEqual([])
  })

  it('loads legacy unit-less ingredient lines in the stock unit, subs untouched', () => {
    const d = draft()
    d.load([{ ingredientId: 'hake', qty: 0.2 }, { subItemId: 'fries', qty: 1 }, { subItemId: 'stock', qty: 50, unit: 'ml' }])
    expect(d.lines.value.map((l) => l.unit)).toEqual(['kg', undefined, 'ml'])
  })

  it('saves complete lines only, a sub keeping its unit only with a yield', () => {
    const d = draft()
    d.load([
      { ingredientId: 'hake', qty: 0.2 },
      { subItemId: 'stock', qty: 50, unit: 'ml' },
      { subItemId: 'fries', qty: 1, unit: 'g' },
    ])
    d.addKeys(['ing:oil']) // no qty → dropped
    expect(d.toRecipe()).toEqual([
      { ingredientId: 'hake', qty: 0.2, unit: 'kg' },
      { subItemId: 'stock', qty: 50, unit: 'ml' },
      { subItemId: 'fries', qty: 1 },
    ])
  })
})
