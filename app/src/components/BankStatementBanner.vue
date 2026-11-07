<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { useBankStore } from '../stores/bank'
import { useAppNotice } from '../composables/useAppNotice'
import BaseButton from './BaseButton.vue'
import AppIcon from './AppIcon.vue'

/**
 * "Upload last month's statement" (docs/bank-feeds.md §The monthly loop,
 * step 1): on Pulse from the 1st until the month is covered, for finance
 * editors only — GET /me decides (`bankStatementDue`), after this person's
 * snooze or dismiss. Upload opens the one scanner; there is no other upload.
 * At most one app notice shows at a time (lib/appNotice.ts): it yields to
 * the shell's POS notice while that one is up.
 */
const { t, d } = useI18n()
const router = useRouter()
const auth = useAuthStore()
const bank = useBankStore()
const busy = ref(false)

const { winner } = useAppNotice()
const due = computed(() => (winner.value === 'bankStatement' ? (auth.profile?.bankStatementDue ?? null) : null))
const month = computed(() => (due.value ? d(new Date(`${due.value.period}-15T12:00:00`), 'monthYear') : ''))

async function act(action: 'snooze' | 'dismiss') {
  busy.value = true
  await bank.notice(action)
  busy.value = false
}
</script>

<template>
  <Transition name="list">
    <div v-if="due" class="card flex flex-col gap-3 border-ember/30 sm:flex-row sm:items-center" role="status" data-testid="bank-banner">
      <AppIcon name="book" class="hidden h-6 w-6 shrink-0 text-ember sm:block" />
      <div class="min-w-0 flex-1">
        <div class="text-sm font-semibold">{{ t('bank.banner.title', { month }) }}</div>
        <p class="text-xs text-smoke">{{ t('bank.banner.body') }}</p>
        <p v-if="due.accounts.length > 1" class="text-xs text-smoke">{{ t('bank.banner.accounts', { accounts: due.accounts.map((a) => a.label).join(', ') }) }}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <BaseButton v-if="auth.can('scan')" data-testid="bank-banner-upload" @click="router.push('/scan')">{{ t('bank.banner.upload') }}</BaseButton>
        <BaseButton variant="ghost" :disabled="busy" @click="act('snooze')">{{ t('bank.banner.snooze') }}</BaseButton>
        <BaseButton variant="ghost" :disabled="busy" data-testid="bank-banner-dismiss" @click="act('dismiss')">{{ t('bank.banner.dismiss') }}</BaseButton>
      </div>
    </div>
  </Transition>
</template>
