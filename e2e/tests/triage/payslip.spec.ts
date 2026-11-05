/**
 * Payroll as figures (docs/client-feedback-2026-11-plan.md #16): a scanned
 * payroll summary is recognised as a payslip, reviewed as figures (no line
 * table), and approved as ONE Staff expense for the employer cost, which
 * feeds the Labour % card on Pulse.
 *
 * Deterministic under the offline OCR mock (TEREMU_TEST_MOCKS): the sample
 * sheets carry a magenta corner tab, and the mock reads any page with it
 * as a payslip with fixed figures — 4 employees, gross 9.800, net 7.889,60,
 * employer cost 13.034 (ocr.ts MOCK_PAYSLIP). Against a real model the
 * sheet's printed figures are the same ones.
 */
import { test, expect } from '../../fixtures'
import { SCAN_SAMPLES } from '../../constants'
import { clickApprove, OCR_TIMEOUT, scanCard, uploadScan } from '../../flows/invoice.flow'

test.describe('Payroll', () => {
  test('a payroll sheet is reviewed as figures and filed as a Staff expense', async ({ page }, testInfo) => {
    test.slow() // upload + background OCR
    const id = await uploadScan(page, SCAN_SAMPLES.payslip[testInfo.project.name as 'chromium' | 'mobile'])

    // ── Triage: the card says payroll, not "N artículos" ──
    await page.goto('/triage')
    const card = scanCard(page, id)
    await expect(card, `scan ${id} finished OCR and is waiting for review`).toContainText('Revisar', { timeout: OCR_TIMEOUT })
    await expect(card).toContainText('Nóminas')
    await expect(card).toContainText('4 empleados')

    // ── Review: the figures, editable — and no line table ──
    await card.click()
    await expect(page).toHaveURL(new RegExp(`/triage/${id}$`))
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Nóminas')
    const figures = page.getByTestId('payslip-card')
    await expect(figures).toBeVisible()
    await expect(page.getByTestId('payslip-employees')).toHaveValue('4')
    await expect(page.getByTestId('payslip-gross')).toHaveValue('9800')
    await expect(page.getByTestId('payslip-employer-cost')).toHaveValue('13034')
    await expect(page.getByPlaceholder('Nombre del artículo')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Aprobar como gasto' })).toHaveCount(0)

    // The reviewer corrects the employer cost; the button follows it.
    await page.getByTestId('payslip-employer-cost').fill('13100')
    const approve = page.getByTestId('payslip-approve')
    await expect(approve).toContainText('Aprobar nómina')
    await expect(approve).toContainText('13.100')

    const filed = page.waitForResponse((r) => r.url().endsWith(`/invoices/${id}/expense`) && r.request().method() === 'PUT')
    await clickApprove(page, approve)
    const res = await filed
    expect(res.ok(), 'the payslip was filed as an expense').toBe(true)
    const body = (await res.json()) as { docType: string; expenseTag: string; total: number; lineItems: unknown[] }
    expect(body).toMatchObject({ docType: 'payslip', expenseTag: 'Personal', total: 13100, lineItems: [] })
    await expect(page).toHaveURL(/\/triage$/)

    // ── Approved: out of the inbox; the read-only view shows the figures ──
    await expect(scanCard(page, id)).not.toContainText('Revisar')
    await scanCard(page, id).click()
    const view = page.getByTestId('payslip-view')
    await expect(view).toBeVisible()
    await expect(view).toContainText('Personal')

    // ── Pulse: the Labour % card sits beside food and beverage % ──
    await page.goto('/')
    await expect(page.getByTestId('pulse-stat-labour')).toBeVisible()
  })
})
