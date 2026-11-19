<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { analyticsConsent, setAnalyticsConsent } from '../lib/analytics'
import { legalUrl } from '../lib/legal'
import type { SupportedLocale } from '../i18n'

/**
 * Settings → You → Usage statistics: where the consent given at sign-up
 * (lib/analytics.ts, legal.acceptNotice) is withdrawn — one tap, on this
 * device — or given back.
 */
const { t, locale } = useI18n()
</script>

<template>
  <div class="card space-y-3" data-testid="analytics-card">
    <div class="text-sm font-semibold">{{ t('settings.analytics.title') }}</div>
    <p class="text-xs text-smoke">
      {{ t('settings.analytics.desc') }}
      <a :href="legalUrl('privacy', locale as SupportedLocale)" target="_blank" rel="noopener" class="underline">{{ t('legal.linkPrivacy') }}</a>
    </p>
    <label class="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        data-testid="analytics-consent"
        :checked="analyticsConsent !== 'denied'"
        @change="setAnalyticsConsent(($event.target as HTMLInputElement).checked ? 'granted' : 'denied')"
      />
      <span>{{ t('settings.analytics.label') }}</span>
    </label>
  </div>
</template>
