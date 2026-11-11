/**
 * Chart range tabs (docs/client-feedback-2026-11-plan.md #9): ONE choice
 * for the whole app — picked on Pulse, it holds on a detail page and
 * across a reload (localStorage `teremu-range`); on Free, Quarter / Year
 * show the history upsell and the numbers stay on 12 weeks. The
 * dashboard's Providers tab follows it too: a vendor with nothing in the
 * range drops out of its list and its pie.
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
/** The dashboard's own tab strip (Overview / Providers), not the range tabs. */
const pulseTab = (page: Page, name: string) =>
  page.getByRole('tablist', { name: 'Panel de control' }).getByRole('tab', { name, exact: true })
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)

/** A tagged expense paid to `vendor` on `date`, through the Pulse sheet. */
async function logVendorExpense(page: Page, vendor: string, date: string): Promise<void> {
  await page.getByRole('button', { name: 'Gasto', exact: true }).click()
  await page.getByLabel('Fecha').fill(date)
  await page.getByLabel(/^Importe/).fill('25')
  await page.getByRole('combobox', { name: 'Categoría', exact: true }).fill('Mantenimiento')
  await page.getByRole('textbox', { name: /^Proveedor/ }).fill(vendor)
  const saved = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/expenses') && r.request().method() === 'POST')
  await page.getByRole('button', { name: 'Guardar', exact: true }).click()
  expect((await saved).ok(), 'the expense was saved').toBe(true)
}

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

  test('the category pie heads Overview, and Providers follows the range', async ({ page }, testInfo) => {
    await setPlanEverywhere('pro')
    await resetRange(page)

    // Spend by category is the first card on Overview, not a tab of its own.
    await expect(page.getByText('Gasto por categoría')).toBeVisible()
    await expect(pulseTab(page, 'Resumen')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tablist', { name: 'Panel de control' }).getByRole('tab')).toHaveCount(2)

    // Two payees: one this week, one ~2 months back (inside 12 weeks, outside 4).
    const recent = unique(testInfo, 'Proveedor reciente')
    const older = unique(testInfo, 'Proveedor antiguo')
    await logVendorExpense(page, recent, daysAgo(1))
    await logVendorExpense(page, older, daysAgo(60))

    await pulseTab(page, 'Proveedores').click()
    await expect(page).toHaveURL(/[?&]tab=providers/)
    const panel = page.getByTestId('pulse-providers')
    await expect(panel.getByText('Gasto por proveedor')).toBeVisible()

    await tab(page, '12 semanas').click()
    await expect(panel.getByRole('button', { name: recent }).first()).toBeVisible()
    await expect(panel.getByRole('button', { name: older }).first()).toBeVisible()

    // 4 weeks: the older payee is out of the range, list and pie alike.
    await tab(page, '4 semanas').click()
    await expect(panel.getByRole('button', { name: recent }).first()).toBeVisible()
    await expect(panel.getByText(older)).toHaveCount(0)
    await expect(panel.getByText('últimas 4 semanas').first()).toBeVisible()
  })
})
