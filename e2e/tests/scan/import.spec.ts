/**
 * "Import your documents" (docs/client-feedback-2026-11-plan.md #14): the
 * guided batch import — what to drop and what it costs → the drop zone and
 * the live list, one pre-check up front → the summary → Triage filtered to
 * the batch.
 *
 * The files are made in the browser (a canvas each, with random marks) so
 * no two runs and no two projects ever send the same pixels: POST /invoices
 * refuses bytes the restaurant already holds, and both projects share one
 * restaurant. One of them is dropped twice — the pre-check must call it a
 * duplicate — and one arrives inside a ZIP. OCR is the offline mock, so
 * every assertion is structural: counts and statuses, never content.
 */
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { setPlanEverywhere } from '../../flows/plan.flow'
import { FIRESTORE_EMULATOR, PROJECT_ID } from '../../constants'

/**
 * Put one CLEAN needs_review document into the batch (vendor, date, a
 * named line, no warnings), written through the Firestore emulator's REST
 * API — so approve-all always has exactly this one to approve, whatever
 * the random OCR mock made of the uploaded photos.
 */
async function seedCleanBatchDoc(batchId: string, vendor: string): Promise<void> {
  const base = `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents`
  const headers = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }
  const list = (await (await fetch(`${base}/restaurants?pageSize=300`, { headers })).json()) as { documents?: { name: string }[] }
  let rid: string | null = null
  for (const doc of list.documents ?? []) {
    const id = doc.name.split('/').pop()!
    if ((await fetch(`${base}/restaurants/${id}/imports/${batchId}`, { headers })).ok) rid = id
  }
  expect(rid, 'the batch belongs to one of the test restaurants').toBeTruthy()
  const str = (v: string) => ({ stringValue: v })
  const num = (v: number) => ({ doubleValue: v })
  const line = { mapValue: { fields: { name: str(`Tomate ${vendor}`), qty: num(2), unit: str('kg'), unitPrice: num(1.5), total: num(3) } } }
  const res = await fetch(`${base}/restaurants/${rid}/invoices`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      fields: {
        status: str('needs_review'),
        docType: str('invoice'),
        vendorName: str(vendor),
        invoiceDate: str('2025-03-01'),
        imagePath: str(''),
        lineItems: { arrayValue: { values: [line] } },
        total: num(3),
        warnings: { arrayValue: { values: [] } },
        expenseTag: { nullValue: null },
        error: { nullValue: null },
        createdAt: { integerValue: String(Date.now()) },
        approvedAt: { nullValue: null },
        batchId: str(batchId),
        fileName: str('seeded-clean.jpg'),
      },
    }),
  })
  expect(res.ok, 'seeded a clean batch document').toBe(true)
}

/** Unique receipt-ish PNGs, drawn in the page. */
async function makeImages(page: Page, n: number): Promise<Buffer[]> {
  // A string script: the e2e tsconfig has no DOM lib, the page does.
  const urls = (await page.evaluate(`(() => {
    const out = []
    for (let i = 0; i < ${n}; i += 1) {
      const c = document.createElement('canvas')
      c.width = 600
      c.height = 900
      const ctx = c.getContext('2d')
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, 600, 900)
      ctx.fillStyle = '#222222'
      ctx.font = '28px sans-serif'
      ctx.fillText('FACTURA ' + crypto.randomUUID().slice(0, 8), 40, 80)
      for (let y = 140; y < 860; y += 36) ctx.fillRect(40, y, 80 + Math.random() * 440, 6)
      out.push(c.toDataURL('image/png'))
    }
    return out
  })()`)) as string[]
  return urls.map((u) => Buffer.from(u.split(',')[1], 'base64'))
}

/** A stored (uncompressed) ZIP holding `entries` — enough for the page's reader. */
function storedZip(entries: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt32LE(e.data.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    parts.push(local, name, e.data)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt32LE(e.data.length, 20)
    cd.writeUInt32LE(e.data.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, name)
    offset += 30 + name.length + e.data.length
  }
  const cdBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, cdBuf, eocd])
}

test.describe('Import your documents', () => {
  test('a dump of photos, a repeat and a ZIP: pre-check, live list, summary, Triage filtered', async ({ page }, testInfo) => {
    test.slow()
    // Room for the batch whatever earlier specs spent this month.
    await setPlanEverywhere('max')

    // Reached from Settings.
    await page.goto('/settings')
    await page.getByTestId('settings-tab-connections').click()
    await page.getByTestId('settings-import').click()
    await expect(page).toHaveURL(/\/import$/)

    // Step 1: what to drop and what it costs.
    await expect(page.getByRole('heading', { name: 'Importa tus documentos' })).toBeVisible()
    await expect(page.getByTestId('import-quota')).toContainText('Te quedan')
    await page.getByTestId('import-start').click()

    // Step 2: three photos, the first one again, a ZIP with one more, a stray text file.
    const [a, b, c, zipped] = await makeImages(page, 4)
    const tag = testInfo.project.name
    await page.getByTestId('import-files').setInputFiles([
      { name: `${tag}-a.png`, mimeType: 'image/png', buffer: a },
      { name: `${tag}-b.png`, mimeType: 'image/png', buffer: b },
      { name: `${tag}-c.png`, mimeType: 'image/png', buffer: c },
      { name: `${tag}-a-copia.png`, mimeType: 'image/png', buffer: a },
      { name: `${tag}.zip`, mimeType: 'application/zip', buffer: storedZip([{ name: 'carpeta/d.png', data: zipped }]) },
      { name: 'notas.txt', mimeType: 'text/plain', buffer: Buffer.from('no soy una factura') },
    ])
    await expect(page.getByTestId('import-row')).toHaveCount(5)
    await expect(page.getByTestId('import-skipped')).toBeVisible()
    await expect(page.getByTestId('import-row').filter({ hasText: `${tag}.zip/carpeta/d.png` })).toBeVisible()
    for (const row of await page.getByTestId('import-row').all()) await expect(row).toHaveAttribute('data-status', 'queued')

    // The pre-check, once, before anything is uploaded.
    const checked = page.waitForResponse((r) => /\/api\/imports$/.test(r.url()) && r.request().method() === 'POST')
    await page.getByTestId('import-check').click()
    expect((await checked).status()).toBe(201)
    const pre = page.getByTestId('import-precheck')
    await expect(pre).toContainText('1 documento está repetido')
    await expect(pre).toContainText('Esto usará 4 de los')
    await expect(page.getByTestId('import-row').filter({ hasText: `${tag}-a-copia.png` })).toHaveAttribute('data-status', 'duplicate')

    await page.getByTestId('import-go').click()

    // Step 3: every row comes to rest, then the summary.
    const summary = page.getByTestId('import-summary')
    await expect(summary).toContainText('Importación terminada', { timeout: 90_000 })
    await expect(page.getByTestId('import-summary-line')).toContainText('5 documentos')
    await expect(page.getByTestId('import-summary-line')).toContainText('1 duplicado')
    await expect(page.locator('[data-testid="import-row"][data-status="duplicate"]')).toHaveCount(1)
    await expect(page.locator('[data-testid="import-row"][data-status="done"], [data-testid="import-row"][data-status="failed"]')).toHaveCount(4)

    // Triage, filtered to this batch.
    await page.getByTestId('import-triage').click()
    await expect(page).toHaveURL(/\/triage\?batch=/)
    const chip = page.getByTestId('triage-batch-chip')
    await expect(chip).toHaveAttribute('aria-pressed', 'true')
    // Approve-all, deterministically: one clean document seeded into the
    // batch (the mock's own reads may or may not be clean). It approves at
    // least that one, oldest first, then leaves nothing approvable.
    const batchId = new URL(page.url()).searchParams.get('batch')!
    const vendor = `Importada E2E ${tag}`
    await seedCleanBatchDoc(batchId, vendor)
    await page.reload()
    const approveAll = page.getByTestId('triage-approve-all')
    await expect(approveAll).toBeVisible({ timeout: 15_000 })
    page.on('dialog', (dlg) => void dlg.accept())
    await approveAll.click()
    // The location's first approval asks to confirm the main currency first.
    const confirmCurrency = page.getByRole('button', { name: /^Sí, .* — aprobar$/ })
    if (await confirmCurrency.isVisible().catch(() => false)) await confirmCurrency.click()
    await expect(approveAll).toBeHidden({ timeout: 30_000 })

    // The list survives a reload: the page finds the last batch.
    await page.goto('/import')
    await expect(page.getByTestId('import-last')).toContainText('5 documentos')
  })

  test('is one tap from the scanner', async ({ page }) => {
    await page.goto('/scan')
    await page.getByTestId('scan-import').click()
    await expect(page).toHaveURL(/\/import$/)
    await expect(page.getByTestId('import-start')).toBeVisible()
  })
})
