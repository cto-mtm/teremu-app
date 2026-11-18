<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { currencyLabel, formatMoney } from '../i18n'
import { useInvoicesStore } from '../stores/invoices'
import { useKitchenStore } from '../stores/kitchen'
import CurrencyConfirmSheet from '../components/CurrencyConfirmSheet.vue'
import { useAuthStore } from '../stores/auth'
import { todayFor } from '../lib/dates'
import { useSettingsStore } from '../stores/settings'
import { apiFetch, fetchBlobUrl } from '../lib/api'
import { previewBase } from '../lib/money'
import { CURRENCIES, DEFAULT_CURRENCY, hasTaxBlock, invoiceTextSchema, isRateTaxKind, keepsTaxBlock } from '../lib/schemas'
import type { ApprovalMoney, Currency, FxDecision, LineItem, Unit, DocType } from '../lib/types'
import BaseButton from '../components/BaseButton.vue'
import LinkToIngredientSheet from '../components/LinkToIngredientSheet.vue'
import ImageLightbox from '../components/ImageLightbox.vue'
import { useZoomPan } from '../composables/useZoomPan'
import { useTaxIdLabel } from '../composables/useTaxIdLabel'
import { ingredientResolver, suggestIngredients } from '../lib/domain'
import { isPayslipPeriod, payslipAmount, STAFF_TAG, withReviewerTaxes, type Locale, type PayslipFigures, type ReviewerTax, type TaxKind } from '@teremu/shared'
import { payrollTitle } from '../lib/payroll'
import { failedMessageKey, isRoutedStatement } from '../lib/invoiceErrors'
import AppIcon from '../components/AppIcon.vue'

/**
 * Side-by-side review: the receipt image next to the AI transcription.
 * Tap any field to fix an OCR misread, then approve the whole invoice
 * in one action. HERO TARGET of the Triage-card transition.
 *
 * Money (docs/multi-currency.md): this is the ONE screen that works on
 * a document's PRINTED amounts in its own currency — before approval no
 * rate exists. A foreign document gets a rate picker (printed on the
 * document, or manual); the server converts and freezes. Once approved,
 * the wire amounts are base and the printed figures sit under `printed`.
 */
const { t, n, d, locale } = useI18n()
const route = useRoute()
const router = useRouter()
const store = useInvoicesStore()

const invoiceId = computed(() => String(route.params.id))
const invoice = computed(() => store.byId.get(invoiceId.value))
// A deep link to a document outside the loaded list (an old expense's
// bill) is fetched on its own once the list has loaded without it.
// 'not_found' / 'error' = that read's outcome (the page says which).
const lookup = ref<'ok' | 'not_found' | 'error'>('ok')
async function lookUp(id: string): Promise<void> {
  lookup.value = 'ok'
  const outcome = await store.refreshOne(id)
  if (id === invoiceId.value) lookup.value = outcome
}
watch(
  [invoiceId, () => store.loaded, () => store.loading],
  ([id, loaded, loading]) => {
    lookup.value = 'ok'
    if (loaded && !loading && !store.byId.has(id)) void lookUp(id)
  },
  { immediate: true },
)
// The vendor was named by its tax id (#8): show what the page printed.
const taxIdLabel = useTaxIdLabel()
const settings = useSettingsStore()
const auth = useAuthStore()
const canEdit = computed(() => auth.can('triage', 'edit'))
// Approved documents open as a read-only receipt view: the original
// photo plus the recorded line items, no editing affordances.
const readonly = computed(() => invoice.value?.status === 'approved')

/** Preferred-system units, plus whatever unit OCR already assigned. */
function unitOptions(line: LineItem): Unit[] {
  const choices = settings.unitChoices
  return choices.includes(line.unit) ? choices : [line.unit, ...choices]
}

const vendorName = ref('')
const invoiceDate = ref('')
const docType = ref<DocType>('invoice')
// A payslip / payroll summary (#16): figures instead of lines, approved as
// ONE Staff expense for the employer cost. Nothing per-employee exists.
const isPayslip = computed(() => docType.value === 'payslip')
const lines = ref<LineItem[]>([])
const busy = ref(false)
const retrying = ref(false)

// ── Currency & rate (the document's, while it is being reviewed) ─────
const base = computed<Currency>(() => auth.profile?.currency ?? DEFAULT_CURRENCY)
const docCurrency = ref<Currency>(DEFAULT_CURRENCY)
const foreign = computed(() => docCurrency.value !== base.value)
const priced = computed(() =>
  isPayslip.value ? slipAmount.value > 0 : lines.value.some((l) => l.unitPrice > 0 || l.total > 0),
)
const needsRate = computed(() => foreign.value && priced.value)
type RateSource = Extract<FxDecision['source'], 'printed' | 'manual'>
const rateSource = ref<RateSource>('manual')
const rateInput = ref('')
const rate = computed(() => {
  const v = Number(String(rateInput.value).replace(',', '.'))
  return Number.isFinite(v) && v > 0 ? v : 0
})
function pickRate(source: RateSource): void {
  rateSource.value = source
  if (source === 'printed' && invoice.value?.printedFxRate) rateInput.value = String(invoice.value.printedFxRate)
}
/** The reviewer's decision as the API wants it (absent when not needed). */
const money = computed<ApprovalMoney>(() => ({
  currency: docCurrency.value,
  ...(needsRate.value && rate.value > 0
    ? { fx: { rate: rate.value, source: rateSource.value, asOf: invoiceDate.value || todayFor(auth.profile?.timezone) } }
    : {}),
}))

/** Amounts formatted in a given currency — the document's while editing,
 * base once approved (the wire is base then). */
const fmt = (value: number, currency: Currency) => formatMoney(value, currency)
const canonicalCurrency = computed<Currency>(() =>
  readonly.value ? (invoice.value?.fx ? base.value : (invoice.value?.currency ?? base.value)) : docCurrency.value,
)
// Read-only toggle: flip a converted document between base and printed.
const showPrinted = ref(false)

// ── Change the rate of an approved document (always the reviewer's) ──
const rerating = ref(false)
const rerateInput = ref('')
const rerateBusy = ref(false)
function startRerate(): void {
  rerateInput.value = invoice.value?.fx ? String(invoice.value.fx.rate) : ''
  rerating.value = true
}
async function saveRerate(): Promise<void> {
  const value = Number(String(rerateInput.value).replace(',', '.'))
  if (!(value > 0) || !invoice.value) return
  rerateBusy.value = true
  const ok = await store.rerate(invoice.value.id, value)
  rerateBusy.value = false
  if (!ok) return alert(t('triage.detail.fx.changeFailed'))
  rerating.value = false
  void kitchen.refresh() // the pantry price this invoice set moved too
}
function shownLine(i: number, line: LineItem): { unitPrice: number; total: number; currency: Currency } {
  const inv = invoice.value
  if (showPrinted.value && inv?.printed && inv.currency) {
    const p = inv.printed.lineItems[i]
    if (p) return { unitPrice: p.unitPrice, total: p.total, currency: inv.currency }
  }
  return { unitPrice: line.unitPrice, total: line.total, currency: canonicalCurrency.value }
}

// ── Approve as (non-food) expense ───────────────────────────────
const kitchen = useKitchenStore()
const showExpenseForm = ref(false)
const expenseTag = ref('')
const expenseBusy = ref(false)

async function confirmAsExpense(): Promise<void> {
  if (confirmCurrencyFirst(confirmAsExpense)) return
  if (foreign.value && rate.value <= 0) {
    alert(t('triage.detail.fx.required'))
    return
  }
  expenseBusy.value = true
  const ok = await store.approveAsExpense(
    invoiceId.value,
    expenseTag.value.trim(),
    {
      currency: docCurrency.value,
      ...(foreign.value ? { fx: money.value.fx ?? { rate: rate.value, source: rateSource.value, asOf: invoiceDate.value || todayFor(auth.profile?.timezone) } } : {}),
    },
    // The header edits count here too, same as a food approval — and the
    // type the reviewer set (a payslip re-typed as a bill drops its figures),
    // and the tax they typed when the read found none (for the Pulse card).
    {
      vendorName: vendorName.value.trim() || null,
      invoiceDate: invoiceDate.value || null,
      docType: docType.value,
      ...(reviewer.value.taxes ? { taxes: reviewer.value.taxes } : {}),
    },
  )
  expenseBusy.value = false
  if (ok) {
    afterFirstApproval()
    void kitchen.refresh() // the new expense entry
    void router.push('/triage')
  } else {
    alert(t('triage.detail.asExpenseFailed'))
  }
}

// ── Payslip review (#16): the figures, editable; no line table ──
// Inputs hold what the person typed (number inputs hand back a number or
// ''), parsed into the figures the API stores.
type SlipField = 'employeeCount' | 'gross' | 'netPaid' | 'employerCost'
const slip = ref<{ period: string } & Record<SlipField, string | number>>({
  period: '',
  employeeCount: '',
  gross: '',
  netPaid: '',
  employerCost: '',
})
const slipNumber = (v: string | number): number | null => {
  if (v === '' || v == null) return null
  const x = typeof v === 'number' ? v : Number(String(v).replace(',', '.'))
  return Number.isFinite(x) && x >= 0 ? x : null
}
const slipFigures = computed<PayslipFigures>(() => {
  const count = slipNumber(slip.value.employeeCount)
  return {
    period: isPayslipPeriod(slip.value.period) ? slip.value.period : null,
    employeeCount: count == null ? null : Math.round(count),
    gross: slipNumber(slip.value.gross),
    netPaid: slipNumber(slip.value.netPaid),
    employerCost: slipNumber(slip.value.employerCost),
  }
})
const slipAmount = computed(() => payslipAmount(slipFigures.value))
const slipHasCost = computed(() => (slipFigures.value.employerCost ?? 0) > 0)
/** "Nóminas · octubre de 2026" — the card and the header (paired hero). */
const slipTitle = (period: string | null | undefined): string => payrollTitle(t, d, period)
/** The tag a payslip files under, in the reviewer's language. */
const staffTag = computed(() => STAFF_TAG[locale.value as Locale] ?? STAFF_TAG.es)
const slipView = computed(() => invoice.value?.payslip ?? null)

async function approvePayslip(): Promise<void> {
  if (confirmCurrencyFirst(approvePayslip)) return
  if (needsRate.value && rate.value <= 0) {
    alert(t('triage.detail.fx.required'))
    return
  }
  busy.value = true
  const ok = await store.approveAsExpense(
    invoiceId.value,
    staffTag.value,
    { currency: docCurrency.value, ...(money.value.fx ? { fx: money.value.fx } : {}) },
    // No date: the server dates a payslip on its period's last day.
    { docType: 'payslip' },
    slipFigures.value,
  )
  busy.value = false
  if (ok) {
    afterFirstApproval()
    void kitchen.refresh() // the new Staff expense (Labour % on Pulse)
    void router.push('/triage')
  } else alert(t('triage.detail.payslip.approveFailed'))
}

// ── Ingredient identity: lines that would become a NEW ingredient ──
// (docs/architecture.md §Ingredient identity). The catalog is loaded for
// triage members too (AppShell); this covers a deep link landing first.
onMounted(() => {
  if (!kitchen.ingredients.length && !kitchen.loading) void kitchen.refresh({ ingredients: true }, ['ingredients'])
})
/** The ingredient a line is explicitly linked to (a stale id shows nothing:
 * the server falls back to name matching). */
const linkedTo = (line: LineItem) => (line.ingredientId ? kitchen.ingredientMap.get(line.ingredientId) : undefined)
// Badge state per line, recomputed only when a line's name, link or
// category changes (not on qty/price keystrokes), with the similarity
// scan cached per name for the current pantry.
const resolveIngredient = computed(() => ingredientResolver(kitchen.ingredients))
const suggestionCache = computed(() => {
  void kitchen.pantry // a new pantry snapshot starts a fresh cache
  return new Map<string, boolean>()
})
function hasSuggestion(line: LineItem): boolean {
  const key = `${line.category ?? ''}|${line.name}`
  const cache = suggestionCache.value
  let hit = cache.get(key)
  if (hit === undefined) {
    hit = suggestIngredients(line.name, line.category, kitchen.pantry, 0.55, 1).length > 0
    cache.set(key, hit)
  }
  return hit
}
/** null = matched or linked; otherwise whether a solid badge (a plausible
 * existing match) or a quiet one — a first invoice shouldn't be a wall
 * of warnings. */
const badges = computed(() =>
  lines.value.map((line) =>
    !line.name.trim() || linkedTo(line) || resolveIngredient.value(line.name) ? null : { strong: hasSuggestion(line) },
  ),
)
const linkIndex = ref<number | null>(null)
const linkOpen = computed({
  get: () => linkIndex.value !== null,
  set: (v) => {
    if (!v) linkIndex.value = null
  },
})
const linkLine = computed(() => (linkIndex.value !== null ? lines.value[linkIndex.value] : undefined))
function onLinked(ing: { id: string }): void {
  const line = linkLine.value
  if (line) line.ingredientId = ing.id
  linkIndex.value = null
}

// The image endpoint requires the auth header, which <img> can't send —
// fetch it as a blob and render the object URL instead. Multi-page
// scans re-fetch per page (?page=N, 1-based).
const imageUrl = ref<string | null>(null)
// null while fetching too — the loader, not "no image", covers that gap.
const imageLoading = ref(true)
let imageSeq = 0
const page = ref(1)
const pageCount = computed(() => invoice.value?.imagePaths?.length ?? 1)
// An invoice written in an email body has no image: Triage shows the
// text the model read instead (GET /invoices/:id/text).
const isBody = computed(() => invoice.value?.extraction === 'body')
// Mirrors the reprocess route: stored pages, or an email body's text.
const rereadable = computed(() => {
  const inv = invoice.value
  return Boolean(inv && (isBody.value || inv.imagePath || inv.imagePaths?.length))
})
const bodyText = ref<string | null>(null)
watch(
  [invoiceId, isBody],
  async ([idVal, body]) => {
    bodyText.value = null
    if (!body) return
    const res = await apiFetch(`/invoices/${idVal}/text`, undefined, invoiceTextSchema)
    if (res.ok && idVal === invoiceId.value) bodyText.value = res.data.text
  },
  { immediate: true },
)
watch(invoiceId, () => (page.value = 1))
watch(
  [invoiceId, page, isBody],
  async ([idVal, pageVal, body]) => {
    const seq = ++imageSeq
    if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
    imageUrl.value = null
    imageLoading.value = !body
    if (body) return
    const url = await fetchBlobUrl(`/invoices/${idVal}/image${pageVal > 1 ? `?page=${pageVal}` : ''}`)
    // A slower response for a page/invoice we already left must not win.
    if (seq !== imageSeq) {
      if (url) URL.revokeObjectURL(url)
      return
    }
    imageUrl.value = url
    imageLoading.value = false
  },
  { immediate: true },
)
onUnmounted(() => {
  if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
})

// Zoom (docs/client-feedback-2026-11-plan.md §3): pinch inline on touch,
// tap for the full-screen lightbox. A tap that ended a pinch/pan is not
// an "open".
const inlineBox = ref<HTMLElement | null>(null)
const zoomButton = ref<HTMLButtonElement | null>(null)
const inlineZoom = useZoomPan(inlineBox, { mode: 'inline' })
const lightboxOpen = ref(false)
watch(imageUrl, () => inlineZoom.reset())
function openLightbox(e: MouseEvent): void {
  if (!imageUrl.value) return
  // detail 0 = keyboard / programmatic click: no pointer gesture to discount.
  if (e.detail !== 0 && inlineZoom.gestured.value) return
  lightboxOpen.value = true
}

// The reviewer's corrections to the printed totals block (#7, below).
// Declared before populate(): the immediate watcher calls it during setup,
// and a `const` read before its line is a TDZ ReferenceError that blanks
// the whole page.
const totalInput = ref('')
const subtotalInput = ref('')
// The tax the reviewer types when the read found none: rate %, amount.
const typedTaxes = ref<{ rate: string; amount: string }[]>([])

/** Load the editor from the document (first load and after a re-run). */
function populate(): void {
  const inv = invoice.value
  if (!inv) return
  vendorName.value = inv.vendorName ?? ''
  invoiceDate.value = inv.invoiceDate ?? ''
  docType.value = inv.docType ?? 'invoice'
  lines.value = inv.lineItems.map((l) => ({ ...l }))
  const p = inv.payslip
  slip.value = {
    period: p?.period ?? '',
    employeeCount: p?.employeeCount ?? '',
    gross: p?.gross ?? '',
    netPaid: p?.netPaid ?? '',
    employerCost: p?.employerCost ?? '',
  }
  totalInput.value = ''
  subtotalInput.value = ''
  typedTaxes.value = []
  docCurrency.value = inv.currency ?? base.value
  // The printed rate is what the vendor actually charged — preselected.
  if (inv.printedFxRate) pickRate('printed')
  else {
    rateSource.value = 'manual'
    rateInput.value = ''
  }
}

// A payslip has no lines, so "not populated yet" is tracked per document.
let populatedFor: string | null = null
watch(
  invoice,
  (inv) => {
    if (!inv) return
    const fresh = populatedFor !== `${inv.id}:${inv.status}`
    if (lines.value.length === 0 && (fresh || inv.docType !== 'payslip')) {
      populatedFor = `${inv.id}:${inv.status}`
      populate()
    }
  },
  { immediate: true },
)

const total = computed(() => lines.value.reduce((s, l) => s + (Number(l.total) || 0), 0))

// ── The printed totals block (docs/client-feedback-2026-11-plan.md #7) ──
// One rule everywhere: the big number is the PRINTED gross total; the
// breakdown sits under it. Approval keeps it only while the block is
// trustworthy and the reviewed lines still match it — the same shared rule
// the API applies (@teremu/shared keepsTaxBlock); otherwise it re-sums the
// lines. The reviewer may correct the printed total / subtotal here.
const parseAmount = (v: string): number | undefined => {
  if (String(v).trim() === '') return undefined
  const x = Number(String(v).replace(',', '.'))
  return Number.isFinite(x) && x >= 0 ? x : undefined
}
/** The type the document is (being) approved as. */
const approvedAs = computed<DocType>(() => (readonly.value ? (invoice.value?.docType ?? 'invoice') : docType.value))
/** A purchase: its tax counts on the Pulse card (a delivery note's does
 * not — the factura carries it; a payslip has none). */
const isPurchase = computed(() => approvedAs.value === 'invoice' || approvedAs.value === 'credit_memo')
const rateTaxed = (taxes: readonly { amount: number; kind?: TaxKind }[] | undefined): boolean =>
  (taxes ?? []).some((tx) => isRateTaxKind(tx.kind) && tx.amount > 0)
/** The read found no VAT / sales tax: the reviewer may type it. */
const canAddTax = computed(
  () => !readonly.value && canEdit.value && isPurchase.value && Boolean(invoice.value) && !rateTaxed(invoice.value?.taxes),
)
/** The kind a typed tax is stored as — the server's rule (the pack's, else VAT). */
const typedKind = computed<TaxKind>(() => auth.profile?.countryProfile?.purchaseTaxKind ?? 'vat')
const typedRows = computed<ReviewerTax[]>(() =>
  canAddTax.value
    ? typedTaxes.value.flatMap((r) => {
        const rate = parseAmount(r.rate)
        const amount = parseAmount(r.amount)
        return rate !== undefined && rate <= 100 && amount !== undefined && amount > 0 ? [{ rate, amount }] : []
      })
    : [],
)
function addTypedTax(): void {
  typedTaxes.value.push({ rate: '', amount: '' })
}
/** The reviewer's corrections, as the approve body carries them. */
const reviewer = computed(() => {
  const out: { total?: number; subtotal?: number; taxes?: ReviewerTax[] } = {}
  const tot = parseAmount(totalInput.value)
  const sub = parseAmount(subtotalInput.value)
  if (tot !== undefined && tot > 0) out.total = tot
  if (sub !== undefined) out.subtotal = sub
  if (typedRows.value.length) out.taxes = typedRows.value
  return out
})
/** The document as approval will see it: with the typed tax as its block
 * (the server applies the same @teremu/shared withReviewerTaxes). */
const reviewedDoc = computed(() => {
  const inv = invoice.value
  if (!inv) return null
  const reviewed = withReviewerTaxes(
    { ...inv, warnings: inv.warnings ?? [] },
    total.value,
    reviewer.value.taxes,
    typedKind.value,
    reviewer.value.total,
  )
  return reviewed ? { ...inv, ...reviewed } : inv
})
const hasBlock = computed(() => Boolean(reviewedDoc.value && hasTaxBlock(reviewedDoc.value)))
const kept = computed(() =>
  reviewedDoc.value ? keepsTaxBlock({ ...reviewedDoc.value, warnings: reviewedDoc.value.warnings ?? [] }, total.value, reviewer.value) : null,
)
const printedTotal = computed(() => reviewer.value.total ?? reviewedDoc.value?.total ?? total.value)
/** What approval will store as the document's total. */
const approvalTotal = computed(() => (kept.value?.keep ? kept.value.total : total.value))
/** The header: the printed total for a document with a block, else what approval stores. */
const headerTotal = computed(() => (hasBlock.value ? printedTotal.value : approvalTotal.value))
// Preview only — the server recomputes every base figure from the rate.
const baseTotalPreview = computed(() =>
  needsRate.value ? previewBase(isPayslip.value ? slipAmount.value : approvalTotal.value, rate.value) : null,
)
/** The block as shown: canonical, or the printed figures behind the toggle. */
const block = computed(() => {
  const inv = reviewedDoc.value
  if (!inv || !hasBlock.value) return null
  const printedView = readonly.value && showPrinted.value && inv.printed && inv.currency
  const src = printedView ? inv.printed! : inv
  return {
    currency: printedView ? inv.currency! : readonly.value ? canonicalCurrency.value : docCurrency.value,
    // In review: the subtotal approval will store — a misread one the
    // lines + taxes contradict comes back repaired (shared keepsTaxBlock).
    subtotal: !readonly.value && kept.value?.keep ? kept.value.subtotal : (src.subtotal ?? null),
    discount: src.discount ?? null,
    taxes: src.taxes ?? [],
    total: printedView ? inv.printed!.total : inv.total,
  }
})
/** What the warning lines interpolate: the base currency, and for
 * subtotal_repaired the subtotal as read vs the line sum now used. */
const warnParams = computed(() => {
  const inv = invoice.value
  return {
    base: base.value,
    read: inv?.subtotalRead != null ? fmt(inv.subtotalRead, docCurrency.value) : '—',
    sum: inv?.subtotal != null ? fmt(inv.subtotal, docCurrency.value) : '—',
  }
})
/** The block carries a real tax (not just a discount or a withholding)
 * AND it stays — approved, or kept by approval: then the header says
 * "IVA incl." and the footer says where the tax went. A block approval
 * will drop says nothing of the kind (its own notice explains). */
const taxed = computed(() => rateTaxed(block.value?.taxes) && (readonly.value || Boolean(kept.value?.keep)))
const taxKind = computed(() => auth.profile?.countryProfile?.purchaseTaxKind ?? 'other')
/** Where the tax went, true for this document: Pulse adds it (a credit
 * memo's is subtracted, a delivery note's is not counted), and the dish
 * costs leave it out — unless the lines are tax-inclusive and no rate
 * could be pinned to them, then their prices roll with the tax inside. */
const taxNote = computed<'counted' | 'credit' | 'grossCost' | null>(() => {
  if (!taxed.value || !isPurchase.value) return null
  if (approvedAs.value === 'credit_memo') return 'credit'
  const d = reviewedDoc.value
  return d?.linePricesIncludeTax && d.taxAttribution !== 'confirmed' && !typedRows.value.length ? 'grossCost' : 'counted'
})
/** A purchase with no tax breakdown at all: Pulse cannot count its tax
 * (its "missing" documents) — say so instead of saying nothing. */
const taxNotRead = computed(() => isPurchase.value && Boolean(reviewedDoc.value) && !hasBlock.value)
const rateText = (rate: number | null | undefined): string =>
  rate == null ? '' : n(rate / 100, Number.isInteger(rate) ? 'percentWhole' : 'percent')
// In review: the line sum, highlighted only when it disagrees with the
// subtotal approval would use — the very check approval runs (shared
// keepsTaxBlock: a repaired subtotal matches, a typed one that will drop
// the block does not).
const linesBasis = computed(() => {
  const inv = reviewedDoc.value
  if (!inv) return 0
  const sub = kept.value?.subtotal ?? null
  return (inv.linePricesIncludeTax ? printedTotal.value : (sub ?? printedTotal.value)) + (inv.discount ?? 0)
})
const linesDiffer = computed(() => {
  if (readonly.value || !invoice.value || !hasBlock.value || !kept.value) return false
  return !kept.value.linesMatch
})

function recalc(line: LineItem): void {
  line.total = +(line.qty * line.unitPrice).toFixed(2)
  // The human just fixed the numbers — the math flag no longer applies.
  line.flagged = false
}

function addLine(): void {
  lines.value.push({ name: '', qty: 1, unit: 'lb' as Unit, unitPrice: 0, total: 0 })
}

// Stuck in processing (trigger hiccup)? Offer the retry escape hatch.
// 90s = ~3× the typical OCR pipeline latency (~25s end-to-end including
// Storage trigger + vision model round-trip + Firestore write).
const STALE_MS = 90_000
const stale = computed(
  () => invoice.value?.status === 'processing' && Date.now() - invoice.value.createdAt > STALE_MS,
)

// While this invoice is processing, poll so the transcription appears
// the moment the background OCR lands (the Triage list polls too, but
// the operator may be sitting right here).
let pollTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  pollTimer = setInterval(() => {
    if (invoice.value?.status === 'processing') void store.refreshOne(invoice.value.id)
  }, 4000)
})
onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer)
})

/** Re-run OCR on a failed/stuck invoice, then repopulate the editor. */
async function retry(asInvoice = false): Promise<void> {
  retrying.value = true
  const ok = await store.reprocess(invoiceId.value, asInvoice)
  retrying.value = false
  if (!ok) {
    alert(t('triage.failedProcessing'))
    return
  }
  populate()
}

/** Dismiss the scan without approving it — junk, duplicate, wrong page. */
async function dismiss(): Promise<void> {
  if (!confirm(t('triage.dismissConfirm'))) return
  if (await store.discard(invoiceId.value)) void router.push('/triage')
  else alert(t('triage.dismissFailed'))
}

// ── First approval: confirm the main currency it is about to lock ──
const currencyOpen = ref(false)
const currencyAck = ref(false)
let afterCurrency: (() => Promise<void>) | null = null
/** Opens the prompt (and returns true) while the base currency is only
 * inferred and nothing is approved yet; the action resumes on confirm. */
function confirmCurrencyFirst(action: () => Promise<void>): boolean {
  const p = auth.profile
  if (!p || p.currencyLocked || p.currencyChosen !== false || currencyAck.value) return false
  afterCurrency = action
  currencyOpen.value = true
  return true
}
function onCurrencyProceed(): void {
  currencyAck.value = true
  void afterCurrency?.()
}
function onCurrencyChanged(): void {
  // New base: the document may now be foreign and need a rate — the
  // reviewer looks again and presses approve themselves.
  currencyAck.value = true
  afterCurrency = null
}
/** The first approval just locked the base currency — let /me say so. */
function afterFirstApproval(): void {
  if (!auth.profile?.currencyLocked) void auth.reloadProfile()
}

async function approve(): Promise<void> {
  if (confirmCurrencyFirst(approve)) return
  if (needsRate.value && rate.value <= 0) {
    alert(t('triage.detail.fx.required'))
    return
  }
  busy.value = true
  const ok = await store.approve(
    invoiceId.value,
    vendorName.value.trim() || null,
    invoiceDate.value || null,
    lines.value.filter((l) => l.name.trim()),
    docType.value,
    money.value,
    reviewer.value,
  )
  busy.value = false
  if (ok) {
    afterFirstApproval()
    void router.push('/triage')
  } else alert(t('triage.detail.approveFailed'))
}
</script>

<template>
  <div v-if="!invoice" class="space-y-3 py-10 text-center text-sm text-smoke">
    <p>{{ lookup === 'not_found' ? t('triage.notFound') : lookup === 'error' ? t('triage.loadFailed') : t('common.loading') }}</p>
    <BaseButton v-if="lookup === 'error'" variant="ghost" @click="lookUp(invoiceId)">{{ t('common.action.retry') }}</BaseButton>
  </div>

  <div v-else class="space-y-4">
    <div class="flex items-center gap-3">
      <button class="text-smoke" :aria-label="t('common.action.back')" @click="router.push('/triage')"><AppIcon name="arrow-left" class="h-5 w-5 shrink-0" /></button>
      <div class="min-w-0 flex-1">
        <!-- HERO TARGET (title): same name as the card's title on the list page -->
        <h1
          class="truncate text-lg leading-tight font-bold"
          :style="{ viewTransitionName: 'invoice-title-' + invoice.id }"
        >
          {{
            invoice.docType === 'payslip'
              ? slipTitle(invoice.payslip?.period)
              : vendorName ||
                (invoice.status === 'failed' ? t('triage.detail.scanFallback') : t('triage.detail.invoiceFallback'))
          }}
        </h1>
        <div v-if="readonly" class="mt-1 flex flex-wrap items-center gap-2 text-xs text-smoke">
          <span class="chip-down">{{ t('common.status.approved') }}</span>
          <span>{{ t('triage.detail.docType.' + (invoice.docType ?? 'invoice')) }}</span>
          <span v-if="invoice.invoiceDate">
            · {{ d(new Date(invoice.invoiceDate + 'T12:00:00'), 'short') }}
          </span>
          <span v-if="invoice.expenseTag" class="chip-up">{{ invoice.expenseTag }}</span>
          <span v-if="invoice.printed && invoice.currency" class="chip-up">{{ invoice.currency }}</span>
        </div>
      </div>
      <div class="text-right">
        <div class="text-xs text-smoke">{{ t('triage.detail.total') }}</div>
        <div class="font-bold" data-testid="triage-total">
          {{
            readonly
              ? fmt(invoice.total ?? 0, canonicalCurrency)
              : fmt(isPayslip ? slipAmount : headerTotal, docCurrency)
          }}
        </div>
        <div v-if="taxed && !isPayslip" class="text-xs text-smoke">{{ t('triage.taxIncl.' + taxKind) }}</div>
        <div v-if="!readonly && baseTotalPreview != null" class="text-xs text-smoke">
          {{ t('triage.detail.fx.baseTotal', { total: fmt(baseTotalPreview ?? 0, base), base }) }}
        </div>
      </div>
    </div>

    <!-- The frozen rate of a converted document, and the printed <-> base toggle -->
    <div
      v-if="readonly && invoice.fx && invoice.currency"
      class="card flex flex-wrap items-center justify-between gap-2 p-3 text-xs text-smoke"
    >
      <span>
        {{
          t('triage.detail.fx.rateLine', {
            doc: currencyLabel(invoice.currency),
            rate: n(invoice.fx.rate),
            base,
            source: t('triage.detail.fx.source.' + invoice.fx.source),
            date: d(new Date(invoice.fx.asOf + 'T12:00:00'), 'short'),
          })
        }}
      </span>
      <span class="flex items-center gap-3">
        <button
          v-if="canEdit && !rerating"
          class="font-semibold text-ember-700 hover:underline"
          @click="startRerate"
        >
          {{ t('triage.detail.fx.change') }}
        </button>
        <button class="font-semibold text-ink hover:text-ember-700" @click="showPrinted = !showPrinted">
          {{ showPrinted ? t('triage.detail.fx.showBase', { base }) : t('triage.detail.fx.showPrinted') }}
        </button>
      </span>
      <div v-if="rerating" class="w-full space-y-2">
        <label class="flex items-center gap-2">
          <input
            v-model="rerateInput"
            type="number"
            inputmode="decimal"
            step="0.0001"
            min="0"
            class="input w-32"
            :aria-label="t('triage.detail.fx.rateLabel', { doc: currencyLabel(invoice.currency), base })"
          />
          <span>{{ t('triage.detail.fx.rateLabel', { doc: currencyLabel(invoice.currency), base }) }}</span>
        </label>
        <p class="text-[11px]">{{ t('triage.detail.fx.changeHint', { base }) }}</p>
        <div class="flex gap-2">
          <button
            class="rounded-full bg-ink px-3 py-1 text-xs font-semibold text-white disabled:opacity-50"
            :disabled="rerateBusy || !(Number(String(rerateInput).replace(',', '.')) > 0)"
            @click="saveRerate"
          >
            {{ rerateBusy ? t('common.action.saving') : t('triage.detail.fx.changeSave') }}
          </button>
          <button class="text-xs text-smoke hover:text-ink" @click="rerating = false">
            {{ t('common.action.cancel') }}
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="invoice.status === 'failed'"
      class="card flex items-center justify-between gap-3 border-coral-100 bg-coral-50 p-3 text-sm"
    >
      <span class="text-coral-600">
        {{ t(failedMessageKey(invoice.error)) }}
      </span>
      <div class="flex flex-wrap justify-end gap-2">
        <!-- A bank statement lives on /bank (docs/bank-feeds.md), not in Triage. -->
        <BaseButton v-if="invoice.error === 'bank_statement' && auth.can('finance')" variant="ghost" data-testid="triage-open-bank" @click="router.push('/bank')">
          {{ t('triage.openBank') }}
        </BaseButton>
        <!-- The classifier can be wrong: the owner says it's an invoice, and it's never routed again. -->
        <BaseButton v-if="canEdit && rereadable && isRoutedStatement(invoice.error)" variant="ghost" :disabled="retrying" data-testid="triage-read-as-invoice" @click="retry(true)">
          {{ t('triage.readAsInvoice') }}
        </BaseButton>
        <!-- An emailed file that was never stored has nothing to re-read. -->
        <BaseButton v-if="canEdit && rereadable" variant="ghost" :disabled="retrying" @click="retry()">
          {{ retrying ? t('common.loading') : t('common.action.retry') }}
        </BaseButton>
      </div>
    </div>

    <!-- Still processing: live status, and a retry once it's overdue -->
    <div
      v-else-if="invoice.status === 'processing'"
      class="card flex items-center justify-between gap-3 p-3 text-sm"
      :class="stale ? 'border-coral-100 bg-coral-50' : 'border-ember-100 bg-ember-50'"
    >
      <span class="flex items-center gap-2" :class="stale ? 'text-coral-600' : 'text-ember-700'">
        <span
          v-if="!stale"
          class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-ember-200 border-t-ember-700"
        />
        {{ stale ? t('triage.stuck') : t('triage.processingHint') }}
      </span>
      <BaseButton v-if="stale && canEdit" variant="ghost" :disabled="retrying" @click="retry">
        {{ retrying ? t('common.loading') : t('common.action.retry') }}
      </BaseButton>
    </div>

    <!-- Provenance: an emailed document says where it came from -->
    <p v-if="invoice.source === 'email' && invoice.email" class="truncate text-xs text-smoke">
      <AppIcon name="mail" class="icon-inline" /> {{ t('triage.detail.emailLine', { from: invoice.email.from, subject: invoice.email.subject }) }}
    </p>

    <!-- Warnings: before approval the arithmetic cross-checks; after it,
         what approval could not apply (unit_mismatch) — approval clears the
         validation ones, so whatever is left is worth seeing. Amber, not
         red — the human decides, these just guide the eye. -->
    <div
      v-if="invoice.warnings?.length"
      class="card space-y-1 border-ember-100 bg-ember-50 p-3 text-sm"
    >
      <p v-for="w in invoice.warnings" :key="w" class="flex items-start gap-2 text-ember-700">
        <AppIcon name="alert-triangle" class="mt-0.5 h-4 w-4 shrink-0" />
        <span>{{ t('triage.detail.warn.' + w, warnParams) }}</span>
      </p>
    </div>

    <div class="grid gap-4 md:grid-cols-2">
      <!-- HERO TARGET (image): the card thumbnail morphs into this panel.
           Name derived from the invoice id — unique per page (see docs/animations.md). -->
      <div
        class="card max-h-[45vh] self-start overflow-auto p-2 md:sticky md:top-6 md:max-h-[85vh]"
        :style="{ viewTransitionName: 'invoice-' + invoice.id }"
      >
        <div v-if="isBody" class="space-y-2 p-2">
          <div class="text-xs font-semibold text-smoke">{{ t('triage.detail.bodyTitle') }}</div>
          <pre v-if="bodyText !== null" class="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">{{ bodyText }}</pre>
          <div v-else-if="invoice.email?.textPath" class="text-xs text-smoke" role="status">{{ t('triage.detail.bodyLoading') }}</div>
          <!-- A payslip's text is not kept (#16 — figures only) -->
          <div v-else class="text-xs text-smoke">{{ t('triage.detail.noImage') }}</div>
        </div>
        <!-- Tap opens the lightbox; on touch, two fingers also pinch right here.
             The frame and its enlarge button stay mounted while a page loads,
             so the lightbox can hand focus back after paging. -->
        <div v-else-if="imageUrl || imageLoading" class="relative">
          <div
            ref="inlineBox"
            class="overflow-hidden rounded-xl"
            :class="imageUrl ? 'cursor-zoom-in' : ''"
            :style="inlineZoom.boxStyle.value"
            data-testid="triage-image"
            @click="openLightbox"
          >
            <img
              v-if="imageUrl"
              :src="imageUrl"
              :alt="t('triage.detail.receiptAlt')"
              draggable="false"
              class="w-full select-none"
              :class="inlineZoom.contentClass.value"
              :style="inlineZoom.contentStyle.value"
            />
            <div
              v-else
              class="flex h-40 items-center justify-center"
              role="status"
              :aria-label="t('triage.detail.imageLoading')"
            >
              <span class="h-6 w-6 animate-spin rounded-full border-2 border-gray-200 border-t-smoke" aria-hidden="true" />
            </div>
          </div>
          <button
            ref="zoomButton"
            type="button"
            class="absolute right-2 top-2 flex h-9 w-9 items-center justify-center rounded-full bg-ink/70 text-white"
            :aria-label="t('triage.detail.zoom.open')"
            data-testid="triage-image-open"
            @click="openLightbox"
          >
            <AppIcon name="maximize" class="h-4 w-4 shrink-0" />
          </button>
        </div>
        <div v-else class="flex h-40 items-center justify-center text-xs text-smoke">
          {{ t('triage.detail.noImage') }}
        </div>
        <!-- Page switcher for multi-page scans -->
        <div
          v-if="pageCount > 1"
          class="sticky bottom-1 mt-2 flex items-center justify-center gap-3 text-xs font-semibold"
        >
          <button
            class="flex h-8 w-8 items-center justify-center rounded-full bg-ink/80 text-white disabled:opacity-30"
            :disabled="page <= 1"
            :aria-label="t('triage.detail.pagePrev')"
            @click="page -= 1"
          >
            <AppIcon name="chevron-left" class="h-4 w-4 shrink-0" />
          </button>
          <span class="rounded-full bg-ink/80 px-3 py-1.5 text-white">
            {{ t('triage.detail.page', { n: page, total: pageCount }) }}
          </span>
          <button
            class="flex h-8 w-8 items-center justify-center rounded-full bg-ink/80 text-white disabled:opacity-30"
            :disabled="page >= pageCount"
            :aria-label="t('triage.detail.pageNext')"
            @click="page += 1"
          >
            <AppIcon name="chevron-right" class="h-4 w-4 shrink-0" />
          </button>
        </div>
      </div>

      <!-- The lines column: the lines, then the printed totals block as
           their receipt footer, where the eye lands after the last line. -->
      <div class="space-y-2 self-start">
      <!-- Read-only payslip (#16): its figures, never a line table -->
      <div v-if="readonly && invoice.docType === 'payslip'" class="card space-y-2 p-4 text-sm" data-testid="payslip-view">
        <div class="flex justify-between gap-3">
          <span class="text-smoke">{{ t('triage.detail.payslip.employees') }}</span>
          <span class="font-semibold">{{ slipView?.employeeCount ?? '—' }}</span>
        </div>
        <div class="flex justify-between gap-3">
          <span class="text-smoke">{{ t('triage.detail.payslip.gross', { symbol: canonicalCurrency }) }}</span>
          <span class="font-semibold">{{ slipView?.gross != null ? fmt(slipView.gross, invoice.currency ?? canonicalCurrency) : '—' }}</span>
        </div>
        <div class="flex justify-between gap-3">
          <span class="text-smoke">{{ t('triage.detail.payslip.netPaid', { symbol: canonicalCurrency }) }}</span>
          <span class="font-semibold">{{ slipView?.netPaid != null ? fmt(slipView.netPaid, invoice.currency ?? canonicalCurrency) : '—' }}</span>
        </div>
        <div class="flex justify-between gap-3">
          <span class="text-smoke">{{ t('triage.detail.payslip.employerCost', { symbol: canonicalCurrency }) }}</span>
          <span class="font-semibold">{{ slipView?.employerCost != null ? fmt(slipView.employerCost, invoice.currency ?? canonicalCurrency) : '—' }}</span>
        </div>
        <p v-if="invoice.expenseTag" class="text-xs text-smoke">{{ t('triage.detail.payslip.filedAs', { tag: invoice.expenseTag }) }}</p>
      </div>

      <!-- Read-only receipt view for approved documents -->
      <div v-else-if="readonly" class="card divide-y divide-gray-100 p-0">
        <div
          v-for="(line, i) in invoice.lineItems"
          :key="i"
          class="flex items-center justify-between gap-3 px-4 py-2.5"
        >
          <div class="min-w-0">
            <div class="truncate text-sm font-medium">{{ line.name }}</div>
            <div class="text-xs text-smoke">
              {{ n(line.qty) }} {{ t('common.unit.' + line.unit) }} ×
              {{ fmt(shownLine(i, line).unitPrice, shownLine(i, line).currency) }}
              <span v-if="line.unitMismatch" class="ml-1 text-ember-700" :title="t('triage.detail.warn.unit_mismatch')"><AppIcon name="alert-triangle" class="icon-inline" /></span>
            </div>
          </div>
          <div class="shrink-0 text-sm font-semibold">
            {{ fmt(shownLine(i, line).total, shownLine(i, line).currency) }}
          </div>
        </div>
        <div v-if="invoice.lineItems.length === 0" class="px-4 py-8 text-center text-xs text-smoke">
          {{ t('triage.detail.noImage') }}
        </div>
      </div>

      <div v-else class="space-y-2">
        <div class="card space-y-2 p-3">
          <div class="grid grid-cols-2 gap-2">
            <label v-if="!isPayslip" class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('triage.detail.vendor') }}</span>
              <input v-model="vendorName" class="input" />
              <span v-if="invoice.vendorNamePrinted && vendorName === invoice.vendorName" class="block text-xs text-smoke">
                {{ t('triage.detail.vendorPrinted', { label: taxIdLabel, name: invoice.vendorNamePrinted }) }}
              </span>
            </label>
            <!-- A payslip is dated by its period (the month's last day) -->
            <label v-if="!isPayslip" class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('triage.detail.date') }}</span>
              <input v-model="invoiceDate" type="date" class="input" />
            </label>
          </div>
          <!-- Factura vs albarán — OCR's guess, correctable here -->
          <div v-if="canEdit" class="space-y-1">
            <div class="inline-flex overflow-hidden rounded-lg border border-gray-200 text-xs font-semibold">
              <button
                v-for="dt in ['invoice', 'delivery_note', 'credit_memo', 'payslip'] as const"
                :key="dt"
                class="px-3 py-1.5"
                :class="docType === dt ? 'bg-ink text-white' : 'bg-white text-smoke hover:bg-gray-50'"
                @click="docType = dt"
              >
                {{ t('triage.detail.docType.' + dt) }}
              </button>
            </div>
            <p v-if="docType === 'delivery_note'" class="text-[11px] text-smoke">
              {{ t('triage.detail.docTypeHint') }}
            </p>
            <p v-else-if="docType === 'credit_memo'" class="text-[11px] text-smoke">
              {{ t('triage.detail.creditMemoHint') }}
            </p>
            <p v-else-if="isPayslip" class="text-[11px] text-smoke">
              {{ t('triage.detail.payslip.hint') }}
            </p>
          </div>
          <!-- Document currency — OCR's read, confirmable here. Base is the
               restaurant's; a different choice opens the rate picker. -->
          <label v-if="canEdit" class="flex items-center gap-2 text-sm">
            <span class="text-xs text-smoke">{{ t('triage.detail.currency') }}</span>
            <select v-model="docCurrency" class="input w-auto px-2 py-1 text-xs" :aria-label="t('triage.detail.currency')">
              <option v-for="code in CURRENCIES" :key="code" :value="code">
                {{ currencyLabel(code) === code ? code : `${currencyLabel(code)} (${code})` }}
              </option>
            </select>
          </label>
        </div>

        <!-- Rate picker: only for a priced document in a foreign currency -->
        <div v-if="canEdit && needsRate" class="card space-y-2 border-ember-100 bg-ember-50 p-3 text-sm">
          <div class="text-xs font-semibold text-ember-700">{{ t('triage.detail.fx.title') }}</div>
          <p class="text-[11px] text-smoke">{{ t('triage.detail.fx.hint', { doc: currencyLabel(docCurrency), base }) }}</p>
          <div class="flex flex-wrap items-center gap-2">
            <div class="inline-flex overflow-hidden rounded-lg border border-gray-200 text-xs font-semibold">
              <button
                v-if="invoice.printedFxRate"
                class="px-3 py-1.5"
                :class="rateSource === 'printed' ? 'bg-ink text-white' : 'bg-white text-smoke hover:bg-gray-50'"
                @click="pickRate('printed')"
              >
                {{ t('triage.detail.fx.printed') }} · {{ n(invoice.printedFxRate) }}
              </button>
              <button
                class="px-3 py-1.5"
                :class="rateSource === 'manual' ? 'bg-ink text-white' : 'bg-white text-smoke hover:bg-gray-50'"
                @click="pickRate('manual')"
              >
                {{ t('triage.detail.fx.manual') }}
              </button>
            </div>
            <label class="flex items-center gap-2 text-xs">
              <input
                v-model="rateInput"
                type="number"
                inputmode="decimal"
                step="0.0001"
                min="0"
                class="input w-32"
                :aria-label="t('triage.detail.fx.rateLabel', { doc: currencyLabel(docCurrency), base })"
                @input="rateSource = 'manual'"
              />
              <span class="text-smoke">{{ t('triage.detail.fx.rateLabel', { doc: currencyLabel(docCurrency), base }) }}</span>
            </label>
          </div>
        </div>

        <!-- Payslip figures (#16): what is filed, editable — no line table -->
        <div v-if="isPayslip" class="card space-y-2 p-3" data-testid="payslip-card">
          <div class="grid grid-cols-2 gap-2">
            <label class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('triage.detail.payslip.period') }}</span>
              <input v-model="slip.period" type="month" class="input" data-testid="payslip-period" />
            </label>
            <label class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('triage.detail.payslip.employees') }}</span>
              <input v-model="slip.employeeCount" type="number" inputmode="numeric" min="0" step="1" class="input" data-testid="payslip-employees" />
            </label>
            <label class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('triage.detail.payslip.gross', { symbol: currencyLabel(docCurrency) }) }}</span>
              <input v-model="slip.gross" type="number" inputmode="decimal" min="0" step="0.01" class="input" data-testid="payslip-gross" />
            </label>
            <label class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('triage.detail.payslip.netPaid', { symbol: currencyLabel(docCurrency) }) }}</span>
              <input v-model="slip.netPaid" type="number" inputmode="decimal" min="0" step="0.01" class="input" data-testid="payslip-net" />
            </label>
            <label class="col-span-2 space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('triage.detail.payslip.employerCost', { symbol: currencyLabel(docCurrency) }) }}</span>
              <input v-model="slip.employerCost" type="number" inputmode="decimal" min="0" step="0.01" class="input" data-testid="payslip-employer-cost" />
              <span class="block text-[11px] text-smoke">{{ t('triage.detail.payslip.employerCostHint') }}</span>
            </label>
          </div>
          <p v-if="!slipHasCost" class="text-[11px] text-ember-700" data-testid="payslip-gross-fallback">
            {{ t('triage.detail.payslip.grossFallback') }}
          </p>
        </div>

        <template v-else>
        <div
          v-for="(line, i) in lines"
          :key="i"
          class="card space-y-2 p-3"
          :class="line.flagged || line.categorySuspect ? 'border-coral-100 ring-1 ring-coral-100' : ''"
        >
          <p v-if="line.categorySuspect" class="text-[11px] text-coral-600">{{ t('triage.detail.breakdown.categorySuspect') }}</p>
          <div class="flex items-center gap-2">
            <!-- A renamed line is a different product: the link goes with
                 the old name, or approval would teach the wrong alias. -->
            <input
              v-model="line.name"
              class="input font-medium"
              :placeholder="t('triage.detail.itemName')"
              @input="line.ingredientId = null"
            />
            <button
              v-if="canEdit && badges[i]"
              class="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold"
              :class="badges[i]?.strong ? 'bg-ember text-white' : 'border border-gray-200 text-smoke hover:text-ink'"
              :title="t('triage.detail.link.newHint')"
              :aria-label="t('triage.detail.link.newHint')"
              @click="linkIndex = i"
            >
              {{ t('triage.detail.link.newBadge') }}
            </button>
            <button
              class="shrink-0 text-smoke hover:text-coral"
              :aria-label="t('triage.detail.removeLine')"
              @click="lines.splice(i, 1)"
            >
              <AppIcon name="x" class="h-4 w-4 shrink-0" />
            </button>
          </div>
          <div v-if="linkedTo(line)" class="flex items-center gap-1 text-xs">
            <span class="chip-down">{{ t('triage.detail.link.linked', { name: linkedTo(line)!.name }) }}</span>
            <button
              v-if="canEdit"
              class="px-1 text-smoke hover:text-coral"
              :aria-label="t('triage.detail.link.unlink')"
              @click="line.ingredientId = null"
            >
              <AppIcon name="x" class="h-3.5 w-3.5 shrink-0" />
            </button>
          </div>
          <div class="grid grid-cols-4 gap-2">
            <input
              v-model.number="line.qty"
              type="number"
              inputmode="decimal"
              class="input"
              :aria-label="t('triage.detail.qty')"
              @input="recalc(line)"
            />
            <select v-model="line.unit" class="input" :aria-label="t('triage.detail.unit')">
              <option v-for="u in unitOptions(line)" :key="u" :value="u">{{ t('common.unit.' + u) }}</option>
            </select>
            <input
              v-model.number="line.unitPrice"
              type="number"
              inputmode="decimal"
              step="0.01"
              class="input"
              :aria-label="t('triage.detail.unitPrice') + ' (' + currencyLabel(docCurrency) + ')'"
              @input="recalc(line)"
            />
            <div class="flex items-center justify-end pr-1 text-sm font-semibold">
              {{ fmt(line.total, docCurrency) }}
            </div>
          </div>
        </div>

        <button class="btn-ghost w-full" @click="addLine"><AppIcon name="plus" class="h-4 w-4 shrink-0" /> {{ t('triage.detail.addLine') }}</button>
        </template>
      </div>

      <!-- The printed totals block (#7) as the receipt's footer, one row per
           figure: Subtotal / IVA 10 % / Total. Tax is never a line — it is
           not an ingredient — so a note says where it went, true for this
           document; a purchase with no tax read says so, and the reviewer
           may type the tax from the paper (shared withReviewerTaxes). -->
      <div v-if="!isPayslip && (block || taxNotRead || canAddTax)" class="card space-y-2 p-3 text-sm" data-testid="triage-breakdown">
        <dl v-if="block" class="space-y-1">
          <div v-if="block.discount" class="flex justify-between gap-3 text-smoke">
            <dt>{{ t('triage.detail.breakdown.discount') }}</dt>
            <dd>−{{ fmt(block.discount, block.currency) }}</dd>
          </div>
          <div v-if="block.subtotal != null" class="flex justify-between gap-3 text-smoke">
            <dt>{{ t('triage.detail.breakdown.subtotal') }}</dt>
            <dd>{{ fmt(block.subtotal, block.currency) }}</dd>
          </div>
          <div v-for="(tx, i) in block.taxes" :key="i" class="flex justify-between gap-3 text-smoke">
            <dt>
              {{
                tx.kind === 'withholding'
                  ? t('triage.detail.breakdown.withholding')
                  : tx.rate != null
                    ? t('triage.detail.breakdown.tax', { label: t('triage.detail.breakdown.kind.' + (tx.kind ?? 'vat')), rate: rateText(tx.rate) })
                    : t('triage.detail.breakdown.kind.' + (tx.kind ?? 'vat'))
              }}
            </dt>
            <dd>{{ tx.kind === 'withholding' ? '−' : '' }}{{ fmt(tx.amount, block.currency) }}</dd>
          </div>
          <div class="flex justify-between gap-3 border-t border-gray-100 pt-1 font-semibold">
            <dt>{{ t('triage.detail.breakdown.total') }}</dt>
            <dd>{{ fmt(block.total ?? 0, block.currency) }}</dd>
          </div>
        </dl>
        <p v-if="block && reviewedDoc?.linePricesIncludeTax" class="text-xs text-smoke">{{ t('triage.detail.breakdown.grossLines') }}</p>
        <p v-if="taxNote" class="text-xs text-smoke" data-testid="triage-tax-note">
          {{ t('triage.detail.breakdown.taxNote.' + taxNote + '.' + taxKind) }}
        </p>
        <p v-if="taxNotRead" class="text-xs text-smoke" data-testid="triage-tax-not-read">
          {{ t('triage.detail.breakdown.notRead.' + (readonly ? 'approved' : 'review') + '.' + taxKind) }}
        </p>
        <!-- The tax the read missed, typed from the paper: rate and amount. -->
        <div v-if="canAddTax" class="space-y-2">
          <div v-for="(row, i) in typedTaxes" :key="i" class="flex items-end gap-2 text-xs text-smoke">
            <label class="space-y-0.5">
              <span>{{ t('triage.detail.breakdown.typed.rate') }}</span>
              <input
                v-model="row.rate"
                type="number"
                inputmode="decimal"
                step="0.01"
                min="0"
                max="100"
                class="input w-20 px-2 py-1 text-xs"
                data-testid="triage-typed-rate"
              />
            </label>
            <label class="space-y-0.5">
              <span>{{ t('triage.detail.breakdown.typed.amount', { kind: t('triage.detail.breakdown.kind.' + typedKind) }) }}</span>
              <input
                v-model="row.amount"
                type="number"
                inputmode="decimal"
                step="0.01"
                min="0"
                class="input w-28 px-2 py-1 text-xs"
                data-testid="triage-typed-amount"
              />
            </label>
            <button class="pb-1.5 text-smoke hover:text-coral" :aria-label="t('triage.detail.breakdown.typed.remove')" @click="typedTaxes.splice(i, 1)">
              <AppIcon name="x" class="h-4 w-4 shrink-0" />
            </button>
          </div>
          <p v-if="typedTaxes.length" class="text-[11px] text-smoke">{{ t('triage.detail.breakdown.typed.hint') }}</p>
          <button class="text-xs font-semibold text-ember-700 hover:underline" data-testid="triage-add-tax" @click="addTypedTax">
            <AppIcon name="plus" class="icon-inline" />
            {{ typedTaxes.length ? t('triage.detail.breakdown.typed.addAnother') : t('triage.detail.breakdown.typed.add.' + taxKind) }}
          </button>
        </div>
        <p v-if="linesDiffer" class="text-xs font-semibold text-ember-700" data-testid="triage-lines-differ">
          {{
            t(reviewedDoc?.linePricesIncludeTax ? 'triage.detail.breakdown.linesDifferGross' : 'triage.detail.breakdown.linesDiffer', {
              lines: fmt(total, docCurrency),
              subtotal: fmt(linesBasis, docCurrency),
            })
          }}
        </p>
        <!-- The reviewer corrects a misread printed figure (sent on approve). -->
        <div v-if="block && canEdit && !readonly" class="flex flex-wrap items-end gap-2 pt-1 text-xs text-smoke">
          <label class="space-y-0.5">
            <span>{{ t('triage.detail.breakdown.editSubtotal') }}</span>
            <input
              v-model="subtotalInput"
              type="number"
              inputmode="decimal"
              step="0.01"
              min="0"
              class="input w-28 px-2 py-1 text-xs"
              :placeholder="(kept?.subtotal ?? invoice.subtotal) != null ? String(kept?.subtotal ?? invoice.subtotal) : ''"
              data-testid="triage-edit-subtotal"
            />
          </label>
          <label class="space-y-0.5">
            <span>{{ t('triage.detail.breakdown.editTotal') }}</span>
            <input
              v-model="totalInput"
              type="number"
              inputmode="decimal"
              step="0.01"
              min="0"
              class="input w-28 px-2 py-1 text-xs"
              :placeholder="invoice.total != null ? String(invoice.total) : ''"
              data-testid="triage-edit-total"
            />
          </label>
        </div>
        <p v-if="block && !readonly && !kept?.keep" class="text-xs text-ember-700" data-testid="triage-block-dropped">
          {{ t('triage.detail.breakdown.blockDropped', { total: fmt(total, docCurrency) }) }}
        </p>
      </div>
      </div>
    </div>

    <!-- Divert a non-food bill (hosting, photography…) to expenses -->
    <div v-if="invoice.status === 'needs_review' && canEdit && !isPayslip" class="card space-y-2 p-3">
      <button
        class="w-full text-left text-xs font-semibold text-smoke hover:text-ink"
        @click="showExpenseForm = !showExpenseForm"
      >
        {{ t('triage.detail.asExpense') }} <AppIcon :name="showExpenseForm ? 'chevron-up' : 'chevron-down'" class="icon-inline" />
      </button>
      <template v-if="showExpenseForm">
        <p class="text-xs text-smoke">{{ t('triage.detail.asExpenseHint') }}</p>
        <div class="flex gap-2">
          <input
            v-model="expenseTag"
            class="input flex-1"
            :placeholder="t('triage.detail.asExpenseTag')"
            list="triage-expense-tags"
          />
          <datalist id="triage-expense-tags">
            <option v-for="tag in kitchen.expenseTags" :key="tag" :value="tag" />
          </datalist>
          <BaseButton variant="ghost" :disabled="expenseBusy || !expenseTag.trim()" @click="confirmAsExpense">
            {{ expenseBusy ? t('common.action.saving') : t('triage.detail.asExpenseConfirm') }}
          </BaseButton>
        </div>
      </template>
    </div>

    <!-- Escape hatch for a scan that should never become an invoice.
         Excluded while processing: OCR would write its status right
         back over the dismissal (the API rejects it for that reason). -->
    <div v-if="canEdit && !readonly && invoice.status !== 'processing'" class="text-center">
      <button class="text-xs font-semibold text-smoke hover:text-coral" @click="dismiss">
        {{ t('triage.dismiss') }}
      </button>
    </div>

    <div v-if="canEdit && !readonly && isPayslip" class="sticky bottom-6 pt-2">
      <BaseButton
        variant="herb"
        class="w-full py-3.5 text-base"
        :disabled="busy || invoice.status !== 'needs_review' || !(slipAmount > 0) || (needsRate && rate <= 0)"
        data-testid="payslip-approve"
        @click="approvePayslip"
      >
        {{
          busy
            ? t('triage.detail.approving')
            : t('triage.detail.payslip.approve', {
                total: baseTotalPreview != null ? fmt(baseTotalPreview, base) : fmt(slipAmount, docCurrency),
              })
        }}
      </BaseButton>
    </div>
    <div v-else-if="canEdit && !readonly" class="sticky bottom-6 pt-2">
      <BaseButton
        variant="herb"
        class="w-full py-3.5 text-base"
        :disabled="busy || lines.length === 0 || (needsRate && rate <= 0)"
        @click="approve"
      >
        {{
          busy
            ? t('triage.detail.approving')
            : t('triage.detail.approve', {
                total: baseTotalPreview != null ? fmt(baseTotalPreview, base) : fmt(approvalTotal, docCurrency),
              })
        }}
      </BaseButton>
    </div>

    <LinkToIngredientSheet
      v-model="linkOpen"
      :name="linkLine?.name ?? ''"
      :category="linkLine?.category"
      :unit="linkLine?.unit"
      :pack-unit="linkLine?.packUnit"
      @picked="onLinked"
    />
    <CurrencyConfirmSheet v-model="currencyOpen" @proceed="onCurrencyProceed" @changed="onCurrencyChanged" />
    <ImageLightbox
      v-model="lightboxOpen"
      v-model:page="page"
      :src="imageUrl"
      :alt="t('triage.detail.receiptAlt')"
      :label="t('triage.detail.zoom.dialog')"
      :close-label="t('common.action.close')"
      :zoom-in-label="t('triage.detail.zoom.zoomIn')"
      :zoom-out-label="t('triage.detail.zoom.zoomOut')"
      :page-count="pageCount"
      :page-label="t('triage.detail.page', { n: page, total: pageCount })"
      :prev-label="t('triage.detail.pagePrev')"
      :next-label="t('triage.detail.pageNext')"
      :return-focus="zoomButton"
    />
  </div>
</template>
