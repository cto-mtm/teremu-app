import { describe, expect, it } from 'vitest'
import { POS_ERROR_CODES, posError } from './posErrors'
import integrations from '../i18n/locales/components/integrations'

describe('posError', () => {
  it('reads the JSON-quoted code apiFetch hands back', () => {
    expect(posError('"pos_reauth"')).toEqual({ code: 'pos_reauth', action: 'reconnect' })
    expect(posError('"pos_sync_throttled"')).toEqual({ code: 'pos_sync_throttled', action: 'upgrade' })
    expect(posError('"pos_rate_limited"')).toEqual({ code: 'pos_rate_limited', action: null })
  })

  it('never matches by substring: an unknown code is generic', () => {
    expect(posError('"pos_reauth_v2"').code).toBe('generic')
    expect(posError('"internal"').code).toBe('generic')
    expect(posError('{"fieldErrors":{}}').code).toBe('generic')
    expect(posError('Failed to fetch').code).toBe('generic')
    expect(posError('HTTP 502').code).toBe('generic')
  })

  it('has a sentence for every code in both locales', () => {
    for (const code of [...POS_ERROR_CODES, 'generic'] as const) {
      expect(integrations.es.error[code], code).toBeTruthy()
      expect(integrations.en.error[code], code).toBeTruthy()
    }
  })
})
