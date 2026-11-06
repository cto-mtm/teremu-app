import { foldName, hasNoLetters } from '@teremu/shared'

/**
 * The POS review page's logic (docs/pos.md §The review page), kept pure
 * so it is unit-tested: which bucket a product is in, the order the owner
 * reads products in, groups by category with variations under their item,
 * the suggestion and why, the dish search, and price drift.
 */

/** The fields of a POS link (`posLinkSchema`) this module reads. */
export interface ReviewLink {
  id: string
  groupExternalId: string
  name: string
  price: number | null
  categoryId: string | null
  status: 'unmapped' | 'auto' | 'confirmed' | 'ignored'
  menuItemId: string | null
  candidates: { menuItemId: string; score: number; by: string }[]
  removed: boolean
  ignoredReason: string | null
}

export interface ReviewCategory {
  id: string
  name: string
}

export interface ReviewDish {
  id: string
  name: string
  price: number
}

/** The review page's id for "no category" (the API's `NO_CATEGORY`, pos/catalog.ts). */
export const NO_CATEGORY = 'none'

export type Bucket = 'linked' | 'review' | 'notDish' | 'removed'

export const bucketOf = (l: Pick<ReviewLink, 'removed' | 'status'>): Bucket =>
  l.removed ? 'removed' : l.status === 'ignored' ? 'notDish' : l.status === 'unmapped' ? 'review' : 'linked'

/** The plain-language progress: live products only (removed ones are history). */
export function progress(links: Pick<ReviewLink, 'removed' | 'status'>[]): Record<Exclude<Bucket, 'removed'>, number> & { total: number } {
  const out = { linked: 0, review: 0, notDish: 0, total: 0 }
  for (const l of links) {
    const b = bucketOf(l)
    if (b === 'removed') continue
    out[b] += 1
    out.total += 1
  }
  return out
}

/** Reading order for product names: names with letters first, then till
 * keys ("17", "100"); numbers in numeric order, accents and case aside. */
export function compareProductNames(a: string, b: string): number {
  const keyA = hasNoLetters(a)
  const keyB = hasNoLetters(b)
  if (keyA !== keyB) return keyA ? 1 : -1
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

/** "Ron Santa Teresa — Copa" → item "Ron Santa Teresa", variation "Copa"
 * (how the API names an item sold in several sizes). */
export function splitVariation(name: string): { item: string; variation: string | null } {
  const at = name.lastIndexOf(' — ')
  return at > 0 ? { item: name.slice(0, at), variation: name.slice(at + 3) } : { item: name, variation: null }
}

/** One POS item: a single product, or its variations (sizes) together. */
export interface ReviewItem<L extends ReviewLink> {
  key: string
  title: string
  /** More than one = variations, each with its own decision. */
  links: L[]
}

export interface ReviewGroup<L extends ReviewLink, C extends ReviewCategory> {
  /** The category id, or NO_CATEGORY. */
  id: string
  category: C | null
  items: ReviewItem<L>[]
  links: L[]
}

/**
 * Group products by their category (POS order: category name, the
 * uncategorized bucket last), and within each by item, so variations sit
 * under their item. Items read by name — never a raw numeric sort first.
 */
export function groupForReview<L extends ReviewLink, C extends ReviewCategory>(links: L[], categories: C[]): ReviewGroup<L, C>[] {
  const categoryById = new Map(categories.map((c) => [c.id, c]))
  const groups = new Map<string, ReviewGroup<L, C>>()
  for (const l of links) {
    const category = (l.categoryId && categoryById.get(l.categoryId)) || null
    const id = category?.id ?? NO_CATEGORY
    if (!groups.has(id)) groups.set(id, { id, category, items: [], links: [] })
    groups.get(id)!.links.push(l)
  }
  for (const g of groups.values()) {
    const byItem = new Map<string, L[]>()
    for (const l of g.links) {
      const list = byItem.get(l.groupExternalId) ?? []
      list.push(l)
      byItem.set(l.groupExternalId, list)
    }
    g.items = [...byItem].map(([key, ls]) => {
      const sorted = [...ls].sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity) || compareProductNames(a.name, b.name))
      return { key, title: ls.length > 1 ? splitVariation(sorted[0].name).item : sorted[0].name, links: sorted }
    })
    g.items.sort((a, b) => compareProductNames(a.title, b.title))
    g.links = g.items.flatMap((i) => i.links)
  }
  return [...groups.values()].sort((a, b) =>
    !a.category ? 1 : !b.category ? -1 : compareProductNames(a.category.name, b.category.name),
  )
}

export type SuggestionReason = 'sameName' | 'similarName' | 'ai'

/** The dish the matcher suggests first, and why (shown to the owner). */
export function suggestionOf(l: Pick<ReviewLink, 'candidates'>): { menuItemId: string; reason: SuggestionReason } | null {
  const top = l.candidates[0]
  if (!top) return null
  return { menuItemId: top.menuItemId, reason: top.by === 'exact' ? 'sameName' : top.by === 'llm' ? 'ai' : 'similarName' }
}

/** The dish picker's search: every word of the query somewhere in the
 * name (accents and case folded); names that start with it first. */
export function searchDishes<D extends Pick<ReviewDish, 'name'>>(dishes: D[], query: string, limit = 8): D[] {
  const words = foldName(query).split(' ').filter(Boolean)
  const q = words.join(' ')
  const hits = dishes.filter((d) => {
    const name = foldName(d.name)
    return words.every((w) => name.includes(w))
  })
  hits.sort((a, b) => {
    const sa = foldName(a.name).startsWith(q) ? 0 : 1
    const sb = foldName(b.name).startsWith(q) ? 0 : 1
    return sa - sb || compareProductNames(a.name, b.name)
  })
  return hits.slice(0, limit)
}

/** The dish's menu price when it differs from the POS price (≥ 1 cent). */
export function driftOf(l: Pick<ReviewLink, 'price'>, dish: Pick<ReviewDish, 'price'> | undefined): number | null {
  return dish && l.price !== null && Math.abs(dish.price - l.price) >= 0.01 ? dish.price : null
}

/** Linked live products whose POS price differs from their dish's. */
export function driftCount(links: ReviewLink[], dishById: Map<string, ReviewDish>): number {
  return links.filter(
    (l) => bucketOf(l) === 'linked' && l.menuItemId && driftOf(l, dishById.get(l.menuItemId)) !== null,
  ).length
}

/** Why a product is in "no son platos": a name with no letters (a till
 * key), an open price nothing matches, or the owner's call. */
export function notDishReason(l: Pick<ReviewLink, 'name' | 'ignoredReason'>): 'tillKey' | 'openPrice' | 'owner' {
  if (l.ignoredReason !== 'auto_not_a_dish') return 'owner'
  return hasNoLetters(l.name) ? 'tillKey' : 'openPrice'
}

/** Coarse "how long ago" for the status line. */
export function agoParts(ms: number): { unit: 'now' | 'min' | 'hour' | 'day'; n: number } {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min < 1) return { unit: 'now', n: 0 }
  if (min < 60) return { unit: 'min', n: min }
  const hours = Math.floor(min / 60)
  if (hours < 24) return { unit: 'hour', n: hours }
  return { unit: 'day', n: Math.floor(hours / 24) }
}
