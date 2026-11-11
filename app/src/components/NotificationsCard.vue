<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useBrowserNotify } from '../composables/useBrowserNotify'
import BaseButton from './BaseButton.vue'

/**
 * Settings → You → Notifications: browser reminders on THIS device (what
 * they are and when they appear: lib/browserNotify.ts). The permission is
 * asked from the button, never on load.
 */
const { t } = useI18n()
const notify = useBrowserNotify()

const state = computed<'unsupported' | 'denied' | 'on' | 'off'>(() =>
  !notify.supported.value ? 'unsupported' : notify.permission.value === 'denied' ? 'denied' : notify.enabled.value ? 'on' : 'off',
)

async function test(): Promise<void> {
  await notify.show({
    id: 'test',
    title: t('settings.notifications.testTitle'),
    body: t('settings.notifications.testBody'),
    url: '/settings?card=notifications',
    dismissLabel: t('settings.notifications.testDismiss'),
  })
}
</script>

<template>
  <div class="card space-y-3" data-testid="notifications-card">
    <div class="text-sm font-semibold">{{ t('settings.notifications.title') }}</div>
    <p class="text-xs text-smoke">{{ t('settings.notifications.desc') }}</p>
    <p v-if="state === 'unsupported'" class="text-xs text-smoke" data-testid="notifications-unsupported">
      {{ t('settings.notifications.unsupported') }}
    </p>
    <p v-else-if="state === 'denied'" class="text-xs text-coral-600" role="status" data-testid="notifications-denied">
      {{ t('settings.notifications.denied') }}
    </p>
    <div v-else class="flex flex-wrap items-center gap-2">
      <BaseButton v-if="state === 'off'" variant="ghost" data-testid="notifications-enable" @click="notify.enable">
        {{ t('settings.notifications.enable') }}
      </BaseButton>
      <template v-else>
        <span class="chip-down">{{ t('settings.notifications.on') }}</span>
        <BaseButton variant="ghost" data-testid="notifications-test" @click="test">{{ t('settings.notifications.test') }}</BaseButton>
        <BaseButton variant="ghost" data-testid="notifications-disable" @click="notify.disable">
          {{ t('settings.notifications.disable') }}
        </BaseButton>
      </template>
    </div>
  </div>
</template>
