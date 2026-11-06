<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import type { z } from 'zod'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { todayIn } from '@teremu/shared'
import { apiFetch } from '../lib/api'
import { refreshPosData, summaryParts } from '../lib/pos'
import { posError, type PosErrorAction } from '../lib/posErrors'
import {
  agoParts,
  bucketOf,
  compareProductNames,
  driftCount,
  driftOf,
  groupForReview,
  notDishReason,
  progress as progressOf,
  searchDishes,
  splitVariation,
  suggestionOf,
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
import BaseButton from '../components/BaseButton.vue'
import MenuScanWizard from '../components/MenuScanWizard.vue'
import PageLoader from '../components/PageLoader.vue'
import AppIcon from '../components/AppIcon.vue'

// The POS products page (docs/pos.md §The review page): a guided setup,
// not a table. Status + one "Sincronizar"; progress in plain words; step 1
// pairs the POS's categories with the menu's sections; step 2 asks only
// about products that need a decision. Till keys and unmatched open prices
// are set aside as "no son platos" by the API, never asked about.
// Provider-generic — the provider is only a route param and a display name.
type LinksResponse = z.infer<typeof posLinksResponseSchema>
type Link = LinksResponse['links'][number]
type Category = LinksResponse['categories'][number]
type Integration = z.infer<typeof posIntegrationListSchema>[number]
type Group = ReturnType<typeof groupForReview<Link, Category>>[number]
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
/** What the last action left behind ("Listo: 42 productos · …"). */
const notice = ref('')
/** A mapping changed here: reload Pulse / the menu when leaving the page. */
let mappingsChanged = false

const pickerFor = ref<string | null>(null)
/** The product whose overflow ("Crear plato", "No es un plato") is open. */
const moreFor = ref<string | null>(null)
const pickerQuery = ref('')
const showNotDish = ref(false)
const showLinked = ref(false)
const showRemoved = ref(false)
const driftOnly = ref(false)
/** Step 1 edits: category id → chosen section (or OTHER), and the typed "other" names. */
const sectionChoice = ref<Record<string, string>>({})
const otherSection = ref<Record<string, string>>({})
/** Re-opened the confirmed pairings to change one. */
const editingSections = ref(false)
const wizardOpen = ref(false)
const seed = ref<{ key: string; name: string; price: number | null; section: string | null; origin: 'pos' }[]>([])

const canEdit = computed(() => auth.can('integrations', 'edit'))
// Creating dishes and writing their sections is the menu's call too.
const canImport = computed(() => canEdit.value && auth.can('menu', 'edit'))
const onFreePlan = computed(() => auth.profile?.plan === 'free')

const links = computed(() => data.value?.links ?? [])
const dishById = computed(() => new Map((data.value?.dishes ?? []).map((dish) => [dish.id, dish])))
const categoryById = computed(() => new Map((data.value?.categories ?? []).map((c) => [c.id, c])))
const progress = computed(() => progressOf(links.value))
const reviewGroups = computed(() =>
  groupForReview(
    links.value.filter((l) => bucketOf(l) === 'review'),
    data.value?.categories ?? [],
  ),
)
const byName = (a: Link, b: Link) => compareProductNames(a.name, b.name)
const notDishLinks = computed(() => links.value.filter((l) => bucketOf(l) === 'notDish').sort(byName))
const linkedLinks = computed(() => {
  const all = links.value.filter((l) => bucketOf(l) === 'linked').sort(byName)
  return driftOnly.value ? all.filter((l) => drift(l) !== null) : all
})
const removedLinks = computed(() => links.value.filter((l) => l.removed).sort(byName))
const drifts = computed(() => driftCount(links.value, dishById.value))

/** Categories whose pairing step 1 still asks about: in use by a product
 * that is (or may become) a dish, proposed, not confirmed yet. */
const liveCategoryIds = computed(
  () => new Set(links.value.filter((l) => !l.removed && l.status !== 'ignored' && l.categoryId).map((l) => l.categoryId!)),
)
const pairable = computed(() => (data.value?.categories ?? []).filter((c) => liveCategoryIds.value.has(c.id) && c.section))
const unconfirmed = computed(() => pairable.value.filter((c) => !c.confirmed))
const showSections = computed(() => unconfirmed.value.length > 0 || editingSections.value)
const sectionsShown = computed(() => (editingSections.value ? pairable.value : unconfirmed.value))
const allSynthetic = computed(() => sectionsShown.value.length > 0 && sectionsShown.value.every((c) => c.synthetic))

const done = computed(
  () => !!data.value && progress.value.total > 0 && progress.value.review === 0 && unconfirmed.value.length === 0,
)

// ── Status line ──────────────────────────────────────────────────────
const agoText = (ms: number): string => {
  const { unit, n: count } = agoParts(ms)
  return unit === 'now' ? t('integrations.links.ago.now') : t(`integrations.links.ago.${unit}`, { n: count }, count)
}
const connected = computed(() => integ.value?.status === 'active')
const statusHead = computed(() => {
  const i = integ.value
  if (!i) return ''
  // Not connected any more (or the POS withdrew access): say so plainly.
  if (i.status !== 'active') return `${providerName.value} · ${t('integrations.status.' + i.status)}`
  return t('integrations.links.status.connected', { provider: providerName.value, location: i.locationName ?? '' })
})
const statusTail = computed(() => {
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

/** Reload what Pulse and the menu read (dish attribution, sections, pantry). */
function refreshKitchen(): void {
  mappingsChanged = false
  refreshPosData()
}

/** "Sincronizar": pull the POS catalog and match it, in one step. */
async function sync(): Promise<void> {
  syncing.value = true
  resetMessages()
  const res = await apiFetch(`${base.value}/catalog/sync`, { method: 'POST' }, posMatchSummarySchema)
  if (res.ok) {
    const parts = summaryParts(t, res.data)
    notice.value =
      res.data.ignored > 0
        ? t('integrations.links.syncedWithNotDish', { ...parts, notDish: t('integrations.count.notDish', res.data.ignored) })
        : t('integrations.links.synced', parts)
  } else {
    fail(res.error)
  }
  await load()
  syncing.value = false
  if (res.ok) refreshKitchen()
}

async function act(
  link: Link,
  body: { action: 'confirm'; menuItemId: string } | { action: 'ignore' | 'unlink' | 'restore' | 'apply_price' },
): Promise<boolean> {
  busy.value = link.id
  const res = await apiFetch(`${base.value}/links/${encodeURIComponent(link.id)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
  busy.value = null
  if (res.ok) {
    mappingsChanged = true
    resetMessages()
  } else {
    fail(res.error)
    await load() // e.g. link_not_found: show the list as it is now
  }
  return res.ok
}

async function decide(link: Link, body: Parameters<typeof act>[1]): Promise<void> {
  if (pickerFor.value === link.id) closePicker()
  if (moreFor.value === link.id) moreFor.value = null
  if (await act(link, body)) await load()
}

/** "Usar el precio de Square": explicit, one dish at a time. */
async function applyPrice(link: Link): Promise<void> {
  const dish = link.menuItemId ? dishById.value.get(link.menuItemId) : undefined
  if (!dish || link.price === null) return
  if (await act(link, { action: 'apply_price' })) {
    notice.value = t('integrations.links.linked.priceApplied', { dish: dish.name, price: n(link.price, 'currency') })
    await load()
  }
}

function drift(l: Link): number | null {
  return driftOf(l, l.menuItemId ? dishById.value.get(l.menuItemId) : undefined)
}

// ── Step 1: sections ─────────────────────────────────────────────────
/** What the select offers: the proposal, then the menu's existing sections. */
function sectionOptions(c: Category): { value: string; label: string }[] {
  const existing = data.value?.sections ?? []
  const proposal = c.section ?? c.name
  const isNew = !existing.some((s) => s === proposal)
  return [
    ...(isNew ? [{ value: proposal, label: t('integrations.links.sections.newSection', { section: proposal }) }] : []),
    ...existing.map((s) => ({ value: s, label: s })),
  ]
}
const chosen = (c: Category): string => sectionChoice.value[c.id] ?? c.section ?? c.name
const chosenSection = (c: Category): string =>
  chosen(c) === OTHER ? (otherSection.value[c.id] ?? '').trim() : chosen(c)
const sectionsValid = computed(() => sectionsShown.value.every((c) => chosenSection(c).length > 0))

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
    sectionChoice.value = {}
    otherSection.value = {}
    editingSections.value = false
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

// ── Step 2: decisions ────────────────────────────────────────────────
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

/** "Ninguno es un plato": every product of the group, and new ones in it
 * later (the API's "ignore category"); "Recuperar categoría" undoes it. */
async function ignoreGroup(group: { id: string; category: Category | null }, restore = false): Promise<void> {
  busy.value = `category:${group.id}`
  resetMessages()
  const res = await apiFetch(
    `${base.value}/categories/${encodeURIComponent(group.id)}/ignore`,
    { method: restore ? 'DELETE' : 'POST' },
    posIgnoreCategorySchema,
  )
  busy.value = null
  if (res.ok) {
    mappingsChanged ||= restore // restored products may have auto-linked
    const count = restore ? res.data.restored : res.data.ignored
    const category = group.category?.name ?? t('integrations.links.none')
    notice.value = restore
      ? t('integrations.links.notDish.restored', { category, n: count }, count)
      : t('integrations.links.review.noneIgnored', { category, n: count }, count)
  } else {
    fail(res.error)
  }
  await load()
}

/** Categories in "no son platos" that were set aside as a whole. */
const ignoredCategories = computed(() => (data.value?.categories ?? []).filter((c) => c.ignored))

/** The menu-scan wizard, seeded with POS products (name, price, and the
 * paired section). The API tags drinks when each dish is linked. */
function openWizard(list: Link[]): void {
  seed.value = list.map((l) => {
    const category = l.categoryId ? categoryById.value.get(l.categoryId) : undefined
    return { key: l.id, name: l.name, price: l.price, section: category ? (category.section ?? category.name) : null, origin: 'pos' }
  })
  wizardOpen.value = true
}

/** The wizard created dishes from POS products — link each to its own. */
async function onImported(created: { key: string; menuItemId: string }[]): Promise<void> {
  const byId = new Map(links.value.map((l) => [l.id, l]))
  for (const { key, menuItemId } of created) {
    const link = byId.get(key)
    if (link) await act(link, { action: 'confirm', menuItemId })
  }
  await load()
}

const rowLabel = (item: Group['items'][number], l: Link): string =>
  item.links.length > 1 ? (splitVariation(l.name).variation ?? l.name) : l.name
const price = (l: Link): string => (l.price !== null ? n(l.price, 'currency') : t('integrations.links.review.openPrice'))

onMounted(() => void load())
onUnmounted(() => {
  if (mappingsChanged) refreshKitchen()
})
</script>

<template>
  <div class="mx-auto max-w-2xl space-y-4">
    <!-- Header + status: where things stand, and the one action -->
    <div class="space-y-3">
      <RouterLink to="/settings" class="inline-flex items-center gap-1 text-xs font-medium text-smoke hover:text-ink">
        <AppIcon name="arrow-left" class="h-3.5 w-3.5 shrink-0" /> {{ t('settings.title') }}
      </RouterLink>
      <div>
        <h1 class="text-xl font-bold">{{ t('integrations.links.title', { provider: providerName }) }}</h1>
        <p class="text-xs text-smoke">{{ t('integrations.links.desc', { provider: providerName }) }}</p>
      </div>

      <div class="card space-y-3" data-testid="pos-status">
        <div v-if="integ" class="text-sm">
          <p class="font-medium">
            <AppIcon v-if="connected" name="check" class="icon-inline text-herb-700" />
            <AppIcon v-else name="alert-triangle" class="icon-inline text-coral-600" />
            {{ statusHead }}<template v-if="connected && integ.salesSync === 'live'"> · {{ statusTail }}</template>
          </p>
          <p v-if="connected && integ.salesSync === 'daily'" class="text-xs text-smoke">{{ statusTail }}</p>
          <RouterLink v-if="!connected" to="/settings" class="text-xs font-medium text-ember-700 hover:underline">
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
      <RouterLink v-if="errorAction === 'reconnect'" to="/settings" class="font-medium text-ember-700 hover:underline">
        {{ t('integrations.reconnectInSettings') }}
      </RouterLink>
      <RouterLink v-else-if="errorAction === 'upgrade'" to="/pricing" class="font-medium text-ember-700 hover:underline">
        {{ t('pricing.seePlans') }}
      </RouterLink>
    </div>

    <PageLoader v-if="loading" :cards="0" :lines="4" />

    <template v-else-if="data">
      <div v-if="progress.total === 0" class="card py-10 text-center text-sm text-smoke">
        {{ t('integrations.links.empty', { provider: providerName }) }}
      </div>

      <template v-else>
        <!-- Progress in plain words, one bar -->
        <div class="card space-y-2" data-testid="pos-progress">
          <p class="text-sm font-semibold">
            {{ t('integrations.links.progress.title', { linked: progress.linked, total: progress.total }) }}
          </p>
          <div class="flex h-2 overflow-hidden rounded-full bg-gray-100" aria-hidden="true">
            <div class="bg-herb" :style="{ width: (progress.linked / progress.total) * 100 + '%' }" />
            <div class="bg-ember" :style="{ width: (progress.review / progress.total) * 100 + '%' }" />
            <div class="bg-gray-300" :style="{ width: (progress.notDish / progress.total) * 100 + '%' }" />
          </div>
          <p class="flex flex-wrap gap-x-3 gap-y-1 text-xs text-smoke">
            <span><span class="inline-block h-2 w-2 rounded-full bg-herb" /> {{ t('integrations.links.progress.linked') }} {{ progress.linked }}</span>
            <span><span class="inline-block h-2 w-2 rounded-full bg-ember" /> {{ t('integrations.links.progress.review') }} {{ progress.review }}</span>
            <span><span class="inline-block h-2 w-2 rounded-full bg-gray-300" /> {{ t('integrations.links.progress.notDish') }} {{ progress.notDish }}</span>
          </p>
          <p v-if="progress.review > 0" class="text-xs font-medium">
            {{ t('integrations.links.progress.left', { n: progress.review }, progress.review) }}
          </p>
        </div>

        <!-- Done -->
        <div v-if="done" class="card flex items-start gap-2 border-herb/60 bg-herb-50 text-sm font-semibold text-herb-700" data-testid="pos-done">
          <AppIcon name="check" class="mt-0.5 h-4 w-4 shrink-0" />
          <span>{{ t(integ?.salesSync === 'daily' ? 'integrations.links.done.daily' : 'integrations.links.done.live', { provider: providerName }) }}</span>
        </div>

        <!-- Step 1: POS categories → menu sections -->
        <section v-if="showSections" class="card space-y-3" data-testid="pos-sections">
          <div>
            <h2 class="text-sm font-semibold">{{ t('integrations.links.sections.title') }}</h2>
            <p class="text-xs text-smoke">
              {{ allSynthetic ? t('integrations.links.sections.descSynthetic', { provider: providerName }) : t('integrations.links.sections.desc', { provider: providerName }) }}
            </p>
          </div>
          <ul class="divide-y divide-gray-100">
            <li v-for="c in sectionsShown" :key="c.id" class="space-y-1.5 py-2" :data-testid="`pos-section-${c.id}`">
              <div class="flex items-center justify-between gap-2">
                <span class="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{{ c.name }}</span>
                <span v-if="c.sectionBy === 'ai'" class="chip-down shrink-0">
                  <AppIcon name="sparkles" class="h-3 w-3" /> {{ t('integrations.links.sections.byAi') }}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <AppIcon name="arrow-right" class="h-3.5 w-3.5 shrink-0 text-smoke" />
                <select
                  class="input w-auto min-w-0 flex-1 px-2 py-1.5 text-sm"
                  :aria-label="t('integrations.links.sections.categoryLabel', { category: c.name })"
                  :value="chosen(c)"
                  :disabled="!canImport || busy === 'sections'"
                  @change="sectionChoice[c.id] = ($event.target as HTMLSelectElement).value"
                >
                  <option v-for="o in sectionOptions(c)" :key="o.value" :value="o.value">{{ o.label }}</option>
                  <option :value="OTHER">{{ t('integrations.links.sections.other') }}</option>
                </select>
                <label v-if="canImport" class="flex items-center gap-1.5 text-xs font-medium">
                  <input type="checkbox" :checked="c.beverage" :disabled="busy !== null" @change="toggleBeverage(c)" />
                  {{ t('integrations.links.sections.drinks') }}
                </label>
                <span v-else-if="c.beverage" class="chip-down">{{ t('integrations.links.sections.drinks') }}</span>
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
          <div v-if="canImport" class="flex flex-wrap gap-2">
            <BaseButton class="w-full sm:w-auto" :disabled="busy !== null || !sectionsValid" @click="confirmSections">
              {{ busy === 'sections' ? t('integrations.links.sections.confirming') : editingSections ? t('integrations.links.sections.save') : t('integrations.links.sections.confirm') }}
            </BaseButton>
            <BaseButton v-if="editingSections" variant="ghost" :disabled="busy !== null" @click="cancelSections">
              {{ t('integrations.links.sections.cancel') }}
            </BaseButton>
          </div>
        </section>
        <div v-else-if="pairable.length > 0" class="flex items-center justify-between gap-2 px-1 text-xs text-smoke">
          <span>{{ t('integrations.links.sections.summary', { n: pairable.length }, pairable.length) }}</span>
          <button v-if="canImport" class="font-medium text-ember-700 hover:underline" @click="editingSections = true">
            {{ t('integrations.links.sections.change') }}
          </button>
        </div>

        <!-- Step 2: only the products that need a decision -->
        <section v-if="reviewGroups.length > 0" class="space-y-3" data-testid="pos-review">
          <div class="px-1">
            <h2 class="text-sm font-semibold">
              {{ showSections ? t('integrations.links.review.title') : t('integrations.links.review.titleOnly') }}
            </h2>
            <p class="text-xs text-smoke">{{ t('integrations.links.review.desc') }}</p>
          </div>

          <div v-for="group in reviewGroups" :key="group.id" class="space-y-2" :data-testid="`pos-category-${group.id}`">
            <div class="flex flex-wrap items-center justify-between gap-2 px-1 pt-1">
              <h3 class="text-sm font-semibold">
                {{ group.category?.name ?? t('integrations.links.none') }}
                <span class="font-normal text-smoke">({{ group.links.length }})</span>
              </h3>
              <div class="flex flex-wrap gap-2">
                <BaseButton v-if="canImport" variant="ghost" :disabled="busy !== null" @click="openWizard(group.links)">
                  {{ t('integrations.links.review.createAll', { n: group.links.length }) }}
                </BaseButton>
                <BaseButton v-if="canEdit" variant="ghost" :disabled="busy !== null" @click="ignoreGroup(group)">
                  {{ t('integrations.links.review.noneAreDishes') }}
                </BaseButton>
              </div>
            </div>

            <!-- Recipe 4: cards animate out as they're decided -->
            <TransitionGroup name="list" tag="div" class="relative space-y-2">
              <div v-for="item in group.items" :key="item.key" class="card space-y-3" data-testid="pos-review-item">
                <p v-if="item.links.length > 1" class="text-sm font-semibold [overflow-wrap:anywhere]">
                  {{ item.title }}
                  <span class="font-normal text-smoke">· {{ t('integrations.links.review.variations', { n: item.links.length }, item.links.length) }}</span>
                </p>
                <div
                  v-for="link in item.links"
                  :key="link.id"
                  class="space-y-2"
                  :class="item.links.length > 1 ? 'border-l-2 border-gray-100 pl-3' : ''"
                  data-testid="pos-review-product"
                >
                  <div class="flex items-baseline justify-between gap-3">
                    <span class="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{{ rowLabel(item, link) }}</span>
                    <span class="shrink-0 text-sm tabular-nums text-smoke">{{ price(link) }}</span>
                  </div>

                  <template v-if="canEdit">
                    <p v-if="suggestionOf(link) && dishById.get(suggestionOf(link)!.menuItemId)" class="flex flex-wrap items-center gap-1.5 text-sm">
                      <AppIcon name="arrow-right" class="h-3.5 w-3.5 text-smoke" />
                      <span>{{ t('integrations.links.review.isIt', { dish: dishById.get(suggestionOf(link)!.menuItemId)!.name }) }}</span>
                      <span class="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-smoke">
                        <AppIcon v-if="suggestionOf(link)!.reason === 'ai'" name="sparkles" class="h-3 w-3" />
                        {{ t('integrations.links.review.reason.' + suggestionOf(link)!.reason) }}
                      </span>
                    </p>
                    <!-- One row: the likely action, plus a compact overflow for the rest -->
                    <div class="flex items-stretch gap-2">
                      <BaseButton
                        v-if="suggestionOf(link) && dishById.get(suggestionOf(link)!.menuItemId)"
                        variant="herb"
                        class="min-h-11 flex-1"
                        :disabled="busy !== null"
                        @click="decide(link, { action: 'confirm', menuItemId: suggestionOf(link)!.menuItemId })"
                      >
                        <AppIcon name="check" class="h-4 w-4" /> {{ t('integrations.links.review.yes') }}
                      </BaseButton>
                      <BaseButton
                        v-else
                        variant="ghost"
                        class="min-h-11 flex-1"
                        :disabled="busy !== null"
                        @click="pickerFor === link.id ? closePicker() : openPicker(link)"
                      >
                        <AppIcon name="search" class="h-4 w-4" /> {{ t('integrations.links.review.pick') }}
                      </BaseButton>
                      <button
                        class="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl bg-gray-100 text-ink hover:bg-gray-200 disabled:opacity-40"
                        :aria-label="t('integrations.links.review.more', { product: link.name })"
                        :aria-expanded="moreFor === link.id"
                        :disabled="busy !== null"
                        @click="moreFor = moreFor === link.id ? null : link.id"
                      >
                        <AppIcon name="more-horizontal" class="h-5 w-5" />
                      </button>
                    </div>
                    <div v-if="moreFor === link.id" class="flex flex-wrap gap-2" data-testid="pos-more">
                      <BaseButton
                        v-if="suggestionOf(link) && dishById.get(suggestionOf(link)!.menuItemId)"
                        variant="ghost"
                        class="min-h-11"
                        :disabled="busy !== null"
                        @click="openPicker(link)"
                      >
                        <AppIcon name="search" class="h-4 w-4" /> {{ t('integrations.links.review.pickOther') }}
                      </BaseButton>
                      <BaseButton v-if="canImport" variant="ghost" class="min-h-11" :disabled="busy !== null" @click="openWizard([link])">
                        <AppIcon name="plus" class="h-4 w-4" /> {{ t('integrations.links.review.create') }}
                      </BaseButton>
                      <BaseButton variant="ghost" class="min-h-11" :disabled="busy !== null" @click="decide(link, { action: 'ignore' })">
                        {{ t('integrations.links.review.notDish') }}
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
                            class="flex w-full items-baseline justify-between gap-3 px-2 py-2 text-left text-sm hover:bg-gray-50"
                            :disabled="busy !== null"
                            @click="decide(link, { action: 'confirm', menuItemId: dish.id })"
                          >
                            <span class="min-w-0 [overflow-wrap:anywhere]">{{ dish.name }}</span>
                            <span class="shrink-0 text-xs tabular-nums text-smoke">{{ n(dish.price, 'currency') }}</span>
                          </button>
                        </li>
                      </ul>
                      <p v-else class="px-2 py-1 text-xs text-smoke">{{ t('integrations.links.picker.empty') }}</p>
                      <button class="px-2 text-xs font-medium text-smoke hover:text-ink" @click="closePicker">
                        {{ t('integrations.links.picker.cancel') }}
                      </button>
                    </div>
                  </template>
                </div>
              </div>
            </TransitionGroup>
          </div>
        </section>

        <!-- Not dishes: set aside, collapsed, restorable -->
        <section v-if="notDishLinks.length > 0" class="card space-y-2" data-testid="pos-not-dish">
          <button class="flex w-full items-center justify-between gap-2 text-left" :aria-expanded="showNotDish" @click="showNotDish = !showNotDish">
            <span class="text-sm font-semibold">{{ t('integrations.links.notDish.title', { n: notDishLinks.length }) }}</span>
            <AppIcon :name="showNotDish ? 'chevron-up' : 'chevron-down'" class="h-4 w-4 text-smoke" />
          </button>
          <template v-if="showNotDish">
            <p class="text-xs text-smoke">{{ t('integrations.links.notDish.desc') }}</p>
            <div v-if="canEdit && ignoredCategories.length" class="flex flex-wrap gap-2">
              <BaseButton
                v-for="c in ignoredCategories"
                :key="c.id"
                variant="ghost"
                :disabled="busy !== null"
                @click="ignoreGroup({ id: c.id, category: c }, true)"
              >
                {{ t('integrations.links.notDish.restoreCategory') }}: {{ c.name }}
              </BaseButton>
            </div>
            <ul class="divide-y divide-gray-100">
              <li v-for="link in notDishLinks" :key="link.id" class="flex items-center justify-between gap-3 py-2">
                <span class="min-w-0">
                  <span class="block text-sm [overflow-wrap:anywhere]">{{ link.name }} <span class="text-xs text-smoke">· {{ price(link) }}</span></span>
                  <span class="text-xs text-smoke">{{ t('integrations.links.notDish.reason.' + notDishReason(link)) }}</span>
                </span>
                <BaseButton v-if="canEdit" variant="ghost" :disabled="busy !== null" @click="decide(link, { action: 'restore' })">
                  {{ t('integrations.links.notDish.restore') }}
                </BaseButton>
              </li>
            </ul>
          </template>
        </section>

        <!-- Linked: collapsed; drift summarized in one line -->
        <section v-if="progress.linked > 0" class="card space-y-2" data-testid="pos-linked">
          <button class="flex w-full items-center justify-between gap-2 text-left" :aria-expanded="showLinked" @click="showLinked = !showLinked">
            <span class="text-sm font-semibold">{{ t('integrations.links.linked.title', { n: progress.linked }) }}</span>
            <AppIcon :name="showLinked ? 'chevron-up' : 'chevron-down'" class="h-4 w-4 text-smoke" />
          </button>
          <button
            v-if="drifts > 0"
            class="flex items-center gap-1.5 text-left text-xs font-medium text-ember-700 hover:underline"
            data-testid="pos-drift"
            @click="(showLinked = true), (driftOnly = !driftOnly)"
          >
            <AppIcon name="alert-triangle" class="h-3.5 w-3.5 shrink-0" />
            {{ t('integrations.links.linked.drift', { n: drifts, provider: providerName }, drifts) }}
          </button>
          <ul v-if="showLinked" class="divide-y divide-gray-100">
            <li v-for="link in linkedLinks" :key="link.id" class="space-y-1.5 py-2">
              <div class="flex items-baseline justify-between gap-3">
                <span class="min-w-0 text-sm [overflow-wrap:anywhere]">{{ link.name }}</span>
                <span v-if="link.status === 'auto'" class="chip-down shrink-0">{{ t('integrations.links.linked.auto') }}</span>
              </div>
              <p class="text-sm" data-testid="pos-link-dish">
                <AppIcon name="arrow-right" class="icon-inline text-smoke" /> {{ dishById.get(link.menuItemId ?? '')?.name ?? '' }}
              </p>
              <div v-if="drift(link) !== null" class="flex flex-wrap items-center gap-2">
                <p class="text-xs text-ember-700">
                  {{ t('integrations.links.linked.priceLine', { menu: n(drift(link)!, 'currency'), pos: n(link.price ?? 0, 'currency'), provider: providerName }) }}
                </p>
                <button
                  v-if="canImport"
                  class="rounded-full border border-ember/40 bg-ember-50/60 px-2.5 py-1 text-xs font-medium hover:bg-ember-50"
                  :disabled="busy !== null"
                  @click="applyPrice(link)"
                >
                  {{ t('integrations.links.linked.applyPrice', { price: n(link.price ?? 0, 'currency'), provider: providerName }) }}
                </button>
              </div>
              <div v-if="canEdit" class="flex flex-wrap gap-2">
                <BaseButton
                  v-if="link.status === 'auto'"
                  variant="ghost"
                  :disabled="busy !== null"
                  @click="decide(link, { action: 'confirm', menuItemId: link.menuItemId! })"
                >
                  {{ t('integrations.links.linked.confirm') }}
                </BaseButton>
                <BaseButton variant="ghost" :disabled="busy !== null" @click="decide(link, { action: 'unlink' })">
                  {{ t('integrations.links.linked.unlink') }}
                </BaseButton>
              </div>
            </li>
          </ul>
        </section>

        <!-- Removed from the POS: history -->
        <section v-if="removedLinks.length > 0" class="space-y-1 px-1">
          <button class="flex items-center gap-1 text-xs font-medium text-smoke hover:text-ink" :aria-expanded="showRemoved" @click="showRemoved = !showRemoved">
            {{ t('integrations.links.removed.title', { n: removedLinks.length, provider: providerName }) }}
            <AppIcon :name="showRemoved ? 'chevron-up' : 'chevron-down'" class="h-3.5 w-3.5" />
          </button>
          <ul v-if="showRemoved" class="space-y-1 text-xs text-smoke">
            <li v-for="link in removedLinks" :key="link.id">
              {{ link.name }}<template v-if="link.menuItemId"> · {{ dishById.get(link.menuItemId)?.name ?? '' }}</template>
            </li>
            <li>{{ t('integrations.links.removed.hint', { provider: providerName }) }}</li>
          </ul>
        </section>
      </template>
    </template>

    <MenuScanWizard v-model="wizardOpen" :seed="seed" :title="t('integrations.links.importTitle')" @saved="onImported" />
  </div>
</template>
