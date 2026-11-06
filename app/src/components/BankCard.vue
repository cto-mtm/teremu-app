<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { useBankStore } from '../stores/bank'
import { DEFAULT_CURRENCY } from '../lib/schemas'
import AppIcon from './AppIcon.vue'

/**
 * Pulse → Bank (docs/bank-feeds.md §Reconciliation UI): the statement
 * month's counts, each linking to /bank. Follows the latest month a
 * statement covers, not the range tabs (a point-in-time ledger that says
 * which month). Shown once a bank account exists; discovery before that is
 * the Settings card and the scanner.
 */
const { t, d, n } = useI18n()
const auth = useAuthStore()
const bank = useBankStore()

onMounted(() => {
  if (!bank.reconLoaded) void bank.loadRecon()
})

const recon = computed(() => bank.recon)
const month = computed(() => (recon.value ? d(new Date(`${recon.value.month}-15T12:00:00`), 'monthYear') : ''))
// The counts' totals are in the restaurant's base currency (the view says which).
const money = (minor: number) => n(minor / 100, { key: 'currency', currency: recon.value?.base ?? auth.profile?.currency ?? DEFAULT_CURRENCY })
</script>

<template>
  <RouterLink v-if="recon" to="/bank" class="card block space-y-2 hover:border-ember/40" data-testid="bank-card">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2 text-sm font-semibold">
        <AppIcon name="book" class="h-4 w-4 text-ember" />
        {{ t('bank.card.title', { month }) }}
      </div>
      <AppIcon name="chevron-right" class="h-4 w-4 text-smoke" />
    </div>
    <dl class="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
      <div>
        <dt class="text-smoke">{{ t('bank.card.outflows') }}</dt>
        <dd class="text-base font-bold tabular-nums">{{ recon.counts.outflows }}</dd>
      </div>
      <div>
        <dt class="text-smoke">{{ t('bank.card.matched') }}</dt>
        <dd class="text-base font-bold tabular-nums">{{ recon.counts.matched + recon.counts.suggested }}</dd>
      </div>
      <div>
        <dt class="text-smoke">{{ t('bank.card.paidNoReceipt') }}</dt>
        <dd class="text-base font-bold tabular-nums" :class="recon.counts.paidNoReceipt ? 'text-coral' : ''" data-testid="bank-card-unexplained">
          {{ recon.counts.paidNoReceipt }}
          <span v-if="recon.counts.paidNoReceipt" class="text-xs font-semibold">{{ money(recon.counts.paidNoReceiptMinor) }}</span>
        </dd>
      </div>
      <div>
        <dt class="text-smoke">{{ t('bank.card.receiptNotPaid') }}</dt>
        <dd class="text-base font-bold tabular-nums">
          {{ recon.counts.receiptNotPaid }}
          <span v-if="recon.counts.receiptNotPaid" class="text-xs font-semibold">{{ money(recon.counts.receiptNotPaidMinor) }}</span>
        </dd>
      </div>
    </dl>
  </RouterLink>
</template>
