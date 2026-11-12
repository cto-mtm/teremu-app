/**
 * Grocery flow: the data the Pantry's grocery list needs (an ingredient on
 * its way out, the dish that uses it, sales of that dish, the vendor it was
 * last bought from) and a vendor's ordering contact.
 *
 * Sales with their dishes only arrive from a POS or an import, so they are
 * written through the Firestore emulator's REST API with the emulator-only
 * owner bearer, like plan.flow.ts. Run it in a FRESH location: a sale of
 * the shared workspace's dishes would show in every other spec's numbers.
 */
import { FIRESTORE_EMULATOR, PROJECT_ID } from '../constants'

const ROOT = `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT_ID}/databases/(default)/documents`
const HEADERS = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }

/** The one document named `name` in a collection, wherever it lives: `restaurants/{rid}/{collection}/{id}`. */
async function findByName(collection: string, name: string): Promise<{ path: string; rid: string; id: string }> {
  const res = await fetch(`${ROOT}:runQuery`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: collection, allDescendants: true }],
        where: { fieldFilter: { field: { fieldPath: 'name' }, op: 'EQUAL', value: { stringValue: name } } },
      },
    }),
  })
  const rows = (await res.json()) as Array<{ document?: { name: string } }>
  const paths = rows.flatMap((r) => (r.document ? [r.document.name] : []))
  // Names are unique per spec, not per emulator: another spec's same-named
  // document in the shared location would take the write. Refuse to guess.
  if (paths.length > 1) throw new Error(`[e2e] ${paths.length} ${collection} documents named ${name}: give it a name no other spec uses`)
  const path = paths[0]
  if (!path) throw new Error(`[e2e] no ${collection} document named ${name}`)
  const m = /\/restaurants\/([^/]+)\/[^/]+\/([^/]+)$/.exec(path)
  if (!m) throw new Error(`[e2e] unexpected document path ${path}`)
  return { path, rid: m[1]!, id: m[2]! }
}

/**
 * An ingredient with `stock` left, last bought from `vendor`, used 1:1 by
 * `dish`, and `plates` of that dish sold today: at that rate it runs out in
 * `stock / (plates / 14)` days.
 */
export async function seedGrocerySale(ingredient: string, dish: string, vendor: string, plates: number): Promise<void> {
  const ing = await findByName('ingredients', ingredient)
  const patch = await fetch(`${FIRESTORE_EMULATOR}/v1/${ing.path}?updateMask.fieldPaths=lastVendorName`, {
    method: 'PATCH',
    headers: HEADERS,
    body: JSON.stringify({ fields: { lastVendorName: { stringValue: vendor } } }),
  })
  if (!patch.ok) throw new Error(`[e2e] could not set the vendor of ${ingredient}: ${patch.status}`)

  const menuItem = await findByName('menuItems', dish)
  const sale = await fetch(`${ROOT}/restaurants/${ing.rid}/revenue`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      fields: {
        date: { stringValue: new Date().toISOString().slice(0, 10) },
        amount: { doubleValue: plates * 20 },
        source: { stringValue: 'manual' },
        createdAt: { integerValue: String(Date.now()) },
        itemsSold: {
          arrayValue: { values: [{ mapValue: { fields: { menuItemId: { stringValue: menuItem.id }, qty: { integerValue: String(plates) } } } }] },
        },
      },
    }),
  })
  if (!sale.ok) throw new Error(`[e2e] could not write the sale: ${sale.status}`)
}

/** Save a vendor's ordering contact (`vendorKey` must already be the folded key). */
export async function seedVendorContact(ingredient: string, vendorKey: string, name: string, email: string | null, phone: string | null): Promise<void> {
  const { rid } = await findByName('ingredients', ingredient)
  const res = await fetch(`${ROOT}/restaurants/${rid}/vendorContacts/${encodeURIComponent(vendorKey)}`, {
    method: 'PATCH',
    headers: HEADERS,
    body: JSON.stringify({
      fields: {
        name: { stringValue: name },
        email: email ? { stringValue: email } : { nullValue: null },
        phone: phone ? { stringValue: phone } : { nullValue: null },
      },
    }),
  })
  if (!res.ok) throw new Error(`[e2e] could not save the contact of ${name}: ${res.status}`)
}
