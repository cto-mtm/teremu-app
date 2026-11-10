/**
 * Data export (Settings → Money): a dataset and a calendar period come
 * down as a CSV in the restaurant's dialect. Free exports the current
 * quarter and is told, before asking, that older periods are Pro's.
 * Plan state is shared across specs, so the test sets the plan it needs.
 */
import fs from 'node:fs'
import { test, expect } from '../../fixtures'
import { setPlanEverywhere } from '../../flows/plan.flow'

test.describe('Export', () => {
  test('Free downloads the current quarter; an older period says Pro', async ({ page }) => {
    await setPlanEverywhere('free')
    await page.goto('/settings?card=export')
    const card = page.getByTestId('export-card')
    await expect(card).toBeVisible()

    // The current quarter: a real file, with the header of the dataset.
    await card.getByTestId('export-dataset').selectOption('expenses')
    const [download] = await Promise.all([page.waitForEvent('download'), card.getByTestId('export-download').click()])
    expect(download.suggestedFilename()).toMatch(/^teremu-expenses-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.csv$/)
    const text = fs.readFileSync((await download.path())!, 'utf8').replace(/^\uFEFF/, '')
    expect(text.split('\r\n')[0]).toMatch(/^fecha[;,]etiqueta[;,]proveedor[;,]importe[;,]nota$/)

    // A previous period: said before asking, nothing to press.
    await card.getByTestId('export-period').selectOption('prevYear')
    await expect(card.getByTestId('export-locked')).toContainText('Con el plan Gratis puedes exportar el trimestre en curso')
    await expect(card.getByTestId('export-download')).toBeDisabled()

    // A paid plan lifts it.
    await setPlanEverywhere('pro')
    await page.reload()
    await card.getByTestId('export-period').selectOption('prevYear')
    await expect(card.getByTestId('export-locked')).toHaveCount(0)
    await expect(card.getByTestId('export-download')).toBeEnabled()
    await setPlanEverywhere('free')
  })
})
