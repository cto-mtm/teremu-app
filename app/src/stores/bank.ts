import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  readBankFile,
  readStatementTable,
  type ColumnMapping,
  type ParsedStatement,
  type TableLayout,
} from '@teremu/shared'
import { apiFetch, apiUpload } from '../lib/api'
import { fileHash } from '../lib/batchImport'
import { dateOrderFor, decimalMarkForCurrency } from '../lib/csv'
import { bankAccountListSchema, bankAccountSchema, bankNoticeResponseSchema, bankStatementListSchema, bankStatementSchema } from '../lib/schemas'
import type { BankAccount, BankStatement, Currency } from '../lib/types'
import { currentLocale } from '../i18n'
import { useAuthStore } from './auth'

/**
 * Bank statements, Phase 1a (docs/bank-feeds.md). Structured files are
 * read here, on the device (@teremu/shared bank parsers), and wait in
 * `staged` for the preview sheet (BankStatementSheet.vue) — the file never
 * leaves the device, only its normalized rows. A PDF statement is uploaded
 * and comes back in review, staged the same way.
 */

/** Which account a statement goes to: an existing one, or a new one. */
export type AccountChoice = { id: string } | { new: { label?: string; last4?: string } }

/** One statement waiting for the owner's confirmation. */
export type Staged =
  /** Norma 43 / OFX: read, ready. */
  | { kind: 'parsed'; key: number; fileName: string; fileHash: string; statement: ParsedStatement }
  /** CSV / Excel: a table; `mapping` is the preset's or a saved one, null = the mapper decides. */
  | { kind: 'table'; key: number; fileName: string; fileHash: string; format: 'csv' | 'xlsx' | 'xls_html'; table: string[][]; layout: TableLayout }
  /** A PDF the server read: confirm into an account. */
  | { kind: 'pdf'; key: number; statement: BankStatement }

/** A failed call's error code (`"duplicate_statement"` → duplicate_statement). */
const codeOf = (error: string): string => error.replace(/^"|"$/g, '')

export const useBankStore = defineStore('bank', () => {
  const auth = useAuthStore()
  const accounts = ref<BankAccount[]>([])
  const statements = ref<BankStatement[]>([])
  const loaded = ref(false)
  const error = ref<string | null>(null)
  const staged = ref<Staged[]>([])
  let nextKey = 1

  const activeAccounts = computed(() => accounts.value.filter((a) => a.status === 'active'))

  /** Reading conventions when a file doesn't settle them: the restaurant's. */
  const conventions = () => ({
    dateOrder: auth.profile?.countryProfile?.dateOrder ?? dateOrderFor(currentLocale()),
    decimal: decimalMarkForCurrency(auth.profile?.currency),
  })

  async function load(): Promise<void> {
    const [a, s] = await Promise.all([
      apiFetch('/bank/accounts', undefined, bankAccountListSchema),
      apiFetch('/bank/statements', undefined, bankStatementListSchema),
    ])
    if (a.ok) accounts.value = a.data
    if (s.ok) statements.value = s.data
    error.value = !a.ok ? a.error : !s.ok ? s.error : null
    loaded.value = true
  }

  /** Every mapping the accounts saved, by header signature. */
  const savedMappings = (): Record<string, ColumnMapping> =>
    Object.assign({}, ...accounts.value.map((a) => a.mappings as Record<string, ColumnMapping>))

  /**
   * A picked or shared file that is not a photo or a PDF: read it as a bank
   * statement and stage it for the preview. Returns an error code
   * (`bank.error.<code>`) or null.
   */
  async function stageFile(file: File): Promise<string | null> {
    if (!loaded.value) await load()
    const [read, hash] = await Promise.all([readBankFile(file.name, file, savedMappings()), fileHash(file)])
    if (!hash) return 'unreadable'
    if (read.kind === 'error') return read.reason
    if (read.kind === 'statements') {
      const usable = read.statements.filter((s) => s.rows.length > 0)
      if (!usable.length) return 'noRows'
      // A multi-account Norma 43: one preview per account, in file order.
      // "Already uploaded" is by file hash, so each account block after the
      // first carries the hash of (file hash, its index).
      for (const [i, statement] of usable.entries()) {
        const blockHash = i === 0 ? hash : await fileHash(new Blob([`${hash}:${i}`]))
        if (!blockHash) return 'unreadable'
        staged.value.push({ kind: 'parsed', key: nextKey++, fileName: file.name, fileHash: blockHash, statement })
      }
      return null
    }
    staged.value.push({ kind: 'table', key: nextKey++, fileName: file.name, fileHash: hash, format: read.format, table: read.table, layout: read.layout })
    return null
  }

  /** The statement a table yields under a mapping. */
  function readTable(s: Extract<Staged, { kind: 'table' }>, mapping: ColumnMapping): ParsedStatement {
    return readStatementTable(s.table, s.layout, mapping, s.format, conventions())
  }

  /** A PDF statement: the server reads it and it comes back in review. */
  async function uploadPdf(file: File): Promise<string | null> {
    const res = await apiUpload('/bank/statements/pdf', file, bankStatementSchema, {
      'Content-Type': 'application/pdf',
      'X-File-Name': encodeURIComponent(file.name),
    })
    if (!res.ok) return errorKey(res.error)
    staged.value.push({ kind: 'pdf', key: nextKey++, statement: res.data })
    return null
  }

  /** A PDF in review from the statement list (its rows come with GET /:id). */
  async function review(id: string): Promise<string | null> {
    const res = await apiFetch(`/bank/statements/${id}`, undefined, bankStatementSchema)
    if (!res.ok) return errorKey(res.error)
    staged.value.push({ kind: 'pdf', key: nextKey++, statement: res.data })
    return null
  }

  /** Save the head of the queue. Returns an error key or null. */
  async function confirm(
    s: Staged,
    account: AccountChoice,
    currency: Currency,
    table?: { statement: ParsedStatement; mapping: ColumnMapping; saveMapping: boolean },
  ): Promise<string | null> {
    let res
    if (s.kind === 'pdf') {
      res = await apiFetch(`/bank/statements/${s.statement.id}/confirm`, { method: 'POST', body: JSON.stringify({ account, currency }) }, bankStatementSchema)
    } else {
      const statement = s.kind === 'parsed' ? s.statement : table!.statement
      const body = {
        format: statement.format,
        fileName: s.fileName,
        fileHash: s.fileHash,
        account,
        ...(statement.account.number ? { accountNumber: statement.account.number } : {}),
        ...(statement.account.bankCode ? { bankCode: statement.account.bankCode } : {}),
        currency,
        ...(statement.presetId ? { presetId: statement.presetId } : {}),
        ...(s.kind === 'table' && table?.saveMapping && statement.signature ? { mapping: { signature: statement.signature, columns: table.mapping } } : {}),
        ...(statement.periodFrom ? { periodFrom: statement.periodFrom } : {}),
        ...(statement.periodTo ? { periodTo: statement.periodTo } : {}),
        ...(statement.openingMinor !== undefined ? { openingMinor: statement.openingMinor } : {}),
        ...(statement.closingMinor !== undefined ? { closingMinor: statement.closingMinor } : {}),
        integrity: statement.integrity,
        rows: statement.rows,
      }
      res = await apiFetch('/bank/statements', { method: 'POST', body: JSON.stringify(body) }, bankStatementSchema)
    }
    if (!res.ok) return errorKey(res.error)
    drop(s)
    await load()
    // The banner may be satisfied now.
    if (auth.profile?.bankStatementDue) void auth.reloadProfile()
    return null
  }

  /** Leave a staged statement unsaved (a PDF in review stays on the server's list). */
  function drop(s: Staged): void {
    staged.value = staged.value.filter((x) => x.key !== s.key)
  }

  async function remove(id: string): Promise<boolean> {
    const res = await apiFetch(`/bank/statements/${id}`, { method: 'DELETE' })
    if (res.ok) await load()
    return res.ok
  }

  async function updateAccount(id: string, patch: { label?: string; status?: 'active' | 'archived' }): Promise<boolean> {
    const res = await apiFetch(`/bank/accounts/${id}`, { method: 'PUT', body: JSON.stringify(patch) }, bankAccountSchema)
    if (res.ok) accounts.value = accounts.value.map((a) => (a.id === id ? res.data : a))
    return res.ok
  }

  /** The banner's "remind me in 3 days" / "not this month". */
  async function notice(action: 'snooze' | 'dismiss'): Promise<void> {
    const due = auth.profile?.bankStatementDue
    if (!due || !auth.profile) return
    const res = await apiFetch('/me/notices/bank-statement', { method: 'PUT', body: JSON.stringify({ period: due.period, action }) }, bankNoticeResponseSchema)
    auth.profile = { ...auth.profile, bankStatementDue: res.ok ? (res.data.bankStatementDue ?? null) : null }
  }

  /** A location switch: nothing of the previous location stays. */
  function reset(): void {
    accounts.value = []
    statements.value = []
    staged.value = []
    loaded.value = false
    error.value = null
  }

  return { accounts, activeAccounts, statements, loaded, error, staged, reset, load, stageFile, readTable, uploadPdf, review, confirm, drop, remove, updateAccount, notice }
})

/** An API error → its `bank.error.<key>`. */
function errorKey(error: string): string {
  const code = codeOf(error)
  const known: Record<string, string> = {
    duplicate_statement: 'duplicate',
    account_claimed: 'claimed',
    bank_account_limit: 'accountLimit',
    bank_pdf_limit: 'pdfLimit',
    currency_mismatch: 'currency',
    account_mismatch: 'mismatch',
    pdf_unreadable: 'pdfUnreadable',
    statement_unreadable: 'noRows',
    pdf_too_long: 'pdfTooLong',
  }
  return known[code] ?? 'failed'
}
