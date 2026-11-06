/**
 * The Menu page by section (docs/pos.md §The Menu page): dishes grouped
 * under their section's header, a sticky chip row to show one section, and
 * "Sin receta" to show only the dishes still without one — the POS page's
 * "añadir recetas" link opens it (/menu?filter=no-recipe).
 *
 * Sections come from imports, not the editor, so the spec sets them through
 * the emulator (menu.flow setDishSection). Names are namespaced per project
 * (unique()), so both projects' dishes can share the menu: every assertion
 * is about this spec's own dishes and sections.
 */
import { test, expect } from '../../fixtures'
import { unique } from '../../flows/data'
import { createIngredient } from '../../flows/pantry.flow'
import { createDish, dishCard, setDishSection } from '../../flows/menu.flow'

test.describe('Menu sections', () => {
  test('groups dishes by section, filters by a section chip and by "Sin receta"', async ({ page }, testInfo) => {
    const flour = unique(testInfo, 'Harina sección')
    const starters = unique(testInfo, 'Entrantes')
    const desserts = unique(testInfo, 'Postres')
    const withRecipe = unique(testInfo, 'Tostada con tomate')
    const noRecipe = unique(testInfo, 'Tarta de queso')
    await createIngredient(page, { name: flour, unit: 'kg', price: 1, stock: 10 })
    await createDish(page, { name: withRecipe, price: 4, recipe: [{ ingredient: flour, qty: 0.1 }] })
    await createDish(page, { name: noRecipe, price: 6 })
    await setDishSection(withRecipe, starters)
    await setDishSection(noRecipe, desserts)

    await page.goto('/menu')
    const chips = page.getByTestId('menu-section-chips')
    await expect(chips).toBeVisible()
    // The header reads "<section> · N platos": match its start.
    const section = (name: string) => page.getByTestId('menu-section').filter({ has: page.getByRole('heading', { name: new RegExp(`^${name} `) }) })
    await expect(section(starters).getByText(withRecipe)).toBeVisible()
    await expect(section(desserts).getByText(noRecipe)).toBeVisible()

    // One section at a time, and back to all of them.
    const starterChip = chips.getByRole('button', { name: new RegExp(`^${starters} · 1$`) })
    await starterChip.click()
    await expect(starterChip).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('menu-section')).toHaveCount(1)
    await expect(dishCard(page, withRecipe)).toBeVisible()
    await expect(dishCard(page, noRecipe)).toHaveCount(0)
    await starterChip.click()
    await expect(dishCard(page, noRecipe)).toBeVisible()

    // "Sin receta": only the dishes still without one.
    const noRecipeChip = page.getByTestId('menu-filter-no-recipe')
    await noRecipeChip.click()
    await expect(noRecipeChip).toHaveAttribute('aria-pressed', 'true')
    await expect(dishCard(page, noRecipe)).toBeVisible()
    await expect(dishCard(page, withRecipe)).toHaveCount(0)
    await expect(chips.getByRole('button', { name: new RegExp(`^${starters} ·`) })).toHaveCount(0)
    await noRecipeChip.click()
    await expect(dishCard(page, withRecipe)).toBeVisible()

    // The deep link the POS page uses opens the filter.
    await page.goto('/menu?filter=no-recipe')
    await expect(page.getByTestId('menu-filter-no-recipe')).toHaveAttribute('aria-pressed', 'true')
    await expect(dishCard(page, withRecipe)).toHaveCount(0)

    // The chip row stays in reach while the list scrolls.
    await expect(chips).toHaveCSS('position', 'sticky')
  })
})
