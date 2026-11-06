/**
 * Every error code the POS routes answer with (docs/pos.md; `api.ts`
 * "POS integrations" and `firebase/functions/src/pos/`), mapped to the
 * sentence the owner reads (`integrations.error.<code>`) and the one
 * action that fixes it, if any. Unknown codes — `internal`, a validation
 * error, a network failure — read as `generic`.
 */
export const POS_ERROR_CODES = [
  'pos_reauth', // 409: the POS withdrew access → reconnect
  'not_connected', // 409: the connection is gone (disconnected elsewhere) → connect again
  'no_location', // 409: catalog sync before a POS location is picked
  'location_not_found', // 404: the picked POS location no longer exists / is inactive
  'currency_mismatch', // 409: the location sells in another currency than base
  'location_taken', // 409: the location feeds another Teremu restaurant
  'pos_sync_throttled', // 429: Free's one manual sync a day is spent → upgrade
  'pos_rate_limited', // 429: the POS is rate limiting us
  'pos_unavailable', // 503: the POS is down or unreachable
  'pos_not_configured', // 501: no provider credentials in this deployment
  'unsupported_connect_flow', // 501: provider without an OAuth flow yet
  'unknown_provider', // 404: a provider this API doesn't know
  'link_not_found', // 404: the product changed since the page loaded
  'dish_not_found', // 404: the dish was archived or deleted meanwhile
  'category_not_found', // 404: the POS category changed since the page loaded
  'nothing_to_apply', // 409: "apply POS price" on an unlinked / open-price product
  'forbidden', // 403: no integrations permission
] as const

export type PosErrorCode = (typeof POS_ERROR_CODES)[number] | 'generic'
export type PosErrorAction = 'reconnect' | 'upgrade' | null

export interface PosError {
  code: PosErrorCode
  action: PosErrorAction
}

const ACTIONS: Partial<Record<PosErrorCode, PosErrorAction>> = {
  pos_reauth: 'reconnect',
  not_connected: 'reconnect',
  pos_sync_throttled: 'upgrade',
}

/** apiFetch's `error` is the JSON of the body's `error` (`"pos_reauth"`),
 * or a plain message for transport failures. */
export function posError(error: string): PosError {
  let raw: unknown = error
  try {
    raw = JSON.parse(error)
  } catch {
    // not JSON: a transport message, already the raw string
  }
  const code = POS_ERROR_CODES.find((c) => c === raw) ?? 'generic'
  return { code, action: ACTIONS[code] ?? null }
}
