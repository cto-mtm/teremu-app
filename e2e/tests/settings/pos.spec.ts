/**
 * Locations + POS. A new location starts empty and becomes the active one;
 * on Pro it can connect a POS through the full OAuth round trip (the
 * offline mock provider in the emulator: consent → posOauthCallback →
 * back to /settings → pick the POS location) and land on the success card
 * with catalog counts, sync sales now, sync the POS catalog into the
 * product-review queue (with its summary) grouped by POS category, ignore a
 * whole category, and disconnect.
 *
 * Runs in a FRESH location on purpose: the mock POS locations sell in EUR
 * and MXN, and a location's base currency locks once it holds approved
 * documents — which the shared default location does after the scan specs.
 *
 * Desktop only: the location switcher lives in the sidebar, which is an
 * off-canvas drawer on phones.
 */
import { test, expect } from '../../fixtures'
import { unique } from '../../flows/data'
import { setPlanEverywhere } from '../../flows/plan.flow'
import { setPosMockFailure } from '../../flows/pos.flow'

test.describe('Locations & POS', () => {
  test.skip(({ isMobile }) => !!isMobile, 'desktop-only: the location switcher is in the sidebar')

  test('a new location connects a POS, syncs its catalog and disconnects', async ({ page }, testInfo) => {
    test.slow()
    const location = unique(testInfo, 'Sucursal Centro')

    // ── Add a location from the sidebar switcher → it becomes active ──
    await page.goto('/')
    await page.getByRole('button', { name: 'Ubicación actual' }).click()
    await page.getByRole('button', { name: 'Añadir ubicación' }).click()
    await page.getByPlaceholder('Nombre de la ubicación').fill(location)
    await page.getByRole('button', { name: 'Crear' }).click()
    await expect(page.getByRole('button', { name: 'Ubicación actual' })).toContainText(location)

    // POS is Pro, per location; the new location starts on Free.
    await setPlanEverywhere('pro')
    await page.goto('/settings')

    // A fresh location's currency is still unlocked: match the POS (EUR).
    const currency = page.getByLabel('Moneda base')
    await expect(currency).toBeEnabled()
    // A new location may already default to EUR (region prefill) — then
    // there is no change event and nothing to save.
    if ((await currency.inputValue()) !== 'EUR') {
      const saved = page.waitForResponse((r) => /\/api\/restaurants\/[^/]+$/.test(r.url()) && r.request().method() === 'PUT')
      await currency.selectOption('EUR')
      expect((await saved).ok(), 'the base currency was saved').toBe(true)
    }
    await expect(currency).toHaveValue('EUR')

    // ── Connect: a real redirect round trip through the callback function ──
    const pos = page.locator('.card').filter({ hasText: 'Punto de venta (TPV)' })
    await pos.getByRole('button', { name: 'Conectar' }).click()
    await page.waitForURL(/\/settings/, { timeout: 20_000 })
    const picker = pos.getByLabel('Local del TPV')
    await expect(picker).toBeVisible({ timeout: 15_000 })
    // The picker shows each POS location with its currency.
    await picker.selectOption({ label: 'Demo — Centro (EUR)' })
    await pos.getByRole('button', { name: 'Guardar' }).click()
    await expect(pos.getByText('Conectado a Demo — Centro')).toBeVisible()

    // ── The success card: connected, with what the first catalog pull found ──
    const success = pos.getByTestId('pos-success')
    await expect(success).toContainText('Square enlazado con Demo — Centro')
    // Counts are pluralized and depend on the fixture: assert the shape only.
    await expect(success).toContainText(/Catálogo: .+ · .+ · .+\./)

    // ── Sales: last sync time + "sync now" (Pro is never held) ──
    await expect(pos.getByText(/^Ventas sincronizadas: /)).toBeVisible()
    const syncSales = pos.getByRole('button', { name: 'Sincronizar ventas' })
    await syncSales.click()
    // Caught up, or still importing history — either is a successful sync.
    await expect(pos.getByText(/^(Ventas al día|Importando el historial de ventas)/)).toBeVisible({ timeout: 15_000 })

    // ── A rate-limited POS gets its own sentence, not "could not complete" ──
    await setPosMockFailure(429)
    try {
      await syncSales.click()
      await expect(pos.getByText(/^El TPV está recibiendo demasiadas peticiones/)).toBeVisible({ timeout: 15_000 })
    } finally {
      await setPosMockFailure(null)
    }

    // ── Product review: sync the POS catalog into the queue ──
    await success.getByRole('link', { name: 'Revisar los productos' }).click()
    await expect(page).toHaveURL(/\/integrations\//)
    await page.getByRole('button', { name: 'Sincronizar catálogo' }).click()
    await expect(page.getByText(/^Catálogo sincronizado: .+ · .+ · .+\./)).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Croquetas de jamón')).toBeVisible()
    await expect(page.getByRole('button', { name: /^Sin vincular \([1-9]\d*\)$/ })).toBeVisible()

    // ── Grouped by the POS's own categories; "Bebidas" is drinks by its name ──
    const category = (name: string) =>
      page.locator('[data-testid^="pos-category-"]').filter({ has: page.getByRole('heading', { name: new RegExp(`^${name}`) }) })
    await expect(category('Tapas').getByText('Croquetas de jamón')).toBeVisible()
    await expect(category('Bebidas').getByLabel('Bebidas')).toBeChecked()
    await expect(category('Tapas').getByLabel('Bebidas')).not.toBeChecked()

    // ── The drinks tag is the owner's call: flip it and back ──
    await category('Tapas').getByLabel('Bebidas').check()
    await expect(category('Tapas').getByLabel('Bebidas')).toBeChecked()
    await category('Tapas').getByLabel('Bebidas').uncheck()
    await expect(category('Tapas').getByLabel('Bebidas')).not.toBeChecked()

    // ── "Crear todos": one category's products become dishes, and link ──
    await category('Bebidas').getByRole('button', { name: /^Crear todos \(\d+\)$/ }).click()
    await expect(page.getByRole('heading', { name: 'Crear platos desde el TPV' })).toBeVisible()
    await page.getByRole('button', { name: 'Importar sin recetas' }).click()
    await expect(page.getByText('¡Carta importada!')).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Cerrar', exact: true }).click()
    await page.getByRole('button', { name: /^Vinculados \([1-9]\d*\)$/ }).click()
    // The POS product, and the dish it is now linked to (same name: created from it).
    await expect(category('Bebidas').locator('label').getByText('Agua mineral', { exact: true })).toBeVisible()
    await expect(category('Bebidas').getByTestId('pos-link-dish').filter({ hasText: /^\s*Agua mineral\s*$/ })).toBeVisible()
    // (No "Usar el precio del TPV" step: the mock's prices are the dishes'
    // own here, so there is no drift — the integration suite covers it.)
    await page.getByRole('button', { name: /^Sin vincular \(\d+\)$/ }).click()

    // ── Ignore a whole category in one tap (the mock's "Extras") ──
    await category('Extras').getByRole('button', { name: 'Ignorar categoría' }).click()
    await expect(page.getByText(/^Extras: 1 ignorados/)).toBeVisible()
    await expect(category('Extras')).toHaveCount(0)
    await page.getByRole('button', { name: /^Ignorados \(1\)$/ }).click()
    await expect(page.getByText('Extra de queso')).toBeVisible()

    // ── Disconnect (confirm) ──
    await page.goto('/settings')
    page.once('dialog', (d) => void d.accept())
    await pos.getByRole('button', { name: 'Desconectar' }).click()
    await expect(pos.getByRole('button', { name: 'Conectar' })).toBeVisible()
    await expect(pos.getByText('Conectado a Demo — Centro')).toHaveCount(0)
  })
})
