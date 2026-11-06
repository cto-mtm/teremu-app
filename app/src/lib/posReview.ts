import { foldName, hasNoLetters } from '@teremu/shared'

/**
 * The POS menu page's logic (docs/pos.md §The review page), kept pure so
 * it is unit-tested. The POS catalog IS the menu: the page summarizes it
 * and asks only what the import could not settle — which bucket a product
 * is in, the question it asks, the summary counts, the reading order and
 * the dish search.
 */

/** The fields of a POS link (`posLinkSchema`) this module reads. */
export interface ReviewLink {
  id: string
  name: string
  price: number | null
  categoryId: string | null
  status: 'unmapped' | 'auto' | 'confirmed' | 'ignored'
  menuItemId: string | null
  matchedBy: string | null
  candidates: { menuItemId: string; score: number; by: string }[]
  removed: boolean
  ignoredReason: string | null
  confidence: number | null
  source: 'exact' | 'ai' | 'owner' | null
}

export interface ReviewDish {
  id: string
  name: string
  price: number
  hasRecipe?: boolean
}

/**
 * Where a product stands:
 *   linked    sells as a dish
 *   question  the owner is asked (a dish it may be, or "is this open price a dish?")
 *   waiting   settled on the next sync that runs the AI
 *   notDish   "no son platos" (an unmatched open price, or the owner's call)
 *   tillKey   filtered out: no name, or an open price that never sold
 *   removed   left the POS catalog (history)
 */
export type Bucket = 'linked' | 'question' | 'waiting' | 'notDish' | 'tillKey' | 'removed'

export function bucketOf(l: Pick<ReviewLink, 'removed' | 'status' | 'ignoredReason' | 'candidates' | 'price'>): Bucket {
  if (l.removed) return 'removed'
  if (l.status === 'ignored') return l.ignoredReason === 'till_key' ? 'tillKey' : 'notDish'
  if (l.status === 'unmapped') return l.candidates.length > 0 || l.price === null ? 'question' : 'waiting'
  return 'linked'
}

export type SuggestionReason = 'sameName' | 'similarName' | 'ai'

/** The question a product asks: "is it your dish X?" (with why, and the
 * AI's confidence when it proposed it), or "is this open price a dish?". */
export type Question =
  | { kind: 'same'; menuItemId: string; reason: SuggestionReason; confidence: number | null }
  | { kind: 'isDish' }

export function questionOf(l: Pick<ReviewLink, 'candidates' | 'confidence'>): Question {
  const top = l.candidates[0]
  if (!top) return { kind: 'isDish' }
  const reason: SuggestionReason = top.by === 'exact' ? 'sameName' : top.by === 'llm' ? 'ai' : 'similarName'
  return { kind: 'same', menuItemId: top.menuItemId, reason, confidence: reason === 'ai' ? top.score : null }
}

/** A linked product the page lists under "Aplicado automáticamente": a
 * dish it was matched to without asking (same name, or the AI above its
 * threshold) — not one the import created, not one the owner settled. */
export const isAutoApplied = (l: Pick<ReviewLink, 'status' | 'removed' | 'source'>): boolean =>
  !l.removed && l.status === 'auto' && (l.source === 'exact' || l.source === 'ai')

export interface MenuSummary {
  /** Distinct dishes the live products sell as. */
  dishes: number
  /** …of which have no recipe yet. */
  withoutRecipe: number
  questions: number
  waiting: number
  notDish: number
  tillKeys: number
  removed: number
  autoApplied: number
}

export function summarize(links: ReviewLink[], dishes: ReviewDish[]): MenuSummary {
  const out: MenuSummary = { dishes: 0, withoutRecipe: 0, questions: 0, waiting: 0, notDish: 0, tillKeys: 0, removed: 0, autoApplied: 0 }
  const byId = new Map(dishes.map((d) => [d.id, d]))
  const sold = new Set<string>()
  for (const l of links) {
    const b = bucketOf(l)
    if (b === 'linked' && l.menuItemId) sold.add(l.menuItemId)
    else if (b === 'question') out.questions += 1
    else if (b === 'waiting') out.waiting += 1
    else if (b === 'notDish') out.notDish += 1
    else if (b === 'tillKey') out.tillKeys += 1
    else if (b === 'removed') out.removed += 1
    if (isAutoApplied(l)) out.autoApplied += 1
  }
  // Only dishes still on the menu (an archived one is not in `dishes`).
  for (const id of sold) {
    const d = byId.get(id)
    if (!d) continue
    out.dishes += 1
    if (d.hasRecipe === false) out.withoutRecipe += 1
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

/** Why a product is in "no son platos": an open price nothing matches,
 * its whole category set aside, or the owner's call on it. */
export const notDishReason = (l: Pick<ReviewLink, 'ignoredReason'>): 'openPrice' | 'category' | 'owner' =>
  l.ignoredReason === 'auto_not_a_dish' ? 'openPrice' : l.ignoredReason === 'category' ? 'category' : 'owner'

/** Coarse "how long ago" for the status line. */
export function agoParts(ms: number): { unit: 'now' | 'min' | 'hour' | 'day'; n: number } {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min < 1) return { unit: 'now', n: 0 }
  if (min < 60) return { unit: 'min', n: min }
  const hours = Math.floor(min / 60)
  if (hours < 24) return { unit: 'hour', n: hours }
  return { unit: 'day', n: Math.floor(hours / 24) }
}
