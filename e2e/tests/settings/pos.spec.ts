/**
 * Locations + POS. A new location starts empty and becomes the active one;
 * on Pro it can connect a POS through the full OAuth round trip (the
 * offline mock provider in the emulator: consent → posOauthCallback →
 * back to /settings → pick the POS location) and land on the success card
 * with catalog counts, sync sales now, then walk the guided products page:
 * status + "Sincronizar" (catalog and matching in one step) with its
 * summary, step 1 (POS categories → menu sections, drinks tag, confirm),
 * the automatically set-aside "no son platos", step 2 by category (create
 * a category's dishes, the searchable dish picker, "none are dishes",
 * restore one), and disconnect.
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

    // POS is on every plan, per location; Pro syncs live (never held). The new location starts on Free.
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

    // ── The products page: status, one "Sincronizar" (catalog + matching) ──
    await success.getByRole('link', { name: 'Revisar los productos' }).click()
    await expect(page).toHaveURL(/\/integrations\//)
    await expect(page.getByTestId('pos-status')).toContainText('Conectado a Square · Demo — Centro')
    await page.getByRole('button', { name: 'Sincronizar', exact: true }).click()
    await expect(page.getByText(/^Sincronizado: .+ · .+ · .+/)).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('pos-progress')).toContainText(/\d+ de \d+ productos vinculados/)

    // ── Step 1: each POS category paired with a menu section; drinks tagged ──
    const sections = page.getByTestId('pos-sections')
    // Rows by the mock's category ids (every row has a "Bebidas" drinks checkbox).
    const sectionRow = (name: string) =>
      sections.getByTestId(`pos-section-square_mock-cat-${name.toLowerCase()}`)
    await expect(sectionRow('Bebidas').getByLabel('Bebidas', { exact: true })).toBeChecked()
    await expect(sectionRow('Tapas').getByLabel('Bebidas', { exact: true })).not.toBeChecked()
    // The drinks tag is the owner's call: flip it and back.
    await sectionRow('Tapas').getByLabel('Bebidas', { exact: true }).check()
    await expect(sectionRow('Tapas').getByLabel('Bebidas', { exact: true })).toBeChecked()
    await sectionRow('Tapas').getByLabel('Bebidas', { exact: true }).uncheck()
    await expect(sectionRow('Tapas').getByLabel('Bebidas', { exact: true })).not.toBeChecked()
    // Change one pairing to a section of the owner's own, then confirm all in one tap.
    await sectionRow('Tapas').getByRole('combobox').selectOption({ label: 'Otra sección…' })
    await sectionRow('Tapas').getByPlaceholder('Nombre de la sección').fill('Entrantes')
    await sections.getByRole('button', { name: 'Confirmar secciones' }).click()
    await expect(page.getByText(/^Secciones confirmadas/)).toBeVisible()
    await expect(sections).toHaveCount(0)
    await expect(page.getByText(/^Secciones de la carta: \d+ categorías emparejadas/)).toBeVisible()

    // ── Not dishes: till keys and the open price were set aside, collapsed ──
    const notDish = page.getByTestId('pos-not-dish')
    await notDish.getByRole('button', { name: /^No son platos \(3\)/ }).click()
    await expect(notDish.getByText('Sin nombre: parece una tecla de mesa o de importe').first()).toBeVisible()

    // ── Step 2: only products that need a decision, by category; sizes under their item ──
    const category = (name: string) =>
      page.locator('[data-testid^="pos-category-"]').filter({ has: page.getByRole('heading', { name: new RegExp(`^${name}`) }) })
    await expect(category('Tapas').getByText('Croquetas de jamón')).toBeVisible()
    await expect(category('Bebidas').getByText(/Ron Santa Teresa\s*· 2 tamaños/)).toBeVisible()

    // "Crear todos": one category's products become dishes, and link.
    await category('Bebidas').getByRole('button', { name: /^Crear todos \(\d+\)$/ }).click()
    await expect(page.getByRole('heading', { name: 'Crear platos desde el TPV' })).toBeVisible()
    await page.getByRole('button', { name: 'Importar sin recetas' }).click()
    await expect(page.getByText('¡Carta importada!')).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Cerrar', exact: true }).click()
    await expect(category('Bebidas')).toHaveCount(0)
    const linked = page.getByTestId('pos-linked')
    await linked.getByRole('button', { name: /^Vinculados \([1-9]\d*\)/ }).click()
    // The POS product, and the dish it is now linked to (same name: created from it).
    await expect(linked.getByTestId('pos-link-dish').filter({ hasText: /^\s*Agua mineral\s*$/ })).toBeVisible()
    // (No "Usar el precio de Square" step: the mock's prices are the dishes'
    // own here, so there is no drift — the integration suite covers it.)

    // "Elegir plato": a searchable picker over the menu, not a select of every dish.
    const tortilla = category('Tapas').getByTestId('pos-review-product').filter({ hasText: 'Tortilla española' })
    await tortilla.getByRole('button', { name: 'Elegir plato' }).click()
    await page.getByTestId('pos-picker').getByRole('searchbox').fill('cafe')
    await expect(page.getByTestId('pos-picker').getByRole('button', { name: /Café con leche/ })).toBeVisible()
    await page.getByTestId('pos-picker').getByRole('button', { name: 'Cancelar' }).click()
    await expect(page.getByTestId('pos-picker')).toHaveCount(0)

    // "Ninguno es un plato": a whole category in one tap (the mock's "Extras").
    await category('Extras').getByRole('button', { name: 'Ninguno es un plato' }).click()
    await expect(page.getByText(/^Extras: 1 producto marcado como no es un plato/)).toBeVisible()
    await expect(category('Extras')).toHaveCount(0)
    await expect(notDish.getByRole('button', { name: /^No son platos \(4\)/ })).toBeVisible()

    // "Sí es un plato": a set-aside product comes back to review.
    await notDish.getByRole('listitem').filter({ has: page.getByText(/^17 · /) }).getByRole('button', { name: 'Sí es un plato' }).click()
    await expect(category('Sin categoría').getByText('17', { exact: true })).toBeVisible()

    // ── Disconnect (confirm) ──
    await page.goto('/settings')
    page.once('dialog', (d) => void d.accept())
    await pos.getByRole('button', { name: 'Desconectar' }).click()
    await expect(pos.getByRole('button', { name: 'Conectar' })).toBeVisible()
    await expect(pos.getByText('Conectado a Demo — Centro')).toHaveCount(0)
  })
})
