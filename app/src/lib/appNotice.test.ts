import { describe, expect, it } from 'vitest'
import { bankNoticeActive, pickNotice, posNoticeActive } from './appNotice'

const pending = { provider: 'square', questions: 2, sections: 1 }
const pos = (over: Partial<Parameters<typeof posNoticeActive>[0]> = {}) =>
  posNoticeActive({ pending, chrome: true, routeName: 'menu', routeProvider: null, ...over })

describe('pickNotice', () => {
  it('shows at most one notice: the first active one by priority', () => {
    expect(pickNotice({})).toBeNull()
    expect(pickNotice({ posPending: false, bankStatement: false })).toBeNull()
    expect(pickNotice({ bankStatement: true })).toBe('bankStatement')
    expect(pickNotice({ posPending: true })).toBe('posPending')
    // The POS questions decide where every sale lands: they win over the bank banner.
    expect(pickNotice({ posPending: true, bankStatement: true })).toBe('posPending')
  })
})

describe('posNoticeActive', () => {
  it('shows what GET /me says waits for this member', () => {
    expect(pos()).toBe(true)
    expect(pos({ pending: { ...pending, questions: 0 } })).toBe(true)
    expect(pos({ pending: { ...pending, sections: 0 } })).toBe(true)
  })

  it('hides with nothing to confirm, or when /me says no (no perms, put off for today)', () => {
    expect(pos({ pending: null })).toBe(false)
    expect(pos({ pending: undefined })).toBe(false)
    expect(pos({ pending: { ...pending, questions: 0, sections: 0 } })).toBe(false)
  })

  it('hides on the review page it points to, not on another provider\'s', () => {
    expect(pos({ routeName: 'pos-links', routeProvider: 'square' })).toBe(false)
    expect(pos({ routeName: 'pos-links', routeProvider: 'toast' })).toBe(true)
    expect(pos({ routeName: 'settings' })).toBe(true)
  })

  it('hides on chromeless and focused pages (scanner, sign-in, setup)', () => {
    expect(pos({ chrome: false })).toBe(false)
  })
})

describe('bankNoticeActive', () => {
  it('competes only on Pulse, where the banner is rendered', () => {
    expect(bankNoticeActive({ due: true, routeName: 'pulse' })).toBe(true)
    expect(bankNoticeActive({ due: true, routeName: 'menu' })).toBe(false)
    expect(bankNoticeActive({ due: false, routeName: 'pulse' })).toBe(false)
  })
})
