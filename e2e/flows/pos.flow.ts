/**
 * POS flow — simulate the (mock) POS provider failing.
 *
 * While `posMockFailure/{merchantId}` = { status } exists, every call the
 * offline mock provider answers fails with that HTTP status (docs/pos.md
 * §Provider failures): 429 → the app's `pos_rate_limited` sentence, 5xx →
 * `pos_unavailable`. Written through the Firestore emulator's REST API
 * with the emulator-only owner bearer, like plan.flow.ts. Always clear it
 * (`null`) when done: the mock merchant is shared by every POS spec.
 */
import { FIRESTORE_EMULATOR, PROJECT_ID } from '../constants'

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
