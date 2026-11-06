<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useKitchenStore } from '../stores/kitchen'
import { useAuthStore } from '../stores/auth'
import { useRecipeDraft } from '../composables/useRecipeDraft'
import { actualMarginPct } from '../lib/domain'
import { rankRecipeComponents, suggestionLines } from '../lib/recipeDraft'
import type { Ingredient, MenuItem, RecipeLine } from '../lib/types'
import BaseButton from './BaseButton.vue'
import IngredientCreateInline from './IngredientCreateInline.vue'
import IngredientPicker from './IngredientPicker.vue'
import AppIcon from './AppIcon.vue'

/**
 * The dish page's recipe builder, for a dish or prep with no recipe yet
 * (docs/prep-recipes.md § UI): an AI-drafted suggestion to accept in one
 * tap, then the pantry as tappable rows (IngredientPicker, `ranked`), each
 * picked row with its qty right there, and a sticky Guardar with the count
 * and the live cost. Lines are useRecipeDraft — the Menu editor's own
 * state, units and qty rule — and both paths save through
 * `kitchen.saveMenuItem`; once saved the page shows its breakdown.
 */
const props = defineProps<{ item: MenuItem }>()

const { t, n } = useI18n()
const kitchen = useKitchenStore()
const auth = useAuthStore()

const isPrep = computed(() => props.item.kind === 'prep')
const menuMap = computed(() => new Map(kitchen.menuItems.map((m) => [m.id, m])))
const sources = { ingredients: () => kitchen.ingredientMap, menuItems: () => menuMap.value }

/** Cost (and a dish's margin) of this item with these lines — the one costing walk. */
const costOf = (recipe: RecipeLine[]) =>
  actualMarginPct({ ...props.item, recipe }, kitchen.ingredientMap, menuMap.value, auth.profile?.laborRatePerHour ?? 0, auth.tax)

const busy = ref(false)
async function save(recipe: RecipeLine[]): Promise<void> {
  if (!recipe.length) return
  busy.value = true
  const { id, name, kind, price, targetMarginPct, prepMinutes, active } = props.item
  const saved = await kitchen.saveMenuItem(
    {
      name,
      kind,
      yield: props.item.yield,
      price,
      targetMarginPct,
      ...(prepMinutes ? { prepMinutes } : {}),
      recipe,
      active,
    },
    id,
  )
  busy.value = false
  if (!saved) return alert(t('menu.editor.saveFailed'))
  const rid = auth.profile?.restaurantId
  if (rid) kitchen.dropSuggestion(rid, id)
}

// ── 1. The AI suggestion ─────────────────────────────────────────
// Asked once per dish by the kitchen store (it keeps the reply); this
// component only holds the editable copy of its lines. Asked once the
// pantry has something to draft from — an empty one gets a line instead.
watch(
  () => kitchen.loaded && kitchen.pantry.length > 0,
  (ready) => {
    const rid = auth.profile?.restaurantId
    if (ready && rid) void kitchen.suggestRecipe(rid, props.item)
  },
  { immediate: true },
)
const stored = computed(() => kitchen.recipeSuggestions[props.item.id])
const suggestion = useRecipeDraft(sources)
const unmatched = ref<string[]>([])
watch(
  stored,
  (draft) => {
    if (!Array.isArray(draft)) return
    const { lines, unmatched: names } = suggestionLines(draft, kitchen.ingredientMap)
    suggestion.load(lines)
    unmatched.value = names
  },
  { immediate: true },
)
const showSuggestion = computed(() => Array.isArray(stored.value) && suggestion.lines.value.length > 0)
const suggestionCost = computed(() => costOf(suggestion.toRecipe()))

// ── 2. The pantry as tappable rows ───────────────────────────────
const draft = useRecipeDraft(sources)
const entries = computed(() => rankRecipeComponents(props.item.name, props.item.id, kitchen.menuItems, kitchen.pantry))
/** Picked component key → its line. */
const lineOf = computed(() => new Map(draft.lines.value.map((l) => [draft.lineKey(l), l])))

const qtyInputs = new Map<string, HTMLInputElement>()
async function tap(key: string): Promise<void> {
  if (draft.toggle(key) === null) return
  await nextTick()
  qtyInputs.get(key)?.focus()
}
const created = (ing: Ingredient) => void tap('ing:' + ing.id)

const draftCost = computed(() => costOf(draft.toRecipe()))
const draftCount = computed(() => draft.lines.value.length)
</script>

<template>
  <div class="space-y-4">
    <!-- 1. Sugerencia: a drafted recipe, editable, one tap to use -->
    <Transition name="recipe-reveal" mode="out-in">
      <p v-if="stored === 'loading'" key="loading" class="flex items-center gap-2 text-xs text-smoke" role="status">
        <AppIcon name="sparkles" class="h-4 w-4 shrink-0 text-herb-700 motion-safe:animate-pulse" />
        {{ t('menu.builder.suggesting') }}
      </p>
      <section
        v-else-if="showSuggestion"
        key="ready"
        class="space-y-2 rounded-xl border border-herb/30 bg-herb-50 p-3"
        data-testid="dish-suggestion"
        :aria-label="t('menu.builder.suggestion')"
      >
        <div>
          <div class="flex items-center gap-1.5 text-sm font-semibold">
            <AppIcon name="sparkles" class="h-4 w-4 shrink-0 text-herb-700" /> {{ t('menu.builder.suggestion') }}
          </div>
          <p class="text-xs text-smoke">{{ t('menu.builder.suggestionHint') }}</p>
        </div>
        <div
          v-for="(line, i) in suggestion.lines.value"
          :key="suggestion.lineKey(line)"
          role="group"
          :aria-label="suggestion.lineName(line)"
          class="flex flex-wrap items-center gap-x-2 gap-y-1"
        >
          <!-- Own line on phones: the name is what is being judged -->
          <span class="w-full truncate text-sm font-medium sm:w-auto sm:min-w-0 sm:flex-1">{{ suggestion.lineName(line) }}</span>
          <input
            v-model.number="line.qty"
            type="number"
            inputmode="decimal"
            step="0.01"
            min="0"
            class="input min-w-0 flex-1 bg-white text-center sm:w-20 sm:flex-none"
            :class="suggestion.lineInvalid(line) ? '!border-coral' : ''"
            :aria-invalid="suggestion.lineInvalid(line)"
            :placeholder="t('menu.editor.qtyPlaceholder')"
            :aria-label="t('menu.editor.qtyLabel')"
          />
          <select v-if="suggestion.unitChoices(line)" v-model="line.unit" class="input w-24 bg-white" :aria-label="t('common.label.unit')">
            <option v-for="u in suggestion.unitChoices(line)!" :key="u" :value="u">{{ t('common.unit.' + u) }}</option>
          </select>
          <button
            class="flex h-9 w-7 shrink-0 items-center justify-center text-smoke hover:text-coral-600"
            :aria-label="t('menu.editor.removeLine', { name: suggestion.lineName(line) })"
            @click="suggestion.remove(i)"
          >
            <AppIcon name="x" class="h-4 w-4 shrink-0" />
          </button>
        </div>
        <p v-if="unmatched.length" class="text-[11px] text-smoke">
          {{ t('menu.builder.notInPantry', { names: unmatched.join(', ') }, unmatched.length) }}
        </p>
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-1">
          <p class="text-xs" data-testid="dish-suggestion-cost">
            <span class="font-semibold">
              {{ t(isPrep ? 'menu.prep.batchCost' : 'menu.plateCost', { cost: n(suggestionCost.cost, 'currency') }) }}
            </span>
            <template v-if="!isPrep && suggestionCost.margin != null">
              ·
              <span :class="suggestionCost.margin < item.targetMarginPct ? 'text-coral-600' : 'text-herb-700'">
                {{ t('menu.builder.margin', { pct: n(suggestionCost.margin / 100, 'percent') }) }}
              </span>
            </template>
            <template v-if="suggestionCost.missing"> · {{ t('menu.unpriced') }}</template>
          </p>
          <BaseButton
            variant="herb"
            class="w-full sm:w-auto"
            data-testid="dish-suggestion-use"
            :disabled="busy || suggestion.missingQty.value"
            @click="save(suggestion.toRecipe())"
          >
            <AppIcon name="check" class="h-4 w-4 shrink-0" /> {{ t('menu.builder.use') }}
          </BaseButton>
        </div>
      </section>
    </Transition>

    <!-- 2. The pantry: tap a row, type its qty -->
    <section class="space-y-2" data-testid="dish-pantry-list">
      <div class="text-xs font-semibold text-smoke">
        {{ t(isPrep ? 'menu.editor.ingredientsPerBatch' : 'menu.editor.ingredientsPerPlate') }}
      </div>
      <IngredientPicker
        v-if="entries.length"
        :name="item.name"
        :ranked="entries"
        :limit="8"
        :selected-keys="draft.keys.value"
        multiple
        prices
        flow
        i18n="menu.builder"
        @pick="tap('ing:' + $event.id)"
        @pick-sub="tap('sub:' + $event.id)"
      >
        <template #line="{ entryKey, label }">
          <Transition name="recipe-reveal">
            <div v-if="lineOf.get(entryKey)" role="group" :aria-label="label" class="flex items-center gap-2 px-3 pb-2">
              <input
                :ref="(el) => (el ? qtyInputs.set(entryKey, el as HTMLInputElement) : qtyInputs.delete(entryKey))"
                v-model.number="lineOf.get(entryKey)!.qty"
                type="number"
                inputmode="decimal"
                step="0.01"
                min="0"
                class="input min-w-0 flex-1 bg-white text-center"
                :class="draft.lineInvalid(lineOf.get(entryKey)!) ? '!border-coral' : ''"
                :aria-invalid="draft.lineInvalid(lineOf.get(entryKey)!)"
                :placeholder="t('menu.editor.qtyPlaceholder')"
                :aria-label="t('menu.editor.qtyLabel')"
              />
              <select
                v-if="draft.unitChoices(lineOf.get(entryKey)!)"
                v-model="lineOf.get(entryKey)!.unit"
                class="input w-24 bg-white"
                :aria-label="t('common.label.unit')"
              >
                <option v-for="u in draft.unitChoices(lineOf.get(entryKey)!)!" :key="u" :value="u">{{ t('common.unit.' + u) }}</option>
              </select>
              <span v-else class="w-24 text-center text-xs text-smoke">{{ t('menu.editor.portions') }}</span>
              <button
                class="flex h-9 w-7 shrink-0 items-center justify-center text-smoke hover:text-coral-600"
                :aria-label="t('menu.editor.removeLine', { name: label })"
                @click="draft.toggle(entryKey)"
              >
                <AppIcon name="x" class="h-4 w-4 shrink-0" />
              </button>
            </div>
          </Transition>
        </template>
        <template #create="{ query }">
          <IngredientCreateInline :query="query" @created="created" />
        </template>
      </IngredientPicker>

      <!-- Nothing to pick from yet -->
      <div v-else class="space-y-2">
        <p class="text-sm text-smoke">{{ t('menu.builder.emptyPantry') }}</p>
        <IngredientCreateInline query="" @created="created" />
        <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs font-semibold">
          <RouterLink to="/pantry?sheet=add-ingredient" class="text-ember-700 hover:underline">{{ t('menu.builder.toPantry') }}</RouterLink>
          <RouterLink to="/scan" class="text-ember-700 hover:underline">
            <AppIcon name="camera" class="icon-inline" /> {{ t('menu.builder.scanInvoice') }}
          </RouterLink>
        </div>
      </div>
    </section>

    <!-- Save, always in reach (above the phone FABs): count + live cost -->
    <Transition name="recipe-reveal">
      <div v-if="draftCount" class="sticky bottom-20 z-10 space-y-1 md:bottom-6">
        <p v-if="draft.missingQty.value" class="rounded-lg bg-white/90 px-2 py-1 text-xs text-coral-600" role="status">
          {{ t('menu.editor.qtyMissing') }}
        </p>
        <BaseButton
          variant="herb"
          class="w-full py-3 shadow-lg"
          data-testid="dish-recipe-save"
          :disabled="busy || draft.missingQty.value"
          @click="save(draft.toRecipe())"
        >
          {{ busy ? t('common.action.saving') : t('menu.builder.save', { n: draftCount, cost: n(draftCost.cost, 'currency') }, draftCount) }}
        </BaseButton>
      </div>
    </Transition>
  </div>
</template>
