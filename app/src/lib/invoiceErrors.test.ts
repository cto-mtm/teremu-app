import { describe, expect, it } from 'vitest'
import { failedMessageKey, isRoutedStatement } from './invoiceErrors'

describe('failedMessageKey', () => {
  it('maps every known failure, and anything else to a retryable processing error', () => {
    expect(failedMessageKey('unreadable')).toBe('triage.failedUnreadable')
    expect(failedMessageKey('bank_statement_expired')).toBe('triage.failedBankStatementExpired')
    expect(failedMessageKey('processing')).toBe('triage.failedProcessing')
    expect(failedMessageKey(null)).toBe('triage.failedProcessing')
  })
  it('knows a document routed to the statement reader', () => {
    expect(isRoutedStatement('bank_statement_limit')).toBe(true)
    expect(isRoutedStatement('unreadable')).toBe(false)
  })
})
