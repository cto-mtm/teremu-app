import { describe, expect, it } from 'vitest'
import { captureSignupSource, clearSignupSource, getSignupSource, SIGNUP_SOURCE_TTL_MS } from './signupSource'

/** In-memory Storage: the unit tier runs in node, without localStorage. */
function memoryStore(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, String(v)),
  }
}

const at = (href: string) => ({ href }) as Location
const src = (slug: string) => at(`https://app.example.com/?src=${slug}`)
const DAY = 24 * 60 * 60 * 1000
const T0 = Date.UTC(2026, 11, 1)

describe('signupSource', () => {
  it('keeps ?src= trimmed and lower-cased', () => {
    const store = memoryStore()
    captureSignupSource(at('https://app.example.com/?src=%20Instagram:Bio%20'), store)
    expect(getSignupSource(store)).toBe('instagram:bio')
  })

  it('keeps the first value it sees', () => {
    const store = memoryStore()
    captureSignupSource(at('https://app.example.com/?src=partner.acme'), store)
    captureSignupSource(at('https://app.example.com/?src=newsletter'), store)
    expect(getSignupSource(store)).toBe('partner.acme')
  })

  it('drops a value that is not a slug', () => {
    const store = memoryStore()
    captureSignupSource(at('https://app.example.com/?src=%3Cscript%3E'), store)
    captureSignupSource(at('https://app.example.com/?src='), store)
    captureSignupSource(at(`https://app.example.com/?src=${'a'.repeat(65)}`), store)
    expect(getSignupSource(store)).toBeNull()
  })

  it('ignores a landing without ?src=', () => {
    const store = memoryStore()
    captureSignupSource(at('https://app.example.com/pantry?tab=all'), store)
    expect(getSignupSource(store)).toBeNull()
  })

  it('does nothing without storage', () => {
    expect(() => captureSignupSource(at('https://app.example.com/?src=x'), null)).not.toThrow()
    expect(getSignupSource(null)).toBeNull()
    expect(() => clearSignupSource(null)).not.toThrow()
  })

  it('clears the kept value', () => {
    const store = memoryStore()
    captureSignupSource(at('https://app.example.com/?src=ads'), store)
    clearSignupSource(store)
    expect(getSignupSource(store)).toBeNull()
  })

  it('stores the value with the time it arrived', () => {
    const store = memoryStore()
    captureSignupSource(src('p-chef10'), store, T0)
    expect(JSON.parse(store.getItem('teremu.signupSource')!)).toEqual({ value: 'p-chef10', at: T0 })
  })

  it('a partner code replaces a non-partner value that arrived before it', () => {
    const store = memoryStore()
    captureSignupSource(src('instagram:bio'), store, T0)
    captureSignupSource(src('P-Chef10'), store, T0 + DAY)
    expect(getSignupSource(store, T0 + DAY)).toBe('p-chef10')
  })

  it('keeps the first partner code within 90 days, and a non-partner value never replaces it', () => {
    const store = memoryStore()
    captureSignupSource(src('p-first'), store, T0)
    captureSignupSource(src('p-second'), store, T0 + 30 * DAY)
    captureSignupSource(src('newsletter'), store, T0 + 31 * DAY)
    expect(getSignupSource(store, T0 + 31 * DAY)).toBe('p-first')
  })

  it('reads a value older than 90 days as none, and clears it', () => {
    const store = memoryStore()
    captureSignupSource(src('p-old'), store, T0)
    expect(getSignupSource(store, T0 + SIGNUP_SOURCE_TTL_MS)).toBe('p-old')
    expect(getSignupSource(store, T0 + SIGNUP_SOURCE_TTL_MS + 1)).toBeNull()
    expect(store.getItem('teremu.signupSource')).toBeNull()
  })

  it('an expired value is replaced by any new one, partner or not', () => {
    const store = memoryStore()
    captureSignupSource(src('p-old'), store, T0)
    captureSignupSource(src('newsletter'), store, T0 + 91 * DAY)
    expect(getSignupSource(store, T0 + 91 * DAY)).toBe('newsletter')
    captureSignupSource(src('p-new'), store, T0 + 92 * DAY)
    expect(getSignupSource(store, T0 + 92 * DAY)).toBe('p-new')
  })

  it('drops a value stored by an older build (a bare string, age unknown)', () => {
    const store = memoryStore()
    store.setItem('teremu.signupSource', 'p-legacy')
    expect(getSignupSource(store, T0)).toBeNull()
    expect(store.getItem('teremu.signupSource')).toBeNull()
    store.setItem('teremu.signupSource', 'instagram:bio')
    captureSignupSource(src('newsletter'), store, T0)
    expect(getSignupSource(store, T0)).toBe('newsletter')
  })

  it('drops a stored value that is malformed', () => {
    const store = memoryStore()
    store.setItem('teremu.signupSource', JSON.stringify({ value: '<script>', at: T0 }))
    expect(getSignupSource(store, T0)).toBeNull()
    store.setItem('teremu.signupSource', JSON.stringify({ value: 'ads' }))
    expect(getSignupSource(store, T0)).toBeNull()
  })
})
