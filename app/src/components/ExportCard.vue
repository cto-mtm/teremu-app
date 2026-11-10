<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { EXPORT_DATASETS, EXPORT_PERIODS, periodBounds, type ExportDataset, type ExportPeriod } from '@teremu/shared'
import { apiDownload, saveBlob } from '../lib/api'
import { todayFor } from '../lib/dates'
import { useAuthStore } from '../stores/auth'
import BaseButton from './BaseButton.vue'

/**
 * Settings → Money → Export: a dataset and a calendar period, downloaded
 * as CSV in the dialect of the restaurant's money (GET /exports/:dataset,
 * docs/assistant-refinement-plan.md §5). Free exports the current
 * quarter; the server enforces it, this card just says so before asking.
 */
const { t } = useI18n()
const auth = useAuthStore()

// The invoices behind the books are Triage's too: the server asks for both.
const datasets = computed(() =>
  EXPORT_DATASETS.filter((d) => auth.can('triage') || (d !== 'invoices' && d !== 'invoice-lines')),
)
const dataset = ref<ExportDataset>('invoices')
if (!auth.can('triage')) dataset.value = 'expenses'
const period = ref<ExportPeriod>('quarter')

const locked = computed(() => auth.profile?.plan === 'free' && period.value !== 'quarter')
const bounds = computed(() => periodBounds(period.value, todayFor(auth.profile?.timezone)))

const busy = ref(false)
const message = ref<{ kind: 'error' | 'truncated'; text: string } | null>(null)

async function download(): Promise<void> {
  busy.value = true
  message.value = null
  const { from, to } = bounds.value
  const res = await apiDownload(`/exports/${dataset.value}?from=${from}&to=${to}`)
  busy.value = false
  if (!res.ok) {
    message.value = { kind: 'error', text: res.status === 402 ? t('settings.export.locked') : t('settings.export.failed') }
    return
  }
  saveBlob(res.data.blob, res.data.filename)
  if (res.data.truncated) message.value = { kind: 'truncated', text: t('settings.export.truncated') }
}
</script>

<template>
  <div class="card space-y-3" data-testid="export-card">
    <div class="text-sm font-semibold">{{ t('settings.export.title') }}</div>
    <p class="text-xs text-smoke">{{ t('settings.export.desc') }}</p>
    <div class="flex flex-wrap items-end gap-2">
      <label class="space-y-1 text-sm">
        <span class="text-xs text-smoke">{{ t('settings.export.dataset') }}</span>
        <select v-model="dataset" class="input w-auto" data-testid="export-dataset">
          <option v-for="d in datasets" :key="d" :value="d">{{ t('settings.export.datasets.' + d) }}</option>
        </select>
      </label>
      <label class="space-y-1 text-sm">
        <span class="text-xs text-smoke">{{ t('settings.export.period') }}</span>
        <select v-model="period" class="input w-auto" data-testid="export-period">
          <option v-for="p in EXPORT_PERIODS" :key="p" :value="p">{{ t('settings.export.periods.' + p) }}</option>
        </select>
      </label>
      <BaseButton variant="ghost" :disabled="busy || locked" data-testid="export-download" @click="download">
        {{ busy ? t('settings.export.downloading') : t('settings.export.download') }}
      </BaseButton>
    </div>
    <p class="text-xs text-smoke">{{ t('settings.export.range', { from: bounds.from, to: bounds.to }) }}</p>
    <p v-if="locked" class="text-xs text-coral-600" role="status" data-testid="export-locked">
      {{ t('settings.export.locked') }}
      <RouterLink to="/pricing" class="font-medium text-ember-700 hover:underline">{{ t('pricing.seePlans') }}</RouterLink>
    </p>
    <p v-else-if="message" class="text-xs" :class="message.kind === 'error' ? 'text-coral-600' : 'text-smoke'" role="status">
      {{ message.text }}
    </p>
  </div>
</template>
