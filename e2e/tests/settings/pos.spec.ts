/**
 * Locations + POS. A new location starts empty and becomes the active one;
 * on Pro it can connect a POS through the full OAuth round trip (the
 * offline mock provider in the emulator: consent → posOauthCallback →
 * back to /settings → pick the POS location) and land on the success card
 * with the imported menu's counts, sync sales now, then walk the POS menu
 * page (docs/pos.md §The review page): "Tu carta viene de Square" with its
 * dish count, the one question the AI was not sure about ("¿Es tu plato
 * «Burger»?" for both burger sizes — yes / no, they're different), what
 * was applied automatically (the sections, changed here), the till keys
 * as one quiet line (one restored), the "add recipes" link to the Menu
 * filtered to dishes without one, and disconnect.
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
import { connectMockPos, disconnectPos, freshPosLocation, setPosMockFailure } from '../../flows/pos.flow'
import { createDish } from '../../flows/menu.flow'

test.describe('Locations & POS', () => {
  test.skip(({ isMobile }) => !!isMobile, 'desktop-only: the location switcher is in the sidebar')

  test('a new location connects a POS, syncs its catalog and disconnects', async ({ page }, testInfo) => {
    test.slow()
    const location = unique(testInfo, 'Sucursal Centro')

    // ── A new location from the sidebar switcher (active, Pro, EUR, setup skipped) ──
    await freshPosLocation(page, location, false)
    // A dish the menu already had: the POS's two burger sizes look like it.
    await createDish(page, { name: 'Burger', price: 12 })
    await page.goto('/settings?card=integrations')

    // ── Connect: a real redirect round trip through the callback function ──
    const pos = await connectMockPos(page)

    // ── The success card: connected, with what the first catalog pull found ──
    const success = pos.getByTestId('pos-success')
    await expect(success).toContainText('Square enlazado con Demo — Centro')
    // Counts are pluralized and depend on the fixture: assert the shape only.
    await expect(success).toContainText(/Tu carta: \d+ platos desde el TPV · .+\./)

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

    // ── The menu page: the POS catalog is the menu ──
    await success.getByRole('link', { name: 'Ver tu carta del TPV' }).click()
    await expect(page).toHaveURL(/\/integrations\//)
    const status = page.getByTestId('pos-status')
    await expect(status).toContainText(/Tu carta viene de Square · \d+ platos/)
    await expect(status).toContainText('Conectado a Square · Demo — Centro')
    await page.getByRole('button', { name: 'Sincronizar', exact: true }).click()
    await expect(page.getByText(/^Sincronizado: .+ · .+ · .+\./)).toBeVisible({ timeout: 15_000 })

    // ── The questions: only what the AI was not sure about, its proposal first ──
    const questions = page.getByTestId('pos-question')
    await expect(questions).toHaveCount(2)
    await expect(questions.first()).toContainText('¿Es tu plato «Burger»?')
    await expect(questions.first()).toContainText(/IA · segura al 60/)
    // "Grande" is a dish of its own; "Normal" is the menu's Burger.
    await questions.filter({ hasText: 'Burger — Grande' }).getByRole('button', { name: 'No, son distintos' }).click()
    await expect(questions).toHaveCount(1)
    await questions.filter({ hasText: 'Burger — Normal' }).getByRole('button', { name: 'Sí, es el mismo' }).click()
    await expect(questions).toHaveCount(0)
    await expect(page.getByTestId('pos-done')).toBeVisible()

    // ── Applied automatically: collapsed; a section changed here ──
    const auto = page.getByTestId('pos-auto')
    await auto.getByRole('button', { name: /^Aplicado automáticamente \(\d+\)/ }).click()
    await expect(auto).toContainText('Tapas')
    await auto.getByRole('button', { name: 'Cambiar' }).first().click()
    const sections = page.getByTestId('pos-sections')
    const sectionRow = (name: string) => sections.getByTestId(`pos-section-square_mock-cat-${name.toLowerCase()}`)
    await expect(sectionRow('Bebidas').getByLabel('Bebidas', { exact: true })).toBeChecked()
    // The drinks tag is the owner's call: flip it and back.
    await sectionRow('Tapas').getByLabel('Bebidas', { exact: true }).check()
    await expect(sectionRow('Tapas').getByLabel('Bebidas', { exact: true })).toBeChecked()
    await sectionRow('Tapas').getByLabel('Bebidas', { exact: true }).uncheck()
    await expect(sectionRow('Tapas').getByLabel('Bebidas', { exact: true })).not.toBeChecked()
    await sectionRow('Tapas').getByRole('combobox').selectOption({ label: 'Otra sección…' })
    await sectionRow('Tapas').getByPlaceholder('Nombre de la sección').fill('Entrantes')
    await sections.getByRole('button', { name: 'Guardar' }).click()
    await expect(page.getByText(/^Secciones confirmadas/)).toBeVisible()
    await expect(sections).toHaveCount(0)

    // ── Till keys: one quiet line, restorable ──
    const tillKeys = page.getByTestId('pos-till-keys')
    await expect(tillKeys).toContainText('3 productos de Square ignorados: sin nombre o sin ventas')
    await tillKeys.getByRole('button', { name: 'ver' }).click()
    await tillKeys.getByRole('listitem').filter({ hasText: /^17 · / }).getByRole('button', { name: 'Sí es un plato' }).click()
    await expect(tillKeys).toContainText('2 productos de Square ignorados')

    // ── Every product, for audit ──
    const all = page.getByTestId('pos-all')
    await all.getByRole('button', { name: /^Ver todos los productos \(\d+\)/ }).click()
    await expect(all.getByText('plato creado desde Square').first()).toBeVisible()

    // ── Recipes: the call to action opens the Menu on the dishes without one ──
    await page.getByTestId('pos-recipes-cta').click()
    await expect(page).toHaveURL(/\/menu\?filter=no-recipe/)
    await expect(page.getByTestId('menu-filter-no-recipe')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('menu-section').filter({ has: page.getByRole('heading', { name: /^Entrantes / }) })).toContainText(
      'Croquetas de jamón',
    )
    // A dish the POS prices: read-only, with where to change it.
    await page.locator('a[href^="/menu/"]').filter({ hasText: 'Agua mineral' }).click()
    await expect(page.getByTestId('dish-pos-price')).toContainText('Precio de Square · cámbialo en Square')

    // ── Disconnect (confirm) ──
    await page.goto('/settings?card=integrations')
    await disconnectPos(page)
  })
})
