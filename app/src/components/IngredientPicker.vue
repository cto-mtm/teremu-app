<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useKitchenStore } from '../stores/kitchen'
import { foldName, suggestIngredients } from '../lib/domain'
import type { Category, Ingredient, MenuItem } from '../lib/types'
import AppIcon from './AppIcon.vue'

/**
 * Pick a live pantry ingredient: "Sugerencias" (closest names to `name`,
 * same category first) above "Todos", or a search across everything.
 * Shared by the triage line link, the pantry merge and the recipe editor.
 * Labels come from `{i18n}.{search,suggestions,all,none}` (plus
 * `{i18n}.{preps,dishes}` when `subs` is passed).
 *
 * The recipe editor also lists menu items as sub-recipes (`subs`: preps
 * first, then dishes — docs/prep-recipes.md), passes its own `suggested`
 * list, marks several rows at once (`selectedKeys`, keys `ing:<id>` /
 * `sub:<id>`, `multiple` draws a check per row) and fills the sheet
 * (`fill`). The `create` slot shows under a search with no exact match
 * and in the empty state.
 */
const props = defineProps<{
  name: string
  category?: Category | null
  /** Left out of the list (the ingredient being merged away). */
  exclude?: string
  /** Left out too, as `ing:<id>` / `sub:<id>` keys (lines already on a recipe). */
  excludeKeys?: string[]
  selected?: string | null
  /** Highlighted rows, as `ing:<id>` / `sub:<id>` keys. */
  selectedKeys?: string[]
  /** Replaces the name-based suggestions. */
  suggested?: Ingredient[]
  /** Menu items offered as sub-recipes, each group above the ingredients. */
  subs?: { preps: MenuItem[]; dishes: MenuItem[] }
  /** Tap toggles: each row shows a check. */
  multiple?: boolean
  /** Let the list grow into a flex-column parent instead of a fixed height. */
  fill?: boolean
  i18n: string
}>()
const emit = defineEmits<{ pick: [ingredient: Ingredient]; pickSub: [item: MenuItem] }>()
defineSlots<{
  row(props: { ingredient: Ingredient }): unknown
  below(props: { ingredient: Ingredient }): unknown
  sub(props: { item: MenuItem }): unknown
  create(props: { query: string }): unknown
}>()

const { t } = useI18n()
const kitchen = useKitchenStore()

const search = ref('')
watch(
  () => props.name,
  () => (search.value = ''),
)

type Entry = { key: string; name: string } & ({ ingredient: Ingredient; item?: never } | { item: MenuItem; ingredient?: never })
const ingEntry = (i: Ingredient): Entry => ({ key: 'ing:' + i.id, name: i.name, ingredient: i })
const subEntry = (m: MenuItem): Entry => ({ key: 'sub:' + m.id, name: m.name, item: m })

const excluded = computed(() => new Set(props.excludeKeys ?? []))
const keep = (e: Entry) => !excluded.value.has(e.key)
const pool = computed(() => kitchen.pantry.filter((i) => i.id !== props.exclude).map(ingEntry).filter(keep))
const subGroups = computed(() =>
  props.subs
    ? [
        { key: 'preps' as const, items: props.subs.preps.map(subEntry).filter(keep) },
        { key: 'dishes' as const, items: props.subs.dishes.map(subEntry).filter(keep) },
      ]
    : [],
)
const suggestions = computed(() =>
  (props.suggested ?? suggestIngredients(props.name, props.category, kitchen.pantry.filter((i) => i.id !== props.exclude)).map((s) => s.ingredient))
    .map(ingEntry)
    .filter(keep),
)
const groups = computed(() => {
  const q = foldName(search.value)
  if (q) {
    const hit = (e: Entry) => foldName(e.name).includes(q)
    return [
      ...subGroups.value.map((g) => ({ key: g.key, items: g.items.filter(hit) })),
      { key: 'all' as const, items: pool.value.filter(hit) },
    ].filter((g) => g.items.length)
  }
  const shown = new Set(suggestions.value.map((e) => e.key))
  return [
    { key: 'suggestions' as const, items: suggestions.value },
    ...subGroups.value,
    { key: 'all' as const, items: pool.value.filter((e) => !shown.has(e.key)) },
  ].filter((g) => g.items.length)
})

// "Create new" fits under a search that found nothing called exactly that.
const query = computed(() => search.value.trim())
// Checked over everything, excluded rows too: no "create «Sal»" when Sal
// is already on the recipe.
const exactHit = computed(() => {
  const q = foldName(query.value)
  if (!q) return false
  const names = [...kitchen.pantry, ...(props.subs?.preps ?? []), ...(props.subs?.dishes ?? [])].map((x) => x.name)
  return names.some((name) => foldName(name) === q)
})

function isOn(e: Entry): boolean {
  return (!!e.ingredient && props.selected === e.ingredient.id) || !!props.selectedKeys?.includes(e.key)
}
function tap(e: Entry): void {
  if (e.ingredient) emit('pick', e.ingredient)
  else emit('pickSub', e.item)
}
</script>

<template>
  <input v-model="search" class="input" :placeholder="t(i18n + '.search')" :aria-label="t(i18n + '.search')" />

  <div class="space-y-3 overflow-auto" :class="fill ? 'min-h-0 flex-1 overscroll-contain' : 'max-h-72'">
    <p v-if="groups.length === 0" class="py-4 text-center text-sm text-smoke">{{ t(i18n + '.none') }}</p>
    <div v-for="g in groups" :key="g.key" class="space-y-1">
      <div class="text-xs font-semibold text-smoke">{{ t(i18n + '.' + g.key) }}</div>
      <div v-for="e in g.items" :key="e.key" class="space-y-1">
        <button
          class="flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left text-sm"
          :class="[isOn(e) ? 'border-ember bg-ember-50' : 'border-gray-100 hover:border-ember/40', multiple ? 'min-h-12' : '']"
          :aria-pressed="isOn(e)"
          @click="tap(e)"
        >
          <span class="flex min-w-0 items-center gap-2">
            <span
              v-if="multiple"
              class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[11px] leading-none text-white"
              :class="isOn(e) ? 'border-ember bg-ember' : 'border-gray-300'"
              aria-hidden="true"
            >
              <AppIcon v-if="isOn(e)" name="check" class="h-3 w-3 shrink-0" />
            </span>
            <span class="truncate font-medium">{{ e.name }}</span>
          </span>
          <slot v-if="e.ingredient" name="row" :ingredient="e.ingredient">
            <span class="shrink-0 text-xs text-smoke">{{ t('common.unit.' + e.ingredient.unit) }}</span>
          </slot>
          <slot v-else name="sub" :item="e.item" />
        </button>
        <slot v-if="e.ingredient" name="below" :ingredient="e.ingredient" />
      </div>
    </div>
    <div v-if="$slots.create && (groups.length === 0 || (query && !exactHit))">
      <slot name="create" :query="query" />
    </div>
  </div>
</template>
