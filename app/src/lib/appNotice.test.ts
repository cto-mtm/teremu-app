import { describe, expect, it } from 'vitest'
import { bankNoticeActive, lowStockNoticeActive, pickNotice, posNoticeActive } from './appNotice'

const pending = { provider: 'square', questions: 2, sections: 1 }
const pos = (over: Partial<Parameters<typeof posNoticeActive>[0]> = {}) =>
  posNoticeActive({ pending, chrome: true, routeName: 'menu', routeProvider: null, ...over })

describe('pickNotice', () => {
  it('shows at most one notice: the first active one by priority', () => {
    expect(pickNotice({})).toBeNull()
    expect(pickNotice({ posPending: false, bankStatement: false })).toBeNull()
    expect(pickNotice({ bankStatement: true })).toBe('bankStatement')
    expect(pickNotice({ posPending: true })).toBe('posPending')
    // The POS questions decide where every sale lands: they win over the bank reminder.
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
  it('shows on every normal page while GET /me says last month is due for this member', () => {
    expect(bankNoticeActive({ due: true, chrome: true })).toBe(true)
  })

  it('hides when /me says no (no finance:edit, put off, covered, feed-linked) and on chromeless pages', () => {
    expect(bankNoticeActive({ due: false, chrome: true })).toBe(false)
    expect(bankNoticeActive({ due: true, chrome: false })).toBe(false)
  })
})

describe('lowStockNoticeActive', () => {
  it('shows with something about to run out, on normal pages only', () => {
    expect(lowStockNoticeActive({ count: 2, chrome: true })).toBe(true)
    expect(lowStockNoticeActive({ count: 0, chrome: true })).toBe(false)
    expect(lowStockNoticeActive({ count: 2, chrome: false })).toBe(false)
  })

  it('never takes the slot from a notice that needs an answer', () => {
    expect(pickNotice({ lowStock: true })).toBe('lowStock')
    expect(pickNotice({ lowStock: true, bankStatement: true })).toBe('bankStatement')
    expect(pickNotice({ lowStock: true, posPending: true })).toBe('posPending')
  })
})

describe('the POS notice and the bank reminder share the slot', () => {
  const both = (p: { pos: boolean; bank: boolean; chrome?: boolean }) =>
    pickNotice({
      posPending: posNoticeActive({ pending: p.pos ? pending : null, chrome: p.chrome ?? true, routeName: 'pulse', routeProvider: null }),
      bankStatement: bankNoticeActive({ due: p.bank, chrome: p.chrome ?? true }),
    })

  it('POS first; the bank reminder once the POS notice is answered or put off', () => {
    expect(both({ pos: true, bank: true })).toBe('posPending')
    expect(both({ pos: false, bank: true })).toBe('bankStatement')
    expect(both({ pos: true, bank: false })).toBe('posPending')
    expect(both({ pos: false, bank: false })).toBeNull()
  })

  it('the bank reminder takes the slot on the POS review page, where the POS notice steps aside', () => {
    expect(
      pickNotice({
        posPending: posNoticeActive({ pending, chrome: true, routeName: 'pos-links', routeProvider: 'square' }),
        bankStatement: bankNoticeActive({ due: true, chrome: true }),
      }),
    ).toBe('bankStatement')
  })

  it('neither on the scanner, sign-in or the restaurant setup', () => {
    expect(both({ pos: true, bank: true, chrome: false })).toBeNull()
  })
})
