import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { apiFetch, apiUpload, fetchBlobUrl, writeEpoch, type ApiResult } from '../lib/api'
import { compressReceipt } from '../lib/compress'
import { replaceById } from '../lib/collections'
import { fetchWindow } from '../lib/windowFetch'
import { invoiceListSchema, invoiceSchema } from '../lib/schemas'
import { track } from '../lib/analytics'
import type { ApprovalMoney, Invoice, LineItem, DocType } from '../lib/types'
import type { PayslipFigures, ReviewerTax } from '@teremu/shared'

export const useInvoicesStore = defineStore('invoices', () => {
  const invoices = ref<Invoice[]>([])
  const loading = ref(false)
  /** A list load has completed for this location (ok or not): until then
   * an empty list is "not here yet" — pages hold their empty states. */
  const loaded = ref(false)
  const error = ref<string | null>(null)

  const pending = computed(() =>
    invoices.value.filter((i) => ['processing', 'needs_review', 'failed'].includes(i.status)),
  )
  const triageCount = computed(() => pending.value.length)
  const approved = computed(() => invoices.value.filter((i) => i.status === 'approved'))
  const discarded = computed(() => invoices.value.filter((i) => i.status === 'discarded'))
  /** Documents read one by one from outside the loaded window (refreshOne). */
  const extras = ref(new Map<string, Invoice>())
  const byId = computed(() => new Map([...extras.value, ...invoices.value.map((i) => [i.id, i] as const)]))

  // The list is the heaviest payload in the app (every invoice with its
  // lines — ~220 KB for a real month). Callers that fire together (the
  // shell's boot load + a page's mount) share ONE request, and a page can
  // skip a refetch when the data is still fresh.
  let inFlight: Promise<void> | null = null
  let loadedAt = 0
  // Bumped by reset() (location switch): a load that started for the
  // previous location must neither populate the store nor be shared with
  // the new location's refresh.
  let generation = 0
  // What to load: the list's own window (LIST_DAYS, what Triage and the
  // vendor pages have always had, read until the first page fills) and
  // the chart range's (rangeDays, from useRange — up to 366 for Year,
  // docs/client-feedback-2026-11-plan.md #9). Pages are followed only
  // until the range is covered; widened, never narrowed.
  const LIST_DAYS = 180
  const DAY_MS = 86_400_000
  let rangeDays = 0
  /** True when the history hit the page guard before the range was
   * covered: the charts say so instead of showing a short list as whole. */
  const partial = ref(false)

  /** Make sure the last `days` days are loaded; reloads only to widen. */
  async function ensureDays(days: number): Promise<void> {
    if (days <= rangeDays) return
    rangeDays = days
    if (!loadedAt && !inFlight) return // the first load will use it
    if (inFlight) await inFlight
    return refresh()
  }

  function refresh(opts: { maxAgeMs?: number } = {}): Promise<void> {
    if (inFlight) return inFlight
    if (opts.maxAgeMs !== undefined && loadedAt && Date.now() - loadedAt < opts.maxAgeMs) {
      return Promise.resolve()
    }
    const gen = generation
    inFlight = (async () => {
      loading.value = true
      // Same lost-update guard as kitchen.refresh: an approve/capture that
      // overlapped this load would be undone by its older snapshot, so load
      // again (bounded) until no write moved underneath it.
      let res: Awaited<ReturnType<typeof fetchWindow<Invoice>>>
      for (let attempt = 0; ; attempt += 1) {
        const epoch = writeEpoch()
        const days = Math.max(LIST_DAYS, rangeDays)
        const oldest = Date.now() - rangeDays * DAY_MS
        res = await fetchWindow<Invoice>('/invoices', { days, stop: (last) => last.createdAt < oldest }, invoiceListSchema)
        if (writeEpoch() === epoch || attempt >= 2) break
      }
      if (gen !== generation) return // location switched mid-load: drop it
      if (res.ok) {
        invoices.value = res.data
        partial.value = res.partial
        loadedAt = Date.now()
        error.value = null
      } else {
        error.value = res.error
      }
      loading.value = false
      loaded.value = true
    })().finally(() => {
      if (gen === generation) inFlight = null
    })
    return inFlight
  }

  /**
   * Re-read ONE invoice instead of the list: a scan still processing, or a
   * document outside the loaded window — an expense row links the bill it
   * was approved from, and expenses load 366 days while the list loads
   * 180. One the list does not hold is kept in `extras` (merged into
   * `byId`, never into the list's own views), so the next list refresh
   * does not drop it. 'not_found' = the API answered 404 (deleted, or not
   * this location's); 'error' = anything else (offline, 5xx) — worth a retry.
   */
  async function refreshOne(id: string): Promise<'ok' | 'not_found' | 'error'> {
    const gen = generation
    const res = await apiFetch<Invoice>(`/invoices/${id}`, undefined, invoiceSchema)
    if (gen !== generation) return 'error' // location switched mid-read: drop it
    if (!res.ok) return res.status === 404 ? 'not_found' : 'error'
    if (invoices.value.some((i) => i.id === id)) invoices.value = replaceById(invoices.value, id, res.data)
    else extras.value = new Map(extras.value).set(id, res.data)
    return 'ok'
  }

  /**
   * Continuous capture: compress + POST the photo, get the invoice back
   * in `processing` state immediately. OCR happens server-side in the
   * background — the scanner never blocks between shots.
   */
  async function capture(photo: Blob | HTMLCanvasElement, headers: Record<string, string> = {}): Promise<boolean> {
    return (await uploadDocument([photo], headers)).ok
  }

  /**
   * ONE document — a photo, or a PDF's rendered pages — as ONE invoice:
   * the scanner's upload path, shared by the batch import (#14). A single
   * page is one POST; several open a capture of their own (X-More-Pages →
   * /pages → /complete), never the scanner's open multi-page session, so
   * several can be in flight at once. `headers` carries the file's
   * fingerprint (X-File-Hash) and, for a batch, X-Import-Id / X-File-Name.
   * Never throws.
   */
  async function uploadDocument(
    pages: (Blob | HTMLCanvasElement)[],
    headers: Record<string, string> = {},
  ): Promise<{ ok: true; invoice: Invoice } | { ok: false; error: string }> {
    const fail = (message: string) => {
      error.value = message
      return { ok: false as const, error: message }
    }
    try {
      if (pages.length === 0) return fail('no pages')
      const first = await apiUpload<Invoice>(
        '/invoices',
        await compressReceipt(pages[0]),
        invoiceSchema,
        pages.length > 1 ? { ...headers, 'X-More-Pages': '1' } : headers,
      )
      if (!first.ok) return fail(first.error)
      invoices.value = [first.data, ...invoices.value]
      const source = headers['X-Import-Id'] ? 'import' : 'scanner'
      if (pages.length === 1) {
        track('invoice_uploaded', { pages: 1, source })
        return { ok: true, invoice: first.data }
      }
      const id = first.data.id
      let failed: string | null = null
      for (const page of pages.slice(1)) {
        const res = await apiUpload<{ id: string; pages: number }>(`/invoices/${id}/pages`, await compressReceipt(page))
        if (!res.ok) {
          failed = res.error
          break
        }
      }
      // Close the capture even after a mid-way failure — a partial invoice
      // in Triage beats pages stranded on the server.
      const done = await apiFetch<Invoice>(`/invoices/${id}/complete`, { method: 'PUT' }, invoiceSchema)
      if (done.ok) invoices.value = replaceById(invoices.value, id, done.data)
      if (failed) return fail(failed)
      if (!done.ok) return fail(done.error)
      track('invoice_uploaded', { pages: pages.length, source })
      return { ok: true, invoice: done.data }
    } catch (err) {
      // compressReceipt can reject (encode failure, corrupt file) — a
      // throw here must NEVER escape, or the scanner's upload counter
      // hangs and the operator gets no feedback.
      return fail(err instanceof Error ? err.message : 'capture failed')
    }
  }

  // ── Multi-page capture (one invoice, several photos) ────────────
  // The open session: the first page creates the invoice with an
  // X-More-Pages header (server holds OCR), the rest append pages, and
  // finishMultipage() closes it — one OCR pass over every page.
  const multipageId = ref<string | null>(null)
  const multipageCount = ref(0)

  /** Add a page to the open multi-page invoice (opens one if needed). */
  async function capturePage(photo: Blob | HTMLCanvasElement): Promise<boolean> {
    try {
      const jpeg = await compressReceipt(photo)
      if (!multipageId.value) {
        const res = await apiUpload<Invoice>('/invoices', jpeg, invoiceSchema, { 'X-More-Pages': '1' })
        if (res.ok) {
          invoices.value = [res.data, ...invoices.value]
          multipageId.value = res.data.id
          multipageCount.value = 1
        } else {
          error.value = res.error
        }
        return res.ok
      }
      const res = await apiUpload<{ id: string; pages: number }>(
        `/invoices/${multipageId.value}/pages`,
        jpeg,
      )
      if (res.ok) multipageCount.value = res.data.pages
      else error.value = res.error
      return res.ok
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'capture failed'
      return false
    }
  }

  /** Close the open multi-page invoice — the server OCRs all its pages. */
  async function finishMultipage(): Promise<boolean> {
    const id = multipageId.value
    if (!id) return true
    const pages = multipageCount.value
    multipageId.value = null
    multipageCount.value = 0
    const res = await apiFetch<Invoice>(`/invoices/${id}/complete`, { method: 'PUT' }, invoiceSchema)
    if (res.ok) {
      invoices.value = replaceById(invoices.value, id, res.data)
      track('invoice_uploaded', { pages, source: 'scanner' })
    } else error.value = res.error
    return res.ok
  }

  /** A 409 means the document moved on without this page (approved in
   * another tab or by someone else): reload it so the page shows where it
   * stands. The caller still reports the failure. */
  function resyncOnConflict(id: string, res: ApiResult<unknown>): void {
    if (!res.ok && res.status === 409) void refreshOne(id)
  }

  /**
   * Approve with the reviewed lines. `money` carries the document currency
   * and, for a foreign document, the reviewer's rate decision — the server
   * converts to base and ships base back as the canonical amounts
   * (docs/multi-currency.md); the client never sends base figures.
   */
  async function approve(
    id: string,
    vendorName: string | null,
    invoiceDate: string | null,
    lineItems: LineItem[],
    docType: DocType = 'invoice',
    money: ApprovalMoney = {},
    // The reviewer's corrections to the printed totals block (#7), and the
    // tax they typed when the read found none.
    printed: { total?: number; subtotal?: number; taxes?: ReviewerTax[] } = {},
  ): Promise<boolean> {
    const res = await apiFetch<Invoice>(
      `/invoices/${id}/approve`,
      { method: 'PUT', body: JSON.stringify({ vendorName, invoiceDate, lineItems, docType, ...money, ...printed }) },
      invoiceSchema,
    )
    if (res.ok) invoices.value = replaceById(invoices.value, id, res.data)
    else error.value = res.error
    resyncOnConflict(id, res)
    return res.ok
  }

  /** Divert a non-food bill into a tagged expense (archives the invoice).
   * Same money rule as approve: a foreign bill needs its rate. `header`
   * carries the reviewer's vendor/date corrections. A payslip (#16) sends
   * its reviewed figures: the server files the employer cost (else the
   * gross) under `tag` — the localized Staff tag. */
  async function approveAsExpense(
    id: string,
    tag: string,
    money: ApprovalMoney = {},
    // `taxes`: the tax the reviewer typed for a bill whose read found none.
    header: { vendorName?: string | null; invoiceDate?: string | null; docType?: DocType; taxes?: ReviewerTax[] } = {},
    payslip?: PayslipFigures,
  ): Promise<boolean> {
    const res = await apiFetch<Invoice>(
      `/invoices/${id}/expense`,
      { method: 'PUT', body: JSON.stringify({ tag, ...header, ...money, ...(payslip ? { payslip } : {}) }) },
      invoiceSchema,
    )
    if (res.ok) invoices.value = replaceById(invoices.value, id, res.data)
    else error.value = res.error
    resyncOnConflict(id, res)
    return res.ok
  }

  /** Resolve a delivery-note reconciliation row: link and/or mark handled. */
  async function reconcile(
    id: string,
    patch: { invoiceId?: string | null; handled?: boolean; autoMatchId?: string | null },
  ): Promise<boolean> {
    const res = await apiFetch<Invoice>(
      `/invoices/${id}/reconcile`,
      { method: 'PUT', body: JSON.stringify(patch) },
      invoiceSchema,
    )
    if (res.ok) invoices.value = replaceById(invoices.value, id, res.data)
    else error.value = res.error
    return res.ok
  }

  /**
   * Dismiss a scan from Triage — the junk photos and duplicates that
   * would otherwise sit in the inbox forever showing an error. The
   * document is kept (status `discarded`, out of `pending`), so passing
   * `false` puts it back.
   */
  async function discard(id: string, discarded = true): Promise<boolean> {
    const res = await apiFetch<Invoice>(
      `/invoices/${id}/discard`,
      { method: 'PUT', body: JSON.stringify({ discarded }) },
      invoiceSchema,
    )
    if (res.ok) invoices.value = replaceById(invoices.value, id, res.data)
    else error.value = res.error
    return res.ok
  }

  /** Correct the rate of an approved foreign document: the server
   * restates its base amounts (and the pantry price it set). */
  async function rerate(id: string, rate: number): Promise<boolean> {
    const res = await apiFetch<Invoice>(
      `/invoices/${id}/rate`,
      { method: 'PUT', body: JSON.stringify({ rate }) },
      invoiceSchema,
    )
    if (res.ok) invoices.value = replaceById(invoices.value, id, res.data)
    else error.value = res.error
    return res.ok
  }

  /** Read a document again; `asInvoice`: the owner says the bank statement the classifier saw is not one. */
  async function reprocess(id: string, asInvoice = false): Promise<boolean> {
    const res = await apiFetch<Invoice>(
      `/invoices/${id}/reprocess`,
      { method: 'POST', ...(asInvoice ? { body: JSON.stringify({ asInvoice: true }) } : {}) },
      invoiceSchema,
    )
    if (res.ok) invoices.value = replaceById(invoices.value, id, res.data)
    else error.value = res.error
    resyncOnConflict(id, res)
    return res.ok
  }

  // ── Triage thumbnails (#10) ─────────────────────────────────────
  // One blob: URL per invoice for the store's lifetime, so the list never
  // refetches on re-render or when a card scrolls back into view. Not
  // reactive on purpose: each card awaits its own entry. A failed fetch is
  // forgotten after a minute, so a later look retries it.
  const thumbs = new Map<string, Promise<string | null>>()
  const THUMB_RETRY_MS = 60_000

  /** The invoice's thumbnail as a blob: URL, or null (none / not yet). */
  function thumbUrl(id: string): Promise<string | null> {
    const hit = thumbs.get(id)
    if (hit) return hit
    const gen = generation
    const p = fetchBlobUrl(`/invoices/${id}/thumb`).then((url) => {
      // A location switch mid-fetch: reset() already emptied the cache.
      if (gen !== generation) {
        if (url) URL.revokeObjectURL(url)
        return null
      }
      if (!url) setTimeout(() => thumbs.get(id) === p && thumbs.delete(id), THUMB_RETRY_MS)
      return url
    })
    thumbs.set(id, p)
    return p
  }

  function clearThumbs(): void {
    for (const p of thumbs.values()) void p.then((url) => url && URL.revokeObjectURL(url))
    thumbs.clear()
  }

  /** Clear location-scoped data — called on switchLocation, see kitchen.ts. */
  function reset(): void {
    clearThumbs()
    generation += 1
    inFlight = null
    loading.value = false
    loaded.value = false
    invoices.value = []
    extras.value = new Map()
    loadedAt = 0
    // rangeDays stays: it follows the range tabs, not the location.
    partial.value = false
    error.value = null
    multipageId.value = null
    multipageCount.value = 0
  }

  return {
    invoices,
    loading,
    loaded,
    error,
    pending,
    triageCount,
    approved,
    discarded,
    byId,
    refresh,
    ensureDays,
    partial,
    refreshOne,
    reset,
    capture,
    uploadDocument,
    multipageId,
    multipageCount,
    capturePage,
    finishMultipage,
    approve,
    approveAsExpense,
    reconcile,
    discard,
    rerate,
    reprocess,
    thumbUrl,
  }
})
