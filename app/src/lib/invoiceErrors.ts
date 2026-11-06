/**
 * Why a document in Triage is `failed` (its `error` code, written by the
 * pipeline, email ingestion or the bank statement routing) → the
 * `triage.*` sentence the card and the detail page show. Unknown codes
 * read as a processing error the owner can retry.
 */
const FAILED_KEYS: Record<string, string> = {
  unreadable: 'triage.failedUnreadable',
  not_a_document: 'triage.failedNotDocument',
  fetch_failed: 'triage.failedFetch',
  bank_statement: 'triage.failedBankStatement',
  bank_statement_limit: 'triage.failedBankStatementLimit',
  bank_statement_expired: 'triage.failedBankStatementExpired',
}

export const failedMessageKey = (error: string | null | undefined): string => FAILED_KEYS[error ?? ''] ?? 'triage.failedProcessing'

/** The classifier sent this document to the bank statement reader (docs/bank-feeds.md). */
export const isRoutedStatement = (error: string | null | undefined): boolean => !!error?.startsWith('bank_statement')
