import { computed, ref } from 'vue'
import { compatibleUnits } from '../lib/units'
import type { Ingredient, MenuItem, RecipeLine, Unit } from '../lib/types'

/** A recipe line being edited: qty stays blank ('') until typed. */
export type EditLine = Omit<RecipeLine, 'qty'> & { qty: number | '' }

/** Where lines resolve their component (the kitchen store's maps). */
export interface RecipeSources {
  ingredients: () => Map<string, Ingredient>
  menuItems: () => Map<string, MenuItem>
}

/**
 * The recipe lines of one dish or prep while they are edited — shared by
 * the Menu editor sheet (MenuPage) and the dish page's inline builder
 * (DishRecipeBuilder), so both pick units, block an empty qty and save
 * the same shape (docs/prep-recipes.md § UI). Components are keys:
 * `ing:<id>` (a pantry ingredient) / `sub:<id>` (a prep or dish).
 */
export function useRecipeDraft(src: RecipeSources) {
  const lines = ref<EditLine[]>([])

  /** The item a sub-recipe line points at. */
  const subOf = (line: { subItemId?: string }): MenuItem | undefined =>
    line.subItemId ? src.menuItems().get(line.subItemId) : undefined
  const ingredientOf = (line: { ingredientId?: string }): Ingredient | undefined =>
    line.ingredientId ? src.ingredients().get(line.ingredientId) : undefined

  /** A line's component as a key; '' while none is chosen. */
  const lineKey = (line: EditLine): string =>
    line.subItemId ? 'sub:' + line.subItemId : line.ingredientId ? 'ing:' + line.ingredientId : ''
  const lineName = (line: EditLine): string => (line.subItemId ? subOf(line)?.name : ingredientOf(line)?.name) ?? ''
  const keys = computed(() => lines.value.map(lineKey).filter(Boolean))

  /** A line with a component but no usable quantity — would be dropped on save. */
  const lineInvalid = (line: EditLine): boolean => !!lineKey(line) && !(Number(line.qty) > 0)
  const missingQty = computed(() => lines.value.some(lineInvalid))

  /**
   * Units the line may use, or null for "portions" (a sub-recipe with no
   * yield, or a legacy unit-less prep line): anything convertible to an
   * ingredient's stock unit (g for kg), a prep's yield dimension (ml of L).
   */
  function unitChoices(line: EditLine): Unit[] | null {
    const ing = ingredientOf(line)
    if (ing) return compatibleUnits(ing.unit)
    const sub = subOf(line)
    return sub?.yield && line.unit ? compatibleUnits(sub.yield.unit) : null
  }

  /** Point a line at a picked component, with its natural unit. */
  function applyKey(line: EditLine, key: string): void {
    if (key.startsWith('sub:')) {
      line.subItemId = key.slice(4)
      line.ingredientId = undefined
      // A prep is used by an amount of its yield (ml of a stock); anything
      // without a yield by portions.
      line.unit = subOf(line)?.yield?.unit
      return
    }
    line.ingredientId = key.slice(4)
    line.subItemId = undefined
    line.unit = ingredientOf(line)?.unit // the stock unit
  }

  /** Append one blank-qty line per key; returns the first new index. */
  function addKeys(newKeys: string[]): number {
    const first = lines.value.length
    for (const key of newKeys) {
      const line: EditLine = { qty: '' }
      applyKey(line, key)
      lines.value.push(line)
    }
    return first
  }

  /** Tap-to-toggle: adds the component (returns its index) or removes it (null). */
  function toggle(key: string): number | null {
    const i = lines.value.findIndex((l) => lineKey(l) === key)
    if (i >= 0) {
      lines.value.splice(i, 1)
      return null
    }
    return addKeys([key])
  }

  function remove(index: number): void {
    lines.value.splice(index, 1)
  }

  /** Start from a stored recipe. Legacy ingredient lines have no unit —
   * default to the stock unit so the unit select isn't blank. Sub-recipe
   * lines carry none. */
  function load(recipe: RecipeLine[]): void {
    lines.value = recipe.map((r) => ({ ...r, unit: r.unit ?? ingredientOf(r)?.unit }))
  }

  /** The lines as the API stores them: complete lines only, a unit only
   * where it means something. */
  function toRecipe(): RecipeLine[] {
    return lines.value
      .filter((r) => (r.ingredientId || r.subItemId) && Number(r.qty) > 0)
      .map((r) => ({
        ...(r.ingredientId ? { ingredientId: r.ingredientId } : {}),
        ...(r.subItemId ? { subItemId: r.subItemId } : {}),
        qty: Number(r.qty),
        // A sub line keeps its unit only when the sub has a yield to measure.
        ...(r.unit && (r.ingredientId || subOf(r)?.yield) ? { unit: r.unit } : {}),
      }))
  }

  return { lines, subOf, lineKey, lineName, keys, lineInvalid, missingQty, unitChoices, applyKey, addKeys, toggle, remove, load, toRecipe }
}
