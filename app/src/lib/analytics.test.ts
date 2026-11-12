import { beforeEach, describe, expect, it, vi } from 'vitest'

// Pins when GA4 reports: production web builds with a measurement id only.
// The module decides at import time, so each case re-imports it under
// different env / platform mocks.

const ga = { logEvent: vi.fn(), setUserId: vi.fn(), getAnalytics: vi.fn(() => 'ga-instance') }

async function load(opts: { prod?: boolean; id?: string; native?: boolean } = {}) {
  vi.resetModules()
  vi.unstubAllEnvs()
  vi.stubEnv('PROD', opts.prod ?? true)
  vi.stubEnv('DEV', false)
  vi.stubEnv('VITE_FIREBASE_MEASUREMENT_ID', opts.id ?? 'G-TEST')
  vi.doMock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => opts.native ?? false } }))
  vi.doMock('./firebase', () => ({ firebaseApp: {} }))
  vi.doMock('firebase/analytics', () => ({ ...ga, isSupported: async () => true }))
  return import('./analytics')
}

/** Calls fire and forget; let the SDK promise and the dispatch settle. */
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  for (const fn of Object.values(ga)) fn.mockClear()
})

describe('analytics', () => {
  it('sends events and the uid in a production web build', async () => {
    const { track, identify } = await load()
    track('screen_view', { screen_name: 'menu' })
    identify('u1')
    identify(null)
    await flush()
    expect(ga.logEvent).toHaveBeenCalledWith('ga-instance', 'screen_view', { screen_name: 'menu' })
    expect(ga.setUserId).toHaveBeenNthCalledWith(1, 'ga-instance', 'u1')
    expect(ga.setUserId).toHaveBeenNthCalledWith(2, 'ga-instance', null)
  })

  it('never starts GA outside a production build', async () => {
    const { track } = await load({ prod: false })
    track('login', { method: 'google' })
    await flush()
    expect(ga.getAnalytics).not.toHaveBeenCalled()
    expect(ga.logEvent).not.toHaveBeenCalled()
  })

  it('never starts GA without a measurement id', async () => {
    const { track } = await load({ id: '' })
    track('login', { method: 'google' })
    await flush()
    expect(ga.getAnalytics).not.toHaveBeenCalled()
  })

  it('never starts GA in the native shells (no app stream yet)', async () => {
    const { track } = await load({ native: true })
    track('login', { method: 'google' })
    await flush()
    expect(ga.getAnalytics).not.toHaveBeenCalled()
  })
})
