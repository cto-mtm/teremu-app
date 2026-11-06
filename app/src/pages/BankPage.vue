<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { useBankStore } from '../stores/bank'
import type { BankStatement } from '../lib/types'
import BaseButton from '../components/BaseButton.vue'
import PageLoader from '../components/PageLoader.vue'
import AppIcon from '../components/AppIcon.vue'
import BankStatementSheet from '../components/BankStatementSheet.vue'

/**
 * /bank — reconciliation only, no upload of its own (docs/bank-feeds.md
 * §Reconciliation UI, decision 2026-11-05): statements come in through the
 * scanner like every other document. Phase 1a: the accounts and the
 * statement list, a PDF's review; the matched / unmatched lists are 1b.
 * Reached from the Pulse banner, Settings and the scanner — no nav tab.
 */
const { t, d } = useI18n()
const router = useRouter()
const auth = useAuthStore()
const bank = useBankStore()
const canEdit = computed(() => auth.can('finance', 'edit'))
const reviewError = ref<string | null>(null)

onMounted(() => void bank.load())

const accountLabel = (id: string | null) => bank.accounts.find((a) => a.id === id)?.label ?? ''
const day = (iso: string | null) => (iso ? d(new Date(`${iso}T12:00:00`), 'short') : '')

async function review(s: BankStatement) {
  reviewError.value = await bank.review(s.id)
}

async function remove(s: BankStatement) {
  if (!confirm(t('bank.statement.confirmDelete'))) return
  await bank.remove(s.id)
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h1 class="text-xl font-bold">{{ t('bank.title') }}</h1>
        <p class="text-xs text-smoke">{{ t('bank.subtitle') }}</p>
      </div>
      <BaseButton v-if="canEdit && auth.can('scan')" data-testid="bank-upload" @click="router.push('/scan')">
        <AppIcon name="scan" class="h-4 w-4 shrink-0" /> {{ t('bank.upload') }}
      </BaseButton>
    </div>

    <PageLoader v-if="!bank.loaded" :cards="0" :lines="4" />
    <template v-else>
      <p v-if="bank.error" class="card text-sm text-coral" role="alert">{{ t('bank.loadFailed') }}</p>

      <div v-if="bank.statements.length === 0" class="card space-y-2 py-8 text-center text-sm text-smoke">
        <p>{{ t('bank.empty') }}</p>
        <p class="text-xs">{{ t('bank.uploadHint') }}</p>
      </div>

      <template v-else>
        <section v-if="bank.accounts.length" class="space-y-2">
          <h2 class="text-sm font-semibold">{{ t('bank.accounts') }}</h2>
          <div class="flex flex-wrap gap-2">
            <span
              v-for="a in bank.accounts"
              :key="a.id"
              class="rounded-full border border-black/10 bg-white px-3 py-1 text-xs"
              :class="a.status === 'archived' ? 'opacity-60' : ''"
            >
              <span class="font-semibold">{{ a.label }}</span>
              <span v-if="a.coveredThrough" class="text-smoke"> · {{ t('bank.coveredThrough', { date: day(a.coveredThrough) }) }}</span>
            </span>
          </div>
        </section>

        <section class="space-y-2">
          <h2 class="text-sm font-semibold">{{ t('bank.statements') }}</h2>
          <ul class="card divide-y divide-black/5 p-0" data-testid="bank-statements">
            <li v-for="s in bank.statements" :key="s.id" class="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <div class="min-w-0 flex-1">
                <div class="truncate font-semibold">
                  {{ s.accountId ? accountLabel(s.accountId) : s.fileName }}
                </div>
                <div class="text-xs text-smoke">
                  {{ t('bank.statement.period', { from: day(s.periodFrom), to: day(s.periodTo) }) }}
                  · {{ t(`bank.format.${s.format}`) }}
                  · {{ t('bank.statement.rows', { n: s.counts.rows }, s.counts.rows) }}
                </div>
              </div>
              <span
                class="rounded-full px-2 py-0.5 text-xs font-semibold"
                :class="s.integrity === 'mismatch' ? 'bg-coral/10 text-coral' : 'bg-black/5 text-smoke'"
              >
                {{ s.status === 'confirmed' ? t(`bank.integrity.${s.integrity}`) : t(`bank.statement.status.${s.status}`) }}
              </span>
              <BaseButton v-if="canEdit && s.status === 'review'" variant="ghost" @click="review(s)">{{ t('bank.statement.review') }}</BaseButton>
              <button
                v-if="canEdit"
                class="rounded-full p-1.5 text-smoke hover:text-coral"
                :aria-label="t('bank.statement.delete')"
                @click="remove(s)"
              >
                <AppIcon name="x" class="h-4 w-4" />
              </button>
            </li>
          </ul>
          <p v-if="reviewError" class="text-xs text-coral" role="alert">{{ t(`bank.error.${reviewError}`) }}</p>
        </section>
      </template>
    </template>

    <BankStatementSheet />
  </div>
</template>
