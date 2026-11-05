/**
 * Menu margins — the product's core promise: map ingredients to a dish
 * and the plate cost (and therefore the margin) is computed from the
 * pantry's real prices, live.
 *
 * The arithmetic itself is covered by the API suite; what this proves is
 * that a restaurant can get from "no menu" to "a costed dish with a
 * margin on screen" entirely through the UI.
 */
import { test, expect } from '../../fixtures'
import { unique } from '../../flows/data'
import { createIngredient } from '../../flows/pantry.flow'
import { createDish, dishCard, fillRecipe } from '../../flows/menu.flow'

test.describe('Dish margins', () => {
  test('costs a dish from its recipe and flags it against the target', async ({ page }, testInfo) => {
    const salmon = unique(testInfo, 'Salmón')
    const rice = unique(testInfo, 'Arroz Bomba')
    const dish = unique(testInfo, 'Salmón con arroz')

    // 0.2 kg × $20/kg + 0.1 kg × $3/kg = $4.30 plate cost.
    await createIngredient(page, { name: salmon, unit: 'kg', price: 20, stock: 10 })
    await createIngredient(page, { name: rice, unit: 'kg', price: 3, stock: 10 })

    // Sells at 20 € on a Spanish menu (the suite's owner is es-ES → the ES
    // country pack: menu prices include 10 % IVA, docs/us-market-readiness.md
    // A6), so the margin is over the NET price: (18.18 − 4.30) / 18.18 =
    // 76.4 %, comfortably over a 70 % target — the dish must NOT be flagged.
    await createDish(page, {
      name: dish,
      price: 20,
      targetMarginPct: 70,
      recipe: [
        { ingredient: salmon, qty: 0.2 },
        { ingredient: rice, qty: 0.1 },
      ],
    })

    const card = dishCard(page, dish)
    // Margin and currency both go through vue-i18n's `es` formatter: comma
    // decimal, and a (no-break) space before the percent sign.
    await expect(card).toContainText(/76,4\s%/)
    await expect(card).toContainText(/objetivo 70\s%/)
    await expect(card).toContainText('4,30')

    // Detail page: same numbers, plus the per-ingredient breakdown.
    await card.click()
    await expect(page.getByRole('heading', { name: dish, level: 1 })).toBeVisible()
    await expect(page.getByText('Desglose de costo por ingrediente')).toBeVisible()
    await expect(page.getByText(salmon).first()).toBeVisible()
    await expect(page.getByText(rice).first()).toBeVisible()
  })

  test('marks a dish that sells under its target margin', async ({ page }, testInfo) => {
    const truffle = unique(testInfo, 'Trufa')
    const dish = unique(testInfo, 'Pasta trufada')

    // 0.05 kg × 600 €/kg = 30 € cost on a 40 € plate, 36.36 € net of IVA →
    // 17.5 % margin, far below the 70 % target: the list must show the
    // coral "needs attention" dot.
    await createIngredient(page, { name: truffle, unit: 'kg', price: 600, stock: 1 })
    await createDish(page, {
      name: dish,
      price: 40,
      targetMarginPct: 70,
      recipe: [{ ingredient: truffle, qty: 0.05 }],
    })

    const card = dishCard(page, dish)
    await expect(card).toContainText(/17,5\s%/)
    await expect(card.getByTestId('dish-below-target')).toBeVisible()
  })

  test("changes a line's ingredient through the same picker, unit reset to the new stock unit", async ({ page }, testInfo) => {
    const flour = unique(testInfo, 'Harina de trigo')
    const milk = unique(testInfo, 'Leche entera')
    const dish = unique(testInfo, 'Bechamel suelta')

    await createIngredient(page, { name: flour, unit: 'kg', price: 3, stock: 10 })
    await createIngredient(page, { name: milk, unit: 'L', price: 2, stock: 10 })

    await page.goto('/menu')
    await page.getByRole('button', { name: 'Plato', exact: true }).click()
    await page.getByPlaceholder('Nombre del plato').fill(dish)
    await page.getByLabel(/Precio en carta/).fill('10')
    // Tap-to-add one ingredient, measured in grams.
    await fillRecipe(page, [{ ingredient: flour, qty: 500, unit: 'g' }])

    // Tap the line's name: the picker opens in change mode; one tap swaps it.
    await page.getByRole('group', { name: flour, exact: true }).getByRole('button', { name: flour, exact: true }).click()
    const picker = page.getByRole('dialog', { name: 'Cambiar ingrediente' })
    await expect(picker).toBeVisible()
    await picker.getByPlaceholder('Buscar ingrediente o preparación…').fill(milk)
    await picker.getByRole('button').filter({ has: page.getByText(milk, { exact: true }) }).first().click()
    await expect(picker).toBeHidden()

    // Same line, now milk, its unit back to the stock unit (L, not g).
    await expect(page.getByRole('group', { name: flour, exact: true })).toHaveCount(0)
    const row = page.getByRole('group', { name: milk, exact: true })
    await expect(row.getByRole('button', { name: milk, exact: true })).toBeFocused()
    await expect(row.getByLabel('Unidad', { exact: true })).toHaveValue('L')
    await row.getByPlaceholder('cant.').fill('0.5')

    // 0.5 L × 2 €/L = 1 € plate cost.
    await page.getByRole('button', { name: 'Guardar' }).click()
    await expect(page.getByRole('heading', { name: 'Nuevo plato' })).toBeHidden()
    await expect(dishCard(page, dish)).toContainText('1,00')
  })
})
