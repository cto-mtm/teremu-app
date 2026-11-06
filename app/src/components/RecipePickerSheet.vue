<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useKitchenStore } from '../stores/kitchen'
import { recipeDependents, recipeSuggestions } from '../lib/domain'
import type { MenuItem } from '../lib/types'
import BaseButton from './BaseButton.vue'
import IngredientCreateInline from './IngredientCreateInline.vue'
import IngredientPicker from './IngredientPicker.vue'
import AppIcon from './AppIcon.vue'

/**
 * The recipe editor's component picker (MenuPage), full height on phones.
 * `add`: tap to toggle any number of ingredients / preps / dishes, then
 * "N selected · Continue" emits their keys in tap order. `change`: one
 * tap replaces the line's component. Keys are `ing:<id>` / `sub:<id>`.
 * Preps list first, then other dishes as sub-recipes, then ingredients
 * (docs/prep-recipes.md); "create new" sits under a search with no match.
 */
const props = defineProps<{
  mode: 'add' | 'change'
  /** The recipe's name — seeds the suggestions. */
  dishName: string
  /** The menu item being edited (never offered as its own sub-recipe). */
  itemId?: string
  /** Components already on the recipe, left out of the list. */
  excludeKeys: string[]
  /** `change`: the line's current component. */
  current?: string
}>()
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ add: [keys: string[]]; pick: [key: string] }>()

const { t } = useI18n()
const kitchen = useKitchenStore()

const chosen = ref<string[]>([])
const panel = ref<HTMLElement | null>(null)
// Esc closes it wherever focus is; on open, focus moves into the sheet
// (the panel itself — the search would pop the phone keyboard over the list).
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') open.value = false
}
watch(open, (isOpen) => {
  if (!isOpen) return window.removeEventListener('keydown', onKey)
  window.addEventListener('keydown', onKey)
  chosen.value = []
  void nextTick(() => panel.value?.focus())
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

const notOpen = (m: MenuItem) => m.id !== props.itemId
// Never offer the item itself, nor anything that already uses it (a cycle).
const dependents = computed(() => (props.itemId ? recipeDependents(kitchen.menuItems, props.itemId) : new Set<string>()))
const offerable = (m: MenuItem) => notOpen(m) && !dependents.value.has(m.id)
const subs = computed(() => ({ preps: kitchen.preps.filter(offerable), dishes: kitchen.dishes.filter(offerable) }))
const suggested = computed(() =>
  recipeSuggestions(
    props.dishName,
    kitchen.menuItems.filter(notOpen),
    kitchen.pantry,
    new Set(props.excludeKeys.filter((k) => k.startsWith('ing:')).map((k) => k.slice(4))),
  ),
)
const selectedKeys = computed(() => (props.mode === 'add' ? chosen.value : props.current ? [props.current] : []))

function choose(key: string): void {
  if (props.mode === 'change') {
    emit('pick', key)
    open.value = false
    return
  }
  const i = chosen.value.indexOf(key)
  if (i >= 0) chosen.value.splice(i, 1)
  else chosen.value.push(key)
}

function finish(): void {
  emit('add', [...chosen.value])
  open.value = false
}
</script>

<template>
  <Transition name="picker-sheet">
    <div
      v-if="open"
      class="fixed inset-0 z-[57] flex justify-center bg-black/30 sm:items-center"
      @click="open = false"
    >
      <div
        ref="panel"
        tabindex="-1"
        class="picker-sheet-panel pt-safe flex h-full w-full flex-col bg-white outline-none sm:h-[85vh] sm:max-w-md sm:rounded-2xl sm:pt-0"
        role="dialog"
        aria-modal="true"
        :aria-label="mode === 'add' ? t('menu.picker.addTitle') : t('menu.picker.changeTitle')"
        @click.stop
      >
        <div class="flex items-center justify-between gap-3 px-5 pt-4">
          <h2 class="text-lg font-bold">{{ mode === 'add' ? t('menu.picker.addTitle') : t('menu.picker.changeTitle') }}</h2>
          <button
            class="flex h-9 w-9 items-center justify-center rounded-full text-smoke hover:bg-gray-100 hover:text-ink"
            :aria-label="t('common.action.close')"
            @click="open = false"
          >
            <AppIcon name="x" class="h-5 w-5 shrink-0" />
          </button>
        </div>

        <div class="flex min-h-0 flex-1 flex-col gap-3 px-5 pt-3 pb-4">
          <IngredientPicker
            :name="dishName"
            :suggested="suggested"
            :subs="subs"
            :exclude-keys="excludeKeys"
            :selected-keys="selectedKeys"
            :multiple="mode === 'add'"
            prices
            fill
            i18n="menu.picker"
            @pick="choose('ing:' + $event.id)"
            @pick-sub="choose('sub:' + $event.id)"
          >
            <template #create="{ query }">
              <IngredientCreateInline :query="query" @created="choose('ing:' + $event.id)" />
              <p v-if="!kitchen.pantry.length" class="pt-2 text-xs text-smoke">{{ t('menu.editor.noIngredientsHint') }}</p>
            </template>
          </IngredientPicker>
        </div>

        <!-- Sticky footer: how many are picked, and on to the quantities -->
        <div v-if="mode === 'add'" class="pb-safe border-t border-gray-100 px-5 pt-3 sm:pb-0">
          <BaseButton variant="herb" class="mb-3 w-full py-3" :disabled="!chosen.length" @click="finish">
            {{ chosen.length ? t('menu.picker.continue', { n: chosen.length }, chosen.length) : t('menu.picker.pickSome') }}
          </BaseButton>
        </div>
      </div>
    </div>
  </Transition>
</template>
