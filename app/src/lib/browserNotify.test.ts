import { describe, expect, it } from 'vitest'
import { EMPTY_NOTIFY, isNotifyMessage, markSent, parseNotify, shouldNotify } from './browserNotify'

const on = { ...EMPTY_NOTIFY, enabled: true }

describe('shouldNotify', () => {
  it('is off until the person turns it on, and never while they are looking at the app', () => {
    expect(shouldNotify(EMPTY_NOTIFY, 'lowStock', 'Tomate se acaba', '2026-11-10', true)).toBe(false)
    expect(shouldNotify(on, 'lowStock', 'Tomate se acaba', '2026-11-10', false)).toBe(false)
    expect(shouldNotify(on, 'lowStock', 'Tomate se acaba', '2026-11-10', true)).toBe(true)
  })

  it('raises a notice once a day, again when it changes or tomorrow', () => {
    const sent = markSent(on, 'lowStock', 'Tomate se acaba', '2026-11-10')
    expect(shouldNotify(sent, 'lowStock', 'Tomate se acaba', '2026-11-10', true)).toBe(false)
    expect(shouldNotify(sent, 'lowStock', 'Tomate y Aceite se acaban', '2026-11-10', true)).toBe(true)
    expect(shouldNotify(sent, 'lowStock', 'Tomate se acaba', '2026-11-11', true)).toBe(true)
    // Another notice is independent.
    expect(shouldNotify(sent, 'bankStatement', 'Sube el extracto', '2026-11-10', true)).toBe(true)
  })
})

describe('parseNotify', () => {
  it('reads what it wrote and treats anything else as off', () => {
    const sent = markSent(on, 'posPending', 'x', '2026-11-10')
    expect(parseNotify(JSON.stringify(sent))).toEqual(sent)
    expect(parseNotify(null)).toEqual(EMPTY_NOTIFY)
    expect(parseNotify('{nope')).toEqual(EMPTY_NOTIFY)
    expect(parseNotify('{"enabled":"yes","sent":{"a":1,"b":"ok"}}')).toEqual({ enabled: false, sent: { b: 'ok' } })
  })
})

describe('isNotifyMessage', () => {
  it("accepts the worker's two messages and refuses an off-site URL", () => {
    expect(isNotifyMessage({ type: 'teremu-notify-open', id: 'lowStock', url: '/pantry?sheet=grocery' })).toBe(true)
    expect(isNotifyMessage({ type: 'teremu-notify-later', id: 'lowStock' })).toBe(true)
    expect(isNotifyMessage({ type: 'teremu-notify-open', id: 'lowStock', url: 'https://evil.test/' })).toBe(false)
    expect(isNotifyMessage({ type: 'teremu-notify-open', id: 'lowStock', url: '//evil.test/' })).toBe(false)
    expect(isNotifyMessage({ type: 'other', id: 'x' })).toBe(false)
    expect(isNotifyMessage(null)).toBe(false)
  })
})
