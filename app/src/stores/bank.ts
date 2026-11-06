import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  findSavedMapping,
  mappingSample,
  readBankFile,
  readStatementTable,
  signatureAt,
  type ColumnMapping,
  type ParsedStatement,
} from '@teremu/shared'
import { apiFetch, apiUpload } from '../lib/api'
import { fileHash } from '../lib/batchImport'
import { dateOrderFor, decimalMarkForCurrency } from '../lib/csv'
import {
  bankAccountListSchema,
  bankAccountSchema,
  bankMappingSchema,
  bankNoticeResponseSchema,
  bankReconciliationSchema,
  bankStatementListSchema,
  bankStatementSchema,
} from '../lib/schemas'
import type { BankAccount, BankReconciliation, BankStatement, Currency } from '../lib/types'
import type { BankDismissReason, BankLinkKind, InvoicePaymentMethod } from '@teremu/shared'
import { currentLocale } from '../i18n'
import { useAuthStore } from './auth'
import { useKitchenStore } from './kitchen'

/**
 * Bank statements and their reconciliation (docs/bank-feeds.md).
 * Structured files are read here, on the device (@teremu/shared bank
 * parsers), and wait in `staged` for the preview sheet
 * (BankStatementSheet.vue) — the file never leaves the device, only its
 * normalized rows. A CSV / Excel layout no account knows yet sends its
 * top rows (masked) to POST /bank/mappings once; every row is then read
 * here with that mapping. A PDF is uploaded and comes back read, staged
 * the same way. `recon` is the /bank page and the Pulse card.
 */

/** Which account a statement goes to: an existing one, or a new one. */
export type AccountChoice = { id: string } | { new: { label?: string; last4?: string } }

/** One statement waiting for the owner's confirmation. */
export type Staged =
  /** Norma 43 / OFX: read, ready. */
  | { kind: 'parsed'; key: number; fileName: string; fileHash: string; statement: ParsedStatement }
  /** CSV / Excel: a table and how it reads; `inferred` = the model's mapping, confirmed in the preview and saved. */
  | {
      kind: 'table'
      key: number
      fileName: string
      fileHash: string
      format: 'csv' | 'xlsx' | 'xls_html'
      table: string[][]
      headerRow: number
      signature: string
      mapping: ColumnMapping
      inferred: boolean
    }
  /** Read by a model on the server (a PDF; a photo routed by the classifier): confirm into an account. */
  | { kind: 'read'; key: number; statement: BankStatement }

/** A failed call's error code (`"duplicate_statement"` → duplicate_statement). */
const codeOf = (error: string): string => error.replace(/^"|"$/g, '')

/**
 * Why a PDF the scanner took for a statement was not read as one: for these
 * it is read as a document instead (the invoice path), with a note
 * (docs/bank-feeds.md §The monthly loop, step 2).
 */
export const READ_AS_DOCUMENT = new Set(['noRows', 'aiLimit', 'pdfTooLong', 'pdfTooLarge', 'readerUnavailable'])

/** A queued read is polled this often, this many times (≈ 5 minutes). */
const POLL_MS = 2000
const POLL_TRIES = 150
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const useBankStore = defineStore('bank', () => {
  const auth = useAuthStore()
  const accounts = ref<BankAccount[]>([])
  const statements = ref<BankStatement[]>([])
  const loaded = ref(false)
  const error = ref<string | null>(null)
  const staged = ref<Staged[]>([])
  const recon = ref<BankReconciliation | null>(null)
  const reconLoaded = ref(false)
  const reconError = ref<string | null>(null)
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
    const [read, hash] = await Promise.all([readBankFile(file.name, file), fileHash(file)])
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
    // A layout an account already knows reads with no model call.
    const saved = findSavedMapping(read.table, savedMappings())
    if (saved) {
      staged.value.push({ kind: 'table', key: nextKey++, fileName: file.name, fileHash: hash, format: read.format, table: read.table, ...saved, inferred: false })
      return null
    }
    const res = await apiFetch('/bank/mappings', { method: 'POST', body: JSON.stringify({ format: read.format, rows: mappingSample(read.table) }) }, bankMappingSchema)
    if (!res.ok) return errorKey(res.error)
    const { headerRow, mapping } = res.data
    staged.value.push({
      kind: 'table',
      key: nextKey++,
      fileName: file.name,
      fileHash: hash,
      format: read.format,
      table: read.table,
      headerRow,
      signature: signatureAt(read.table, headerRow),
      mapping,
      inferred: true,
    })
    return null
  }

  /** The statement a staged table yields under its mapping. */
  function readTable(s: Extract<Staged, { kind: 'table' }>): ParsedStatement {
    return readStatementTable(s.table, s, s.mapping, s.format, conventions())
  }

  /**
   * A queued read, until it is read (or fails): the server reads in the
   * background, so the answer is polled. Returns the statement with its
   * rows, or an error key.
   */
  async function untilRead(first: BankStatement): Promise<BankStatement | string> {
    let s = first
    for (let i = 0; s.status === 'reading' && i < POLL_TRIES; i += 1) {
      await sleep(POLL_MS)
      const res = await apiFetch(`/bank/statements/${s.id}`, undefined, bankStatementSchema)
      if (!res.ok) return errorKey(res.error)
      s = res.data
    }
    if (s.status === 'failed') return errorKey(s.error ?? '')
    if (s.status === 'reading') return 'stillReading'
    if (!s.pending) {
      const res = await apiFetch(`/bank/statements/${s.id}`, undefined, bankStatementSchema)
      if (!res.ok) return errorKey(res.error)
      s = res.data
    }
    return s
  }

  /** A PDF statement: the server reads it in the background; it comes back for the preview. */
  async function uploadPdf(file: File): Promise<string | null> {
    const res = await apiUpload('/bank/statements/pdf', file, bankStatementSchema, {
      'Content-Type': 'application/pdf',
      'X-File-Name': encodeURIComponent(file.name),
    })
    if (!res.ok) return errorKey(res.error)
    const read = await untilRead(res.data)
    if (typeof read === 'string') return read
    staged.value.push({ kind: 'read', key: nextKey++, statement: read })
    return null
  }

  /** A read statement from the list (its rows come with GET /:id). */
  async function review(id: string): Promise<string | null> {
    const res = await apiFetch(`/bank/statements/${id}`, undefined, bankStatementSchema)
    if (!res.ok) return errorKey(res.error)
    const read = await untilRead(res.data)
    if (typeof read === 'string') return read
    staged.value.push({ kind: 'read', key: nextKey++, statement: read })
    return null
  }

  /** Save the head of the queue. Returns an error key or null. */
  async function confirm(s: Staged, account: AccountChoice, currency: Currency): Promise<string | null> {
    let res
    if (s.kind === 'read') {
      res = await apiFetch(`/bank/statements/${s.statement.id}/confirm`, { method: 'POST', body: JSON.stringify({ account, currency }) }, bankStatementSchema)
    } else {
      const statement = s.kind === 'parsed' ? s.statement : readTable(s)
      const body = {
        format: statement.format,
        fileName: s.fileName,
        fileHash: s.fileHash,
        account,
        ...(statement.account.number ? { accountNumber: statement.account.number } : {}),
        ...(statement.account.bankCode ? { bankCode: statement.account.bankCode } : {}),
        currency,
        // The owner just confirmed the model's mapping: next month needs no call.
        ...(s.kind === 'table' && s.inferred ? { mapping: { signature: s.signature, columns: s.mapping } } : {}),
        ...(statement.periodFrom ? { periodFrom: statement.periodFrom } : {}),
        ...(statement.periodTo ? { periodTo: statement.periodTo } : {}),
        ...(statement.openingMinor !== undefined ? { openingMinor: statement.openingMinor } : {}),
        ...(statement.closingMinor !== undefined ? { closingMinor: statement.closingMinor } : {}),
        rows: statement.rows,
      }
      res = await apiFetch('/bank/statements', { method: 'POST', body: JSON.stringify(body) }, bankStatementSchema)
    }
    if (!res.ok) return errorKey(res.error)
    drop(s)
    await Promise.all([load(), reconLoaded.value ? loadRecon(recon.value?.month) : Promise.resolve()])
    // The banner may be satisfied now.
    if (auth.profile?.bankStatementDue) void auth.reloadProfile()
    return null
  }

  /** Leave a staged statement unsaved (a read one stays on the server's list). */
  function drop(s: Staged): void {
    staged.value = staged.value.filter((x) => x.key !== s.key)
  }

  async function remove(id: string): Promise<boolean> {
    const res = await apiFetch(`/bank/statements/${id}`, { method: 'DELETE' })
    if (res.ok) await Promise.all([load(), reconLoaded.value ? loadRecon(recon.value?.month) : Promise.resolve()])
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

  // ── Reconciliation ──

  /** One month's lists (the latest month a statement covers by default). */
  async function loadRecon(month?: string): Promise<void> {
    const res = await apiFetch(`/bank/reconciliation${month ? `?month=${month}` : ''}`, undefined, bankReconciliationSchema)
    if (res.ok) recon.value = res.data
    reconError.value = res.ok ? null : res.error
    reconLoaded.value = true
  }

  type Resolve = { action: 'link'; kind: BankLinkKind; id: string } | { action: 'confirm' | 'unlink' | 'reopen' } | { action: 'dismiss'; reason: BankDismissReason }

  /** A person's decision on a movement; the answer is the month re-read. */
  async function resolve(key: string, body: Resolve): Promise<boolean> {
    const month = recon.value?.month
    const res = await apiFetch(`/bank/transactions/${key}/resolve${month ? `?month=${month}` : ''}`, { method: 'POST', body: JSON.stringify(body) }, bankReconciliationSchema)
    if (res.ok) recon.value = res.data
    return res.ok
  }

  /** "Quick expense": the movement filed as an expense through the normal path, linked to it. */
  async function quickExpense(key: string, form: { date: string; amount: number; tag: string; vendorName?: string }): Promise<boolean> {
    const ok = await useKitchenStore().addExpense(form.date, form.amount, form.tag, undefined, form.vendorName, key)
    if (ok) await loadRecon(recon.value?.month)
    return ok
  }

  /** "Paid another way" on an invoice (null undoes it). */
  async function markPaid(invoiceId: string, method: InvoicePaymentMethod | null): Promise<boolean> {
    const res = await apiFetch(`/invoices/${invoiceId}/payment`, { method: 'PUT', body: JSON.stringify({ method }) })
    if (res.ok) await loadRecon(recon.value?.month)
    return res.ok
  }

  /** A location switch: nothing of the previous location stays. */
  function reset(): void {
    accounts.value = []
    statements.value = []
    staged.value = []
    loaded.value = false
    error.value = null
    recon.value = null
    reconLoaded.value = false
    reconError.value = null
  }

  return {
    accounts,
    activeAccounts,
    statements,
    loaded,
    error,
    staged,
    recon,
    reconLoaded,
    reconError,
    reset,
    load,
    stageFile,
    readTable,
    uploadPdf,
    review,
    confirm,
    drop,
    remove,
    updateAccount,
    notice,
    loadRecon,
    resolve,
    quickExpense,
    markPaid,
  }
})

/** An API error → its `bank.error.<key>`. */
function errorKey(error: string): string {
  const code = codeOf(error)
  const known: Record<string, string> = {
    duplicate_statement: 'duplicate',
    account_claimed: 'claimed',
    bank_account_limit: 'accountLimit',
    bank_ai_limit: 'aiLimit',
    currency_mismatch: 'currency',
    account_mismatch: 'mismatch',
    pdf_unreadable: 'pdfUnreadable',
    statement_unreadable: 'noRows',
    pdf_too_long: 'pdfTooLong',
    pdf_too_large: 'pdfTooLarge',
    mapping_failed: 'mappingFailed',
    statement_read_failed: 'readFailed',
    statement_read_timeout: 'readFailed',
    statement_reader_unavailable: 'readerUnavailable',
  }
  return known[code] ?? 'failed'
}
