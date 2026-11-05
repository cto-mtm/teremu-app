import { describe, expect, it } from 'vitest'
import { rangeWindow } from './range'
import { beverageCost, beverageSpend, drinksRevenue, eachSpendLine, foodSpend, lineCategory, spendTree, type SpendGroupNode, type SpendNode } from './domain'
import type { ExpenseEntry, Ingredient, Invoice, LineItem, MenuItem, RevenueEntry } from './types'

// Food vs beverage (docs/client-feedback-2026-11-plan.md #12): the
// Beverage % card and the drilldown's Food / Beverage / Supplies level.
// Food cost % is NOT touched (decision 5): foodSpend still counts drinks.

let seq = 0
const today = '2026-11-04'
const win = rangeWindow('4w', today)

const line = (name: string, total: number, over: Partial<LineItem> = {}): LineItem =>
  ({ name, qty: 1, unit: 'each', unitPrice: total, total, ...over }) as LineItem
const inv = (lineItems: LineItem[], over: Partial<Invoice> = {}): Invoice =>
  ({
    id: `inv-${(seq += 1)}`,
    status: 'approved',
    docType: 'invoice',
    vendorName: 'Acme',
    invoiceDate: '2026-11-01',
    imagePath: 'x.jpg',
    lineItems,
    total: lineItems.reduce((s, l) => s + l.total, 0),
    createdAt: Date.UTC(2026, 10, 1),
    ...over,
  }) as Invoice
const rev = (date: string, amount: number, itemsSold: { menuItemId: string; qty: number }[] = []): RevenueEntry =>
  ({ id: date, date, amount, itemsSold }) as unknown as RevenueEntry
const dish = (id: string, price: number, beverage?: boolean): MenuItem =>
  ({ id, name: id, price, targetMarginPct: 70, recipe: [], active: true, ...(beverage === undefined ? {} : { beverage }) }) as MenuItem
const ing = (id: string, category: Ingredient['category']): Ingredient =>
  ({ id, name: id, unit: 'each', category, lastUnitPrice: null, prevUnitPrice: null, theoreticalQty: 0 }) as Ingredient

describe('lineCategory', () => {
  it("prefers the pantry ingredient's current category over the line's OCR guess", () => {
    const ings = new Map([['w', ing('w', 'alcohol')]])
    expect(lineCategory({ ingredientId: 'w', category: 'dry' }, ings)).toBe('alcohol')
    expect(lineCategory({ ingredientId: null, category: 'beverage' }, ings)).toBe('beverage')
    expect(lineCategory({ ingredientId: null }, ings)).toBe('other')
  })

  it("falls back to the line's guess when its ingredient is not in the map (deleted, not loaded)", () => {
    expect(lineCategory({ ingredientId: 'gone', category: 'alcohol' }, new Map())).toBe('alcohol')
    expect(lineCategory({ ingredientId: 'gone' }, new Map())).toBe('other')
  })
})

describe('beverageSpend', () => {
  it('sums beverage + alcohol lines, net, signed, in the range only', () => {
    const docs = [
      inv([line('Rioja', 60, { category: 'alcohol' }), line('Agua', 20, { category: 'beverage' }), line('Tomate', 40, { category: 'produce' })]),
      // A printed totals block: lines are net 100 + 10 discount, so netFactor = 100/110.
      inv([line('Cerveza', 110, { category: 'alcohol' })], { subtotal: 100, discount: 10, total: 121 }),
      // A credit memo subtracts.
      inv([line('Rioja', 15, { category: 'alcohol' })], { docType: 'credit_memo' }),
      // Out of range, a delivery note and an expense never count.
      inv([line('Vino', 999, { category: 'alcohol' })], { invoiceDate: '2026-06-01' }),
      inv([line('Vino', 999, { category: 'alcohol' })], { docType: 'delivery_note' }),
      inv([line('Vino', 999, { category: 'alcohol' })], { expenseTag: 'bar' } as Partial<Invoice>),
    ]
    expect(beverageSpend(win, docs, new Map())).toBeCloseTo(60 + 20 + 100 - 15)
  })

  it('a category whose credit memos outweigh its purchases counts 0, never negative', () => {
    const docs = [
      inv([line('Rioja', 20, { category: 'alcohol' }), line('Agua', 10, { category: 'beverage' })]),
      inv([line('Rioja', 50, { category: 'alcohol' })], { docType: 'credit_memo' }),
    ]
    // alcohol: 20 - 50 = -30 clamps to 0; beverage keeps its 10.
    expect(beverageSpend(win, docs, new Map())).toBe(10)
    const tree = spendTree(win, docs, [], new Map())
    const bev = tree.children.find((c) => c.key === '__beverage')!
    expect(bev.total).toBe(10)
    expect(bev.children.map((c) => c.key)).toEqual(['beverage'])
    // All of a group negative: no group slice at all, and 0 on the card.
    const allBack = [inv([line('Rioja', 50, { category: 'alcohol' })], { docType: 'credit_memo' })]
    expect(beverageSpend(win, allBack, new Map())).toBe(0)
    expect(spendTree(win, allBack, [], new Map()).children.find((c) => c.key === '__beverage')).toBeUndefined()
  })

  it('food cost spend still includes drinks (decision 5)', () => {
    const doc = inv([line('Rioja', 60, { category: 'alcohol' }), line('Tomate', 40, { category: 'produce' })])
    expect(foodSpend(doc)).toBe(100)
  })
})

describe('drinksRevenue', () => {
  it('is null when no dish carries the POS drinks tag', () => {
    expect(drinksRevenue(win, [rev('2026-11-01', 500, [{ menuItemId: 'a', qty: 3 }])], [dish('a', 10), dish('b', 5, false)])).toBeNull()
  })

  it('values drinks sold at their net menu price, in the range only', () => {
    const menu = [dish('cana', 2.2, true), dish('tapa', 8, false)]
    const revenue = [
      rev('2026-11-01', 100, [{ menuItemId: 'cana', qty: 10 }, { menuItemId: 'tapa', qty: 5 }]),
      rev('2026-06-01', 100, [{ menuItemId: 'cana', qty: 99 }]),
    ]
    expect(drinksRevenue(win, revenue, menu)).toBeCloseTo(22)
    // An IVA-inclusive Spanish price is netted (10 %).
    expect(drinksRevenue(win, revenue, menu, { pricesIncludeTax: true, rate: 0.1 })).toBeCloseTo(20)
  })

  it("uses a POS entry's real net per dish (itemsNet) over the menu-price estimate", () => {
    const menu = [dish('cana', 2.2, true), dish('tapa', 8, false)]
    const pos = {
      ...rev('2026-11-02', 100, [{ menuItemId: 'cana', qty: 10 }, { menuItemId: 'tapa', qty: 5 }]),
      itemsNet: { cana: 18.5, tapa: 40 },
    } as RevenueEntry
    const manual = rev('2026-11-03', 50, [{ menuItemId: 'cana', qty: 5 }])
    expect(drinksRevenue(win, [pos, manual], menu)).toBeCloseTo(18.5 + 11)
  })

  it('is 0 (not null) for a tagged menu with no drinks sold', () => {
    expect(drinksRevenue(win, [rev('2026-11-01', 100)], [dish('cana', 2, true)])).toBe(0)
  })
})

describe('beverageCost', () => {
  const docs = [inv([line('Rioja', 30, { category: 'alcohol' }), line('Tomate', 70, { category: 'produce' })])]

  it('without the drinks tag: over total revenue, basis total', () => {
    const r = beverageCost(win, docs, [rev('2026-11-01', 300), rev('2026-06-01', 999)], 300, new Map(), [dish('a', 10)])
    expect(r).toEqual({ pct: 10, basis: 'total', spend: 30, revenue: 300 })
  })

  it('with the drinks tag: over drinks sales, basis drinks', () => {
    const menu = [dish('vino', 5, true)]
    const r = beverageCost(win, docs, [rev('2026-11-01', 300, [{ menuItemId: 'vino', qty: 20 }])], 300, new Map(), menu)
    expect(r.basis).toBe('drinks')
    expect(r.revenue).toBe(100)
    expect(r.pct).toBeCloseTo(30)
  })

  it('no revenue: no percentage', () => {
    expect(beverageCost(win, docs, [], 0, new Map(), []).pct).toBeNull()
  })
})

describe('eachSpendLine', () => {
  it('walks positive lines of in-range food invoices once, signed and net', () => {
    const docs = [
      inv([line('A', 100, { category: 'dry' }), line('Neg', -5)], { subtotal: 90, discount: 10, total: 99 }),
      inv([line('B', 10, { category: 'alcohol' })], { docType: 'credit_memo' }),
      inv([line('C', 1)], { invoiceDate: '2026-01-01' }),
    ]
    const seen: [string, number, string][] = []
    let docsSeen = 0
    eachSpendLine(win, docs, new Map(), (l, amount, cat) => seen.push([l.name, amount, cat]), () => (docsSeen += 1))
    expect(docsSeen).toBe(2)
    expect(seen).toEqual([
      ['A', 90, 'dry'],
      ['B', -10, 'alcohol'],
    ])
  })
})

describe('spendTree: Food / Beverage / Supplies first', () => {
  const find = (n: SpendNode, key: string) => n.children.find((c) => c.key === key)
  const exp = (amount: number): ExpenseEntry =>
    ({ id: 'e', date: '2026-11-02', amount, tag: 'Food', tagKey: 'food', vendorName: null, note: null }) as unknown as ExpenseEntry

  it('groups purchase categories under the three buckets, beside expense tags', () => {
    const docs = [
      inv([
        line('Tomate', 40, { category: 'produce' }),
        line('Rioja', 30, { category: 'alcohol' }),
        line('Agua', 10, { category: 'beverage' }),
        line('Lejia', 15, { category: 'cleaning' }),
        line('Gas', 5, { category: 'other' }),
      ]),
      // A lineless document has no category: one root slice of its own.
      inv([], { total: 12 }),
    ]
    const tree = spendTree(win, docs, [exp(50)], new Map())
    expect(tree.total).toBe(40 + 30 + 10 + 15 + 5 + 12 + 50)
    const food = find(tree, '__food') as SpendGroupNode
    const bev = find(tree, '__beverage') as SpendGroupNode
    const sup = find(tree, '__supplies') as SpendGroupNode
    expect([food.kind, food.group, food.total]).toEqual(['group', 'food', 40])
    expect([bev.group, bev.total]).toEqual(['beverage', 40])
    expect(bev.children.map((c) => c.key)).toEqual(['alcohol', 'beverage'])
    expect([sup.group, sup.total]).toEqual(['supplies', 20])
    expect(sup.children.map((c) => c.key)).toEqual(['cleaning', 'other'])
    // A user tag literally keyed "food" never collides with the Food bucket.
    expect(find(tree, 'food')?.kind).toBe('tag')
    expect(find(tree, '__uncat')?.total).toBe(12)
  })

  it('the Beverage bucket is exactly what the Beverage % card counts', () => {
    const docs = [
      inv([line('Rioja', 30, { category: 'alcohol' }), line('Tomate', 70, { category: 'produce' })], { subtotal: 90, discount: 10, total: 99 }),
    ]
    const tree = spendTree(win, docs, [], new Map())
    expect(find(tree, '__beverage')!.total).toBeCloseTo(beverageSpend(win, docs, new Map()))
  })

  it('an empty group is dropped', () => {
    const tree = spendTree(win, [inv([line('Tomate', 40, { category: 'produce' })])], [], new Map())
    expect(tree.children.map((c) => c.key)).toEqual(['__food'])
  })
})
