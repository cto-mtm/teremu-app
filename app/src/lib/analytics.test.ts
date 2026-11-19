import { beforeEach, describe, expect, it, vi } from 'vitest'

// Pins when GA4 reports: production web builds with a measurement id, for
// a signed-in account (signing up is the consent, legal.acceptNotice) on a
// device that has not withdrawn it in Settings. The module decides at import time,
// so each case re-imports it under different env / platform / storage mocks.

const ga = {
  logEvent: vi.fn(),
  setUserId: vi.fn(),
  setAnalyticsCollectionEnabled: vi.fn(),
  getAnalytics: vi.fn(() => 'ga-instance'),
}

let stored: Record<string, string> = {}

async function load(opts: { prod?: boolean; id?: string; native?: boolean; consent?: 'granted' | 'denied' } = {}) {
  vi.resetModules()
  vi.unstubAllEnvs()
  vi.stubEnv('PROD', opts.prod ?? true)
  vi.stubEnv('DEV', false)
  vi.stubEnv('VITE_FIREBASE_MEASUREMENT_ID', opts.id ?? 'G-TEST')
  stored = opts.consent ? { 'teremu:analytics-consent': opts.consent } : {}
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => stored[k] ?? null,
    setItem: (k: string, v: string) => void (stored[k] = v),
  })
  vi.doMock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => opts.native ?? false } }))
  vi.doMock('./firebase', () => ({ firebaseApp: {} }))
  vi.doMock('firebase/analytics', () => ({ ...ga, isSupported: async () => true }))
  return import('./analytics')
}

/** Calls fire and forget; let the SDK promise and the dispatch settle. */
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  for (const fn of Object.values(ga)) fn.mockClear()
  vi.unstubAllGlobals()
})

describe('analytics', () => {
  it('nothing before sign-in: events are dropped, not queued', async () => {
    const { track } = await load()
    track('screen_view', { screen_name: 'login' })
    await flush()
    expect(ga.getAnalytics).not.toHaveBeenCalled()
  })

  it('a signed-in account reports (consent came with sign-up); sign-out stops it', async () => {
    const { track, identify } = await load()
    identify('u1')
    track('login', { method: 'google' })
    await flush()
    expect(ga.getAnalytics).toHaveBeenCalledTimes(1)
    expect(ga.setUserId).toHaveBeenCalledWith('ga-instance', 'u1')
    expect(ga.logEvent).toHaveBeenCalledWith('ga-instance', 'login', { method: 'google' })

    identify(null)
    track('screen_view', { screen_name: 'login' })
    await flush()
    expect(ga.setUserId).toHaveBeenLastCalledWith('ga-instance', null)
    expect(ga.setAnalyticsCollectionEnabled).toHaveBeenLastCalledWith('ga-instance', false)
    expect(ga.logEvent).toHaveBeenCalledTimes(1)
  })

  it('withdrawing stops collection at once, clears the user id and GA cookies; turning it on resumes', async () => {
    const writes: string[] = []
    vi.stubGlobal('location', { hostname: 'app.teremu.com' })
    vi.stubGlobal('document', {
      get cookie() {
        return '_ga=GA1.1.1; theme=dark; _ga_ABC=GS1.1'
      },
      set cookie(v: string) {
        writes.push(v)
      },
    })
    const { track, identify, setAnalyticsConsent } = await load()
    identify('u1')
    setAnalyticsConsent('denied')
    track('screen_view', { screen_name: 'menu' })
    await flush()
    expect(ga.setUserId).toHaveBeenLastCalledWith('ga-instance', null)
    expect(ga.setAnalyticsCollectionEnabled).toHaveBeenLastCalledWith('ga-instance', false)
    expect(ga.logEvent).not.toHaveBeenCalled()
    expect(stored['teremu:analytics-consent']).toBe('denied')
    // Both GA cookies, on the host and every parent domain; nothing else.
    expect(writes).toContain('_ga=; Max-Age=0; path=/')
    expect(writes).toContain('_ga=; Max-Age=0; path=/; domain=.teremu.com')
    expect(writes).toContain('_ga_ABC=; Max-Age=0; path=/; domain=.app.teremu.com')
    expect(writes.some((w) => w.startsWith('theme='))).toBe(false)
    // On again: the same SDK instance, the same account.
    setAnalyticsConsent('granted')
    track('login', { method: 'google' })
    await flush()
    expect(ga.setAnalyticsCollectionEnabled).toHaveBeenLastCalledWith('ga-instance', true)
    expect(ga.setUserId).toHaveBeenLastCalledWith('ga-instance', 'u1')
    expect(ga.logEvent).toHaveBeenCalledWith('ga-instance', 'login', { method: 'google' })
    expect(ga.getAnalytics).toHaveBeenCalledTimes(1)
  })

  it('a device that turned it off never starts GA, even signed in', async () => {
    const { track, identify } = await load({ consent: 'denied' })
    identify('u1')
    track('login', { method: 'google' })
    await flush()
    expect(ga.getAnalytics).not.toHaveBeenCalled()
  })

  it('never starts GA outside a production build, without a measurement id, or in the native shells', async () => {
    for (const opts of [{ prod: false }, { id: '' }, { native: true }]) {
      const { track, identify, analyticsAvailable } = await load(opts)
      expect(analyticsAvailable).toBe(false)
      identify('u1')
      track('login', { method: 'google' })
      await flush()
      expect(ga.getAnalytics).not.toHaveBeenCalled()
    }
  })
})
