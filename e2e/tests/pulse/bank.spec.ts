/**
 * Bank statements and reconciliation (docs/bank-feeds.md): a Norma 43
 * dropped into the normal scanner → preview → saved → listed on /bank; the
 * monthly reminder in the app notice slot asks for last month, on any
 * page, until it is uploaded through the scanner; a CSV from an
 * unknown bank has its columns inferred once (the offline stand-in for the
 * model), confirmed in the preview and read without a call the second
 * time; then the month's "paid, no receipt" rows are resolved — one as a
 * quick expense, one dismissed — and the Pulse card shows the month.
 *
 * Both projects share one restaurant, so each uses its own account (and
 * its own CSV header, since a saved mapping is the restaurant's), on Max
 * so two accounts and two inferred layouts fit whatever ran before.
 *
 * The discovery prompt (no account yet, but last month had activity) runs
 * in a FRESH location per project: the shared one has accounts, and a
 * dismissal is per person and month (one owner drives both projects).
 *
 * Which month the reminder asks for is the server's call, from its own
 * clock in the restaurant's timezone; Playwright's clock only moves the
 * browser. So the 1st-of-the-month boundary is pinned in
 * firebase/functions/test/bank.test.ts (statementDue at a fixed instant)
 * and here the reminder asks for whatever last month is today.
 */
import { test, expect } from '../../fixtures'
import { setPlanEverywhere } from '../../flows/plan.flow'
import { unique } from '../../flows/data'
import { buildCsv, buildN43, buildTextPdf, type N43Options } from '../../../shared/src/bank/fixtures/build'

const ymd = (d: Date) => d.toISOString().slice(0, 10)
/** Last month's name, as the reminder says it ("octubre"). */
function lastMonthName(): string {
  const now = new Date()
  const mid = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15))
  return new Intl.DateTimeFormat('es', { month: 'long', timeZone: 'UTC' }).format(mid)
}
const reminder = (page: import('@playwright/test').Page) => page.locator('[data-testid="app-notice"][data-notice="bankStatement"]')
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
  test('a Norma 43 through the scanner, the monthly reminder, an unknown CSV read once, and the reconciliation', async ({ page }, testInfo) => {
    const project = testInfo.project.name === 'mobile' ? 'mobile' : 'chromium'
    const a = ACCOUNTS[project]
    await setPlanEverywhere('max')

    // 1. The statement for the month before last: preview, save, /bank.
    await page.goto('/scan')
    await page.getByTestId('scan-file-input').setInputFiles({ name: 'extracto.n43', mimeType: 'text/plain', buffer: n43(project, 2) })
    const sheet = page.getByTestId('bank-sheet')
    await expect(sheet).toBeVisible()
    await expect(sheet.getByTestId('bank-integrity')).toContainText('Cuadra con los saldos')
    await expect(sheet.getByTestId('bank-row-count')).toHaveText('3')
    await sheet.getByTestId('bank-account').selectOption({ label: 'Cuenta nueva' })
    await sheet.getByTestId('bank-save').click()
    await expect(page).toHaveURL(/\/bank$/)
    await expect(page.getByTestId('bank-statements')).toContainText(`${a.label} ••${a.account.slice(-4)}`)

    // 2. Last month is missing for this account: the app notice slot asks
    //    for it on any page (here the menu), and Upload opens the scanner.
    await page.goto('/menu')
    const notice = reminder(page)
    await expect(notice).toBeVisible()
    await expect(notice).toContainText(`Sube el extracto de ${lastMonthName()}`)
    await expect(notice.getByRole('button', { name: 'Recordarme en 3 días' })).toBeVisible()
    await expect(notice.getByRole('button', { name: 'Este mes no' })).toBeVisible()
    await notice.getByRole('link', { name: 'Subir extracto' }).click()
    await expect(page).toHaveURL(/\/scan$/)
    // The scanner is chromeless: no notice over it.
    await expect(notice).toHaveCount(0)

    // 3. Uploading last month's statement makes it leave.
    await page.getByTestId('scan-file-input').setInputFiles({ name: 'extracto-ultimo.n43', mimeType: 'text/plain', buffer: n43(project, 1) })
    await expect(sheet).toBeVisible()
    // The fingerprint already knows this account: it is preselected by its last 4.
    await expect(sheet.getByTestId('bank-account').locator('option:checked')).toContainText(a.account.slice(-4))
    await sheet.getByTestId('bank-save').click()
    await expect(page).toHaveURL(/\/bank$/)
    // The save reloaded the profile: gone on /bank, and on Pulse.
    await expect(notice).toHaveCount(0)
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(notice).toHaveCount(0)

    // 4. A CSV from a bank Teremu doesn't know: its columns inferred once;
    //    the first rows in the preview are the owner's check.
    const label = `${a.label} ••${a.account.slice(-4)}`
    await page.goto('/scan')
    await page.getByTestId('scan-file-input').setInputFiles({ name: 'movimientos.csv', mimeType: 'text/csv', buffer: csv(project, [4, 11]) })
    await expect(sheet.getByTestId('bank-inferred')).toBeVisible()
    await expect(sheet.getByTestId('bank-row-count')).toHaveText('2')
    await expect(sheet.getByTestId('bank-first-rows')).toContainText('COMISION MANTENIMIENTO 4')
    await sheet.getByTestId('bank-account').selectOption({ label })
    await sheet.getByTestId('bank-save').click()
    await expect(page).toHaveURL(/\/bank$/)

    // 5. Same layout next time: the saved mapping reads it, nothing inferred.
    await page.goto('/scan')
    await page.getByTestId('scan-file-input').setInputFiles({ name: 'movimientos-2.csv', mimeType: 'text/csv', buffer: csv(project, [18, 25]) })
    await expect(sheet).toBeVisible()
    await expect(sheet.getByTestId('bank-inferred')).toHaveCount(0)
    await expect(sheet.getByTestId('bank-row-count')).toHaveText('2')
    await sheet.getByTestId('bank-account').selectOption({ label })
    await sheet.getByTestId('bank-save').click()
    await expect(page).toHaveURL(/\/bank$/)
    await expect(page.getByTestId('bank-statements')).toContainText('CSV')

    // 6. The reconciliation: last month's payments with no receipt (this
    //    project's account only — the other project's are in the same list).
    const unexplained = page.getByTestId('bank-paid-no-receipt')
    const row = (text: string) => unexplained.locator('li').filter({ hasText: text }).filter({ hasText: label })
    await expect(row('MERCADO CENTRAL')).toBeVisible()
    // A quick expense files it through the normal expense path, linked.
    await row('MERCADO CENTRAL').getByTestId('bank-quick-expense').click()
    const expense = page.getByTestId('bank-expense-sheet')
    await expense.getByTestId('bank-expense-tag').fill('Mercado')
    await expense.getByTestId('bank-expense-save').click()
    await expect(row('MERCADO CENTRAL')).toHaveCount(0)
    await expect(page.getByTestId('bank-matched').locator('li').filter({ hasText: 'MERCADO CENTRAL' }).first()).toBeVisible()
    // Dismissed with a reason: out of the list, kept under "dismissed".
    await row('ENDESA').getByTestId('bank-dismiss').click()
    await row('ENDESA').getByTestId('bank-dismiss-reason').selectOption('own_transfer')
    await row('ENDESA').getByTestId('bank-dismiss-confirm').click()
    await expect(row('ENDESA')).toHaveCount(0)

    // 7. Pulse shows the month's counts, linking back to /bank.
    await page.goto('/')
    const card = page.getByTestId('bank-card')
    await expect(card).toBeVisible()
    await card.click()
    await expect(page).toHaveURL(/\/bank$/)
  })

  test('a PDF that reads like a statement but has no movements is read as a document instead', async ({ page }, testInfo) => {
    // The read runs in the onBankStatementQueued Storage trigger, which a busy
    // emulator can start 20+ s after the upload: the same allowance as the
    // other background-trigger waits (the email import's 90 s).
    test.slow()
    await setPlanEverywhere('max')
    // Two statement hints on the first page (the device's sniff), no movement
    // line (the reader finds none): the scanner falls back to the invoice path.
    const pdf = buildTextPdf([
      ['EXTRACTO DE MOVIMIENTOS DE LA CUENTA'],
      ['Saldo anterior', '', '', '1.000,00'],
      ['Saldo final', '', '', '1.000,00'],
      [`Sin movimientos en este periodo (${testInfo.project.name} ${Date.now()})`],
      ['Este documento resume la cuenta del periodo y no contiene operaciones registradas'],
      ['Informacion facilitada por la entidad a peticion del titular de la cuenta'],
    ])
    await page.goto('/scan')
    const invoiceUpload = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/invoices') && r.request().method() === 'POST')
    await page.getByTestId('scan-file-input').setInputFiles({ name: 'resumen.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf) })
    await expect(page.getByText('No lo hemos podido leer como extracto bancario')).toBeVisible({ timeout: 90_000 })
    expect((await invoiceUpload).status()).toBe(201)
    await expect(page.getByTestId('bank-sheet')).toHaveCount(0)
  })

  test('no account yet, but last month had an expense: the discovery prompt, until "Este mes no"', async ({ page, isMobile }, testInfo) => {
    test.slow()
    // An owner holds at most 3 Free locations: on a paid plan before and
    // after, this fresh one never blocks a later spec's (e.g. the POS ones).
    await setPlanEverywhere('max')
    await page.goto('/')
    if (isMobile) await page.getByRole('button', { name: 'Abrir navegación' }).click()
    await page.getByRole('button', { name: 'Ubicación actual' }).click()
    await page.getByRole('button', { name: 'Añadir ubicación' }).click()
    const location = unique(testInfo, 'Sucursal Extracto')
    await page.getByPlaceholder('Nombre de la ubicación').fill(location)
    await page.getByRole('button', { name: 'Crear' }).click()
    await expect(page.getByRole('button', { name: 'Ubicación actual' })).toContainText(location)
    await setPlanEverywhere('max')
    // A new location starts on "find your restaurant": skip it (for good).
    await page.goto('/setup/restaurant')
    await page.getByRole('button', { name: 'Prefiero empezar de cero' }).click()
    await expect(page).not.toHaveURL(/\/setup\/restaurant$/)

    // Nothing happened here last month: nothing to reconcile, no prompt.
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    const notice = reminder(page)
    await expect(notice).toHaveCount(0)

    // An expense dated last month is real activity.
    await page.getByRole('button', { name: 'Gasto', exact: true }).click()
    await page.getByLabel('Fecha').fill(`${month(1).ym}-10`)
    await page.getByLabel(/^Importe/).fill('42')
    await page.getByLabel('Categoría').fill('Alquiler')
    const saved = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/expenses') && r.request().method() === 'POST')
    await page.getByRole('button', { name: 'Guardar', exact: true }).click()
    expect((await saved).ok(), 'the expense was saved').toBe(true)

    // The next load: the invitation, in the top slot, on every page.
    await page.reload()
    await expect(notice).toBeVisible()
    await expect(notice).toContainText(`Sube tu extracto de ${lastMonthName()} y te diremos qué pagos no tienen factura`)
    await expect(notice).toContainText('Norma 43, Excel, CSV, PDF o una foto')
    await page.goto('/vendors')
    await expect(notice).toBeVisible()
    await notice.getByRole('link', { name: 'Subir extracto' }).click()
    await expect(page).toHaveURL(/\/scan$/)

    // "Este mes no": gone for the month, server-side (a reload keeps it gone).
    await page.goto('/')
    await notice.getByRole('button', { name: 'Este mes no' }).click()
    await expect(notice).toHaveCount(0)
    await page.reload()
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(notice).toHaveCount(0)
  })
})
