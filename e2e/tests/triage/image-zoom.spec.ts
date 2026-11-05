/**
 * Triage image zoom (docs/client-feedback-2026-11-plan.md §3): the scan
 * opens in a full-screen lightbox, which closes with Escape or ✕ and hands
 * focus back to the image's enlarge button; double-tap zooms to 2.5×.
 *
 * One test on purpose: a single upload + OCR round-trip. The scan is only
 * viewed, never approved. Multi-page paging inside the lightbox is not
 * covered here (no multi-page dummy sample); the real-data spec pages
 * through the inline switcher.
 */
import { test, expect } from '../../fixtures'
import { SCAN_SAMPLES } from '../../constants'
import { scanCard, uploadScan, waitForScan } from '../../flows/invoice.flow'

test.describe('Triage image zoom', () => {
  test('the scan opens in a lightbox that closes by keyboard and button', async ({ page }, testInfo) => {
    test.slow() // upload + background OCR
    const id = await uploadScan(page, SCAN_SAMPLES.zoom[testInfo.project.name as 'chromium' | 'mobile'])
    await waitForScan(page, id)
    await scanCard(page, id).click()
    await expect(page).toHaveURL(new RegExp(`/triage/${id}$`))

    const image = page.getByTestId('triage-image')
    const enlarge = page.getByTestId('triage-image-open')
    const lightbox = page.getByRole('dialog', { name: 'Imagen del documento ampliada' })
    await expect(image.getByRole('img', { name: 'Recibo escaneado' })).toBeVisible()

    // ── Tap the image → lightbox; Escape closes, focus back on the button ──
    await image.click()
    await expect(lightbox).toBeVisible()
    await expect(lightbox.getByRole('button', { name: 'Cerrar' })).toBeFocused()

    // Double-tap (centre of the screen: the zoomed image outgrows the
    // viewport, so not its own centre) toggles 2.5× and back.
    const zoomed = lightbox.getByRole('img', { name: 'Recibo escaneado' })
    const vp = page.viewportSize()!
    await page.mouse.dblclick(vp.width / 2, vp.height / 2)
    await expect(zoomed).toHaveAttribute('style', /scale\(2\.5\)/)
    await page.mouse.dblclick(vp.width / 2, vp.height / 2)
    await expect(zoomed).toHaveAttribute('style', /scale\(1\)/)

    await page.keyboard.press('Escape')
    await expect(lightbox).toBeHidden()
    await expect(enlarge).toBeFocused()

    // ── The enlarge button opens it too; ✕ closes ──
    await enlarge.click()
    await expect(lightbox).toBeVisible()
    await lightbox.getByRole('button', { name: 'Cerrar' }).click()
    await expect(lightbox).toBeHidden()
    await expect(enlarge).toBeFocused()
  })
})
