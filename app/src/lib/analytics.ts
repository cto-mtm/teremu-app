import { Capacitor } from '@capacitor/core'
import { firebaseApp } from './firebase'

/**
 * Product analytics: Google Analytics 4 through Firebase (the GA4 property
 * Firebase created for the teremu-app project). The ONLY place
 * firebase/analytics is touched — call sites import `track` / `identify`.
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
}

const collect = Boolean(
  import.meta.env.PROD && import.meta.env.VITE_FIREBASE_MEASUREMENT_ID && !Capacitor.isNativePlatform(),
)

const ready: Promise<Ga | null> = collect
  ? import('firebase/analytics')
      .then(async ({ getAnalytics, isSupported, logEvent, setUserId }) => {
        // No IndexedDB / cookies blocked → GA can't run; stay silent.
        if (!(await isSupported())) return null
        const instance = getAnalytics(firebaseApp)
        const ga: Ga = {
          event: (name, params) => logEvent(instance, name, params),
          user: (uid) => setUserId(instance, uid),
        }
        return ga
      })
      .catch((err: unknown) => {
        console.warn('[analytics] unavailable', err)
        return null
      })
  : Promise.resolve(null)

function dispatch(fn: (ga: Ga) => void): void {
  void ready.then((ga) => ga && fn(ga)).catch((err: unknown) => console.warn('[analytics] failed', err))
}

export function track(event: AnalyticsEvent, params?: Params): void {
  if (import.meta.env.DEV) console.debug('[analytics]', event, params ?? '')
  dispatch((ga) => ga.event(event, params))
}

/** Tie later events to an account (Firebase uid), or null on sign-out. */
export function identify(uid: string | null): void {
  dispatch((ga) => ga.user(uid))
}
