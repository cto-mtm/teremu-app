import { ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import { firebaseApp } from './firebase'

/**
 * Product analytics: Google Analytics 4 through Firebase (the GA4 property
 * Firebase created for the teremu-app project). The ONLY place
 * firebase/analytics is touched — call sites import `track` / `identify`.
 *
 * CONSENT AT SIGN-UP (non-negotiable). Creating an account is the
 * consent: the sign-in screen says that signing in accepts the terms and
 * the privacy policy, usage statistics included, and that they can be
 * turned off in Settings (legal.acceptNotice). So GA4 runs only for a
 * SIGNED-IN account on a device that has not withdrawn — never on the
 * sign-in screen itself (no consent yet), and it stops on sign-out.
 * Withdrawing (Settings → You → Usage statistics, `setAnalyticsConsent`)
 * is stored per device, turns collection off at once, clears the user id
 * and deletes GA's cookies. Events while it is off are dropped, never
 * queued.
 *
 * Reports only from a production build running in the browser with a
 * measurement id (VITE_FIREBASE_MEASUREMENT_ID). Dev talks to the Auth
 * emulator, and the native shells have no GA app stream registered yet
 * (that needs @capacitor-firebase/analytics + google-services.json /
 * GoogleService-Info.plist), so neither reports. In DEV every call logs
 * via console.debug instead. The SDK is lazy-imported so it never weighs
 * on the initial bundle; calls made while it loads wait for it.
 *
 * GA4 counts web page_views by itself (enhanced measurement follows
 * history changes); the router adds screen_view { screen_name } with the
 * route NAME, the same shape the Lunanul app sends.
 *
 * PRIVACY (non-negotiable): params carry ids, counts and enums only —
 * never emails, names, restaurant/dish/vendor names, amounts or any text a
 * user typed or a document contained. The user id is the Firebase uid.
 */

// Every event the app may emit. Adding one = adding it here first, so call
// sites stay typo-proof. GA4 recommended names where one exists (login).
export type AnalyticsEvent =
  | 'screen_view'
  | 'login'
  | 'invoice_uploaded'
  | 'pos_connected'

type Params = Record<string, string | number | boolean>

interface Ga {
  event(name: string, params?: Params): void
  user(uid: string | null): void
  enabled(on: boolean): void
}

export type AnalyticsConsent = 'granted' | 'denied'

/** Per device, like the website's own choice (same key name, a different origin). */
export const CONSENT_KEY = 'teremu:analytics-consent'

/** Whether this build could report at all (the Settings card hides itself otherwise). */
export const analyticsAvailable = Boolean(
  import.meta.env.PROD && import.meta.env.VITE_FIREBASE_MEASUREMENT_ID && !Capacitor.isNativePlatform(),
)

function readConsent(): AnalyticsConsent | null {
  try {
    const v = localStorage.getItem(CONSENT_KEY)
    return v === 'granted' || v === 'denied' ? v : null
  } catch {
    return null // private mode: the sign-up consent stands
  }
}

/** This device's choice; null = never touched, so the sign-up consent stands. */
export const analyticsConsent = ref<AnalyticsConsent | null>(readConsent())

let ready: Promise<Ga | null> | null = null
/** The signed-in uid: GA runs only while there is one (consent came with the account). */
let currentUid: string | null = null

/** Collect now? A build that reports, a signed-in account, not withdrawn here. */
const collecting = (): boolean => analyticsAvailable && currentUid !== null && analyticsConsent.value !== 'denied'

function load(): Promise<Ga | null> {
  return import('firebase/analytics')
    .then(async ({ getAnalytics, isSupported, logEvent, setAnalyticsCollectionEnabled, setUserId }) => {
      // No IndexedDB / cookies blocked → GA can't run; stay silent.
      if (!(await isSupported())) return null
      const instance = getAnalytics(firebaseApp)
      const ga: Ga = {
        event: (name, params) => logEvent(instance, name, params),
        user: (uid) => setUserId(instance, uid),
        enabled: (on) => setAnalyticsCollectionEnabled(instance, on),
      }
      // Signed out or withdrawn while the SDK loaded: start switched off.
      if (collecting()) ga.user(currentUid)
      else ga.enabled(false)
      return ga
    })
    .catch((err: unknown) => {
      console.warn('[analytics] unavailable', err)
      return null
    })
}

/**
 * GA's own cookies (`_ga`, `_ga_<stream>`), removed on withdrawal so no
 * identifier outlives the "no". GA sets them on the widest domain it can
 * (cookie_domain auto), so every parent of this host is tried; a name
 * that is not there is a no-op.
 */
function clearGaCookies(): void {
  try {
    const names = document.cookie
      .split(';')
      .map((c) => c.split('=')[0].trim())
      .filter((n) => n === '_ga' || n.startsWith('_ga_'))
    const parts = location.hostname.split('.')
    const domains = [''].concat(parts.slice(0, -1).map((_, i) => `; domain=.${parts.slice(i).join('.')}`))
    for (const name of names) for (const d of domains) document.cookie = `${name}=; Max-Age=0; path=/${d}`
  } catch {
    /* no document (tests, workers): nothing stored to clear */
  }
}

function dispatch(fn: (ga: Ga) => void): void {
  if (!ready) return // never started: nothing to tell
  void ready.then((ga) => ga && fn(ga)).catch((err: unknown) => console.warn('[analytics] failed', err))
}

/** Bring GA4 in line with the account and the device's choice. */
function sync(): void {
  if (collecting()) {
    if (!ready) ready = load()
    else
      dispatch((ga) => {
        ga.enabled(true)
        ga.user(currentUid)
      })
  } else {
    dispatch((ga) => {
      ga.user(null)
      ga.enabled(false)
    })
    // A withdrawal also removes what an earlier session left behind.
    if (analyticsConsent.value === 'denied') clearGaCookies()
  }
}

/** The person's choice in Settings: off stops GA4 at once, on resumes it. */
export function setAnalyticsConsent(choice: AnalyticsConsent): void {
  analyticsConsent.value = choice
  try {
    localStorage.setItem(CONSENT_KEY, choice)
  } catch {
    /* private mode: the choice lasts until reload */
  }
  sync()
}

export function track(event: AnalyticsEvent, params?: Params): void {
  if (import.meta.env.DEV) console.debug('[analytics]', event, params ?? '')
  if (!collecting()) return // signed out or withdrawn: dropped, never queued
  dispatch((ga) => ga.event(event, params))
}

/** The signed-in account (Firebase uid), or null on sign-out: GA4 follows it. */
export function identify(uid: string | null): void {
  currentUid = uid
  sync()
}
