/**
 * The vendor order (docs/assistant-refinement-plan.md §2, §3): what the
 * grocery list would order from a vendor, as a message with the ways to
 * send it. Teremu sends nothing: Email opens the owner's mail app and
 * WhatsApp a chat. A vendor with no contact gets the way to add one. The
 * same order shows on the vendor's page and (Pantry banner) as "se acaba".
 *
 * Runs in a FRESH location: the sale it writes would change the numbers
 * of every other spec in the shared workspace. Desktop only: the location
 * switcher lives in the sidebar.
 */
import { test, expect } from '../../fixtures'
import { unique } from '../../flows/data'
import { createIngredient } from '../../flows/pantry.flow'
import { createDish } from '../../flows/menu.flow'
import { seedGrocerySale, seedVendorContact } from '../../flows/grocery.flow'
import { setPlanEverywhere } from '../../flows/plan.flow'

test.describe('Vendor order', () => {
  test.skip(({ isMobile }) => !!isMobile, 'desktop-only: the location switcher is in the sidebar')

  test('shows the order, the ways to send it, and the way to add a contact', async ({ page }, testInfo) => {
    test.slow()
    // An owner holds at most 3 Free locations: on Pro first, so the create is never refused.
    await setPlanEverywhere('pro')
    const location = unique(testInfo, 'Sucursal Pedido')
    await page.goto('/')
    await page.getByRole('button', { name: 'Ubicación actual' }).click()
    await page.getByRole('button', { name: 'Añadir ubicación' }).click()
    await page.getByPlaceholder('Nombre de la ubicación').fill(location)
    await page.getByRole('button', { name: 'Crear' }).click()
    await expect(page.getByRole('button', { name: 'Ubicación actual' })).toContainText(location)
    // A new location starts on "find your restaurant": skip it (for good).
    await page.goto('/setup/restaurant')
    await page.getByRole('button', { name: 'Prefiero empezar de cero' }).click()
    await expect(page).not.toHaveURL(/\/setup\/restaurant$/)

    // 2 kg of hake and a dish that uses 1 kg per plate; 14 plates in the last
    // 14 days is 1 kg a day: it runs out in 2 days, and a week needs 5 kg more.
    const hake = unique(testInfo, 'Merluza')
    const dish = unique(testInfo, 'Merluza al horno')
    await createIngredient(page, { name: hake, price: 10, stock: 2 })
    await createDish(page, { name: dish, price: 20, recipe: [{ ingredient: hake, qty: 1 }] })
    const vendor = unique(testInfo, 'Pescados Frescos').toLowerCase()
    await seedGrocerySale(hake, dish, vendor, 14)

    // ── The banner says it, once, and leads to the grocery sheet ──
    await page.goto('/menu')
    const banner = page.locator('[data-testid="app-notice"][data-notice="lowStock"]')
    await expect(banner).toContainText(` se acaba pronto`)
    await banner.getByRole('link', { name: 'Ver lista de compra' }).click()

    // ── The grocery sheet: the order for the vendor, no contact yet ──
    const order = page.getByTestId('vendor-order').filter({ hasText: vendor })
    await expect(order).toBeVisible()
    await order.getByText('Ver el mensaje').click()
    await expect(order.getByTestId('vendor-order-text')).toContainText(`${hake}: 5 kg`)
    await expect(order.getByRole('link', { name: 'Correo' })).toHaveCount(0)
    await expect(order.getByTestId('vendor-order-nocontact')).toContainText('Añade correo o WhatsApp')
    await expect(order.getByRole('link', { name: 'Añadir contacto' })).toHaveAttribute('href', /\/vendors\//)

    // ── With a contact saved the buttons are there, and they only open the owner's apps ──
    await seedVendorContact(hake, vendor, vendor, 'pedidos@pescados.test', '+34600111222')
    await page.goto('/pantry?sheet=grocery')
    const withContact = page.getByTestId('vendor-order').filter({ hasText: vendor })
    const mail = withContact.getByRole('link', { name: 'Correo' })
    await expect(mail).toHaveAttribute('href', /^mailto:pedidos@pescados\.test\?subject=Pedido&body=/)
    const wa = withContact.getByRole('link', { name: 'WhatsApp' })
    await expect(wa).toHaveAttribute('href', /^https:\/\/wa\.me\/34600111222\?text=/)
    await expect(withContact.getByTestId('vendor-order-nocontact')).toHaveCount(0)

    // ── "Ya lo pedí": the banner stays away, also after a reload ──
    await page.goto('/menu')
    await banner.getByRole('button', { name: 'Ya lo pedí' }).click()
    await expect(banner).toHaveCount(0)
    await page.reload()
    await expect(page.locator('h1')).toBeVisible()
    await expect(banner).toHaveCount(0)
  })
})
