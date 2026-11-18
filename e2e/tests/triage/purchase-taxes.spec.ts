/**
 * Taxes on purchase documents (docs/client-feedback-2026-11-plan.md #7):
 * on a Spanish restaurant the offline OCR mock reads a factura-shaped
 * totals block from the ES pack (net lines, IVA below them), so —
 *   - the triage card, the detail header and the approve button show the
 *     SAME number: the printed gross total;
 *   - the card says the total includes IVA ("IVA incl.");
 *   - the detail page shows the breakdown as the lines' receipt footer,
 *     with a note saying where the tax went;
 *   - after approval Pulse's "IVA soportado" card counts it.
 *
 * Structural assertions only (README invariants): the mock's lines and
 * amounts are random, so the spec compares the screens with each other,
 * never with a fixed figure.
 *
 * Runs in a FRESH location set to Spain: the shared default location's
 * country and history depend on spec order, and a new location is a
 * different restaurant, so this project's sample receipt is not a
 * duplicate there. Desktop only: the location switcher is in the sidebar.
 */
import { test, expect } from '../../fixtures'
import { unique } from '../../flows/data'
import { SAMPLE_RECEIPT } from '../../constants'
import { clickApprove, fillScanHeader, scanCard, uploadScan, waitForScan } from '../../flows/invoice.flow'

const iso = (d: Date) => d.toISOString().slice(0, 10)

/**
 * A document date inside the quarter the Pulse card opens on: the current
 * quarter, or the previous one during the first 20 days of a quarter
 * (modelo 303 filing) — its last day then, well inside Free's 90-day window.
 */
function dateInDefaultQuarter(now = new Date()): string {
  const qStart = new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth() / 3) * 3, 1))
  const daysIn = Math.floor((now.getTime() - qStart.getTime()) / 86_400_000)
  return daysIn < 20 ? iso(new Date(qStart.getTime() - 86_400_000)) : iso(now)
}

const squash = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim()
/** An amount as a pattern that tolerates the narrow / non-breaking spaces Intl prints. */
const amount = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'))

test.describe('Purchase taxes (IVA) on a Spanish restaurant', () => {
  test.skip(({ isMobile }) => !!isMobile, 'desktop-only: the location switcher is in the sidebar')

  test('card, header and approve button agree on the printed total; Pulse counts the IVA', async ({ page }, testInfo) => {
    test.slow()
    // Pin the chart range (#9): on Quarter / Year the tax card would follow
    // the page tabs; on 4 weeks it opens on its own default quarter.
    await page.context().addInitScript(() => {
      try {
        localStorage.setItem('teremu-range', '4w')
      } catch {
        /* no-op */
      }
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Ubicación actual' }).click()
    await page.getByRole('button', { name: 'Añadir ubicación' }).click()
    const location = unique(testInfo, 'Sucursal IVA')
    await page.getByPlaceholder('Nombre de la ubicación').fill(location)
    await page.getByRole('button', { name: 'Crear' }).click()
    await expect(page.getByRole('button', { name: 'Ubicación actual' })).toContainText(location)
    await page.goto('/setup/restaurant')
    await page.getByRole('button', { name: 'Prefiero empezar de cero' }).click()
    await expect(page).not.toHaveURL(/\/setup\/restaurant$/)

    // Spain's pack is what makes the mock print IVA.
    await page.goto('/settings?card=region')
    const region = page.locator('#card-region')
    await region.getByLabel('País').selectOption('ES')
    await region.getByRole('button', { name: 'Guardar' }).click()
    await expect(region.getByText('Guardado')).toBeVisible()

    const id = await uploadScan(page, SAMPLE_RECEIPT[testInfo.project.name])
    await waitForScan(page, id)
    const card = scanCard(page, id)
    await expect(card).toContainText('IVA incl.')

    await card.click()
    await expect(page).toHaveURL(new RegExp(`/triage/${id}$`))
    const header = squash(await page.getByTestId('triage-total').textContent())
    expect(header, 'the detail header shows a total').not.toBe('')
    await expect(page.getByTestId('triage-breakdown')).toContainText('IVA')
    await expect(page.getByTestId('triage-breakdown')).toContainText(amount(header))
    await expect(page.getByTestId('triage-lines-differ')).toHaveCount(0)
    // Tax is not a line: the footer says where it went (client, Nov 2026),
    // and with IVA read there is nothing to add by hand.
    await expect(page.getByTestId('triage-tax-note')).toContainText('Pulse')
    await expect(page.getByTestId('triage-tax-not-read')).toHaveCount(0)
    await expect(page.getByTestId('triage-add-tax')).toHaveCount(0)
    const approve = page.getByRole('button', { name: /^Aprobar factura/ })
    expect(squash(await approve.textContent())).toBe(`Aprobar factura · ${header}`)

    // The card on the list showed the very same number.
    await page.goto('/triage')
    await expect(card).toContainText(amount(header))

    await card.click()
    await fillScanHeader(page, { vendor: unique(testInfo, 'Proveedor IVA'), date: dateInDefaultQuarter() })
    await clickApprove(page, approve)
    await expect(approve).toBeHidden()

    await page.goto('/pulse')
    const taxes = page.getByTestId('pulse-taxes')
    await expect(taxes).toContainText('IVA soportado')
    await expect(taxes).toContainText('1 documento aprobado')
    await expect(page.getByTestId('pulse-taxes-amount')).not.toHaveText(/^\s*0[,.]00/)
    // Every document of the period carries its breakdown: no "sin desglose" line.
    await expect(page.getByTestId('pulse-taxes-missing')).toHaveCount(0)
  })
})
