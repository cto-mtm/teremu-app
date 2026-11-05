import { describe, expect, it } from 'vitest'
import { appRoot } from './pwa'

// The service worker must register at the app root on every route: a
// relative './sw.js' on /triage/:id fetched /triage/sw.js (index.html).
describe('appRoot', () => {
  it('a relative build base (Capacitor) means the origin root', () => {
    expect(appRoot('./')).toBe('/')
    expect(appRoot('')).toBe('/')
  })
  it('keeps an absolute base, with a trailing slash', () => {
    expect(appRoot('/')).toBe('/')
    expect(appRoot('/app')).toBe('/app/')
    expect(appRoot('/app/')).toBe('/app/')
  })
})
