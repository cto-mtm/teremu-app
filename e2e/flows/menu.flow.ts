/**
 * Menu flow — create a dish or a prep (optionally with a recipe) through
 * the editor sheet on /menu.
 */
import { expect, type Locator, type Page } from '@playwright/test'
import { FIRESTORE_EMULATOR, PROJECT_ID } from '../constants'

export interface RecipeLine {
  /** Name of an EXISTING ingredient or prep — the editor's picker lists both. */
  ingredient: string
  qty: number
  /** Spanish unit LABEL (common.unit.*) when not the default, e.g. 'ml' of a prep in L. */
  unit?: string
}

export interface DishData {
  name: string
  /** Menu price in $. */
  price: number
  /** Target margin %; the editor defaults to 70. */
  targetMarginPct?: number
  recipe?: RecipeLine[]
}

/**
 * Create a dish through "Plato" (plus icon). Assumes every ingredient it references
 * already exists. Resolves once the dish card is on the menu list.
 */
export async function createDish(page: Page, data: DishData): Promise<void> {
  await page.goto('/menu')
  await page.getByRole('button', { name: 'Plato', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Nuevo plato' })).toBeVisible()

  await page.getByPlaceholder('Nombre del plato').fill(data.name)
  await page.getByLabel(/Precio en carta/).fill(String(data.price))
  if (data.targetMarginPct !== undefined) {
    await page.getByLabel(/Margen objetivo/).fill(String(data.targetMarginPct))
  }

  await fillRecipe(page, data.recipe ?? [])

  await page.getByRole('button', { name: 'Guardar' }).click()
  await expect(page.getByRole('heading', { name: 'Nuevo plato' })).toBeHidden()
  await expect(dishCard(page, data.name)).toBeVisible()
}

export interface PrepData {
  name: string
  /** What one batch makes, e.g. 2 L. */
  yieldQty: number
  /** Spanish unit LABEL of the yield (common.unit.*). */
  yieldUnit: string
  recipe?: RecipeLine[]
}

/**
 * Create a prep (docs/prep-recipes.md) from the Preparaciones tab.
 * Resolves once its card is on that tab.
 */
export async function createPrep(page: Page, data: PrepData): Promise<void> {
  await page.goto('/menu?tab=preps')
  await page.getByRole('button', { name: 'Preparación', exact: true }).first().click()
  await expect(page.getByRole('heading', { name: 'Nueva preparación' })).toBeVisible()

  await page.getByPlaceholder('Nombre (p. ej. Fondo oscuro)').fill(data.name)
  await page.getByLabel('Rinde (por lote)').fill(String(data.yieldQty))
  // The yield unit is the sheet's first "Unidad" select (recipe lines come after).
  await page.getByLabel('Unidad', { exact: true }).first().selectOption({ label: data.yieldUnit })

  await fillRecipe(page, data.recipe ?? [])

  await page.getByRole('button', { name: 'Guardar' }).click()
  await expect(page.getByRole('heading', { name: 'Nueva preparación' })).toBeHidden()
  await expect(dishCard(page, data.name)).toBeVisible()
}

/**
 * The tap-to-add flow: "Añadir ingredientes" opens the picker, each
 * component is one tap (searched first, so it is on screen), then
 * "N seleccionados · Continuar" turns them into rows that only ask for
 * qty (focused on the first) and, when not the stock unit, a unit.
 */
export async function fillRecipe(page: Page, recipe: RecipeLine[]): Promise<void> {
  if (!recipe.length) return
  await page.getByRole('button', { name: 'Añadir ingredientes', exact: true }).click()
  await pickRecipe(page, recipe)
}

/**
 * The picker part of fillRecipe, for when it is already open (e.g. via
 * /menu?edit=<id>&add=1): tap each component, Continue, then type each
 * row's qty (and unit).
 */
export async function pickRecipe(page: Page, recipe: RecipeLine[]): Promise<void> {
  const picker = page.getByRole('dialog', { name: 'Añadir ingredientes' })
  await expect(picker).toBeVisible()

  const search = picker.getByPlaceholder('Buscar ingrediente o preparación…')
  for (const line of recipe) {
    await search.fill(line.ingredient)
    // The row's name span is exactly the ingredient / prep name.
    const row = picker.getByRole('button').filter({ has: page.getByText(line.ingredient, { exact: true }) }).first()
    await row.click()
    await expect(row).toHaveAttribute('aria-pressed', 'true')
  }
  await search.fill('')
  const n = recipe.length
  await picker.getByRole('button', { name: `${n} ${n === 1 ? 'seleccionado' : 'seleccionados'} · Continuar` }).click()
  await expect(picker).toBeHidden()

  // One row per pick, in tap order, the first qty focused.
  await expect(page.getByPlaceholder('cant.').first()).toBeFocused()
  for (const line of recipe) {
    const row = page.getByRole('group', { name: line.ingredient, exact: true })
    await row.getByPlaceholder('cant.').fill(String(line.qty))
    if (line.unit) await row.getByLabel('Unidad', { exact: true }).selectOption({ label: line.unit })
  }
}

/** The dish's card on the /menu list. */
export function dishCard(page: Page, name: string): Locator {
  return page.locator('a[href^="/menu/"]').filter({ hasText: name })
}

/**
 * Put a dish in a menu section. The editor has no section field — sections
 * come from imports (a POS's categories, a menu photo, a website) — so a
 * spec writes it through the Firestore emulator's REST API with the
 * emulator-only owner bearer, like plan.flow.ts. Reload /menu afterwards.
 */
export async function setDishSection(name: string, section: string): Promise<void> {
  const root = `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents`
  const headers = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }
  const query = await fetch(`${root}:runQuery`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'menuItems', allDescendants: true }],
        where: { fieldFilter: { field: { fieldPath: 'name' }, op: 'EQUAL', value: { stringValue: name } } },
      },
    }),
  })
  const rows = (await query.json()) as Array<{ document?: { name: string } }>
  const docs = rows.flatMap((r) => (r.document ? [r.document.name] : []))
  if (docs.length === 0) throw new Error(`[e2e] no dish named ${name}`)
  for (const doc of docs) {
    const res = await fetch(`${FIRESTORE_EMULATOR}/v1/${doc}?updateMask.fieldPaths=section`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ fields: { section: { stringValue: section } } }),
    })
    if (!res.ok) throw new Error(`[e2e] could not set the section of ${name}: ${res.status}`)
  }
}
