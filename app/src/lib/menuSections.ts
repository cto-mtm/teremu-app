import { foldName } from '@teremu/shared'

/**
 * The Menu page's sections (docs/pos.md §The Menu page): dishes grouped
 * by `section` — spellings that fold alike ("Postres" / "postres") are one
 * section, shown with the first spelling met. Pure, so it is unit-tested.
 */

/** The chip / group key of the dishes with no section. */
export const NO_SECTION = '__none__'

export const sectionKey = (section: string | null | undefined): string => {
  const s = (section ?? '').trim()
  return s ? foldName(s) : NO_SECTION
}

export interface SectionGroup<T> {
  key: string
  /** The section's name; null for "no section". */
  name: string | null
  /** Every dish in it is a drink. */
  drinks: boolean
  rows: T[]
}

/**
 * Group rows by section, keeping each group's rows in the order given
 * (the page's sort applies within a section). Section order: food
 * sections by name, then drinks sections by name (a section whose every
 * dish is a drink — the POS drinks tag), "no section" last. The POS does
 * not hand over its own category order, so name order is the stable one.
 */
export function groupBySection<T>(
  rows: T[],
  dishOf: (row: T) => { section?: string | null; beverage?: boolean },
): SectionGroup<T>[] {
  const groups = new Map<string, SectionGroup<T>>()
  for (const row of rows) {
    const dish = dishOf(row)
    const key = sectionKey(dish.section)
    let g = groups.get(key)
    if (!g) {
      g = { key, name: key === NO_SECTION ? null : dish.section!.trim(), drinks: true, rows: [] }
      groups.set(key, g)
    }
    g.rows.push(row)
    if (!dish.beverage) g.drinks = false
  }
  const rank = (g: SectionGroup<T>) => (g.key === NO_SECTION ? 2 : g.drinks ? 1 : 0)
  return [...groups.values()].sort(
    (a, b) => rank(a) - rank(b) || (a.name ?? '').localeCompare(b.name ?? '', undefined, { sensitivity: 'base' }),
  )
}
