<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import type { z } from 'zod'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { posAsks, todayIn } from '@teremu/shared'
import { apiFetch } from '../lib/api'
import { refreshPosData, summaryParts } from '../lib/pos'
import { posError, type PosErrorAction } from '../lib/posErrors'
import {
  agoParts,
  bucketOf,
  compareProductNames,
  isAutoApplied,
  notDishReason,
  questionOf,
  searchDishes,
  summarize,
} from '../lib/posReview'
import {
  posCategorySchema,
  posConfirmSectionsSchema,
  posIgnoreCategorySchema,
  posIntegrationListSchema,
  posLinksResponseSchema,
  posMatchSummarySchema,
} from '../lib/schemas'
import { useAuthStore } from '../stores/auth'
import { useAppNotice } from '../composables/useAppNotice'
import BaseButton from '../components/BaseButton.vue'
import PageLoader from '../components/PageLoader.vue'
import AppIcon from '../components/AppIcon.vue'

// The POS menu page (docs/pos.md §The review page). The POS catalog IS the
// menu: every product is imported as a dish on sync, so this page is a
// summary — where the menu comes from, how many dishes, the recipes still
// to add — plus only what the import could not settle: section pairings
// and "is it the same dish?" questions below the AI's confidence
// thresholds (pre-selected with the AI's proposal). What was applied
// automatically, what is not a dish and the filtered till keys are
// collapsed and changeable. Provider-generic: the provider is a route
// param and a display name.
type LinksResponse = z.infer<typeof posLinksResponseSchema>
type Link = LinksResponse['links'][number]
type Category = LinksResponse['categories'][number]
type Integration = z.infer<typeof posIntegrationListSchema>[number]
type LinkAction = { action: 'confirm'; menuItemId: string } | { action: 'create' | 'ignore' | 'unlink' | 'restore' }
/** The section select's "type another one" choice. */
const OTHER = '__other__'

const { t, n, d } = useI18n()
const route = useRoute()
const auth = useAuthStore()
const provider = computed(() => String(route.params.provider))
const providerName = computed(() => t('integrations.provider.' + provider.value))
const base = computed(() => `/integrations/${provider.value}`)

const data = ref<LinksResponse | null>(null)
const integ = ref<Integration | null>(null)
const loading = ref(true)
const now = ref(Date.now())
const busy = ref<string | null>(null) // a link id, `category:<id>` or `sections`
const syncing = ref(false)
const errorMsg = ref('')
const errorAction = ref<PosErrorAction>(null)
/** What the last action left behind ("Sincronizado: …"). */
const notice = ref('')
/** A mapping changed here: reload Pulse / the menu when leaving the page. */
let mappingsChanged = false
/** The app notice's count (hidden on this page): re-read after anything
 * here that answers a question or may ask more, so it is right on leaving. */
const { refreshPos } = useAppNotice()

const pickerFor = ref<string | null>(null)
/** The product whose overflow ("Elegir otro plato", "No es un plato") is open. */
const moreFor = ref<string | null>(null)
const pickerQuery = ref('')
const open = ref({ auto: false, notDish: false, tillKeys: false, all: false, removed: false })
/** Step edits: category id → chosen section (or OTHER), and the typed "other" names. */
const sectionChoice = ref<Record<string, string>>({})
const otherSection = ref<Record<string, string>>({})
/** Settled pairings re-opened to change them. */
const editingSections = ref(false)

const canEdit = computed(() => auth.can('integrations', 'edit'))
// Making dishes and writing their sections is the menu's call too.
const canMenu = computed(() => canEdit.value && auth.can('menu', 'edit'))
const onFreePlan = computed(() => auth.profile?.plan === 'free')

const links = computed(() => data.value?.links ?? [])
const dishById = computed(() => new Map((data.value?.dishes ?? []).map((dish) => [dish.id, dish])))
const categoryById = computed(() => new Map((data.value?.categories ?? []).map((c) => [c.id, c])))
const summary = computed(() => summarize(links.value, data.value?.dishes ?? []))
const byName = (a: Link, b: Link) => compareProductNames(a.name, b.name)
const inBucket = (bucket: ReturnType<typeof bucketOf>) => links.value.filter((l) => bucketOf(l) === bucket).sort(byName)

/** Questions with what they ask, read by category then name (a dish
 * question only while its dish is still on the menu — `posAsks`, the rule
 * the app notice's count uses too). */
const questions = computed(() =>
  inBucket('question')
    .sort((a, b) => compareProductNames(categoryName(a), categoryName(b)) || byName(a, b))
    .map((link) => ({ link, q: questionOf(link) }))
    .filter(({ link }) => posAsks({ candidates: link.candidates, openPrice: link.price === null }, (id) => dishById.value.has(id))),
)
const notDishLinks = computed(() => inBucket('notDish'))
const tillKeyLinks = computed(() => inBucket('tillKey'))
const removedLinks = computed(() => inBucket('removed'))
const autoLinks = computed(() => links.value.filter(isAutoApplied).sort(byName))
const liveLinks = computed(() => links.value.filter((l) => !l.removed).sort(byName))
const categoryName = (l: Link): string => (l.categoryId ? (categoryById.value.get(l.categoryId)?.name ?? '') : '')

/** Categories a dish-to-be uses: the ones the pairing step is about. */
const liveCategoryIds = computed(
  () => new Set(links.value.filter((l) => !l.removed && l.status !== 'ignored' && l.categoryId).map((l) => l.categoryId!)),
)
const pairable = computed(() => (data.value?.categories ?? []).filter((c) => liveCategoryIds.value.has(c.id) && c.section))
/** Asked: below the section threshold, not settled yet. */
const askedSections = computed(() => pairable.value.filter((c) => !c.confirmed))
/** Settled without asking (by name, or the AI above its threshold). */
const autoSections = computed(() => pairable.value.filter((c) => c.confirmed && c.source !== 'owner'))
const sectionsShown = computed(() => (editingSections.value ? pairable.value : askedSections.value))
const allSynthetic = computed(() => sectionsShown.value.length > 0 && sectionsShown.value.every((c) => c.synthetic))
const autoCount = computed(() => autoLinks.value.length + autoSections.value.length)

const done = computed(
  () => !!data.value && summary.value.dishes > 0 && questions.value.length === 0 && askedSections.value.length === 0,
)

// ── Status line ──────────────────────────────────────────────────────
const agoText = (ms: number): string => {
  const { unit, n: count } = agoParts(ms)
  return unit === 'now' ? t('integrations.links.ago.now') : t(`integrations.links.ago.${unit}`, { n: count }, count)
}
const connected = computed(() => integ.value?.status === 'active')
const menuLine = computed(() => {
  const dishes = t('integrations.count.dishes', summary.value.dishes)
  const at = integ.value?.catalogSyncedAt
  return at
    ? t('integrations.links.menuLine', { provider: providerName.value, dishes, ago: agoText(now.value - at) })
    : t('integrations.links.menuLineNever', { provider: providerName.value, dishes })
})
const statusHead = computed(() => {
  const i = integ.value
  if (!i) return ''
  if (i.status !== 'active') return `${providerName.value} · ${t('integrations.status.' + i.status)}`
  return t('integrations.links.status.connected', { provider: providerName.value, location: i.locationName ?? '' })
})
const salesLine = computed(() => {
  const i = integ.value
  if (!i || i.status !== 'active') return ''
  if (i.backfilling) return t('integrations.links.status.importing')
  if (i.salesSync === 'live') {
    return i.lastSyncAt ? t('integrations.links.status.live', { ago: agoText(now.value - i.lastSyncAt) }) : t('integrations.links.status.liveNever')
  }
  if (!i.lastSyncAt) return t('integrations.links.status.dailyNever')
  const zone = auth.profile?.timezone ?? undefined
  if (todayIn(zone, i.lastSyncAt) === todayIn(zone, now.value)) {
    return t('integrations.links.status.dailyToday', { time: d(new Date(i.lastSyncAt), 'time') })
  }
  const next = i.nextSyncInMs !== null ? d(new Date(now.value + i.nextSyncInMs), 'dateTime') : ''
  return t('integrations.links.status.dailyEarlier', { date: d(new Date(i.lastSyncAt), 'dateTime'), next })
})

// ── Loading & messages ───────────────────────────────────────────────
function fail(error: string): void {
  const { code, action } = posError(error)
  errorMsg.value = t(`integrations.error.${code}`)
  errorAction.value = action
}

function resetMessages(): void {
  errorMsg.value = ''
  errorAction.value = null
  notice.value = ''
}

async function load(): Promise<void> {
  const [res, list] = await Promise.all([
    apiFetch(`${base.value}/links`, undefined, posLinksResponseSchema),
    apiFetch('/integrations', undefined, posIntegrationListSchema),
  ])
  loading.value = false
  now.value = Date.now()
  if (list.ok) integ.value = list.data.find((i) => i.provider === provider.value) ?? null
  if (res.ok) data.value = res.data
  else fail(res.error)
}

/** Reload what Pulse and the menu read (dishes, attribution, sections, pantry). */
function refreshKitchen(): void {
  mappingsChanged = false
  refreshPosData()
}

/** "Sincronizar": pull the POS catalog — new products become dishes, prices follow. */
async function sync(): Promise<void> {
  syncing.value = true
  resetMessages()
  const res = await apiFetch(`${base.value}/catalog/sync`, { method: 'POST' }, posMatchSummarySchema)
  if (res.ok) {
    notice.value = t('integrations.links.synced', summaryParts(t, res.data))
    void refreshPos()
  } else fail(res.error)
  await load()
  syncing.value = false
  if (res.ok) refreshKitchen()
}

async function decide(link: Link, body: LinkAction): Promise<void> {
  if (pickerFor.value === link.id) closePicker()
  if (moreFor.value === link.id) moreFor.value = null
  busy.value = link.id
  const res = await apiFetch(`${base.value}/links/${encodeURIComponent(link.id)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
  busy.value = null
  if (res.ok) {
    mappingsChanged = true
    void refreshPos()
    resetMessages()
  } else {
    fail(res.error)
  }
  await load() // link_not_found etc.: show the list as it is now
}

// ── Sections ─────────────────────────────────────────────────────────
/** What the select offers: the proposal, then the menu's existing sections. */
function sectionOptions(c: Category): { value: string; label: string }[] {
  const existing = data.value?.sections ?? []
  const proposal = c.section ?? c.name
  const isNew = !existing.some((s) => s === proposal)
  return [
    ...(isNew ? [{ value: proposal, label: t('integrations.links.sections.newSection', { section: proposal }) }] : []),
    ...existing.filter((s) => s !== proposal || !isNew).map((s) => ({ value: s, label: s })),
  ]
}
const chosen = (c: Category): string => sectionChoice.value[c.id] ?? c.section ?? c.name
const chosenSection = (c: Category): string =>
  chosen(c) === OTHER ? (otherSection.value[c.id] ?? '').trim() : chosen(c)
const sectionsValid = computed(() => sectionsShown.value.every((c) => chosenSection(c).length > 0))
const pct = (x: number | null): string => n(x ?? 0, 'percentWhole')

async function confirmSections(): Promise<void> {
  const shown = sectionsShown.value
  if (!shown.length || !sectionsValid.value) return
  busy.value = 'sections'
  resetMessages()
  const res = await apiFetch(
    `${base.value}/categories/confirm`,
    { method: 'POST', body: JSON.stringify({ pairs: shown.map((c) => ({ categoryId: c.id, section: chosenSection(c) })) }) },
    posConfirmSectionsSchema,
  )
  busy.value = null
  if (res.ok) {
    notice.value = t('integrations.links.sections.confirmed', { n: res.data.dishes }, res.data.dishes)
    if (res.data.dishes > 0) mappingsChanged = true
    void refreshPos()
    cancelSections()
  } else {
    fail(res.error)
  }
  await load()
}

function cancelSections(): void {
  editingSections.value = false
  sectionChoice.value = {}
  otherSection.value = {}
}

function changeSections(): void {
  editingSections.value = true
  void nextTick(() => document.querySelector('[data-testid="pos-sections"]')?.scrollIntoView({ block: 'start' }))
}

/** The owner's drinks tag for a whole category. */
async function toggleBeverage(category: Category): Promise<void> {
  busy.value = `category:${category.id}`
  resetMessages()
  const res = await apiFetch(
    `${base.value}/categories/${encodeURIComponent(category.id)}`,
    { method: 'PUT', body: JSON.stringify({ beverage: !category.beverage }) },
    posCategorySchema,
  )
  busy.value = null
  if (res.ok) mappingsChanged = true // linked dishes were retagged
  else fail(res.error)
  await load()
}

/** "No son platos" for a whole category (and new ones in it later);
 * "Recuperar categoría" undoes it. */
async function ignoreCategory(category: Category, restore = false): Promise<void> {
  busy.value = `category:${category.id}`
  resetMessages()
  const res = await apiFetch(
    `${base.value}/categories/${encodeURIComponent(category.id)}/ignore`,
    { method: restore ? 'DELETE' : 'POST' },
    posIgnoreCategorySchema,
  )
  busy.value = null
  if (res.ok) {
    mappingsChanged = true
    void refreshPos()
    const count = restore ? res.data.restored : res.data.ignored
    notice.value = restore
      ? t('integrations.links.notDish.restored', { category: category.name, n: count }, count)
      : t('integrations.links.sections.noneIgnored', { category: category.name, n: count }, count)
  } else {
    fail(res.error)
  }
  await load()
}
const ignoredCategories = computed(() => (data.value?.categories ?? []).filter((c) => c.ignored))

// ── Picker ───────────────────────────────────────────────────────────
async function openPicker(link: Link): Promise<void> {
  moreFor.value = null
  pickerFor.value = link.id
  pickerQuery.value = ''
  await nextTick()
  document.querySelector<HTMLInputElement>('[data-pos-picker-input]')?.focus()
}
function closePicker(): void {
  pickerFor.value = null
  pickerQuery.value = ''
}
const pickerResults = computed(() => searchDishes(data.value?.dishes ?? [], pickerQuery.value))

const price = (l: Link): string => (l.price !== null ? n(l.price, 'currency') : t('integrations.links.questions.openPrice'))
const dishName = (id: string | null): string => (id ? (dishById.value.get(id)?.name ?? '') : '')
/** What the audit list says a product sells as. */
function auditLine(l: Link): string {
  const b = bucketOf(l)
  if (b === 'linked') return l.matchedBy === 'import' ? t('integrations.links.all.imported', { provider: providerName.value }) : dishName(l.menuItemId)
  if (b === 'notDish' || b === 'tillKey') return t('integrations.links.all.notDish')
  return t('integrations.links.all.waiting')
}

onMounted(() => void load())
onUnmounted(() => {
  if (mappingsChanged) refreshKitchen()
})
</script>

<template>
  <div class="mx-auto max-w-2xl space-y-4">
    <!-- Header + status: where the menu comes from, and the one action -->
    <div class="space-y-3">
      <RouterLink to="/settings?card=integrations" class="inline-flex items-center gap-1 text-xs font-medium text-smoke hover:text-ink">
        <AppIcon name="arrow-left" class="h-3.5 w-3.5 shrink-0" /> {{ t('settings.title') }}
      </RouterLink>
      <div>
        <h1 class="text-xl font-bold">{{ t('integrations.links.title', { provider: providerName }) }}</h1>
        <p class="text-xs text-smoke">{{ t('integrations.links.desc', { provider: providerName }) }}</p>
      </div>

      <div class="card space-y-3" data-testid="pos-status">
        <div v-if="integ" class="space-y-0.5 text-sm">
          <p class="font-medium" data-testid="pos-menu-line">
            <AppIcon v-if="connected" name="check" class="icon-inline text-herb-700" />
            <AppIcon v-else name="alert-triangle" class="icon-inline text-coral-600" />
            {{ connected && data ? menuLine : statusHead }}
          </p>
          <p v-if="connected" class="text-xs text-smoke">{{ statusHead }} · {{ salesLine }}</p>
          <RouterLink v-if="!connected" to="/settings?card=integrations" class="text-xs font-medium text-ember-700 hover:underline">
            {{ t('integrations.reconnectInSettings') }}
          </RouterLink>
        </div>
        <div v-if="canEdit" class="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
          <BaseButton class="w-full sm:w-auto" :disabled="syncing || busy !== null" @click="sync">
            <AppIcon name="refresh-cw" class="h-4 w-4" />
            {{ syncing ? t('integrations.links.syncing') : t('integrations.links.sync') }}
          </BaseButton>
          <p class="text-xs text-smoke">{{ t('integrations.links.syncHint', { provider: providerName }) }}</p>
        </div>
        <div v-if="onFreePlan && integ" class="space-y-1 border-t border-gray-100 pt-2 text-xs">
          <p class="text-smoke">
            {{ integ.aiCatalog === 'first_import' ? t('integrations.links.free.aiNext') : t('integrations.links.free.aiUsed') }}
          </p>
          <RouterLink to="/pricing" class="font-medium text-ember-700 hover:underline">
            {{ t('integrations.links.free.upgrade') }}
          </RouterLink>
        </div>
      </div>
    </div>

    <p v-if="notice" class="rounded-xl bg-herb-50 px-3 py-2 text-sm text-herb-700" role="status">{{ notice }}</p>

    <div v-if="errorMsg" class="flex flex-wrap items-center gap-2 rounded-xl bg-coral-50 px-3 py-2 text-sm text-coral-600" role="alert">
      <span>{{ errorMsg }}</span>
      <RouterLink v-if="errorAction === 'reconnect'" to="/settings?card=integrations" class="font-medium text-ember-700 hover:underline">
        {{ t('integrations.reconnectInSettings') }}
      </RouterLink>
      <RouterLink v-else-if="errorAction === 'upgrade'" to="/pricing" class="font-medium text-ember-700 hover:underline">
        {{ t('pricing.seePlans') }}
      </RouterLink>
    </div>

    <PageLoader v-if="loading" :cards="0" :lines="4" />

    <template v-else-if="data">
      <div v-if="links.length === 0" class="card py-10 text-center text-sm text-smoke">
        {{ t('integrations.links.empty', { provider: providerName }) }}
      </div>

      <template v-else>
        <!-- The next useful step: recipes for the imported dishes -->
        <RouterLink
          v-if="summary.withoutRecipe > 0"
          :to="{ path: '/menu', query: { filter: 'no-recipe' } }"
          class="card flex items-center justify-between gap-3 hover:border-ember/40"
          data-testid="pos-recipes-cta"
        >
          <span class="min-w-0">
            <span class="block text-sm font-semibold">
              <AppIcon name="book" class="icon-inline text-ember-700" />
              {{ t('integrations.links.recipes.title', { n: summary.withoutRecipe }, summary.withoutRecipe) }}
            </span>
            <span class="block text-xs text-smoke">{{ t('integrations.links.recipes.desc') }}</span>
          </span>
          <span class="inline-flex shrink-0 items-center gap-1 text-sm font-semibold text-ember-700">
            {{ t('integrations.links.recipes.cta') }} <AppIcon name="arrow-right" class="h-4 w-4" />
          </span>
        </RouterLink>

        <div v-if="done" class="card flex items-start gap-2 border-herb/60 bg-herb-50 text-sm font-semibold text-herb-700" data-testid="pos-done">
          <AppIcon name="check" class="mt-0.5 h-4 w-4 shrink-0" />
          <span>{{ t(integ?.salesSync === 'daily' ? 'integrations.links.done.daily' : 'integrations.links.done.live', { provider: providerName }) }}</span>
        </div>

        <!-- Sections: only the pairings the AI was not sure about (or all, while changing them) -->
        <section v-if="sectionsShown.length > 0" class="card space-y-3" data-testid="pos-sections">
          <div>
            <h2 class="text-sm font-semibold">{{ t('integrations.links.sections.title') }}</h2>
            <p class="text-xs text-smoke">
              {{ allSynthetic ? t('integrations.links.sections.descSynthetic', { provider: providerName }) : t('integrations.links.sections.desc', { provider: providerName }) }}
            </p>
          </div>
          <ul class="divide-y divide-gray-100">
            <li v-for="c in sectionsShown" :key="c.id" class="space-y-1.5 py-2" :data-testid="`pos-section-${c.id}`">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{{ c.name }}</span>
                <span v-if="c.sectionBy === 'ai' && !c.confirmed" class="chip-down shrink-0">
                  <AppIcon name="sparkles" class="h-3 w-3" /> {{ t('integrations.links.sections.aiReason', { pct: pct(c.confidence) }) }}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <AppIcon name="arrow-right" class="h-3.5 w-3.5 shrink-0 text-smoke" />
                <select
                  class="input w-auto min-w-0 flex-1 px-2 py-1.5 text-sm"
                  :aria-label="t('integrations.links.sections.categoryLabel', { category: c.name })"
                  :value="chosen(c)"
                  :disabled="!canMenu || busy === 'sections'"
                  @change="sectionChoice[c.id] = ($event.target as HTMLSelectElement).value"
                >
                  <option v-for="o in sectionOptions(c)" :key="o.value" :value="o.value">{{ o.label }}</option>
                  <option :value="OTHER">{{ t('integrations.links.sections.other') }}</option>
                </select>
                <label v-if="canMenu" class="flex min-h-11 items-center gap-1.5 text-xs font-medium">
                  <input type="checkbox" :checked="c.beverage" :disabled="busy !== null" @change="toggleBeverage(c)" />
                  {{ t('integrations.links.sections.drinks') }}
                </label>
                <span v-else-if="c.beverage" class="chip-down">{{ t('integrations.links.sections.drinks') }}</span>
                <button
                  v-if="canEdit"
                  class="min-h-11 px-1 text-xs font-medium text-smoke hover:text-ink"
                  :disabled="busy !== null"
                  @click="ignoreCategory(c)"
                >
                  {{ t('integrations.links.sections.notDishes') }}
                </button>
              </div>
              <input
                v-if="chosen(c) === OTHER"
                v-model="otherSection[c.id]"
                class="input py-1.5"
                maxlength="80"
                :placeholder="t('integrations.links.sections.otherPlaceholder')"
                :aria-label="t('integrations.links.sections.categoryLabel', { category: c.name })"
              />
            </li>
          </ul>
          <p class="text-xs text-smoke">{{ t('integrations.links.sections.beverageHint') }}</p>
          <div v-if="canMenu" class="flex flex-wrap gap-2">
            <BaseButton class="w-full sm:w-auto" :disabled="busy !== null || !sectionsValid" @click="confirmSections">
              {{ busy === 'sections' ? t('integrations.links.sections.confirming') : editingSections ? t('integrations.links.sections.save') : t('integrations.links.sections.confirm') }}
            </BaseButton>
            <BaseButton v-if="editingSections" variant="ghost" :disabled="busy !== null" @click="cancelSections">
              {{ t('integrations.links.sections.cancel') }}
            </BaseButton>
          </div>
        </section>

        <!-- "Is it the same dish?": only what the AI and the name matcher were not sure about -->
        <section v-if="questions.length > 0" class="space-y-2" data-testid="pos-questions">
          <div class="px-1">
            <h2 class="text-sm font-semibold">{{ t('integrations.links.questions.title') }} ({{ questions.length }})</h2>
            <p class="text-xs text-smoke">{{ t('integrations.links.questions.desc', { provider: providerName }) }}</p>
          </div>
          <!-- Recipe 4: cards animate out as they're decided -->
          <TransitionGroup name="list" tag="div" class="relative space-y-2">
            <div v-for="{ link, q } in questions" :key="link.id" class="card space-y-2" data-testid="pos-question">
              <div class="flex items-baseline justify-between gap-3">
                <span class="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
                  {{ t('integrations.links.questions.product', { product: link.name, provider: providerName }) }}
                </span>
                <span class="shrink-0 text-sm tabular-nums text-smoke">{{ price(link) }}</span>
              </div>
              <template v-if="q.kind === 'same'">
                <p class="flex flex-wrap items-center gap-1.5 text-sm">
                  <AppIcon name="arrow-right" class="h-3.5 w-3.5 text-smoke" />
                  <span class="font-semibold">{{ t('integrations.links.questions.isIt', { dish: dishName(q.menuItemId) }) }}</span>
                  <span class="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-smoke">
                    <AppIcon v-if="q.reason === 'ai'" name="sparkles" class="h-3 w-3" />
                    {{ t('integrations.links.questions.reason.' + q.reason, { pct: pct(q.confidence) }) }}
                  </span>
                </p>
                <div v-if="canEdit" class="flex items-stretch gap-2">
                  <BaseButton
                    variant="herb"
                    class="min-h-11 flex-1"
                    :disabled="busy !== null"
                    @click="decide(link, { action: 'confirm', menuItemId: q.menuItemId })"
                  >
                    <AppIcon name="check" class="h-4 w-4" /> {{ t('integrations.links.questions.yes') }}
                  </BaseButton>
                  <BaseButton v-if="canMenu" variant="ghost" class="min-h-11 flex-1" :disabled="busy !== null" @click="decide(link, { action: 'create' })">
                    {{ t('integrations.links.questions.no') }}
                  </BaseButton>
                  <button
                    class="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl bg-gray-100 text-ink hover:bg-gray-200 disabled:opacity-40"
                    :aria-label="t('integrations.links.questions.more', { product: link.name })"
                    :aria-expanded="moreFor === link.id"
                    :disabled="busy !== null"
                    @click="moreFor = moreFor === link.id ? null : link.id"
                  >
                    <AppIcon name="more-horizontal" class="h-5 w-5" />
                  </button>
                </div>
              </template>
              <template v-else>
                <p class="text-sm">{{ t('integrations.links.questions.isDish', { provider: providerName }) }}</p>
                <div v-if="canEdit" class="flex items-stretch gap-2">
                  <BaseButton v-if="canMenu" variant="herb" class="min-h-11 flex-1" :disabled="busy !== null" @click="decide(link, { action: 'create' })">
                    <AppIcon name="check" class="h-4 w-4" /> {{ t('integrations.links.questions.isDishYes') }}
                  </BaseButton>
                  <BaseButton variant="ghost" class="min-h-11 flex-1" :disabled="busy !== null" @click="decide(link, { action: 'ignore' })">
                    {{ t('integrations.links.questions.isDishNo') }}
                  </BaseButton>
                </div>
              </template>
              <div v-if="moreFor === link.id" class="flex flex-wrap gap-2" data-testid="pos-more">
                <BaseButton variant="ghost" class="min-h-11" :disabled="busy !== null" @click="openPicker(link)">
                  <AppIcon name="search" class="h-4 w-4" /> {{ t('integrations.links.questions.pickOther') }}
                </BaseButton>
                <BaseButton variant="ghost" class="min-h-11" :disabled="busy !== null" @click="decide(link, { action: 'ignore' })">
                  {{ t('integrations.links.questions.notDish') }}
                </BaseButton>
              </div>
              <!-- The searchable dish picker -->
              <div v-if="pickerFor === link.id" class="space-y-2 rounded-xl border border-gray-200 bg-white p-2" data-testid="pos-picker">
                <input
                  v-model="pickerQuery"
                  data-pos-picker-input
                  type="search"
                  class="input"
                  :placeholder="t('integrations.links.picker.placeholder')"
                  :aria-label="t('integrations.links.picker.label')"
                  @keydown.esc="closePicker"
                />
                <ul v-if="pickerResults.length" class="max-h-64 divide-y divide-gray-100 overflow-y-auto">
                  <li v-for="dish in pickerResults" :key="dish.id">
                    <button
                      class="flex min-h-11 w-full items-baseline justify-between gap-3 px-2 py-2 text-left text-sm hover:bg-gray-50"
                      :disabled="busy !== null"
                      @click="decide(link, { action: 'confirm', menuItemId: dish.id })"
                    >
                      <span class="min-w-0 [overflow-wrap:anywhere]">{{ dish.name }}</span>
                      <span class="shrink-0 text-xs tabular-nums text-smoke">{{ n(dish.price, 'currency') }}</span>
                    </button>
                  </li>
                </ul>
                <p v-else class="px-2 py-1 text-xs text-smoke">{{ t('integrations.links.picker.empty') }}</p>
                <button class="min-h-11 px-2 text-xs font-medium text-smoke hover:text-ink" @click="closePicker">
                  {{ t('integrations.links.picker.cancel') }}
                </button>
              </div>
            </div>
          </TransitionGroup>
        </section>
        <p v-if="summary.waiting > 0" class="px-1 text-xs text-smoke">
          {{ t('integrations.links.questions.waiting', { n: summary.waiting }, summary.waiting) }}
        </p>

        <!-- Applied automatically: collapsed, every one changeable -->
        <section v-if="autoCount > 0" class="card space-y-2" data-testid="pos-auto">
          <button class="flex min-h-11 w-full items-center justify-between gap-2 text-left" :aria-expanded="open.auto" @click="open.auto = !open.auto">
            <span class="text-sm font-semibold">{{ t('integrations.links.auto.title', { n: autoCount }) }}</span>
            <AppIcon :name="open.auto ? 'chevron-up' : 'chevron-down'" class="h-4 w-4 text-smoke" />
          </button>
          <template v-if="open.auto">
            <p class="text-xs text-smoke">{{ t('integrations.links.auto.desc') }}</p>
            <div v-if="autoSections.length" class="space-y-1">
              <div class="flex items-center justify-between gap-2">
                <h3 class="text-xs font-semibold uppercase tracking-wide text-smoke">{{ t('integrations.links.auto.sections') }}</h3>
                <button v-if="canMenu && !editingSections" class="min-h-11 px-1 text-xs font-medium text-ember-700 hover:underline" @click="changeSections">
                  {{ t('integrations.links.auto.change') }}
                </button>
              </div>
              <ul class="divide-y divide-gray-100">
                <li v-for="c in autoSections" :key="c.id" class="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5 text-sm">
                  <span class="min-w-0 [overflow-wrap:anywhere]">{{ c.name }} <AppIcon name="arrow-right" class="icon-inline text-smoke" /> {{ c.section }}</span>
                  <span class="text-[11px] text-smoke">
                    {{ c.source === 'ai' ? t('integrations.links.auto.ai', { pct: pct(c.confidence) }) : t('integrations.links.auto.byName', { provider: providerName }) }}
                  </span>
                </li>
              </ul>
            </div>
            <div v-if="autoLinks.length" class="space-y-1">
              <h3 class="text-xs font-semibold uppercase tracking-wide text-smoke">{{ t('integrations.links.auto.products') }}</h3>
              <ul class="divide-y divide-gray-100">
                <li v-for="link in autoLinks" :key="link.id" class="space-y-1 py-2" data-testid="pos-auto-link">
                  <p class="text-sm [overflow-wrap:anywhere]">
                    {{ link.name }} <AppIcon name="arrow-right" class="icon-inline text-smoke" /> {{ dishName(link.menuItemId) }}
                  </p>
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-[11px] text-smoke">
                      {{ link.source === 'ai' ? t('integrations.links.auto.ai', { pct: pct(link.confidence) }) : t('integrations.links.auto.sameName') }}
                    </span>
                    <template v-if="canEdit">
                      <button class="min-h-11 px-1 text-xs font-medium text-ember-700 hover:underline" :disabled="busy !== null" @click="openPicker(link)">
                        {{ t('integrations.links.auto.change') }}
                      </button>
                      <button v-if="canMenu" class="min-h-11 px-1 text-xs font-medium text-smoke hover:text-ink" :disabled="busy !== null" @click="decide(link, { action: 'unlink' })">
                        {{ t('integrations.links.auto.notSame') }}
                      </button>
                    </template>
                  </div>
                  <div v-if="pickerFor === link.id" class="space-y-2 rounded-xl border border-gray-200 bg-white p-2" data-testid="pos-picker">
                    <input
                      v-model="pickerQuery"
                      data-pos-picker-input
                      type="search"
                      class="input"
                      :placeholder="t('integrations.links.picker.placeholder')"
                      :aria-label="t('integrations.links.picker.label')"
                      @keydown.esc="closePicker"
                    />
                    <ul v-if="pickerResults.length" class="max-h-64 divide-y divide-gray-100 overflow-y-auto">
                      <li v-for="dish in pickerResults" :key="dish.id">
                        <button
                          class="flex min-h-11 w-full items-baseline justify-between gap-3 px-2 py-2 text-left text-sm hover:bg-gray-50"
                          :disabled="busy !== null"
                          @click="decide(link, { action: 'confirm', menuItemId: dish.id })"
                        >
                          <span class="min-w-0 [overflow-wrap:anywhere]">{{ dish.name }}</span>
                          <span class="shrink-0 text-xs tabular-nums text-smoke">{{ n(dish.price, 'currency') }}</span>
                        </button>
                      </li>
                    </ul>
                    <p v-else class="px-2 py-1 text-xs text-smoke">{{ t('integrations.links.picker.empty') }}</p>
                    <button class="min-h-11 px-2 text-xs font-medium text-smoke hover:text-ink" @click="closePicker">
                      {{ t('integrations.links.picker.cancel') }}
                    </button>
                  </div>
                </li>
              </ul>
            </div>
          </template>
        </section>

        <!-- Not dishes: collapsed, restorable -->
        <section v-if="notDishLinks.length > 0 || ignoredCategories.length > 0" class="card space-y-2" data-testid="pos-not-dish">
          <button class="flex min-h-11 w-full items-center justify-between gap-2 text-left" :aria-expanded="open.notDish" @click="open.notDish = !open.notDish">
            <span class="text-sm font-semibold">{{ t('integrations.links.notDish.title', { n: notDishLinks.length }) }}</span>
            <AppIcon :name="open.notDish ? 'chevron-up' : 'chevron-down'" class="h-4 w-4 text-smoke" />
          </button>
          <template v-if="open.notDish">
            <p class="text-xs text-smoke">{{ t('integrations.links.notDish.desc') }}</p>
            <div v-if="canEdit && ignoredCategories.length" class="flex flex-wrap gap-2">
              <BaseButton v-for="c in ignoredCategories" :key="c.id" variant="ghost" :disabled="busy !== null" @click="ignoreCategory(c, true)">
                {{ t('integrations.links.notDish.restoreCategory') }}: {{ c.name }}
              </BaseButton>
            </div>
            <ul class="divide-y divide-gray-100">
              <li v-for="link in notDishLinks" :key="link.id" class="flex items-center justify-between gap-3 py-2">
                <span class="min-w-0">
                  <span class="block text-sm [overflow-wrap:anywhere]">{{ link.name }} <span class="text-xs text-smoke">· {{ price(link) }}</span></span>
                  <span class="text-xs text-smoke">{{ t('integrations.links.notDish.reason.' + notDishReason(link)) }}</span>
                </span>
                <BaseButton v-if="canMenu" variant="ghost" :disabled="busy !== null" @click="decide(link, { action: 'restore' })">
                  {{ t('integrations.links.notDish.restore') }}
                </BaseButton>
              </li>
            </ul>
          </template>
        </section>

        <!-- Till keys: one quiet line -->
        <section v-if="tillKeyLinks.length > 0" class="space-y-1 px-1" data-testid="pos-till-keys">
          <p class="text-xs text-smoke">
            {{ t('integrations.links.tillKeys.line', { n: tillKeyLinks.length, provider: providerName }, tillKeyLinks.length) }} ·
            <button class="min-h-11 font-medium text-ember-700 hover:underline" :aria-expanded="open.tillKeys" @click="open.tillKeys = !open.tillKeys">
              {{ open.tillKeys ? t('integrations.links.tillKeys.hide') : t('integrations.links.tillKeys.show') }}
            </button>
          </p>
          <template v-if="open.tillKeys">
            <p class="text-xs text-smoke">{{ t('integrations.links.tillKeys.desc', { provider: providerName }) }}</p>
            <ul class="divide-y divide-gray-100 text-sm">
              <li v-for="link in tillKeyLinks" :key="link.id" class="flex items-center justify-between gap-3 py-1">
                <span class="min-w-0 [overflow-wrap:anywhere]">{{ link.name }} <span class="text-xs text-smoke">· {{ price(link) }}</span></span>
                <button v-if="canMenu" class="min-h-11 px-1 text-xs font-medium text-ember-700 hover:underline" :disabled="busy !== null" @click="decide(link, { action: 'restore' })">
                  {{ t('integrations.links.tillKeys.restore') }}
                </button>
              </li>
            </ul>
          </template>
        </section>

        <!-- Every product, for audit -->
        <section class="card space-y-2" data-testid="pos-all">
          <button class="flex min-h-11 w-full items-center justify-between gap-2 text-left" :aria-expanded="open.all" @click="open.all = !open.all">
            <span class="text-sm font-semibold">{{ t('integrations.links.all.title', { n: liveLinks.length }) }}</span>
            <AppIcon :name="open.all ? 'chevron-up' : 'chevron-down'" class="h-4 w-4 text-smoke" />
          </button>
          <ul v-if="open.all" class="divide-y divide-gray-100">
            <li v-for="link in liveLinks" :key="link.id" class="flex items-baseline justify-between gap-3 py-1.5 text-sm">
              <span class="min-w-0 [overflow-wrap:anywhere]">{{ link.name }} <span class="text-xs text-smoke">· {{ price(link) }}</span></span>
              <span class="shrink-0 text-right text-xs text-smoke">{{ auditLine(link) }}</span>
            </li>
          </ul>
        </section>

        <!-- Removed from the POS: history -->
        <section v-if="removedLinks.length > 0" class="space-y-1 px-1">
          <button class="flex min-h-11 items-center gap-1 text-xs font-medium text-smoke hover:text-ink" :aria-expanded="open.removed" @click="open.removed = !open.removed">
            {{ t('integrations.links.removed.title', { n: removedLinks.length, provider: providerName }) }}
            <AppIcon :name="open.removed ? 'chevron-up' : 'chevron-down'" class="h-3.5 w-3.5" />
          </button>
          <ul v-if="open.removed" class="space-y-1 text-xs text-smoke">
            <li v-for="link in removedLinks" :key="link.id">{{ link.name }}</li>
            <li>{{ t('integrations.links.removed.hint', { provider: providerName }) }}</li>
          </ul>
        </section>
      </template>
    </template>
  </div>
</template>
