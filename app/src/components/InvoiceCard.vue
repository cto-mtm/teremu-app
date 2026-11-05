<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatMoney } from '../i18n'
import { armHero, heroStyle } from '../composables/useHero'
import { RouterLink } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { DEFAULT_CURRENCY, isRateTaxKind } from '../lib/schemas'
import type { Invoice } from '../lib/types'

const props = defineProps<{ invoice: Invoice; canDismiss?: boolean }>()
const emit = defineEmits<{ dismiss: [id: string] }>()
const { t, d } = useI18n()
const auth = useAuthStore()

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
  if (props.invoice.vendorName) return props.invoice.vendorName
  if (props.invoice.status === 'processing') return t('triage.reading')
  if (props.invoice.status === 'failed') return t('triage.detail.scanFallback')
  return t('triage.detail.invoiceFallback')
})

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
      class="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-ember-50 text-ember-700"
      :style="heroStyle('invoice', invoice.id)"
    >
      <svg viewBox="0 0 24 24" class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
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
        <span v-if="invoice.source === 'email'" class="mr-1 font-semibold text-ember-700">📧 {{ t('triage.fromEmail') }} ·</span>
        <template v-if="invoice.status === 'processing'">
          <span :class="stale ? 'text-coral-600' : ''">
            {{ stale ? t('triage.stuck') : t('triage.processingHint') }}
          </span>
        </template>
        <template v-else-if="invoice.status === 'needs_review'">
          {{
            t('triage.itemsSummary', {
              n: invoice.lineItems.length,
              total: formatMoney(invoice.total ?? 0, docCurrency),
              date: invoice.invoiceDate ? d(new Date(invoice.invoiceDate + 'T12:00:00'), 'short') : '',
            })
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
    <span v-else-if="invoice.status === 'needs_review'" class="shrink-0 text-xs font-bold text-ember-600">
      {{ t('triage.review') }} →
    </span>
    <span v-else-if="invoice.status === 'failed'" class="shrink-0 text-coral">⚠</span>
    </component>

    <!-- A scan that will never be an invoice (a hand, a menu, a blur)
         has nothing to review — let it leave the inbox from here. -->
    <button
      v-if="canDismiss && invoice.status === 'failed'"
      class="-mr-1 shrink-0 rounded-full px-2 py-1 text-smoke hover:bg-coral-50 hover:text-coral"
      :aria-label="t('triage.dismiss')"
      @click="emit('dismiss', invoice.id)"
    >
      ✕
    </button>
  </div>
</template>
