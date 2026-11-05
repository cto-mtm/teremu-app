/**
 * Chart range tabs (docs/client-feedback-2026-11-plan.md #9): ONE choice
 * for the whole app — picked on Pulse, it holds on a detail page and
 * across a reload (localStorage `teremu-range`); on Free, Quarter / Year
 * show the history upsell and the numbers stay on 12 weeks.
 *
 * Structural only (README invariants): which tab is selected and what the
 * labels say, never a figure.
 */
import { test, expect } from '../../fixtures'
import type { Page } from '@playwright/test'
import { unique } from '../../flows/data'
import { createDish, dishCard } from '../../flows/menu.flow'
import { setPlanEverywhere } from '../../flows/plan.flow'

const tabs = (page: Page) => page.getByTestId('range-tabs').first()
const tab = (page: Page, name: string) => tabs(page).getByRole('tab', { name, exact: false })

/** Start from the default range: the choice is per device, so clear it. */
async function resetRange(page: Page): Promise<void> {
  await page.goto('/')
  await page.evaluate(() => {
    try {
      localStorage.removeItem('teremu-range')
    } catch {
      /* no-op */
    }
  })
  await page.reload()
}

test.describe('Chart range tabs', () => {
  test.afterEach(async ({ page }) => {
    await page.evaluate(() => {
      try {
        localStorage.removeItem('teremu-range')
      } catch {
        /* no-op */
      }
    })
  })

  test('Year picked on Pulse holds on a dish page and across a reload', async ({ page }, testInfo) => {
    await setPlanEverywhere('pro')
    const dish = unique(testInfo, 'Plato rango')
    await createDish(page, { name: dish, price: 10 })

    await resetRange(page)
    await expect(tab(page, '4 semanas')).toHaveAttribute('aria-selected', 'true')
    // The Beverage card (#12) sits beside food cost, follows the range and
    // says which revenue it is over (total, or drinks once a POS spec has
    // tagged dishes on the shared account).
    await expect(page.getByTestId('pulse-stat-beverage')).toBeVisible()
    await expect(page.getByTestId('pulse-stat-beverage-basis')).toHaveText(/^sobre ventas (totales|de bebidas)$/)
    await expect(page.getByText('Bebidas · últimas 4 semanas')).toBeVisible()
    await tab(page, 'Año').click()
    await expect(tab(page, 'Año')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('Gastos · este año')).toBeVisible()
    await expect(page.getByText('Bebidas · este año')).toBeVisible()
    await expect(page.getByTestId('pulse-stat-beverage-basis')).toHaveText(/^sobre ventas (totales|de bebidas)$/)
    await expect(page.getByTestId('range-locked')).toHaveCount(0)

    await page.goto('/menu')
    await dishCard(page, dish).click()
    await expect(page).toHaveURL(/\/menu\/[^/]+$/)
    await expect(tab(page, 'Año')).toHaveAttribute('aria-selected', 'true')

    await page.reload()
    await expect(tab(page, 'Año')).toHaveAttribute('aria-selected', 'true')
    await page.goto('/')
    await expect(tab(page, 'Año')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('Gastos · este año')).toBeVisible()
  })

  test('on Free, Quarter shows the upsell and the cards stay on 12 weeks', async ({ page }) => {
    await setPlanEverywhere('free')
    await resetRange(page)
    await tab(page, 'Trimestre').click()
    await expect(tab(page, 'Trimestre')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('range-locked')).toBeVisible()
    await expect(page.getByText('Gastos · últimas 12 semanas')).toBeVisible()

    // Back to a range Free has: the upsell goes.
    await tab(page, '4 semanas').click()
    await expect(page.getByTestId('range-locked')).toHaveCount(0)
    await expect(page.getByText('Gastos · últimas 4 semanas')).toBeVisible()
  })
})
