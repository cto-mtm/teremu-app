<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useFirstSteps } from '../composables/useFirstSteps'
import AppIcon from './AppIcon.vue'

/** The new owner's three first steps, on the home screen
 * (composables/useFirstSteps.ts says what they are and when they show). */
const { t } = useI18n()
const { steps, next, doneCount, visible, hide } = useFirstSteps()
</script>

<template>
  <section v-if="visible" class="card space-y-3" data-testid="first-steps" :aria-label="t('firstSteps.title')">
    <div class="flex items-start justify-between gap-3">
      <div>
        <h2 class="text-base font-bold">{{ t('firstSteps.title') }}</h2>
        <p class="text-xs text-smoke">{{ t('firstSteps.progress', { done: doneCount, total: steps.length }) }}</p>
      </div>
      <button class="shrink-0 text-xs font-medium text-smoke hover:text-ink" @click="hide">{{ t('firstSteps.hide') }}</button>
    </div>
    <ol class="space-y-2">
      <li v-for="s in steps" :key="s.key">
        <RouterLink
          :to="s.to"
          class="flex items-start gap-3 rounded-xl p-2 transition-colors"
          :class="s === next ? 'bg-ember-50 hover:bg-ember-100' : 'hover:bg-gray-50'"
          :data-testid="`first-step-${s.key}`"
          :aria-current="s === next ? 'step' : undefined"
        >
          <span
            class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
            :class="s.done ? 'bg-herb text-white' : s === next ? 'bg-ember text-white' : 'bg-gray-100 text-smoke'"
          >
            <AppIcon :name="s.done ? 'check' : s.icon" class="h-4 w-4" />
          </span>
          <span class="min-w-0">
            <span class="block text-sm font-semibold" :class="s.done ? 'text-smoke line-through decoration-gray-300' : ''">
              {{ t(`firstSteps.${s.key}.${s.done ? 'done' : 'title'}`) }}
            </span>
            <span v-if="!s.done" class="block text-xs leading-relaxed text-smoke">{{ t(`firstSteps.${s.key}.body`) }}</span>
          </span>
        </RouterLink>
      </li>
    </ol>
  </section>
</template>
