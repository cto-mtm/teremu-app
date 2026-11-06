import { recipeDependents, recipeSuggestions } from './domain'
import { compatibleUnits } from './units'
import type { DraftLine, Ingredient, MenuItem, RecipeLine } from './types'

/**
 * The dish page's inline recipe builder (docs/prep-recipes.md § UI):
 * the order its pantry list is shown in, and the AI suggestion turned
 * into recipe lines and remembered per dish on this device.
 */

/** One tappable row: a pantry ingredient or a prep, as an `ing:` / `sub:` key. */
export type ComponentEntry = { key: string; name: string } & (
  | { ingredient: Ingredient; item?: never }
  | { item: MenuItem; ingredient?: never }
)

/**
 * Ingredients and preps a recipe can use, most likely first — a fixed
 * order from what the kitchen store already holds:
 * 1. ingredients sharing a word with the recipe's name, then the ones
 *    most active recipes use (`recipeSuggestions`, as the picker's
 *    *Sugerencias*);
 * 2. preps, most used first, then by name;
 * 3. every other ingredient, last bought first (`lastPriceAt`), then by name.
 * Never the recipe itself nor anything that already uses it (a cycle),
 * never an archived ingredient; dishes are not offered here (preps are
 * what recipes are built from — the editor still offers dishes).
 */
export function rankRecipeComponents(
  name: string,
  itemId: string | undefined,
  menuItems: MenuItem[],
  pantry: Ingredient[],
): ComponentEntry[] {
  const dependents = itemId ? recipeDependents(menuItems, itemId) : new Set<string>()
  const others = menuItems.filter((m) => m.id !== itemId)
  const live = pantry.filter((i) => !i.archived)
  const lead = recipeSuggestions(name, others, live, new Set(), Infinity)
  const leadIds = new Set(lead.map((i) => i.id))

  const uses = new Map<string, number>()
  for (const m of others) {
    if (!m.active) continue
    for (const id of new Set(m.recipe.map((r) => r.subItemId).filter(Boolean))) uses.set(id!, (uses.get(id!) ?? 0) + 1)
  }
  const preps = others
    .filter((m) => m.active && m.kind === 'prep' && !dependents.has(m.id))
    .sort((a, b) => (uses.get(b.id) ?? 0) - (uses.get(a.id) ?? 0) || a.name.localeCompare(b.name))
  const rest = live
    .filter((i) => !leadIds.has(i.id))
    .sort((a, b) => (b.lastPriceAt ?? -1) - (a.lastPriceAt ?? -1) || a.name.localeCompare(b.name))

  return [
    ...lead.map((i): ComponentEntry => ({ key: 'ing:' + i.id, name: i.name, ingredient: i })),
    ...preps.map((m): ComponentEntry => ({ key: 'sub:' + m.id, name: m.name, item: m })),
    ...rest.map((i): ComponentEntry => ({ key: 'ing:' + i.id, name: i.name, ingredient: i })),
  ]
}

/**
 * An AI draft (POST /menu/draft-recipes) as recipe lines on the CURRENT
 * pantry: only lines matched to a live ingredient, once each, in a unit
 * the ingredient converts from (else its stock unit). Names the pantry
 * does not have come back in `unmatched` — the page lists them, it never
 * creates ingredients behind the owner's back.
 */
export function suggestionLines(
  draft: DraftLine[],
  ingredients: Map<string, Ingredient>,
): { lines: RecipeLine[]; unmatched: string[] } {
  const lines: RecipeLine[] = []
  const unmatched: string[] = []
  const seen = new Set<string>()
  for (const l of draft) {
    const ing = l.ingredientId ? ingredients.get(l.ingredientId) : undefined
    if (!ing || ing.archived) {
      if (l.name.trim()) unmatched.push(l.name.trim())
      continue
    }
    if (seen.has(ing.id) || !(l.qty > 0)) continue
    seen.add(ing.id)
    lines.push({ ingredientId: ing.id, qty: l.qty, unit: compatibleUnits(ing.unit).includes(l.unit) ? l.unit : ing.unit })
  }
  return { lines, unmatched: [...new Set(unmatched)] }
}

// ── The suggestion, remembered per dish on this device ─────────────
// One AI call per dish, not one per visit: the draft is kept under the
// restaurant + dish, and dropped when the dish is renamed (the draft was
// for the old name). Raw draft lines are kept, so a later pantry change
// (an ingredient archived, a new one matched) is re-read on display.
// Device storage on purpose: a suggestion is a throwaway hint, not
// restaurant data — no schema, no write on the dish doc; another device
// pays one more call, inside the same daily menu-AI cap.

const PREFIX = 'teremu-recipe-suggestion:'
const cacheKey = (rid: string, dishId: string) => `${PREFIX}${rid}:${dishId}`

interface CachedSuggestion {
  name: string
  lines: DraftLine[]
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** The remembered draft for this dish, or null (none, renamed, unreadable). */
export function readSuggestion(rid: string, dishId: string, dishName: string): DraftLine[] | null {
  try {
    const raw = storage()?.getItem(cacheKey(rid, dishId))
    if (!raw) return null
    const value = JSON.parse(raw) as CachedSuggestion
    return value.name === dishName && Array.isArray(value.lines) ? value.lines : null
  } catch {
    return null
  }
}

export function writeSuggestion(rid: string, dishId: string, dishName: string, lines: DraftLine[]): void {
  try {
    storage()?.setItem(cacheKey(rid, dishId), JSON.stringify({ name: dishName, lines } satisfies CachedSuggestion))
  } catch {
    // Full or blocked storage: the next visit asks again, nothing breaks.
  }
}

/** Once the dish has a recipe the suggestion is spent. */
export function forgetSuggestion(rid: string, dishId: string): void {
  try {
    storage()?.removeItem(cacheKey(rid, dishId))
  } catch {
    // ignore
  }
}
