/**
 * A dish with no recipe yet, built on its own page (RecipeBuilder): an AI
 * suggestion to accept in one tap, or the pantry as tappable rows with
 * the qty right there and a sticky Guardar. Either way the page then shows
 * the cost breakdown and margin in place — no navigation.
 *
 * The suggestion comes from POST /menu/draft-recipes; offline (the one-shot
 * runner forces TEREMU_TEST_MOCKS) the mock drafts the first three pantry
 * ingredients BY NAME, so the suggestion spec names its ingredients to
 * sort first ("0 …") — and still asserts structure only, as the other
 * project's "0 …" ingredients may be among the three.
 */
import { test, expect } from '../../fixtures'
import { unique } from '../../flows/data'
import { createIngredient } from '../../flows/pantry.flow'
import { createDish, dishCard } from '../../flows/menu.flow'

test.describe('Dish without a recipe', () => {
  test('accepts the AI suggestion in one tap and shows breakdown and margin', async ({ page }, testInfo) => {
    const cod = unique(testInfo, '0 Bacalao')
    const chickpea = unique(testInfo, '0 Garbanzo')
    const dish = unique(testInfo, 'Potaje de vigilia')
    await createIngredient(page, { name: cod, unit: 'kg', price: 12, stock: 10 })
    await createIngredient(page, { name: chickpea, unit: 'kg', price: 4, stock: 10 })
    await createDish(page, { name: dish, price: 18, targetMarginPct: 70 })

    await dishCard(page, dish).click()
    await expect(page.getByRole('heading', { name: dish, level: 1 })).toBeVisible()
    const url = page.url()
    await expect(page.getByTestId('dish-no-recipe')).toContainText('Este plato aún no tiene ingredientes')

    // The suggestion: rows with a qty each, a live cost, one tap to use.
    // (Up to ~11 s: a menu-AI call by the previous spec is waited out.)
    const suggestion = page.getByTestId('dish-suggestion')
    await expect(suggestion).toBeVisible({ timeout: 30_000 })
    await expect(suggestion.getByRole('group').first()).toBeVisible()
    await expect(suggestion.getByPlaceholder('cant.').first()).not.toHaveValue('')
    await expect(page.getByTestId('dish-suggestion-cost')).toContainText('Costo del plato')
    await suggestion.getByRole('button', { name: 'Usar esta receta' }).click()

    // Same page, now costed.
    await expect(page.getByTestId('dish-no-recipe')).toBeHidden()
    expect(page.url()).toBe(url)
    const breakdown = page.getByTestId('dish-breakdown')
    await expect(breakdown).toBeVisible()
    await expect(breakdown.locator('a[href^="/pantry/"]').first()).toBeVisible()
    await expect(page.getByText(/^\s*-?\d+,\d\s%\s*$/).first()).toBeVisible()
    await expect(page.getByTestId('dish-edit-recipe')).toBeVisible()
  })

  test('builds a recipe by tapping ingredients and typing quantities', async ({ page }, testInfo) => {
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
    await card.click()
    await expect(page.getByRole('heading', { name: dish, level: 1 })).toBeVisible()
    const url = page.url()

    // Tap a row: it gets a qty field (focused) with the stock unit; type it.
    const list = page.getByTestId('dish-pantry-list')
    const search = list.getByPlaceholder('Buscar ingrediente o preparación…')
    for (const [name, qty] of [
      [hake, '0.2'],
      [potato, '0.1'],
    ] as const) {
      await search.fill(name)
      const row = list.getByRole('button').filter({ has: page.getByText(name, { exact: true }) }).first()
      await row.click()
      await expect(row).toHaveAttribute('aria-pressed', 'true')
      const line = list.getByRole('group', { name, exact: true })
      await expect(line.getByPlaceholder('cant.')).toBeFocused()
      await expect(line.getByLabel('Unidad', { exact: true })).toHaveValue('kg')
      await line.getByPlaceholder('cant.').fill(qty)
    }
    // Clearing the search keeps both picked rows on screen.
    await search.fill('')
    await expect(list.getByRole('group', { name: hake, exact: true })).toBeVisible()

    // Sticky Guardar: count and live plate cost.
    const save = page.getByTestId('dish-recipe-save')
    await expect(save).toContainText('2 ingredientes')
    await expect(save).toContainText('4,30')
    await save.click()

    // Costed in place: 20 € incl. 10 % IVA → 18,18 € net,
    // (18,18 − 4,30) / 18,18 = 76,4 %.
    await expect(page.getByTestId('dish-no-recipe')).toBeHidden()
    expect(page.url()).toBe(url)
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
