/**
 * POS flow — a fresh location connected to the (mock) POS, and simulating
 * the mock POS failing.
 *
 * While `posMockFailure/{merchantId}` = { status } exists, every call the
 * offline mock provider answers fails with that HTTP status (docs/pos.md
 * §Provider failures): 429 → the app's `pos_rate_limited` sentence, 5xx →
 * `pos_unavailable`. Written through the Firestore emulator's REST API
 * with the emulator-only owner bearer, like plan.flow.ts. Always clear it
 * (`null`) when done: the mock merchant is shared by every POS spec.
 */
import { expect, type Locator, type Page } from '@playwright/test'
import { FIRESTORE_EMULATOR, PROJECT_ID } from '../constants'
import { setPlanEverywhere } from './plan.flow'

export async function setPosMockFailure(status: number | null, merchantId = 'mock-merchant'): Promise<void> {
  const url = `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents/posMockFailure/${merchantId}`
  const headers = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }
  const res =
    status === null
      ? await fetch(url, { method: 'DELETE', headers })
      : await fetch(url, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ fields: { status: { integerValue: String(status) } } }),
        })
  if (!res.ok) throw new Error(`[e2e] could not set posMockFailure=${status} for ${merchantId}: ${res.status}`)
}

/**
 * A fresh location for a POS spec, made active, ready to connect: the mock
 * POS locations sell in EUR and MXN, and a location's base currency locks
 * once it holds approved documents (the shared default location does after
 * the scan specs). Adds it from the sidebar's location switcher (on phones
 * inside the navigation drawer), puts every location on Pro (live sync, the
 * AI on every catalog sync), matches the currency to the POS (EUR) and
 * skips "find your restaurant". Ends on /settings.
 */
export async function freshPosLocation(page: Page, name: string, isMobile: boolean): Promise<void> {
  // An owner holds at most 3 Free locations (plan.ts), and earlier specs
  // leave fresh ones of their own on Free (email-quota resets every plan):
  // on Pro first, so the create is never refused whatever ran before.
  await setPlanEverywhere('pro')
  await page.goto('/')
  if (isMobile) await page.getByRole('button', { name: 'Abrir navegación' }).click()
  await page.getByRole('button', { name: 'Ubicación actual' }).click()
  await page.getByRole('button', { name: 'Añadir ubicación' }).click()
  await page.getByPlaceholder('Nombre de la ubicación').fill(name)
  await page.getByRole('button', { name: 'Crear' }).click()
  await expect(page.getByRole('button', { name: 'Ubicación actual' })).toContainText(name)

  // POS is on every plan, per location; Pro syncs live (never held). The new location starts on Free.
  await setPlanEverywhere('pro')
  await page.goto('/settings?card=currency')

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

  // A new location starts on "find your restaurant": skip it (for good).
  await page.goto('/setup/restaurant')
  await page.getByRole('button', { name: 'Prefiero empezar de cero' }).click()
  await expect(page).not.toHaveURL(/\/setup\/restaurant$/)
  await page.goto('/settings?card=integrations')
}

/** The Settings POS card. */
export const posCard = (page: Page): Locator => page.locator('.card').filter({ hasText: 'Punto de venta (TPV)' })

/**
 * Connect the mock POS from the Settings card — a real redirect round trip
 * through the callback function — and bind its "Demo — Centro" location
 * (the first catalog import runs then). Starts and ends on /settings.
 */
export async function connectMockPos(page: Page): Promise<Locator> {
  const pos = posCard(page)
  await pos.getByRole('button', { name: 'Conectar' }).click()
  await page.waitForURL(/\/settings/, { timeout: 20_000 })
  const picker = pos.getByLabel('Local del TPV')
  await expect(picker).toBeVisible({ timeout: 15_000 })
  // The picker shows each POS location with its currency.
  await picker.selectOption({ label: 'Demo — Centro (EUR)' })
  await pos.getByRole('button', { name: 'Guardar' }).click()
  await expect(pos.getByText('Conectado a Demo — Centro')).toBeVisible()
  return pos
}

/** Disconnect the POS from the Settings card (confirm). */
export async function disconnectPos(page: Page): Promise<void> {
  const pos = posCard(page)
  page.once('dialog', (d) => void d.accept())
  await pos.getByRole('button', { name: 'Desconectar' }).click()
  await expect(pos.getByRole('button', { name: 'Conectar' })).toBeVisible()
  await expect(pos.getByText('Conectado a Demo — Centro')).toHaveCount(0)
}
