/**
 * Bank statements, Phase 1a (docs/bank-feeds.md): a Norma 43 dropped into
 * the normal scanner → preview → saved → listed on /bank; the Pulse banner
 * asks for last month until it is uploaded; a CSV from an unknown bank
 * drives the column mapper once and is read without it the second time.
 *
 * Both projects share one restaurant, so each uses its own account (and
 * its own CSV header, since a saved mapping is the restaurant's), on Pro
 * so two accounts fit.
 */
import { test, expect } from '../../fixtures'
import { setPlanEverywhere } from '../../flows/plan.flow'
import { buildCsv, buildN43, type N43Options } from '../../../shared/src/bank/fixtures/build'

const ymd = (d: Date) => d.toISOString().slice(0, 10)
/** The first and last day of the month `back` months before this one (UTC). */
function month(back: number): { from: string; to: string; ym: string } {
  const now = new Date()
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
  const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back + 1, 0))
  return { from: ymd(first), to: ymd(last), ym: ymd(first).slice(0, 7) }
}

const ACCOUNTS = {
  chromium: { bank: '2100', account: '1111111111', label: 'CaixaBank', header: ['Fecha', 'Detalle', 'Cargos', 'Abonos', 'Saldo'] },
  mobile: { bank: '0182', account: '2222222222', label: 'BBVA', header: ['Fecha', 'Descripción', 'Cargos', 'Abonos', 'Saldo'] },
}

function n43(project: keyof typeof ACCOUNTS, back: number): Buffer {
  const a = ACCOUNTS[project]
  const m = month(back)
  const opts: N43Options = {
    bank: a.bank,
    account: a.account,
    from: m.from,
    to: m.to,
    openingMinor: 1_000_000,
    movements: [
      { date: `${m.ym}-03`, amountMinor: -12_345, concept: '03', texts: ['ENDESA ENERGIA SAU', 'ID ACREEDOR ES12000A81948077'] },
      { date: `${m.ym}-09`, amountMinor: -4_550, concept: '12', texts: ['COMPRA TARJETA MERCADO CENTRAL'] },
      { date: `${m.ym}-15`, amountMinor: 250_000, concept: '04', texts: ['TRANSFERENCIA CLIENTE'] },
    ],
  }
  return Buffer.from(buildN43(opts), 'latin1')
}

function csv(project: keyof typeof ACCOUNTS, days: number[]): Buffer {
  const m = month(1)
  const [y, mo] = m.ym.split('-')
  let balance = 1_000
  const rows = days.map((d) => {
    balance -= 12
    return [`${String(d).padStart(2, '0')}/${mo}/${y}`, `COMISION MANTENIMIENTO ${d}`, '12,00', '', balance.toFixed(2).replace('.', ',')]
  })
  return Buffer.from(buildCsv(ACCOUNTS[project].header, rows), 'utf8')
}

test.describe('Bank statements', () => {
  test('a Norma 43 through the scanner, the monthly banner, and an unknown CSV through the mapper', async ({ page }, testInfo) => {
    const project = testInfo.project.name === 'mobile' ? 'mobile' : 'chromium'
    const a = ACCOUNTS[project]
    await setPlanEverywhere('pro')

    // 1. The statement for the month before last: preview, save, /bank.
    await page.goto('/scan')
    await page.getByTestId('scan-file-input').setInputFiles({ name: 'extracto.n43', mimeType: 'text/plain', buffer: n43(project, 2) })
    const sheet = page.getByTestId('bank-sheet')
    await expect(sheet).toBeVisible()
    await expect(sheet.getByTestId('bank-integrity')).toContainText('Cuadra con el saldo')
    await expect(sheet.getByTestId('bank-row-count')).toHaveText('3')
    await sheet.getByTestId('bank-account').selectOption({ label: 'Cuenta nueva' })
    await sheet.getByTestId('bank-save').click()
    await expect(page).toHaveURL(/\/bank$/)
    await expect(page.getByTestId('bank-statements')).toContainText(`${a.label} ••${a.account.slice(-4)}`)

    // 2. Last month is missing for this account: Pulse asks for it.
    await page.goto('/')
    const banner = page.getByTestId('bank-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('Sube el extracto de')
    await banner.getByTestId('bank-banner-upload').click()
    await expect(page).toHaveURL(/\/scan$/)

    // 3. Uploading last month's statement makes it leave.
    await page.getByTestId('scan-file-input').setInputFiles({ name: 'extracto-ultimo.n43', mimeType: 'text/plain', buffer: n43(project, 1) })
    await expect(sheet).toBeVisible()
    // The fingerprint already knows this account: it is preselected by its last 4.
    await expect(sheet.getByTestId('bank-account').locator('option:checked')).toContainText(a.account.slice(-4))
    await sheet.getByTestId('bank-save').click()
    await expect(page).toHaveURL(/\/bank$/)
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(page.getByTestId('bank-banner')).toHaveCount(0)

    // 4. A CSV from a bank Teremu doesn't know: the mapper, once.
    const label = `${a.label} ••${a.account.slice(-4)}`
    await page.goto('/scan')
    await page.getByTestId('scan-file-input').setInputFiles({ name: 'movimientos.csv', mimeType: 'text/csv', buffer: csv(project, [4, 11]) })
    await expect(sheet.getByTestId('bank-mapper')).toBeVisible()
    // The guess already reads it; the owner confirms the account and saves.
    await expect(sheet.getByTestId('bank-row-count')).toHaveText('2')
    await sheet.getByTestId('bank-account').selectOption({ label })
    await sheet.getByTestId('bank-save').click()
    await expect(page).toHaveURL(/\/bank$/)

    // 5. Same layout next time: read straight away, no mapper.
    await page.goto('/scan')
    await page.getByTestId('scan-file-input').setInputFiles({ name: 'movimientos-2.csv', mimeType: 'text/csv', buffer: csv(project, [18, 25]) })
    await expect(sheet).toBeVisible()
    await expect(sheet.getByTestId('bank-mapper')).toHaveCount(0)
    await expect(sheet.getByTestId('bank-row-count')).toHaveText('2')
    await sheet.getByTestId('bank-account').selectOption({ label })
    await sheet.getByTestId('bank-save').click()
    await expect(page).toHaveURL(/\/bank$/)
    await expect(page.getByTestId('bank-statements')).toContainText('CSV')
  })
})
