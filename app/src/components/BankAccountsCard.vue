<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { useBankStore } from '../stores/bank'
import BaseButton from './BaseButton.vue'

/**
 * Settings → Bank (docs/bank-feeds.md §Reconciliation UI): the accounts
 * statements were uploaded for, archive / reactivate, and the way to /bank.
 * Thresholds, terms, rules and the email toggle join it in Phase 1c.
 */
const { t, d } = useI18n()
const auth = useAuthStore()
const bank = useBankStore()
const canEdit = computed(() => auth.can('finance', 'edit'))

onMounted(() => void bank.load())

const day = (iso: string | null) => (iso ? d(new Date(`${iso}T12:00:00`), 'short') : '')
</script>

<template>
  <div class="card space-y-3">
    <div>
      <div class="text-sm font-semibold">{{ t('bank.settings.title') }}</div>
      <p class="mt-0.5 text-xs text-smoke">{{ t('bank.settings.desc') }}</p>
    </div>
    <p v-if="bank.loaded && bank.accounts.length === 0" class="text-xs text-smoke">{{ t('bank.settings.none') }}</p>
    <ul v-else class="divide-y divide-black/5 text-sm">
      <li v-for="a in bank.accounts" :key="a.id" class="flex items-center justify-between gap-3 py-2">
        <div class="min-w-0">
          <div class="truncate font-semibold" :class="a.status === 'archived' ? 'text-smoke' : ''">{{ a.label }}</div>
          <div class="text-xs text-smoke">
            {{ a.currency }}
            <template v-if="a.coveredThrough"> · {{ t('bank.coveredThrough', { date: day(a.coveredThrough) }) }}</template>
            <template v-if="a.status === 'archived'"> · {{ t('bank.settings.archived') }}</template>
          </div>
        </div>
        <BaseButton
          v-if="canEdit"
          variant="ghost"
          @click="bank.updateAccount(a.id, { status: a.status === 'archived' ? 'active' : 'archived' })"
        >
          {{ a.status === 'archived' ? t('bank.settings.restore') : t('bank.settings.archive') }}
        </BaseButton>
      </li>
    </ul>
    <RouterLink to="/bank" class="btn-ghost inline-block" data-testid="settings-bank">{{ t('bank.settings.open') }}</RouterLink>
  </div>
</template>
