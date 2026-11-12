import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import type { User } from 'firebase/auth'
import { signInWithEmail, signInWithGoogle, signOut as fbSignOut, watchAuth } from '../lib/firebase'
import { apiFetch } from '../lib/api'
import { setActiveRid } from '../lib/activeLocation'
import { clearSignupSource, getSignupSource } from '../lib/signupSource'
import { DEFAULT_CURRENCY, meSchema } from '../lib/schemas'
import { detectRegion } from '../lib/regions'
import { currentLocale, setCurrency, setLocale, type SupportedLocale } from '../i18n'
import { NO_TAX, type TaxSetting } from '@teremu/shared'
import { discardAllShares } from '../lib/shareTarget'
import { identify, track } from '../lib/analytics'
import type { Me, PermArea, PermLevel } from '../lib/types'

const RANK: Record<PermLevel, number> = { none: 0, read: 1, edit: 2 }

export const useAuthStore = defineStore('auth', () => {
  const user = ref<User | null>(null)
  const ready = ref(false) // true once the initial auth state is known
  /** Membership + granular perms from GET /me (bootstraps server-side). */
  const profile = ref<Me | null>(null)
  // The i18n currency is DERIVED from the active location's profile, never
  // set by hand: every path that changes the profile (sign-in, reload after
  // a Settings save, location switch, sign-out) re-renders every amount.
  watch(() => profile.value?.currency ?? DEFAULT_CURRENCY, setCurrency, { immediate: true })
  const error = ref<string | null>(null)
  const busy = ref(false)

  // Router guards await these so they never decide on a not-yet-known
  // auth state (Firebase restores the session asynchronously on boot).
  let resolveReady: (() => void) | null = null
  const readyPromise = new Promise<void>((resolve) => {
    resolveReady = resolve
  })
  let resolveProfile: (() => void) | null = null
  let profilePromise = new Promise<void>((resolve) => {
    resolveProfile = resolve
  })

  let _prevUid: string | null = null
  // Set by signOut() so the phantom-logout diagnostic below doesn't
  // false-positive on every legitimate logout; consumed (reset) by the
  // very next auth-state event, whatever it is.
  let _explicitSignOut = false
  watchAuth((u) => {
    if (import.meta.env.DEV) {
      const transition = `${_prevUid ?? '(init)'} → ${u ? u.uid : 'null'}`
      console.warn(`[auth] onAuthStateChanged: ${transition}`)
      if (_prevUid && !u && !_explicitSignOut) {
        console.error('[auth] UNEXPECTED SIGN-OUT — user went from signed-in to null without explicit signOut')
        console.trace()
      }
      _prevUid = u?.uid ?? null
    }
    _explicitSignOut = false
    identify(u?.uid ?? null)
    user.value = u
    ready.value = true
    resolveReady?.()
    resolveReady = null
    if (u) {
      void loadProfile()
    } else {
      profile.value = null
      // Re-arm for the next sign-in.
      profilePromise = new Promise<void>((resolve) => {
        resolveProfile = resolve
      })
    }
  })

  async function loadProfile(): Promise<void> {
    // First sign-in may bootstrap a restaurant: attribute it from `?src=`.
    const src = getSignupSource()
    const res = await apiFetch<Me>('/me', src ? { headers: { 'X-Signup-Source': src } } : undefined, meSchema)
    if (import.meta.env.DEV) {
      console.warn('[auth] loadProfile result:', res.ok ? 'ok' : `FAILED: ${res.error}`)
    }
    if (res.ok) {
      if (src) clearSignupSource()
      // Cold start (no/stale X-Restaurant-Id) resolves a default
      // server-side — persist whatever actually got applied so the
      // next request carries the right header.
      setActiveRid(res.data.restaurantId)
      syncLocale(res.data)
      // Before the profile is published, not fire-and-forget: the region
      // decides a new location's base currency, so nothing may treat the
      // profile as ready (router guard, whenProfile — which resolves as
      // soon as `profile` is set) until the region is written. Otherwise
      // the first screens show the default currency while a late write
      // switches the restaurant underneath them, and a scan read in
      // between is stamped with the new one and lands in Triage as
      // "foreign", rate required. A no-op after the first time (per
      // location, per device). When it writes, it re-reads /me and
      // publishes that profile itself.
      if (await prefillRegion(res.data)) return
      profile.value = res.data
    } else {
      profile.value = null
      error.value = res.error
    }
    resolveProfile?.()
    resolveProfile = null
  }

  /**
   * Country/timezone default = the device region, written once for a
   * location that has none — shown in Settings, editable, never asked
   * (docs/multi-currency.md). Owner-only (the API refuses others), one
   * attempt per location per device so a failed save can't loop.
   * Returns true when it saved and re-loaded the profile (which then
   * published itself); false when there was nothing to do or the save
   * failed, so the caller publishes the profile it has.
   */
  async function prefillRegion(me: Me): Promise<boolean> {
    if (me.role !== 'owner' || (me.country && me.timezone)) return false
    const flag = `teremu-region-prefilled:${me.restaurantId}`
    if (typeof localStorage !== 'undefined' && localStorage.getItem(flag)) return false
    const detected = detectRegion()
    const patch: Record<string, string> = {}
    if (!me.country && detected.country) patch.country = detected.country
    if (!me.timezone && detected.timezone) patch.timezone = detected.timezone
    if (typeof localStorage !== 'undefined') localStorage.setItem(flag, '1')
    if (Object.keys(patch).length === 0) return false
    // A guess: an imported listing's real address may replace it.
    patch.regionSource = 'device'
    const res = await apiFetch(`/restaurants/${me.restaurantId}`, { method: 'PUT', body: JSON.stringify(patch) })
    if (!res.ok) return false
    await loadProfile()
    return true
  }

  function whenReady(): Promise<void> {
    return readyPromise
  }

  /** Resolves once the membership profile has loaded (or failed). */
  function whenProfile(): Promise<void> {
    return profile.value ? Promise.resolve() : profilePromise
  }

  /** Reload plan/usage after upgrades or plan-affected actions. */
  async function reloadProfile(): Promise<void> {
    await loadProfile()
  }

  // ── "Find your restaurant" first-run step (docs/restaurant-listing.md) ─
  // Only owners of a location that hasn't done (or skipped) it are sent
  // there — invited staff join a restaurant someone already set up.
  const listingSetupPending = computed(
    () => profile.value?.role === 'owner' && profile.value.setupListing === 'pending',
  )

  /** One tap, final for this location: import later from Menu / Settings. */
  async function skipListingSetup(): Promise<boolean> {
    const res = await apiFetch('/listing/skip', { method: 'POST', body: '{}' })
    if (res.ok && profile.value) profile.value = { ...profile.value, setupListing: 'skipped' }
    return res.ok
  }

  /** Granular permission check — owners bypass everything. */
  function can(area: PermArea, level: PermLevel = 'read'): boolean {
    const p = profile.value
    if (!p) return false
    if (p.role === 'owner') return true
    if (area === 'scan') return p.perms.scan
    return RANK[p.perms[area] as PermLevel] >= RANK[level]
  }

  // ── UI language: per person, stored on the profile ──────────────
  // localStorage is only this device's first-paint guess; the profile
  // (users/{uid}.locale) is the source of truth, and what the API uses to
  // write the emails this person triggers.

  // A language picked while signed out (LoginPage) is the newest choice,
  // so it beats the stored one at the next sign-in. In-memory is enough:
  // sign-in is a popup, the page never reloads in between.
  let localeChosenSignedOut = false

  /** The language switcher: apply now, persist when signed in. */
  function chooseLocale(next: SupportedLocale): void {
    setLocale(next)
    if (user.value) void saveLocale(next)
    else localeChosenSignedOut = true
  }

  async function saveLocale(next: SupportedLocale): Promise<void> {
    const res = await apiFetch('/me/locale', { method: 'PUT', body: JSON.stringify({ locale: next }) })
    if (res.ok && profile.value) profile.value = { ...profile.value, locale: next }
  }

  /** After /me: the stored language wins — unless none is stored yet
   * (a new person, or the first sync after this shipped) or one was just
   * picked on the login page; then this device's current language is
   * saved instead. "Current" is the first-paint resolution in
   * src/lib/locale.ts (device → browser → default), so a US sign-up that
   * never touched the switcher persists `en`, not the authored default. */
  function syncLocale(me: Me): void {
    const current = currentLocale()
    if (me.locale && !localeChosenSignedOut) {
      if (me.locale !== current) setLocale(me.locale)
    } else if (me.locale !== current) {
      void saveLocale(current)
    }
    localeChosenSignedOut = false
  }

  async function signIn(): Promise<void> {
    busy.value = true
    error.value = null
    try {
      await signInWithGoogle()
      track('login', { method: 'google' })
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'sign-in failed'
    } finally {
      busy.value = false
    }
  }

  /**
   * Which login-page message to show for an email/password failure. The
   * SDK's `code` is the only stable part of a FirebaseError; the message
   * text is English and not for people. Wrong email OR wrong password is
   * one bucket on purpose (the SDK collapses them to
   * `invalid-credential` with email enumeration protection on).
   */
  const passwordError = ref<'credentials' | 'tooMany' | 'generic' | null>(null)

  async function signInWithPassword(email: string, password: string): Promise<void> {
    busy.value = true
    error.value = null
    passwordError.value = null
    try {
      await signInWithEmail(email, password)
      track('login', { method: 'password' })
    } catch (err) {
      const code = (err as { code?: string })?.code ?? ''
      passwordError.value =
        /invalid-credential|wrong-password|user-not-found|invalid-email|user-disabled/.test(code)
          ? 'credentials'
          : /too-many-requests/.test(code)
            ? 'tooMany'
            : 'generic'
    } finally {
      busy.value = false
    }
  }

  async function signOut(): Promise<void> {
    if (import.meta.env.DEV) console.warn('[auth] explicit signOut() called')
    // Before the await: the auth-state callback fires during it.
    _explicitSignOut = true
    // Shared invoices waiting for the scanner belong to this account.
    void discardAllShares()
    await fbSignOut()
  }

  // ── Menu-price tax setting (docs/us-market-readiness.md A6) ─────
  // Resolved by the API (override, else the country pack) and shipped on
  // GET /me as `tax`; every margin in the app goes through it, and the
  // assistant reads the same server-side value.
  const tax = computed<TaxSetting>(() => profile.value?.tax ?? NO_TAX)
  /** The unit system the country pack prefers (A5); the device may override (stores/settings.ts). */
  const defaultUnitSystem = computed<'metric' | 'imperial'>(() => profile.value?.countryProfile?.unitSystem ?? 'metric')

  return {
    user,
    ready,
    profile,
    tax,
    defaultUnitSystem,
    error,
    busy,
    whenReady,
    whenProfile,
    reloadProfile,
    listingSetupPending,
    skipListingSetup,
    can,
    chooseLocale,
    signIn,
    signInWithPassword,
    passwordError,
    signOut,
  }
})
