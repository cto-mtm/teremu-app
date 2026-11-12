<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useNavDrawer } from '../composables/useNavDrawer'

/** Phones only: the nav drawer's button, in the page's title row (md+
 * has the persistent sidebar). In flow instead of floating, so pages
 * don't need a blank band at the top to clear it. */
const { t } = useI18n()
const { navOpen } = useNavDrawer()
</script>

<template>
  <button
    class="glass -ml-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl shadow-card md:hidden"
    :aria-label="t('shell.openNav')"
    data-testid="page-nav"
    @click="navOpen = true"
  >
    <svg viewBox="0 0 24 24" class="h-5 w-5 text-ink" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
      <path d="M4 6h16M4 12h16M4 18h16" />
    </svg>
  </button>
</template>
