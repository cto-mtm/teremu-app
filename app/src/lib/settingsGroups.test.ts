import { describe, expect, it } from 'vitest'
import { SETTINGS_CARDS } from '@teremu/shared'
import { CARD_GROUP, matchCards, SETTINGS_GROUPS, visibleGroups, type SettingsCardName } from './settingsGroups'

describe('settings groups', () => {
  it('puts every deep-link card in a group, so ?card= always has a tab to open', () => {
    for (const card of SETTINGS_CARDS) expect(SETTINGS_GROUPS).toContain(CARD_GROUP[card])
  })

  it('hides the tabs a member has no card in', () => {
    const member = new Set<SettingsCardName>(['plan', 'language', 'units', 'legal', 'health'])
    expect(visibleGroups((c) => member.has(c))).toEqual(['you', 'plan'])
    expect(visibleGroups(() => true)).toEqual([...SETTINGS_GROUPS])
  })
})

describe('matchCards', () => {
  const texts: Record<string, string> = { tax: 'Impuestos en carta IVA', currency: 'Moneda base', language: 'Idioma' }
  const text = (c: SettingsCardName) => texts[c] ?? ''

  it('is off for an empty query', () => {
    expect(matchCards('  ', text)).toBeNull()
  })

  it('ignores case and accents, and wants every word', () => {
    expect([...(matchCards('IMPUESTOS iva', text) ?? [])]).toEqual(['tax'])
    expect([...(matchCards('moneda', text) ?? [])]).toEqual(['currency'])
    expect([...(matchCards('impuestos moneda', text) ?? [])]).toEqual([])
  })
})
