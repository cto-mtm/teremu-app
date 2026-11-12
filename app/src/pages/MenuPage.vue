<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAssistant } from '@mtmcya/assistant/vue'
import { armHero, heroStyle } from '../composables/useHero'
import { useQueryAction } from '../composables/useQueryAction'
import { useRecipeDraft } from '../composables/useRecipeDraft'
import { currencySymbol } from '../i18n'
import { useKitchenStore } from '../stores/kitchen'
import { useAuthStore } from '../stores/auth'
import { useSettingsStore } from '../stores/settings'
import { actualMarginPct, recipesUsing } from '../lib/domain'
import { groupBySection } from '../lib/menuSections'
import type { MenuItem, Unit } from '../lib/types'
import BaseButton from '../components/BaseButton.vue'
import MenuScanWizard from '../components/MenuScanWizard.vue'
import PageLoader from '../components/PageLoader.vue'
import RecipePickerSheet from '../components/RecipePickerSheet.vue'
import AppIcon from '../components/AppIcon.vue'
import PageNavButton from '../components/PageNavButton.vue'

/**
 * Menu Margin Mapping — every dish costed from this week's rolling
 * vendor prices. Dishes drifting under their target get flagged. The
 * second tab holds the preps (stocks, sauces…) dishes are built from —
 * docs/prep-recipes.md.
 */
const { t, n } = useI18n()
const route = useRoute()
const router = useRouter()
const kitchen = useKitchenStore()
const auth = useAuthStore()

// Photo-of-the-menu import wizard (see MenuScanWizard.vue)
const wizardOpen = ref(false)

// Dishes imported from the restaurant's website have prices but no recipe
// yet (docs/restaurant-listing.md). The same wizard drafts them, in place.
const needRecipes = computed(() =>
  kitchen.dishes.filter((m) => m.origin === 'listing' && m.recipe.length === 0),
)

// Dishes (sold, with margins) or preps (batch recipes used inside them).
// /menu?tab=preps opens the second one (the prep detail page links back).
const assistant = useAssistant()
const tab = ref<'dishes' | 'preps'>(route.query.tab === 'preps' ? 'preps' : 'dishes')
watch(
  () => route.query.tab,
  (v) => {
    if (v === 'preps' || v === 'dishes') tab.value = v
  },
)
const recipeSeed = ref<{ key: string; name: string; price: number | null; menuItemId: string }[] | undefined>()
function estimateImported(): void {
  recipeSeed.value = needRecipes.value.map((m) => ({ key: m.id, name: m.name, price: m.price, menuItemId: m.id }))
  wizardOpen.value = true
}
watch(wizardOpen, (isOpen) => {
  if (isOpen) return
  recipeSeed.value = undefined
})
// Deep link from the setup "done" screen: /menu?recipes=listing.
watch(
  () => [route.query.recipes, needRecipes.value.length] as const,
  ([flag, count]) => {
    if (flag !== 'listing' || !count || wizardOpen.value) return
    void router.replace({ query: {} })
    if (auth.can('menu', 'edit')) estimateImported()
  },
  { immediate: true },
)

// ── Search / sort / sections ────────────────────────────────────
const search = ref('')
const sortBy = ref<'margin' | 'name' | 'price'>('margin')
// The section chip row: 'all' or a section key (menuSections.ts). "Sin
// receta" filters on its own, on top of the section — /menu?filter=no-recipe
// opens it (the POS page's "añadir recetas").
const sectionFilter = ref('all')
const noRecipeOnly = ref(route.query.filter === 'no-recipe')
watch(
  () => route.query.filter,
  (v) => {
    if (v === 'no-recipe') noRecipeOnly.value = true
  },
)

const menuMap = computed(() => new Map(kitchen.menuItems.map((m) => [m.id, m])))
// Restaurant labor rate (Settings) — 0/unset keeps costs ingredients-only.
const laborRate = computed(() => auth.profile?.laborRatePerHour ?? 0)

const rows = computed(() => {
  const q = search.value.toLowerCase().trim()
  const list = kitchen.dishes
    .filter((m) => !q || m.name.toLowerCase().includes(q))
    .map((m) => {
      const costs = actualMarginPct(m, kitchen.ingredientMap, menuMap.value, laborRate.value, auth.tax)
      // No recipe yet: the cost is unknown, not zero — no (100 %) margin.
      return { m, ...costs, margin: m.recipe.length ? costs.margin : null }
    })
  switch (sortBy.value) {
    case 'name':
      return list.sort((a, b) => a.m.name.localeCompare(b.m.name))
    case 'price':
      return list.sort((a, b) => b.m.price - a.m.price)
    default:
      // worst margin first — the dishes that need attention
      return list.sort((a, b) => (a.margin ?? 999) - (b.margin ?? 999))
  }
})

/** Every section of what search and "Sin receta" leave, for the chips —
 * the sort above applies within each section. */
const sectionGroups = computed(() =>
  groupBySection(
    rows.value.filter((r) => !noRecipeOnly.value || !r.m.recipe.length),
    (r) => r.m,
  ),
)
/** The groups the list shows (one, when a section chip is picked). */
const shownGroups = computed(() =>
  sectionFilter.value === 'all' ? sectionGroups.value : sectionGroups.value.filter((g) => g.key === sectionFilter.value),
)
const shownCount = computed(() => shownGroups.value.reduce((sum, g) => sum + g.rows.length, 0))
const noRecipeCount = computed(() => kitchen.dishes.filter((m) => !m.recipe.length).length)
// A picked section that the filters emptied falls back to all of them.
watch(sectionGroups, (groups) => {
  if (sectionFilter.value !== 'all' && !groups.some((g) => g.key === sectionFilter.value)) sectionFilter.value = 'all'
})
function pickSection(key: string): void {
  sectionFilter.value = sectionFilter.value === key ? 'all' : key
}
function toggleNoRecipe(): void {
  noRecipeOnly.value = !noRecipeOnly.value
  if (!noRecipeOnly.value && route.query.filter) void router.replace({ query: { ...route.query, filter: undefined } })
}
/** A dish whose price the POS sets: read-only here (docs/pos.md §Price follows the POS). */
const posPriced = (m: MenuItem | 'new' | null): m is MenuItem => !!m && m !== 'new' && m.priceSource === 'pos'
const posProvider = (m: MenuItem): string => t('integrations.provider.' + (m.posPrice?.provider ?? 'square'))

/** Preps with what one batch costs, per yield unit, and how many recipes use it. */
const prepRows = computed(() => {
  const q = search.value.toLowerCase().trim()
  return kitchen.preps
    .filter((m) => !q || m.name.toLowerCase().includes(q))
    .map((m) => {
      const { cost, missing } = actualMarginPct(m, kitchen.ingredientMap, menuMap.value, laborRate.value, auth.tax)
      const usedIn = new Set(recipesUsing(kitchen.menuItems, { subItemId: m.id }).map((u) => u.item.id)).size
      return { m, cost, missing, unitCost: m.yield?.qty ? cost / m.yield.qty : null, usedIn }
    })
    .sort((a, b) => a.m.name.localeCompare(b.m.name))
})

// ── Dish / prep editor sheet ────────────────────────────────────
const editing = ref<MenuItem | 'new' | null>(null)
const kind = ref<'dish' | 'prep'>('dish')
const yieldQty = ref('')
const yieldUnit = ref<Unit>('L')
const name = ref('')
const price = ref('')
const target = ref('70')
const prepMin = ref('')
// The recipe lines: state, units and the qty rule shared with the dish
// page's inline builder (composables/useRecipeDraft.ts).
const {
  lines: recipe,
  lineKey,
  lineName,
  lineInvalid,
  missingQty,
  unitChoices,
  applyKey,
  addKeys,
  remove: removeLine,
  load: loadRecipe,
  toRecipe,
} = useRecipeDraft({ ingredients: () => kitchen.ingredientMap, menuItems: () => menuMap.value })
const busy = ref(false)
// The component picker over the editor (declared before the deep-link
// watch below opens the editor during setup).
const pickerOpen = ref(false)

// Deep link: /menu?edit=<id> opens the dish editor (used by the
// Pulse matrix dots and margin alerts). From the dish page: `from=dish`
// returns there when the editor closes, `add=1` also opens the picker.
watch(
  () => [route.query.edit, kitchen.menuItems] as const,
  ([editId]) => {
    if (typeof editId === 'string' && !editing.value) {
      const item = kitchen.menuItems.find((m) => m.id === editId)
      if (!item) return
      tab.value = item.kind === 'prep' ? 'preps' : 'dishes' // the list behind the sheet
      openEditor(item)
      // After mount: the sheet's own open watch (focus, Esc) must see it open.
      if (route.query.add === '1') void nextTick(openAdd)
    }
  },
  { immediate: true },
)

// Deep links (the assistant's openScreen handoff): /menu?sheet=menu-scan
// opens the photo wizard, new-dish / new-prep the editor on that tab.
const newItem = (kind: 'dishes' | 'preps') => () => {
  if (!auth.can('menu', 'edit')) return
  tab.value = kind
  openEditor('new')
}
useQueryAction('sheet', {
  'menu-scan': () => {
    if (auth.can('menu', 'edit')) wizardOpen.value = true
  },
  'new-dish': newItem('dishes'),
  'new-prep': newItem('preps'),
})

function closeEditor(): void {
  const item = editing.value
  editing.value = null
  pickerOpen.value = false
  if (route.query.from === 'dish' && item && item !== 'new') {
    // Opened from the dish's page: back to it (saved or not), so the new
    // cost breakdown is right there. Back when it is the previous entry
    // (so Back from the dish page doesn't reopen the editor), else replace.
    const detail = `/menu/${item.id}`
    if (window.history.state?.back === detail) router.back()
    else void router.replace(detail)
  } else if (route.query.edit) void router.replace({ query: {} })
}

/** Archived dishes or preps of the open tab — restored from their page. */
const archivedRows = computed(() =>
  kitchen.archivedMenuItems
    .filter((m) => (tab.value === 'preps') === (m.kind === 'prep'))
    .sort((a, b) => a.name.localeCompare(b.name)),
)
const showArchived = ref(false)

const settings = useSettingsStore()

// ── Component picker (RecipePickerSheet) ────────────────────────
// "+ Añadir ingredientes" opens it to tap several at once; tapping a
// line's name opens it to swap that one component.
const pickerMode = ref<'add' | 'change'>('add')
const changing = ref<number | null>(null)

const currentKey = computed(() => (changing.value !== null && recipe.value[changing.value] ? lineKey(recipe.value[changing.value]!) : ''))
const pickerExclude = computed(() => recipe.value.map(lineKey).filter((k) => k && k !== currentKey.value))

function openAdd(): void {
  pickerMode.value = 'add'
  changing.value = null
  focusBack = null
  pickerOpen.value = true
}
function openChange(index: number): void {
  pickerMode.value = 'change'
  changing.value = index
  focusBack = index
  pickerOpen.value = true
}

// Change mode hands focus back to the line's name button when it closes.
const lineButtons: (HTMLButtonElement | null)[] = []
let focusBack: number | null = null
watch(pickerOpen, async (isOpen) => {
  if (isOpen || focusBack === null) return
  const i = focusBack
  focusBack = null
  await nextTick()
  lineButtons[i]?.focus()
})

// Each line's qty input, so Continue can focus the first new one.
const qtyInputs: (HTMLInputElement | null)[] = []
async function addLines(keys: string[]): Promise<void> {
  const first = addKeys(keys)
  await nextTick()
  qtyInputs[first]?.focus()
}
function changeLine(key: string): void {
  const line = changing.value !== null ? recipe.value[changing.value] : undefined
  if (line && key !== lineKey(line)) applyKey(line, key)
  changing.value = null
}

function openEditor(item: MenuItem | 'new'): void {
  editing.value = item
  pickerOpen.value = false
  if (item === 'new') {
    kind.value = tab.value === 'preps' ? 'prep' : 'dish'
    yieldQty.value = ''
    yieldUnit.value = 'L'
    name.value = ''
    price.value = ''
    target.value = '70'
    prepMin.value = ''
    loadRecipe([])
  } else {
    kind.value = item.kind ?? 'dish'
    yieldQty.value = item.yield ? String(item.yield.qty) : ''
    yieldUnit.value = item.yield?.unit ?? 'L'
    name.value = item.name
    price.value = String(item.price)
    target.value = String(item.targetMarginPct)
    prepMin.value = item.prepMinutes ? String(item.prepMinutes) : ''
    loadRecipe(item.recipe)
  }
}

const isPrep = computed(() => kind.value === 'prep')
const canSave = computed(
  () => !!name.value.trim() && (!isPrep.value || Number(yieldQty.value) > 0) && !missingQty.value,
)

async function save(): Promise<void> {
  busy.value = true
  const sentPrice = isPrep.value ? 0 : Number(price.value) || 0
  const wasPosPriced = posPriced(editing.value)
  const ok = await kitchen.saveMenuItem(
    {
      name: name.value.trim(),
      kind: kind.value,
      // The API stores a prep's price and target as 0 and a dish's yield
      // as nothing; send the shape the server keeps.
      yield: isPrep.value ? { qty: Number(yieldQty.value), unit: yieldUnit.value } : undefined,
      price: sentPrice,
      targetMarginPct: isPrep.value ? 0 : Number(target.value) || 0,
      // Omitted when blank/0 — PUT replaces the doc, so the field clears.
      ...(Number(prepMin.value) > 0 ? { prepMinutes: Number(prepMin.value) } : {}),
      recipe: toRecipe(),
      active: true,
    },
    editing.value === 'new' ? undefined : editing.value?.id,
  )
  busy.value = false
  if (ok) {
    // The page had a stale copy: the POS sets this dish's price, so the API
    // kept its own — say so instead of pretending the new price was saved.
    if (!wasPosPriced && posPriced(ok) && Math.abs(ok.price - sentPrice) >= 0.005) {
      alert(t('menu.posPrice.kept', { provider: posProvider(ok), price: n(ok.price, 'currency') }))
    }
    tab.value = isPrep.value ? 'preps' : 'dishes' // land where the item now lives
    closeEditor()
  } else alert(t('menu.editor.saveFailed'))
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex items-center gap-2">
        <PageNavButton />
        <h1 class="text-xl font-bold">{{ t('menu.title') }}</h1>
      </div>
      <div v-if="auth.can('menu', 'edit')" class="flex flex-wrap gap-2">
        <BaseButton @click="wizardOpen = true">
          <span class="inline-flex items-center gap-1.5">
            <AppIcon name="camera" class="h-4 w-4 shrink-0" />
            {{ t('menu.scan.cta') }}
          </span>
        </BaseButton>
        <!-- Easier than the form for many: the assistant asks, one question at a time -->
        <BaseButton variant="ghost" @click="assistant.ask(t('menu.interview.prompt'), { send: true })">
          <AppIcon name="message" class="h-4 w-4 shrink-0" /> {{ t('menu.interview.cta') }}
        </BaseButton>
        <BaseButton variant="ghost" @click="openEditor('new')">
          <AppIcon name="plus" class="h-4 w-4 shrink-0" /> {{ tab === 'preps' ? t('menu.addPrep') : t('menu.addDish') }}
        </BaseButton>
      </div>
    </div>

    <!-- Dishes / preps -->
    <div class="flex gap-1 rounded-xl bg-gray-100 p-1" role="tablist" :aria-label="t('menu.title')">
      <button
        v-for="tb in (['dishes', 'preps'] as const)"
        :key="tb"
        role="tab"
        :aria-selected="tab === tb"
        class="flex-1 rounded-lg px-3 py-1.5 text-sm font-medium sm:flex-none"
        :class="tab === tb ? 'bg-white text-ink shadow-sm' : 'text-smoke hover:text-ink'"
        @click="tab = tb"
      >
        {{ t('menu.tabs.' + tb) }}
        <span v-if="tb === 'preps' && kitchen.preps.length" class="text-xs text-smoke">· {{ kitchen.preps.length }}</span>
      </button>
    </div>

    <!-- Imported dishes still without a recipe → draft them. Kept OUT of
         the loader/toolbar v-if chain below so search and sort stay. -->
    <div
      v-if="tab === 'dishes' && needRecipes.length && auth.can('menu', 'edit')"
      class="card flex flex-wrap items-center justify-between gap-3 !py-3"
    >
      <p class="text-sm">
        <AppIcon name="book" class="icon-inline text-ember-700" />
        {{ t('menu.listing.needRecipes', { n: needRecipes.length }, needRecipes.length) }}
      </p>
      <BaseButton @click="estimateImported"><AppIcon name="sparkles" class="h-4 w-4 shrink-0" /> {{ t('menu.listing.estimate') }}</BaseButton>
    </div>

    <PageLoader v-if="!kitchen.loaded || (kitchen.loading && !kitchen.menuItems.length)" :cards="0" :lines="4" />

    <div v-else-if="(tab === 'preps' ? kitchen.preps : kitchen.dishes).length > 0" class="flex flex-wrap gap-2">
      <input v-model="search" class="input min-w-40 flex-1" :placeholder="t('common.filter.search')" />
      <select v-if="tab === 'dishes'" v-model="sortBy" class="input w-auto">
        <option value="margin">{{ t('common.filter.sortMargin') }}</option>
        <option value="name">{{ t('common.filter.sortName') }}</option>
        <option value="price">{{ t('common.filter.sortPrice') }}</option>
      </select>
    </div>

    <template v-if="tab === 'preps'">
      <p class="text-xs text-smoke">{{ t('menu.prep.intro') }}</p>
      <div v-if="kitchen.loaded && !kitchen.loading && kitchen.preps.length === 0" class="card space-y-3 py-10 text-center text-sm text-smoke">
        <p>{{ t('menu.prep.empty') }}</p>
        <BaseButton v-if="auth.can('menu', 'edit')" @click="openEditor('new')"><AppIcon name="plus" class="h-4 w-4 shrink-0" /> {{ t('menu.addPrep') }}</BaseButton>
      </div>
      <div v-else-if="kitchen.loaded && search.trim() && prepRows.length === 0" class="card py-8 text-center text-sm text-smoke">
        {{ t('common.filter.noResults') }}
      </div>
      <div class="space-y-2">
        <RouterLink
          v-for="{ m, cost, missing, unitCost, usedIn } in prepRows"
          :key="m.id"
          :to="`/menu/${m.id}`"
          class="card block w-full text-left hover:border-ember/40"
          @click="armHero('dish', m.id)"
        >
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="font-semibold" :style="heroStyle('dish', m.id)">{{ m.name }}</div>
              <div class="mt-0.5 text-xs text-smoke">
                <template v-if="m.yield">{{ t('menu.prep.yields', { qty: n(m.yield.qty), unit: t('common.unit.' + m.yield.unit) }) }} · </template>
                <!-- No recipe yet: a quiet tag instead of a 0 cost, so the owner can find them -->
                <span v-if="!m.recipe.length" class="chip-muted" data-testid="dish-no-recipe-chip">{{ t('menu.noRecipe') }}</span>
                <template v-else>{{ t('menu.prep.batchCost', { cost: n(cost, 'currency') }) }}<template v-if="missing"> · {{ t('menu.unpriced') }}</template></template>
              </div>
            </div>
            <div class="shrink-0 text-right">
              <div v-if="unitCost != null && m.yield" class="font-bold">
                {{ t('menu.prep.unitCost', { cost: n(unitCost, 'currency'), unit: t('common.unit.' + m.yield.unit) }) }}
              </div>
              <div class="text-[11px]" :class="usedIn ? 'text-smoke' : 'text-ember-700'">
                {{ t('menu.prep.usedIn', { n: usedIn }, usedIn) }}
              </div>
            </div>
          </div>
        </RouterLink>
      </div>
    </template>

    <template v-else>
    <div v-if="kitchen.loaded && !kitchen.loading && kitchen.dishes.length === 0" class="card space-y-3 py-10 text-center text-sm text-smoke">
      <p>{{ t('menu.empty') }}</p>
      <BaseButton v-if="auth.can('menu', 'edit')" @click="wizardOpen = true">
        <span class="inline-flex items-center gap-1.5">
          <AppIcon name="camera" class="h-4 w-4 shrink-0" />
          {{ t('menu.scan.cta') }}
        </span>
      </BaseButton>
      <!-- Owners can bring their menu in from their website / Google listing -->
      <div v-if="auth.profile?.role === 'owner' && auth.profile.listingAvailable">
        <RouterLink :to="{ name: 'restaurant-setup' }" class="text-xs font-semibold text-ember-700 hover:underline">
          <AppIcon name="globe" class="icon-inline" /> {{ t('menu.listing.importCta') }}
        </RouterLink>
      </div>
    </div>
    <div v-else-if="kitchen.loaded && (search.trim() || noRecipeOnly) && shownCount === 0" class="card py-8 text-center text-sm text-smoke">
      {{ t('common.filter.noResults') }}
    </div>

    <!-- Sections: a sticky chip row to jump to / filter by one, plus "Sin receta" -->
    <div
      v-if="kitchen.dishes.length > 0"
      class="sticky top-14 z-20 -mx-4 bg-cream/95 px-4 py-2 backdrop-blur md:top-0 md:mx-0 md:px-0"
      data-testid="menu-section-chips"
    >
      <div class="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]" role="toolbar" :aria-label="t('menu.sections.label')">
        <button
          v-if="noRecipeCount > 0 || noRecipeOnly"
          class="min-h-9 shrink-0 rounded-full border px-3 py-1.5 text-xs font-semibold whitespace-nowrap"
          :class="noRecipeOnly ? 'border-ember bg-ember text-white' : 'border-ember/40 bg-white text-ember-700'"
          :aria-pressed="noRecipeOnly"
          :title="t('menu.sections.noRecipeOnly')"
          data-testid="menu-filter-no-recipe"
          @click="toggleNoRecipe"
        >
          {{ t('menu.sections.noRecipe') }} · {{ noRecipeCount }}
        </button>
        <button
          class="min-h-9 shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium whitespace-nowrap"
          :class="sectionFilter === 'all' ? 'border-ink bg-ink text-white' : 'border-gray-200 bg-white text-ink'"
          :aria-pressed="sectionFilter === 'all'"
          @click="sectionFilter = 'all'"
        >
          {{ t('menu.sections.all') }}
        </button>
        <button
          v-for="g in sectionGroups"
          :key="g.key"
          class="min-h-9 shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium whitespace-nowrap"
          :class="sectionFilter === g.key ? 'border-ink bg-ink text-white' : 'border-gray-200 bg-white text-ink'"
          :aria-pressed="sectionFilter === g.key"
          data-testid="menu-section-chip"
          @click="pickSection(g.key)"
        >
          {{ g.name ?? t('menu.sections.none') }} <span class="opacity-70">· {{ g.rows.length }}</span>
        </button>
      </div>
    </div>

    <section v-for="g in shownGroups" :key="g.key" class="space-y-2" data-testid="menu-section">
      <h2 class="flex items-baseline justify-between gap-2 px-1 pt-1 text-sm font-semibold">
        <span class="min-w-0 [overflow-wrap:anywhere]">{{ g.name ?? t('menu.sections.none') }}</span>
        <span class="shrink-0 text-xs font-normal text-smoke">{{ t('menu.sections.count', { n: g.rows.length }, g.rows.length) }}</span>
      </h2>
      <RouterLink
        v-for="{ m, margin, cost, missing, estimated, unknown } in g.rows"
        :key="m.id"
        :to="`/menu/${m.id}`"
        class="card block w-full text-left hover:border-ember/40"
        data-testid="menu-dish"
        @click="armHero('dish', m.id)"
      >
        <div class="flex items-center justify-between gap-3">
          <div class="min-w-0">
            <!-- HERO SOURCE: morphs into the dish detail title -->
            <div
              class="flex items-center gap-2 font-semibold"
              :style="heroStyle('dish', m.id)"
            >
              {{ m.name }}
              <AppIcon v-if="margin != null && margin < m.targetMarginPct" name="dot" class="h-3 w-3 shrink-0 text-coral" data-testid="dish-below-target" />
            </div>
            <div class="mt-0.5 text-xs text-smoke">
              <!-- No recipe yet: a quiet tag instead of a 0 cost, so the owner can find them -->
              <span v-if="!m.recipe.length" class="chip-muted" data-testid="dish-no-recipe-chip">{{ t('menu.noRecipe') }}</span>
              <!-- Nothing priced yet: say so, never a 0 cost -->
              <span v-else-if="unknown" data-testid="dish-needs-prices">{{ t('menu.needsPrices') }}</span>
              <template v-else>
                {{ t('menu.plateCost', { cost: n(cost, 'currency') }) }}<template v-if="estimated"> · {{ t('menu.estimated') }}</template><template v-if="missing"> · {{ t('menu.unpriced') }}</template>
              </template>
              · {{ t('menu.sellsAt', { price: n(m.price, 'currency') }) }}
            </div>
          </div>
          <div class="shrink-0 text-right">
            <div class="font-bold" :class="margin == null ? 'text-smoke' : margin < m.targetMarginPct ? 'text-coral-600' : 'text-herb-700'">
              {{ margin != null ? n(margin / 100, 'percent') : '—' }}<span v-if="margin != null && estimated" class="ml-0.5 text-[10px] font-semibold text-smoke">{{ t('menu.estShort') }}</span>
            </div>
            <div class="text-[11px] text-smoke">{{ t('menu.target', { pct: n(m.targetMarginPct / 100, 'percentWhole') }) }}</div>
          </div>
        </div>

        <!-- target vs actual margin bar -->
        <div class="relative mt-3 h-2 overflow-hidden rounded-full bg-gray-100">
          <div
            class="absolute inset-y-0 left-0 rounded-full"
            :class="margin != null && margin < m.targetMarginPct ? 'bg-coral' : 'bg-herb'"
            :style="{ width: Math.max(0, Math.min(100, margin ?? 0)) + '%' }"
          />
          <div
            class="absolute inset-y-0 w-0.5 bg-ink/60"
            :style="{ left: m.targetMarginPct + '%' }"
            :title="t('menu.targetMarker', { pct: n(m.targetMarginPct / 100, 'percentWhole') })"
          />
        </div>
      </RouterLink>
    </section>
    </template>

    <!-- Archived (old menu items): out of the way, one tap to see -->
    <div v-if="archivedRows.length" class="space-y-2">
      <button
        class="text-xs font-semibold text-smoke hover:text-ink"
        :aria-expanded="showArchived"
        @click="showArchived = !showArchived"
      >
        {{ t('menu.archive.title') }} · {{ archivedRows.length }} <AppIcon :name="showArchived ? 'chevron-up' : 'chevron-down'" class="icon-inline" />
      </button>
      <template v-if="showArchived">
        <p class="text-xs text-smoke">{{ t('menu.archive.intro') }}</p>
        <RouterLink
          v-for="m in archivedRows"
          :key="m.id"
          :to="`/menu/${m.id}`"
          class="card block w-full text-left text-sm text-smoke hover:border-ember/40"
        >
          {{ m.name }}
        </RouterLink>
      </template>
    </div>

    <!-- The imported dishes were reviewed on the setup page: straight to the drafts. -->
    <MenuScanWizard
      v-model="wizardOpen"
      :seed="recipeSeed"
      :auto-draft="!!recipeSeed"
      :title="recipeSeed ? t('menu.listing.wizardTitle') : undefined"
    />

    <!-- Dish editor (within-page overlay) -->
    <Transition name="list">
      <div
        v-if="editing"
        data-sheet
        class="fixed inset-0 z-40 flex items-end justify-center bg-black/30 backdrop-blur-sm sm:items-center"
        @click="closeEditor"
      >
        <div
          class="max-h-[85vh] w-full space-y-4 overflow-auto rounded-t-2xl bg-white/95 p-5 backdrop-blur-md sm:max-w-md sm:rounded-2xl"
          @click.stop
        >
          <h2 class="text-lg font-bold">
            <template v-if="isPrep">{{ editing === 'new' ? t('menu.editor.newPrepTitle') : t('menu.editor.editPrepTitle') }}</template>
            <template v-else>{{ editing === 'new' ? t('menu.editor.newTitle') : t('menu.editor.editTitle') }}</template>
          </h2>
          <!-- Dish or prep: also how an existing "dish" that is really a
               stock or sauce becomes a prep (docs/prep-recipes.md § Migration) -->
          <div class="inline-flex gap-1 rounded-full bg-gray-100 p-1 text-sm" role="radiogroup" :aria-label="t('menu.editor.kindLabel')">
            <button
              v-for="k in (['dish', 'prep'] as const)"
              :key="k"
              role="radio"
              :aria-checked="kind === k"
              class="rounded-full px-4 py-1.5 font-medium transition-colors"
              :class="kind === k ? 'bg-white text-ink shadow-sm' : 'text-smoke'"
              @click="kind = k"
            >
              {{ k === 'prep' ? t('menu.editor.kindPrep') : t('menu.editor.kindDish') }}
            </button>
          </div>
          <input v-model="name" class="input" :placeholder="isPrep ? t('menu.editor.prepName') : t('menu.editor.dishName')" />
          <div v-if="isPrep" class="grid grid-cols-2 gap-3">
            <label class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('menu.editor.yieldQty') }}</span>
              <input v-model="yieldQty" type="number" inputmode="decimal" min="0" class="input" />
            </label>
            <label class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('common.label.unit') }}</span>
              <select v-model="yieldUnit" class="input" :aria-label="t('common.label.unit')">
                <option v-for="u in settings.unitChoices" :key="u" :value="u">{{ t('common.unit.' + u) }}</option>
              </select>
            </label>
          </div>
          <div v-else class="grid grid-cols-2 gap-3">
            <div v-if="posPriced(editing)" class="space-y-1 text-sm" data-testid="editor-pos-price">
              <span class="text-xs text-smoke">{{ t('menu.editor.menuPrice', { symbol: currencySymbol }) }}</span>
              <p class="input bg-gray-50 font-semibold">{{ n(editing.price, 'currency') }}</p>
              <span class="block text-[11px] text-smoke">{{ t('menu.posPrice.readOnly', { provider: posProvider(editing) }) }}</span>
            </div>
            <label v-else class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('menu.editor.menuPrice', { symbol: currencySymbol }) }}</span>
              <input v-model="price" type="number" inputmode="decimal" class="input" />
              <!-- Tax-inclusive or not (docs/us-market-readiness.md A6): the margin below follows. -->
              <span class="block text-[11px] text-smoke">
                {{ auth.tax.pricesIncludeTax && auth.tax.rate > 0 ? t('menu.editor.priceInclTax', { rate: Math.round(auth.tax.rate * 100) }) : t('menu.editor.pricePreTax') }}
              </span>
            </label>
            <label class="space-y-1 text-sm">
              <span class="text-xs text-smoke">{{ t('menu.editor.targetMargin') }}</span>
              <input v-model="target" type="number" inputmode="numeric" class="input" />
            </label>
          </div>
          <label class="block space-y-1 text-sm">
            <span class="text-xs text-smoke">{{ isPrep ? t('menu.editor.prepMinutesBatch') : t('menu.editor.prepMinutes') }}</span>
            <input v-model="prepMin" type="number" inputmode="numeric" min="0" class="input" />
            <span v-if="!laborRate" class="block text-[11px] text-smoke">
              {{ t('menu.editor.prepMinutesHint') }}
            </span>
          </label>

          <div class="space-y-2">
            <div class="text-xs text-smoke">
              {{ isPrep ? t('menu.editor.ingredientsPerBatch') : t('menu.editor.ingredientsPerPlate') }}
            </div>
            <div
              v-for="(line, i) in recipe"
              :key="i"
              role="group"
              :aria-label="lineName(line) || t('menu.editor.selectIngredient')"
              class="flex items-center gap-2"
            >
              <!-- Tap the name to swap the component (same picker, one tap) -->
              <button
                :ref="(el) => (lineButtons[i] = el as HTMLButtonElement | null)"
                class="input min-w-0 flex-1 truncate text-left"
                :class="lineName(line) ? '' : 'text-smoke'"
                :title="t('menu.editor.changeIngredient')"
                @click="openChange(i)"
              >
                {{ lineName(line) || t('menu.editor.selectIngredient') }}
              </button>
              <input
                :ref="(el) => (qtyInputs[i] = el as HTMLInputElement | null)"
                v-model.number="line.qty"
                type="number"
                inputmode="decimal"
                step="0.01"
                min="0"
                class="input w-20 text-center"
                :class="lineInvalid(line) ? '!border-coral' : ''"
                :aria-invalid="lineInvalid(line)"
                :placeholder="t('menu.editor.qtyPlaceholder')"
                :aria-label="t('menu.editor.qtyLabel')"
              />
              <!-- Recipe unit: anything convertible to the stock unit (g for
                   an ingredient bought in kg), or a prep's yield dimension
                   (ml of a stock in L) — useRecipeDraft unitChoices -->
              <select
                v-if="unitChoices(line)"
                v-model="line.unit"
                class="input w-24"
                :aria-label="t('common.label.unit')"
              >
                <option v-for="u in unitChoices(line)!" :key="u" :value="u">
                  {{ t('common.unit.' + u) }}
                </option>
              </select>
              <span v-else-if="line.subItemId" class="w-24 text-center text-xs text-smoke">
                {{ t('menu.editor.portions') }}
              </span>
              <button
                class="flex h-9 w-7 shrink-0 items-center justify-center text-smoke hover:text-coral-600"
                :aria-label="t('menu.editor.removeLine', { name: lineName(line) || t('menu.editor.selectIngredient') })"
                @click="removeLine(i)"
              >
                <AppIcon name="x" class="h-4 w-4 shrink-0" />
              </button>
            </div>
            <!-- One picker for any number of components: tap, tap, tap, Continue -->
            <BaseButton :variant="recipe.length ? 'ghost' : 'primary'" class="w-full" @click="openAdd">
              <AppIcon name="plus" class="h-4 w-4 shrink-0" /> {{ t('menu.editor.addIngredient') }}
            </BaseButton>
            <div v-if="kitchen.pantry.length === 0" class="text-xs text-smoke">
              {{ t('menu.editor.noIngredientsHint') }}
            </div>
          </div>

          <p v-if="missingQty" class="text-xs text-coral-600" role="status">{{ t('menu.editor.qtyMissing') }}</p>
          <BaseButton variant="herb" class="w-full py-3" :disabled="busy || !canSave" @click="save">
            {{ busy ? t('common.action.saving') : t('common.action.save') }}
          </BaseButton>
        </div>
      </div>
    </Transition>

    <!-- Over the editor: tap-to-add ingredients / preps, or swap one line's -->
    <RecipePickerSheet
      v-model="pickerOpen"
      :mode="pickerMode"
      :dish-name="name"
      :item-id="editing && editing !== 'new' ? editing.id : undefined"
      :exclude-keys="pickerExclude"
      :current="currentKey"
      @add="addLines"
      @pick="changeLine"
    />
  </div>
</template>
