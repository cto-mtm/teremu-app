<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { useInvoicesStore } from '../stores/invoices'
import { useKitchenStore } from '../stores/kitchen'
import { useRange } from '../composables/useRange'
import { PAID_RANGES, RANGE_KEY, RANGES } from '../lib/range'
import UpgradeNotice from './UpgradeNotice.vue'

/**
 * The chart range tabs: 4 weeks · 12 weeks · Quarter · Year
 * (docs/client-feedback-2026-11-plan.md #9, Decision 3). Once at the top
 * of Pulse and once on each detail page — every instance drives the same
 * useRange() choice, so picking "Year" on a vendor page leaves Pulse on
 * Year too. On Free, Quarter and Year carry a "Pro" badge and, when
 * picked, show the history upsell under the strip (the charts stay on 12
 * weeks meanwhile). The selected pill slides — Recipe 9 in
 * transitions.css, transform only. When a store hit its page guard
 * before covering the range, a note under the strip says the charts may
 * be short.
 */
const { t } = useI18n()
const auth = useAuthStore()
const { range, locked, select } = useRange()

const free = computed(() => auth.profile?.plan === 'free')
// The stores ran out of pages before the range was covered (windowFetch).
const invoicesStore = useInvoicesStore()
const kitchen = useKitchenStore()
const partial = computed(() => invoicesStore.partial || kitchen.partial)
const index = computed(() => RANGES.indexOf(range.value))
</script>

<template>
  <div class="space-y-2">
    <div
      class="relative grid grid-cols-4 rounded-xl bg-gray-100 p-1 sm:inline-grid sm:min-w-[22rem]"
      role="tablist"
      :aria-label="t('range.aria')"
      data-testid="range-tabs"
    >
      <!-- One pill, 1/4 of the strip, moved under the selected tab -->
      <span
        class="range-pill pointer-events-none absolute inset-y-1 left-1 rounded-lg bg-white shadow-sm"
        :style="{ width: 'calc((100% - 0.5rem) / 4)', transform: `translateX(${index * 100}%)` }"
        aria-hidden="true"
      />
      <button
        v-for="r in RANGES"
        :key="r"
        role="tab"
        :aria-selected="range === r"
        class="relative flex min-w-0 flex-wrap items-center justify-center gap-x-1 gap-y-0.5 rounded-lg px-1 py-1.5 text-center text-xs font-medium leading-tight sm:px-2 sm:text-sm"
        :class="range === r ? 'text-ink' : 'text-smoke hover:text-ink'"
        :data-range="r"
        @click="select(r)"
      >
        {{ t('range.tab.' + RANGE_KEY[r]) }}
        <span
          v-if="free && PAID_RANGES.includes(r)"
          class="rounded bg-ember/15 px-1 text-[9px] font-bold uppercase leading-4 text-ember-700"
        >
          {{ t('range.pro') }}
        </span>
      </button>
    </div>
    <Transition name="range-note">
      <UpgradeNotice v-if="locked" :title="t('range.lockedTitle')" reason="history" data-testid="range-locked" />
    </Transition>
    <p v-if="partial" class="text-[11px] text-coral-600" role="status" data-testid="range-partial">{{ t('range.partial') }}</p>
  </div>
</template>
