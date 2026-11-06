<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useKitchenStore } from '../stores/kitchen'
import { foldName, suggestIngredients } from '../lib/domain'
import type { ComponentEntry } from '../lib/recipeDraft'
import type { Category, Ingredient, MenuItem } from '../lib/types'
import AppIcon from './AppIcon.vue'

/**
 * Pick a live pantry ingredient: "Sugerencias" (closest names to `name`,
 * same category first) above "Todos", or a search across everything.
 * Shared by the triage line link, the pantry merge, the recipe editor's
 * picker and the dish page's recipe builder.
 * Labels come from `{i18n}.{search,suggestions,all,none}` (plus
 * `{i18n}.{preps,dishes}` when `subs` is passed).
 *
 * The recipe editor also lists menu items as sub-recipes (`subs`: preps
 * first, then dishes — docs/prep-recipes.md), passes its own `suggested`
 * list, marks several rows at once (`selectedKeys`, keys `ing:<id>` /
 * `sub:<id>`, `multiple` draws a check per row) and fills the sheet
 * (`fill`). `prices` shows an ingredient's last unit price, a sub-recipe
 * its yield. The `create` slot shows under a search with no exact match
 * and in the empty state.
 *
 * The dish page's builder (RecipeBuilder) passes one `ranked` list instead
 * of the groups, lets it flow in the page (`flow`), shows the first
 * `limit` rows until "show all" (`{i18n}.showAll`), and gets each row's
 * key in the `line` slot (its qty, under any row). Picked rows stay on
 * screen whatever the search says.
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
  /** One unlabelled list in this order instead of the groups. */
  ranked?: ComponentEntry[]
  /** With `ranked`: rows shown before "show all". */
  limit?: number
  /** Tap toggles: each row shows a check. */
  multiple?: boolean
  /** Ingredient rows show the last unit price, sub-recipes their yield. */
  prices?: boolean
  /** Let the list grow into a flex-column parent instead of a fixed height. */
  fill?: boolean
  /** No scroll box at all: the rows flow in the page. */
  flow?: boolean
  i18n: string
}>()
const emit = defineEmits<{ pick: [ingredient: Ingredient]; pickSub: [item: MenuItem] }>()
defineSlots<{
  row(props: { ingredient: Ingredient }): unknown
  below(props: { ingredient: Ingredient }): unknown
  sub(props: { item: MenuItem }): unknown
  line(props: { entryKey: string; label: string }): unknown
  create(props: { query: string }): unknown
}>()

const { t, n } = useI18n()
const kitchen = useKitchenStore()

const search = ref('')
const expanded = ref(false)
watch(
  () => props.name,
  () => (search.value = ''),
)

type Entry = ComponentEntry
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
/** `ranked`: the rows to show, and how many "show all" would add. */
const rankedRows = computed(() => {
  const all = (props.ranked ?? []).filter(keep)
  const q = foldName(search.value)
  if (q) return { items: all.filter((e) => isOn(e) || foldName(e.name).includes(q)), hidden: 0 }
  if (expanded.value || !props.limit) return { items: all, hidden: 0 }
  const items = all.filter((e, i) => i < props.limit! || isOn(e))
  return { items, hidden: all.length - items.length }
})
const groups = computed(() => {
  if (props.ranked) return rankedRows.value.items.length ? [{ key: 'ranked' as const, items: rankedRows.value.items }] : []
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
  const names = props.ranked
    ? props.ranked.map((e) => e.name)
    : [...kitchen.pantry, ...(props.subs?.preps ?? []), ...(props.subs?.dishes ?? [])].map((x) => x.name)
  return names.some((name) => foldName(name) === q)
})

function isOn(e: Entry): boolean {
  return (!!e.ingredient && props.selected === e.ingredient.id) || !!props.selectedKeys?.includes(e.key)
}
function tap(e: Entry): void {
  if (e.ingredient) emit('pick', e.ingredient)
  else emit('pickSub', e.item)
}
const priceLabel = (ing: Ingredient) =>
  ing.lastUnitPrice != null
    ? t('menu.picker.unitPrice', { price: n(ing.lastUnitPrice, 'currency'), unit: t('common.unit.' + ing.unit) })
    : t('common.unit.' + ing.unit)
// With a `line` slot the border wraps the row AND its line (qty under the name).
const boxed = (e: Entry) => ['border', isOn(e) ? 'border-ember bg-ember-50' : 'border-gray-100 hover:border-ember/40']
</script>

<template>
  <input v-model="search" class="input" :placeholder="t(i18n + '.search')" :aria-label="t(i18n + '.search')" />

  <div class="space-y-3" :class="flow ? '' : fill ? 'min-h-0 flex-1 overflow-auto overscroll-contain' : 'max-h-72 overflow-auto'">
    <p v-if="groups.length === 0" class="py-4 text-center text-sm text-smoke">{{ t(i18n + '.none') }}</p>
    <div v-for="g in groups" :key="g.key" class="space-y-1">
      <div v-if="g.key !== 'ranked'" class="text-xs font-semibold text-smoke">{{ t(i18n + '.' + g.key) }}</div>
      <div v-for="e in g.items" :key="e.key" class="space-y-1" :class="$slots.line ? ['rounded-xl', ...boxed(e)] : ''">
        <button
          class="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm"
          :class="[$slots.line ? '' : boxed(e), multiple ? 'min-h-12' : '']"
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
            <span class="shrink-0 text-xs text-smoke">{{ prices ? priceLabel(e.ingredient) : t('common.unit.' + e.ingredient.unit) }}</span>
          </slot>
          <slot v-else name="sub" :item="e.item">
            <span v-if="prices" class="shrink-0 text-xs text-smoke">
              {{ e.item.yield ? t('menu.prep.yields', { qty: n(e.item.yield.qty), unit: t('common.unit.' + e.item.yield.unit) }) : t('menu.editor.portions') }}
            </span>
          </slot>
        </button>
        <slot v-if="e.ingredient" name="below" :ingredient="e.ingredient" />
        <slot name="line" :entryKey="e.key" :label="e.name" />
      </div>
    </div>
    <button
      v-if="rankedRows.hidden > 0"
      class="text-xs font-semibold text-ember-700 hover:underline"
      @click="expanded = true"
    >
      {{ t(i18n + '.showAll', { n: ranked!.length }) }} <AppIcon name="chevron-down" class="icon-inline" />
    </button>
    <div v-if="$slots.create && (groups.length === 0 || (query && !exactHit))">
      <slot name="create" :query="query" />
    </div>
  </div>
</template>
