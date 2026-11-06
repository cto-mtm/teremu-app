<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatMoney } from '../i18n'
import { armHero, heroStyle } from '../composables/useHero'
import { RouterLink } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { useInvoicesStore } from '../stores/invoices'
import { DEFAULT_CURRENCY, isRateTaxKind } from '../lib/schemas'
import type { Invoice } from '../lib/types'
import { payrollTitle } from '../lib/payroll'
import AppIcon from './AppIcon.vue'

const props = defineProps<{ invoice: Invoice; canDismiss?: boolean }>()
const emit = defineEmits<{ dismiss: [id: string] }>()
const { t, d } = useI18n()
const auth = useAuthStore()
const invoicesStore = useInvoicesStore()

// A pending document's amounts are PRINTED, in its own currency (no rate
// exists before approval) — the one place outside Triage detail that
// formats with the document currency (docs/multi-currency.md).
const docCurrency = computed(
  () => props.invoice.currency ?? auth.profile?.currency ?? DEFAULT_CURRENCY,
)

// The big number is the PRINTED gross total, everywhere (#7). A document
// whose totals block prints a tax says so in one small hint.
const taxed = computed(() =>
  (props.invoice.taxes ?? []).some((tx) => isRateTaxKind(tx.kind) && tx.amount > 0),
)
const taxKind = computed(() => auth.profile?.countryProfile?.purchaseTaxKind ?? 'other')

// Processing normally resolves in seconds; past 90s assume the trigger
// hiccuped and open the escape hatch (detail page has a retry).
const STALE_MS = 90_000
const stale = computed(
  () => props.invoice.status === 'processing' && Date.now() - props.invoice.createdAt > STALE_MS,
)

// "Reading…" only while OCR is actually running. A failed scan is a neutral
// "Scan" — "Invoice" over "this doesn't look like an invoice" contradicts
// itself. The title is a paired hero, so this mirrors the detail page.
const title = computed(() => {
  // A payslip (#16) has no vendor: "Nóminas · octubre de 2026".
  if (props.invoice.docType === 'payslip') return payrollTitle(t, d, props.invoice.payslip?.period)
  if (props.invoice.vendorName) return props.invoice.vendorName
  if (props.invoice.status === 'processing') return t('triage.reading')
  if (props.invoice.status === 'failed') return t('triage.detail.scanFallback')
  return t('triage.detail.invoiceFallback')
})

// ── Thumbnail (#10) ──────────────────────────────────────────────
// The first page, rendered server-side (GET /invoices/:id/thumb), loaded
// only once the card scrolls into view and cached per id in the store.
// The receipt icon stays while it is pending, failed, or for a text-only
// email invoice (no page image at all — not even requested).
// thumbReady false = the server knows page 1 doesn't decode: don't ask.
const hasPage = computed(
  () => Boolean(props.invoice.imagePath || props.invoice.imagePaths?.length) && props.invoice.thumbReady !== false,
)
// While OCR runs the pipeline is rendering it already; wait for its flag
// rather than racing it with a lazy render.
const thumbWanted = computed(
  () => hasPage.value && (props.invoice.status !== 'processing' || props.invoice.thumbReady === true),
)
const thumbBox = ref<HTMLElement | null>(null)
const visible = ref(false)
const thumb = ref<string | null>(null)
let observer: IntersectionObserver | null = null
onMounted(() => {
  if (typeof IntersectionObserver === 'undefined') {
    visible.value = true
    return
  }
  observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return
      visible.value = true
      observer?.disconnect()
      observer = null
    },
    { rootMargin: '200px' },
  )
  if (thumbBox.value) observer.observe(thumbBox.value)
})
// The box is re-created when the card flips between <div> and RouterLink
// (OCR finished): follow it.
watch(thumbBox, (el, old) => {
  if (old) observer?.unobserve(old)
  if (el) observer?.observe(el)
})
onBeforeUnmount(() => observer?.disconnect())
watch(
  [visible, thumbWanted, () => props.invoice.id],
  async ([isVisible, wanted, id]) => {
    if (!isVisible || !wanted || thumb.value) return
    const url = await invoicesStore.thumbUrl(id)
    if (id === props.invoice.id) thumb.value = url
  },
  { immediate: true },
)
// The blob: URL belongs to the store's cache (revoked on location switch),
// not to this card — unmounting must not revoke it.

// Computed so the card becomes tappable the moment OCR finishes — or
// the moment a stuck invoice needs rescuing.
const clickable = computed(
  () =>
    props.invoice.status === 'needs_review' ||
    props.invoice.status === 'failed' ||
    stale.value,
)
</script>

<template>
  <!-- The link and the dismiss button are siblings: a button nested
       inside an <a> is invalid HTML and screen readers expose it
       inconsistently. -->
  <div class="card flex items-center gap-3" :class="clickable ? 'hover:border-ember/40' : 'opacity-70'">
    <component
      :is="clickable ? RouterLink : 'div'"
      :to="clickable ? `/triage/${invoice.id}` : undefined"
      class="flex min-w-0 flex-1 items-center gap-3"
      @click="clickable && armHero('invoice', invoice.id)"
    >
    <!-- HERO SOURCE: this thumbnail morphs into the detail page's receipt
         image. Named only while armed (the card being opened) — see
         composables/useHero.ts and docs/animations.md §1. -->
    <div
      ref="thumbBox"
      class="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-ember-50 text-ember-700"
      :style="heroStyle('invoice', invoice.id)"
    >
      <img v-if="thumb" :src="thumb" alt="" class="h-full w-full object-cover" data-testid="invoice-thumb" />
      <svg v-else viewBox="0 0 24 24" class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M6 3h12v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21zM9 8h6M9 12h6" />
      </svg>
    </div>

    <div class="min-w-0 flex-1">
      <!-- Paired hero: the title text morphs too (same-name recipe). -->
      <div
        class="truncate font-semibold"
        :style="heroStyle('invoice', invoice.id, '-title')"
      >
        {{ title }}
      </div>
      <div class="text-xs text-smoke">
        <!-- Source badge: it arrived by email, nobody scanned it -->
        <span v-if="invoice.source === 'email'" class="mr-1 font-semibold text-ember-700" data-testid="invoice-source-email"><AppIcon name="mail" class="icon-inline" /> {{ t('triage.fromEmail') }} ·</span>
        <template v-if="invoice.status === 'processing'">
          <span :class="stale ? 'text-coral-600' : ''">
            {{ stale ? t('triage.stuck') : t('triage.processingHint') }}
          </span>
        </template>
        <template v-else-if="invoice.status === 'needs_review' && invoice.docType === 'payslip'">
          {{
            t('triage.detail.payslip.summary', {
              employees:
                invoice.payslip?.employeeCount != null
                  ? t('triage.detail.payslip.employeesN', { n: invoice.payslip.employeeCount }, invoice.payslip.employeeCount)
                  : t('triage.detail.docType.payslip'),
              total: formatMoney(invoice.total ?? 0, docCurrency),
            })
          }}
        </template>
        <template v-else-if="invoice.status === 'needs_review'">
          {{
            t('triage.itemsSummary', {
              n: invoice.lineItems.length,
              total: formatMoney(invoice.total ?? 0, docCurrency),
              date: invoice.invoiceDate ? d(new Date(invoice.invoiceDate + 'T12:00:00'), 'short') : '',
            }, invoice.lineItems.length)
          }}
          <!-- The gross printed total carries tax; the breakdown is on the
               detail page (docs/client-feedback-2026-11-plan.md #7). -->
          <span v-if="taxed" class="ml-0.5">({{ t('triage.taxIncl.' + taxKind) }})</span>
        </template>
        <template v-else-if="invoice.status === 'failed'">
          {{
            invoice.error === 'unreadable'
              ? t('triage.failedUnreadable')
              : invoice.error === 'not_a_document'
                ? t('triage.failedNotDocument')
                : invoice.error === 'fetch_failed'
                  ? t('triage.failedFetch')
                  : invoice.error === 'bank_statement'
                    ? t('triage.failedBankStatement')
                    : invoice.error === 'bank_statement_limit'
                      ? t('triage.failedBankStatementLimit')
                      : t('triage.failedProcessing')
          }}
        </template>
      </div>
    </div>

    <span
      v-if="invoice.status === 'processing'"
      class="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-gray-200 border-t-smoke"
      role="status"
      :aria-label="t('common.status.processing')"
    />
    <span v-else-if="invoice.status === 'needs_review'" class="inline-flex shrink-0 items-center gap-0.5 text-xs font-bold text-ember-600">
      {{ t('triage.review') }}
      <AppIcon name="arrow-right" class="h-3.5 w-3.5 shrink-0" />
    </span>
    <AppIcon v-else-if="invoice.status === 'failed'" name="alert-triangle" class="h-4 w-4 shrink-0 text-coral" data-testid="invoice-failed-icon" />
    </component>

    <!-- A scan that will never be an invoice (a hand, a menu, a blur)
         has nothing to review — let it leave the inbox from here. -->
    <button
      v-if="canDismiss && invoice.status === 'failed'"
      class="-mr-1 shrink-0 rounded-full px-2 py-1 text-smoke hover:bg-coral-50 hover:text-coral"
      :aria-label="t('triage.dismiss')"
      @click="emit('dismiss', invoice.id)"
    >
      <AppIcon name="x" class="h-4 w-4 shrink-0" />
    </button>
  </div>
</template>
