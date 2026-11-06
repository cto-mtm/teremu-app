/**
 * A dish with no recipe yet, from its own page: the cost breakdown says
 * so and offers "Añadir ingredientes", which opens the tap-to-add picker
 * straight away (the editor on /menu, via ?edit=<id>&add=1&from=dish).
 * Saving lands back on the dish page with the new breakdown and margin.
 */
import { test, expect } from '../../fixtures'
import { unique } from '../../flows/data'
import { createIngredient } from '../../flows/pantry.flow'
import { createDish, dishCard, pickRecipe } from '../../flows/menu.flow'

test.describe('Dish without a recipe', () => {
  test('adds ingredients from the dish page and shows its cost breakdown', async ({ page }, testInfo) => {
    const hake = unique(testInfo, 'Merluza')
    const potato = unique(testInfo, 'Patata')
    const dish = unique(testInfo, 'Merluza en salsa verde')

    // 0.2 kg × 20 €/kg + 0.1 kg × 3 €/kg = 4,30 € plate cost.
    await createIngredient(page, { name: hake, unit: 'kg', price: 20, stock: 10 })
    await createIngredient(page, { name: potato, unit: 'kg', price: 3, stock: 10 })
    await createDish(page, { name: dish, price: 20, targetMarginPct: 70 })

    // The menu list flags it.
    const card = dishCard(page, dish)
    await expect(card.getByTestId('dish-no-recipe-chip')).toHaveText('sin ingredientes')

    // Its page: no empty card — a message and the way to fix it.
    await card.click()
    await expect(page.getByRole('heading', { name: dish, level: 1 })).toBeVisible()
    const empty = page.getByTestId('dish-no-recipe')
    await expect(empty).toContainText('Este plato aún no tiene ingredientes')
    await page.getByTestId('dish-add-ingredients').click()

    // The picker is already open over the editor.
    await pickRecipe(page, [
      { ingredient: hake, qty: 0.2 },
      { ingredient: potato, qty: 0.1 },
    ])
    await page.getByRole('button', { name: 'Guardar' }).click()

    // Back on the dish page, now costed: 20 € incl. 10 % IVA → 18,18 € net,
    // (18,18 − 4,30) / 18,18 = 76,4 %.
    await expect(page).toHaveURL(/\/menu\/[^/?]+$/)
    await expect(page.getByRole('heading', { name: dish, level: 1 })).toBeVisible()
    await expect(empty).toBeHidden()
    const breakdown = page.getByTestId('dish-breakdown')
    await expect(breakdown).toContainText(hake)
    await expect(breakdown).toContainText(potato)
    await expect(page.getByText('4,30').first()).toBeVisible()
    await expect(page.getByText(/76,4\s%/)).toBeVisible()
    // With a recipe, the card header offers the editor instead.
    await expect(page.getByTestId('dish-edit-recipe')).toBeVisible()

    // And the list no longer flags it.
    await page.goto('/menu')
    await expect(dishCard(page, dish).getByTestId('dish-no-recipe-chip')).toBeHidden()
  })
})
