<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { useRange } from '../composables/useRange'
import { todayFor } from '../lib/dates'
import { apiFetch } from '../lib/api'
import { taxesPaidSchema } from '../lib/schemas'
import { defaultTaxQuarter, shiftTaxPeriod, taxPeriod, type TaxPeriod, type TaxRange } from '@teremu/shared'
import AppIcon from './AppIcon.vue'
import InfoButton from './InfoButton.vue'

/**
 * "IVA soportado" / "Sales tax paid" (docs/client-feedback-2026-11-plan.md
 * #7, Decision 2): the purchase tax of the approved documents of a quarter
 * or a year, by rate on tap — in Spain the number the owner hands the
 * gestor for modelo 303. The sum is the server's (GET /taxes, the shared
 * sumTaxesPaid), so it covers the whole period, not just what the app has
 * loaded. Opens on the current quarter — the previous one during the first
 * 20 days of a quarter, when the 303 for it is filed. `refreshKey`
 * changes when an approval may have moved the number.
 *
 * The page's range tabs (#9): this card keeps its own quarter / year
 * tabs and stepper — filing is about a specific past period, which the
 * page tabs (always "to date") cannot name. Where the two map, the page
 * wins the default: picking Quarter on Pulse opens this card on the
 * quarter (still the previous one in its filing days), Year on the
 * current year. 4 / 12 weeks are not tax periods and leave the card
 * where it is.
 *
 * Approved documents with no tax breakdown are not in the sum, and the
 * card says how many (`missing`) so the period never reads as complete
 * when it is not.
 */
const props = defineProps<{ refreshKey?: number }>()
const { t, n, d } = useI18n()
const auth = useAuthStore()

const kind = computed(() => auth.profile?.countryProfile?.purchaseTaxKind ?? 'other')
const today = computed(() => todayFor(auth.profile?.timezone))
const { range: pageRange, effective: pageEffective } = useRange()
const initial = (): TaxPeriod =>
  pageEffective.value === 'year' ? taxPeriod(today.value, 'year') : defaultTaxQuarter(today.value)
const period = ref<TaxPeriod>(initial())
// The page's tabs moved to a period this card has: follow them.
watch([pageRange, pageEffective], () => {
  if (pageEffective.value === 'quarter' || pageEffective.value === 'year') period.value = initial()
})
const open = ref(false)

function setRange(range: TaxRange): void {
  if (range === period.value.range) return
  period.value = range === 'year' ? taxPeriod(period.value.from, 'year') : defaultTaxQuarter(today.value)
}
const step = (by: number) => (period.value = shiftTaxPeriod(period.value, by))
// Never past the current period: there is nothing to file there yet.
const atLatest = computed(() => period.value.to >= taxPeriod(today.value, period.value.range).to)

type Paid = {
  from: string
  to: string
  cappedFrom: string | null
  amount: number
  byRate: { rate: number | null; base: number; amount: number }[]
  documents: number
  missing: { documents: number; total: number }
}
const paid = ref<Paid | null>(null)
const failed = ref(false)
let seq = 0
watch(
  [period, () => props.refreshKey],
  async ([p]) => {
    const mine = ++seq
    failed.value = false
    const res = await apiFetch<Paid>(`/taxes?from=${p.from}&to=${p.to}`, undefined, taxesPaidSchema)
    if (mine !== seq) return
    if (res.ok) paid.value = res.data
    else failed.value = true
  },
  { immediate: true },
)

const label = computed(() => {
  const [y, m] = period.value.from.split('-').map(Number)
  return period.value.range === 'quarter'
    ? t('pulse.taxes.quarterOf', { q: Math.floor((m - 1) / 3) + 1, year: y })
    : t('pulse.taxes.yearOf', { year: y })
})
const rateLabel = (rate: number | null): string =>
  rate == null ? '' : n(rate / 100, Number.isInteger(rate) ? 'percentWhole' : 'percent')
</script>

<template>
  <div class="card space-y-2" data-testid="pulse-taxes">
    <div class="flex items-center justify-between gap-2">
      <div class="text-xs text-smoke">{{ t('pulse.taxes.title.' + kind) }}</div>
      <div class="inline-flex shrink-0 overflow-hidden rounded-lg border border-gray-200 text-xs font-semibold" role="tablist">
        <button
          v-for="r in ['quarter', 'year'] as const"
          :key="r"
          role="tab"
          :aria-selected="period.range === r"
          class="px-2.5 py-1"
          :class="period.range === r ? 'bg-ink text-white' : 'bg-white text-smoke hover:bg-gray-50'"
          @click="setRange(r)"
        >
          {{ t('pulse.taxes.range.' + r) }}
        </button>
      </div>
    </div>
    <div class="flex items-center gap-2 text-xs">
      <button class="rounded-full px-2 py-0.5 text-smoke hover:text-ink" :aria-label="t('pulse.taxes.prev')" @click="step(-1)"><AppIcon name="chevron-left" class="h-4 w-4 shrink-0" /></button>
      <span class="font-semibold" data-testid="pulse-taxes-period">{{ label }}</span>
      <button
        class="rounded-full px-2 py-0.5 text-smoke hover:text-ink disabled:opacity-30"
        :aria-label="t('pulse.taxes.next')"
        :disabled="atLatest"
        @click="step(1)"
      >
        <AppIcon name="chevron-right" class="h-4 w-4 shrink-0" />
      </button>
    </div>
    <button
      class="flex w-full items-baseline justify-between gap-2 text-left"
      :aria-expanded="open"
      :disabled="!paid?.byRate.length"
      @click="open = !open"
    >
      <span class="text-2xl font-bold" data-testid="pulse-taxes-amount">{{ paid ? n(paid.amount, 'currency') : '—' }}</span>
      <span v-if="paid?.byRate.length" class="text-xs font-semibold text-ember-700">
        {{ open ? t('pulse.taxes.hide') : t('pulse.taxes.byRate') }}
      </span>
    </button>
    <p v-if="failed" class="text-xs text-coral-600">{{ t('pulse.taxes.failed') }}</p>
    <p v-else-if="paid && paid.documents === 0" class="text-xs text-smoke">{{ t('pulse.taxes.empty') }}</p>
    <p v-else-if="paid" class="text-xs text-smoke">{{ t('pulse.taxes.documents', paid.documents) }}</p>
    <div v-if="!failed && paid?.missing.documents" class="flex items-center gap-1 text-xs text-ember-700" data-testid="pulse-taxes-missing">
      <span>{{ t('pulse.taxes.missing.' + kind, { count: paid.missing.documents }, paid.missing.documents) }}</span>
      <InfoButton :title="t('pulse.taxes.missingInfo.title')">
        <p>{{ t('pulse.taxes.missingInfo.p1', { amount: n(paid.missing.total, 'currency') }) }}</p>
        <p>{{ t('pulse.taxes.missingInfo.p2') }}</p>
        <p>{{ t('pulse.taxes.missingInfo.p3') }}</p>
      </InfoButton>
    </div>
    <ul v-if="open && paid?.byRate.length" class="divide-y divide-gray-100 text-sm">
      <li v-for="r in paid.byRate" :key="String(r.rate)" class="flex items-center justify-between py-1.5">
        <span>
          {{ r.rate == null ? t('pulse.taxes.noRate') : t('pulse.taxes.rateRow', { rate: rateLabel(r.rate) }) }}
          <span v-if="r.base" class="text-xs text-smoke">· {{ t('pulse.taxes.base', { amount: n(r.base, 'currency') }) }}</span>
        </span>
        <span class="font-semibold">{{ n(r.amount, 'currency') }}</span>
      </li>
    </ul>
    <p v-if="paid?.cappedFrom" class="text-[11px] text-smoke" data-testid="pulse-taxes-capped">
      {{ t('pulse.taxes.capped', { date: d(new Date(paid.cappedFrom + 'T12:00:00'), 'short') }) }}
    </p>
  </div>
</template>
