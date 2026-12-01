// Signup attribution (mtmcya-dashboard docs/metrics-plan.md §6).
//
// The brand website hands its first-touch UTM over as `?src=<slug>` on the
// app CTA (different origins, so the query string is the handoff), and a
// partner's link carries `?src=p-<code>`. The app keeps the value with the
// time it arrived and sends it as `X-Signup-Source` on `/me`; the API
// writes it on the restaurant only when that call bootstraps one (a new
// user's first restaurant), then the value is dropped here.
//
// Sticky rule (the partner hub's decision 88, docs/partner-api.md):
// - a kept value lasts 90 days; an older one reads as none and is cleared;
// - a partner code (`p-…`) replaces a kept non-partner value;
// - within the 90 days the first partner code wins, and a non-partner
//   value never replaces it;
// - otherwise the first value wins.
// A value stored by an older build (a bare string, no timestamp) is of
// unknown age, so it is treated as expired and dropped.

const KEY = 'teremu.signupSource'
const PARAM = 'src'
const SLUG = /^[a-z0-9][a-z0-9:._-]{0,63}$/
const PARTNER_PREFIX = 'p-'
/** How long a captured value stays on the device. */
export const SIGNUP_SOURCE_TTL_MS = 90 * 24 * 60 * 60 * 1000

interface Kept {
  value: string
  at: number
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

const isPartner = (slug: string): boolean => slug.startsWith(PARTNER_PREFIX)

/** The kept value if it is well-formed and not expired; anything else is removed. */
function readKept(store: Storage, now: number): Kept | null {
  const raw = store.getItem(KEY)
  if (raw == null) return null
  let kept: Kept | null = null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as Kept).value === 'string' &&
      SLUG.test((parsed as Kept).value) &&
      typeof (parsed as Kept).at === 'number' &&
      Number.isFinite((parsed as Kept).at)
    ) {
      kept = { value: (parsed as Kept).value, at: (parsed as Kept).at }
    }
  } catch {
    // A legacy bare string (no timestamp) or garbage: unknown age, dropped.
  }
  if (!kept || now - kept.at > SIGNUP_SOURCE_TTL_MS || kept.at > now + SIGNUP_SOURCE_TTL_MS) {
    store.removeItem(KEY)
    return null
  }
  return kept
}

/** Keep `?src=` from the landing URL by the sticky rule above, and strip it from the address bar. */
export function captureSignupSource(
  loc: Location = window.location,
  store: Storage | null = storage(),
  now: number = Date.now(),
): void {
  if (!store) return
  const url = new URL(loc.href)
  const raw = url.searchParams.get(PARAM)
  if (raw == null) return
  const slug = raw.trim().toLowerCase()
  if (SLUG.test(slug)) {
    const kept = readKept(store, now)
    if (!kept || (isPartner(slug) && !isPartner(kept.value))) {
      store.setItem(KEY, JSON.stringify({ value: slug, at: now } satisfies Kept))
    }
  }
  url.searchParams.delete(PARAM)
  try {
    history.replaceState(history.state, '', url.toString())
  } catch {
    // Not fatal: the value is kept, the address bar still shows it.
  }
}

export function getSignupSource(store: Storage | null = storage(), now: number = Date.now()): string | null {
  return store ? (readKept(store, now)?.value ?? null) : null
}

export function clearSignupSource(store: Storage | null = storage()): void {
  store?.removeItem(KEY)
}
