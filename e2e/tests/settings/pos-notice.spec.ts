/**
 * The app-wide "POS products to confirm" notice (docs/pos.md §The notice).
 * A fresh location with a "Burger" in its "Principales" section connects
 * the mock POS: the offline AI is unsure whether the two burger sizes are
 * that dish (two questions) and where Tapas / Bebidas / Extras go next to
 * the menu's own section (three pairings). The notice says so on every
 * page, links to the review page (where it hides), follows the answers
 * without a reload, "Más tarde" puts it off server-side (a reload keeps it
 * hidden), the Settings card carries the same count as a badge, and once
 * everything is answered both are gone.
 *
 * Runs in a FRESH location per project (desktop and phone): the mock POS
 * sells in EUR, and the shared default location's currency is locked.
 */
import { test, expect } from '../../fixtures'
import { unique } from '../../flows/data'
import { connectMockPos, disconnectPos, freshPosLocation, posCard } from '../../flows/pos.flow'
import { createDish, setDishSection } from '../../flows/menu.flow'

test.describe('POS notice', () => {
  test('the products to confirm show app-wide until they are answered', async ({ page, isMobile }, testInfo) => {
    test.slow()
    await freshPosLocation(page, unique(testInfo, 'Sucursal Aviso'), !!isMobile)
    // A dish of the menu's own, in a section: the burger sizes and the
    // other categories are what the import asks about.
    const burger = unique(testInfo, 'Burger')
    await createDish(page, { name: burger, price: 12 })
    await setDishSection(burger, 'Principales')
    await page.goto('/settings?card=integrations')
    await connectMockPos(page)

    // ── On any page: what waits, why, one action ──
    await page.goto('/menu')
    // This notice only: the slot can hold another one (bank, low stock) once it steps aside.
    const notice = page.locator('[data-testid="app-notice"][data-notice="posPending"]')
    await expect(notice).toBeVisible()
    await expect(notice).toContainText('Square: 2 productos y 3 secciones por confirmar')
    await expect(notice).toContainText('Deciden a qué plato va cada venta de Square.')

    // ── "Revisar" → the review page, where the notice steps aside ──
    await notice.getByRole('link', { name: 'Revisar' }).click()
    await expect(page).toHaveURL(/\/integrations\/square$/)
    await expect(page.getByTestId('pos-status')).toBeVisible()
    await expect(notice).toHaveCount(0)
    const questions = page.getByTestId('pos-question')
    await expect(questions).toHaveCount(2)
    await questions.filter({ hasText: 'Burger — Grande' }).getByRole('button', { name: 'No, son distintos' }).click()
    await expect(questions).toHaveCount(1)

    // ── Back in the app (no reload): the count followed the answer ──
    await page.getByRole('main').getByRole('link', { name: 'Ajustes' }).click()
    await expect(page).toHaveURL(/\/settings$/)
    await expect(notice).toContainText('Square: 1 producto y 3 secciones por confirmar')
    // The Settings card carries the same count.
    await expect(posCard(page).getByTestId('pos-pending-badge')).toHaveText('4')

    // ── "Más tarde": put off for this person, server-side ──
    await notice.getByRole('button', { name: 'Más tarde' }).click()
    await expect(notice).toHaveCount(0)
    await page.reload()
    await expect(posCard(page).getByTestId('pos-pending-badge')).toHaveText('4')
    await expect(notice).toHaveCount(0)

    // ── Answer the rest from the Settings card ──
    await posCard(page).getByRole('link', { name: 'Tu carta del TPV (4 por confirmar)' }).click()
    await expect(page).toHaveURL(/\/integrations\/square$/)
    await questions.filter({ hasText: 'Burger — Normal' }).getByRole('button', { name: 'Sí, es el mismo' }).click()
    await expect(questions).toHaveCount(0)
    await page.getByTestId('pos-sections').getByRole('button', { name: 'Confirmar secciones' }).click()
    await expect(page.getByText(/^Secciones confirmadas/)).toBeVisible()
    await expect(page.getByTestId('pos-done')).toBeVisible()

    // ── Nothing left: no notice, no badge ──
    await page.getByRole('main').getByRole('link', { name: 'Ajustes' }).click()
    await expect(page).toHaveURL(/\/settings$/)
    await expect(posCard(page).getByRole('link', { name: 'Tu carta del TPV' })).toBeVisible()
    await expect(posCard(page).getByTestId('pos-pending-badge')).toHaveCount(0)
    await expect(notice).toHaveCount(0)

    // The mock merchant is shared by every POS spec: leave it disconnected.
    await disconnectPos(page)
  })
})
