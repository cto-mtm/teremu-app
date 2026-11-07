<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import { RouterLink } from 'vue-router'
import AppIcon, { type AppIconName } from './AppIcon.vue'

/**
 * The app-wide notice (AppShell's slot, docs/pos.md §The notice): one line
 * that says what waits, why it matters, one action and "later". Which
 * notice shows — at most one — is `useAppNotice()`'s call; this only draws
 * it. Phone: icon + text, the two buttons under it; from `sm` one row.
 */
defineProps<{
  id: string
  icon: AppIconName
  title: string
  body?: string
  to: RouteLocationRaw
  actionLabel: string
  dismissLabel: string
  busy?: boolean
}>()
defineEmits<{ dismiss: [] }>()
</script>

<template>
  <div
    class="flex flex-col gap-3 rounded-2xl border border-ember-200 bg-ember-50 px-4 py-3 shadow-card sm:flex-row sm:items-center"
    role="status"
    data-testid="app-notice"
    :data-notice="id"
  >
    <div class="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
      <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-ember text-white" aria-hidden="true">
        <AppIcon :name="icon" class="h-5 w-5" />
      </span>
      <div class="min-w-0">
        <p class="text-sm font-semibold text-ink">{{ title }}</p>
        <p v-if="body" class="text-xs text-smoke">{{ body }}</p>
      </div>
    </div>
    <div class="flex shrink-0 gap-2 pl-12 sm:pl-0">
      <RouterLink :to="to" class="btn-primary" data-testid="app-notice-action">{{ actionLabel }}</RouterLink>
      <button type="button" class="btn-ghost" :disabled="busy" data-testid="app-notice-dismiss" @click="$emit('dismiss')">
        {{ dismissLabel }}
      </button>
    </div>
  </div>
</template>
