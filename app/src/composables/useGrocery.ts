import { computed } from 'vue'
import { GROCERY_COVER_DAYS, groceryList, type GroceryRow } from '../lib/domain'
import { useAuthStore } from '../stores/auth'
import { useKitchenStore } from '../stores/kitchen'

/**
 * The grocery list's rows (what to order, from the stores) and the same rows
 * grouped by the vendor each ingredient was last bought from. One place for
 * the Pantry sheet, the vendor page's suggested order and the low-stock
 * banner, so all three show the same thing. Empty without pantry access.
 * Archived ingredients count: an active recipe may still use one.
 */
export function useGrocery() {
  const auth = useAuthStore()
  const kitchen = useKitchenStore()

  const rows = computed<GroceryRow[]>(() =>
    auth.can('pantry') ? groceryList(kitchen.ingredients, kitchen.menuItems, kitchen.revenue, GROCERY_COVER_DAYS) : [],
  )

  /** Rows grouped by the vendor you last bought each ingredient from ('' = none). */
  const byVendor = computed(() => {
    const map = new Map<string, GroceryRow[]>()
    for (const row of rows.value) {
      const vendor = row.ingredient.lastVendorName ?? ''
      map.set(vendor, [...(map.get(vendor) ?? []), row])
    }
    return [...map.entries()].map(([vendor, group]) => ({ vendor, rows: group }))
  })

  return { rows, byVendor, coverDays: GROCERY_COVER_DAYS }
}
