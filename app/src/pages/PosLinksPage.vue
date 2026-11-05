<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { z } from 'zod'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { apiFetch } from '../lib/api'
import { refreshPosData, summaryParts } from '../lib/pos'
import { posError, type PosErrorAction } from '../lib/posErrors'
import { posCategorySchema, posIgnoreCategorySchema, posLinksResponseSchema, posMatchSummarySchema } from '../lib/schemas'
import { useAuthStore } from '../stores/auth'
import BaseButton from '../components/BaseButton.vue'
import MenuScanWizard from '../components/MenuScanWizard.vue'
import PageLoader from '../components/PageLoader.vue'
import AppIcon from '../components/AppIcon.vue'

// POS review queue (docs/pos.md §Review queue): every catalog item of the
// connected POS location, and the dish it counts as. Provider-generic —
// the provider is only a route param and a display name.
type LinksResponse = z.infer<typeof posLinksResponseSchema>
type Link = LinksResponse['links'][number]
type Category = LinksResponse['categories'][number]
type Tab = 'pending' | 'linked' | 'ignored' | 'removed'
/** The POS's own structure: one group per category, uncategorized last. */
interface Group {
  id: string // the category id, or NO_CATEGORY
  category: Category | null
  links: Link[]
}
const NO_CATEGORY = 'none' // the API's id for "no category" (pos/catalog.ts)

const { t, n } = useI18n()
const route = useRoute()
const auth = useAuthStore()
const provider = computed(() => String(route.params.provider))
const base = computed(() => `/integrations/${provider.value}`)

const data = ref<LinksResponse | null>(null)
const loading = ref(true)
const busy = ref<string | null>(null) // the link being decided
const running = ref<'sync' | 'match' | null>(null) // the header action in flight
const errorMsg = ref('')
const errorAction = ref<PosErrorAction>(null)
/** What the last "sync catalog" / "find matches" left behind. */
const notice = ref('')
/** A mapping changed here: Pulse's dish numbers moved (the API rebuilt
 * the recent days) — reload them when leaving the page. */
let mappingsChanged = false
const tab = ref<Tab>('pending')
const picked = ref<Set<string>>(new Set())
const wizardOpen = ref(false)

const canEdit = computed(() => auth.can('integrations', 'edit'))
const onFreePlan = computed(() => auth.profile?.plan === 'free')
// Importing creates dishes, so it also needs the menu.
const canImport = computed(() => canEdit.value && auth.can('menu', 'edit'))
/** A category action or a header run is in flight: one at a time. */
const headerBusy = computed(() => running.value !== null || (busy.value?.startsWith('category:') ?? false))

const dishById = computed(() => new Map((data.value?.dishes ?? []).map((d) => [d.id, d])))
const tabOf = (l: Link): Tab =>
  l.removed ? 'removed' : l.status === 'ignored' ? 'ignored' : l.status === 'unmapped' ? 'pending' : 'linked'
const counts = computed(() => {
  const c: Record<Tab, number> = { pending: 0, linked: 0, ignored: 0, removed: 0 }
  for (const l of data.value?.links ?? []) c[tabOf(l)] += 1
  return c
})
/** Nothing unlinked: "find matches" has nothing to work on. An empty
 * catalog is different — "sync catalog" is the way forward there. */
const nothingToMatch = computed(() => (data.value?.links.length ?? 0) > 0 && counts.value.pending === 0)
const shown = computed(() => (data.value?.links ?? []).filter((l) => tabOf(l) === tab.value))
const categoryById = computed(() => new Map((data.value?.categories ?? []).map((c) => [c.id, c])))
const groups = computed<Group[]>(() => {
  const byId = new Map<string, Group>()
  for (const l of shown.value) {
    const category = (l.categoryId && categoryById.value.get(l.categoryId)) || null
    const id = category?.id ?? NO_CATEGORY
    if (!byId.has(id)) byId.set(id, { id, category, links: [] })
    byId.get(id)!.links.push(l)
  }
  return [...byId.values()].sort((a, b) =>
    !a.category ? 1 : !b.category ? -1 : a.category.name.localeCompare(b.category.name),
  )
})

/** What the wizard creates dishes from: each POS item with its category
 * as the dish section. (The drinks tag follows when the page then links
 * each dish to its item — the API sets it.) */
const seed = ref<{ key: string; name: string; price: number | null; section: string | null; origin: 'pos' }[]>([])
function openWizard(links: Link[]): void {
  seed.value = links.map((l) => {
    const category = l.categoryId ? categoryById.value.get(l.categoryId) : undefined
    return { key: l.id, name: l.name, price: l.price, section: category?.name ?? null, origin: 'pos' }
  })
  wizardOpen.value = true
}
const pickedLinks = computed(() => (data.value?.links ?? []).filter((l) => picked.value.has(l.id)))

/** The dish's menu price differs from what the POS charges. */
function drift(l: Link): number | null {
  const dish = l.menuItemId ? dishById.value.get(l.menuItemId) : undefined
  return dish && l.price !== null && Math.abs(dish.price - l.price) >= 0.01 ? dish.price : null
}

function fail(error: string): void {
  const { code, action } = posError(error)
  errorMsg.value = t(`integrations.error.${code}`)
  errorAction.value = action
}

async function load(): Promise<void> {
  const res = await apiFetch(`${base.value}/links`, undefined, posLinksResponseSchema)
  loading.value = false
  if (res.ok) data.value = res.data
  else fail(res.error)
}

/** Reload what Pulse and the menu read (dish attribution, pantry). */
function refreshKitchen(): void {
  mappingsChanged = false
  refreshPosData()
}

async function run(kind: 'sync' | 'match'): Promise<void> {
  running.value = kind
  errorMsg.value = ''
  errorAction.value = null
  notice.value = ''
  const path = kind === 'sync' ? 'catalog/sync' : 'links/match'
  const res = await apiFetch(`${base.value}/${path}`, { method: 'POST' }, posMatchSummarySchema)
  if (res.ok) {
    notice.value = t(kind === 'sync' ? 'integrations.links.synced' : 'integrations.links.matched', summaryParts(t, res.data))
    // New links may have landed: the queue is the place to look.
    if (res.data.pending > 0) tab.value = 'pending'
  } else {
    fail(res.error)
  }
  await load()
  running.value = null
  if (res.ok) refreshKitchen()
}

async function act(
  link: Link,
  body: { action: 'confirm'; menuItemId: string } | { action: 'ignore' | 'unlink' | 'apply_price' },
): Promise<boolean> {
  busy.value = link.id
  const res = await apiFetch(`${base.value}/links/${encodeURIComponent(link.id)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
  busy.value = null
  if (res.ok) {
    mappingsChanged = true
    errorMsg.value = ''
    errorAction.value = null
    notice.value = '' // the run's counts are stale now
  } else {
    fail(res.error)
    await load() // e.g. link_not_found: show the list as it is now
  }
  return res.ok
}

async function decide(link: Link, body: Parameters<typeof act>[1]): Promise<void> {
  if (await act(link, body)) await load()
}

/** "Use the POS price": the dish's menu price becomes the POS's. Explicit,
 * one dish at a time — Square never overwrites a menu price by itself. */
async function applyPrice(link: Link): Promise<void> {
  const dish = link.menuItemId ? dishById.value.get(link.menuItemId) : undefined
  if (!dish || link.price === null) return
  if (await act(link, { action: 'apply_price' })) {
    notice.value = t('integrations.links.priceApplied', { dish: dish.name, price: n(link.price, 'currency') })
    await load()
  }
}

function resetMessages(): void {
  errorMsg.value = ''
  errorAction.value = null
  notice.value = ''
}

/** The owner's drinks tag for a whole POS category. */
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

/** "Ignore category": every unlinked product in it — and any that joins
 * it later — in one tap; "restore" puts them back in the queue. */
async function ignoreGroup(group: Group, restore = false): Promise<void> {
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
    notice.value = t(restore ? 'integrations.links.category.restored' : 'integrations.links.category.ignored', {
      category: group.category?.name ?? t('integrations.links.category.none'),
      n: restore ? res.data.restored : res.data.ignored,
    })
    const ids = new Set(group.links.map((l) => l.id))
    picked.value = new Set([...picked.value].filter((id) => !ids.has(id)))
  } else {
    fail(res.error)
  }
  await load()
}

function onPickDish(link: Link, event: Event): void {
  const menuItemId = (event.target as HTMLSelectElement).value
  if (menuItemId) void decide(link, { action: 'confirm', menuItemId })
}

function togglePick(id: string): void {
  const next = new Set(picked.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  picked.value = next
}

/** The wizard created dishes from POS items — link each to its own. */
async function onImported(created: { key: string; menuItemId: string }[]): Promise<void> {
  const byId = new Map((data.value?.links ?? []).map((l) => [l.id, l]))
  for (const { key, menuItemId } of created) {
    const link = byId.get(key)
    if (link) await act(link, { action: 'confirm', menuItemId })
  }
  picked.value = new Set()
  await load()
}

onMounted(() => void load())
onUnmounted(() => {
  if (mappingsChanged) refreshKitchen()
})
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <RouterLink to="/settings" class="inline-flex items-center gap-1 text-xs font-medium text-smoke hover:text-ink"><AppIcon name="arrow-left" class="h-3.5 w-3.5 shrink-0" /> {{ t('settings.title') }}</RouterLink>
        <h1 class="text-xl font-bold">
          {{ t('integrations.links.title', { provider: t('integrations.provider.' + provider) }) }}
        </h1>
        <p class="text-xs text-smoke">{{ t('integrations.links.desc') }}</p>
      </div>
      <div v-if="canEdit" class="flex flex-wrap gap-2">
        <BaseButton
          variant="ghost"
          :disabled="running !== null || nothingToMatch"
          :title="nothingToMatch ? t('integrations.links.nothingToMatch') : undefined"
          @click="run('match')"
        >
          {{ running === 'match' ? t('integrations.links.matching') : t('integrations.links.match') }}
        </BaseButton>
        <BaseButton :disabled="running !== null" @click="run('sync')">
          {{ running === 'sync' ? t('integrations.links.syncing') : t('integrations.links.sync') }}
        </BaseButton>
      </div>
    </div>

    <p v-if="canEdit && nothingToMatch" class="text-xs text-smoke">{{ t('integrations.links.nothingToMatch') }}</p>
    <p v-else-if="canEdit && onFreePlan && data" class="text-xs text-smoke">
      {{ t('integrations.links.freeMatch') }}
      <RouterLink to="/pricing" class="font-medium text-ember-700 hover:underline">{{ t('pricing.seePlans') }}</RouterLink>
    </p>

    <p v-if="notice" class="rounded-xl bg-herb-50 px-3 py-2 text-sm text-herb-700" role="status">{{ notice }}</p>

    <div v-if="errorMsg" class="flex flex-wrap items-center gap-2 rounded-xl bg-coral-50 px-3 py-2 text-sm text-coral-600" role="alert">
      <span>{{ errorMsg }}</span>
      <RouterLink
        v-if="errorAction === 'reconnect'"
        to="/settings"
        class="font-medium text-ember-700 hover:underline"
      >
        {{ t('integrations.reconnectInSettings') }}
      </RouterLink>
      <RouterLink v-else-if="errorAction === 'upgrade'" to="/pricing" class="font-medium text-ember-700 hover:underline">
        {{ t('pricing.seePlans') }}
      </RouterLink>
    </div>

    <PageLoader v-if="loading" :cards="0" :lines="4" />

    <template v-else-if="data">
      <div class="inline-flex overflow-hidden rounded-lg border border-gray-200 text-xs font-semibold">
        <button
          v-for="key in ['pending', 'linked', 'ignored', 'removed'] as const"
          :key="key"
          class="px-3 py-1.5"
          :class="tab === key ? 'bg-ink text-white' : 'bg-white text-smoke hover:bg-gray-50'"
          @click="tab = key"
        >
          {{ t('integrations.links.tab.' + key, { n: counts[key] }) }}
        </button>
      </div>

      <div v-if="shown.length === 0" class="card py-10 text-center text-sm text-smoke">
        {{ t('integrations.links.empty.' + tab) }}
      </div>

      <p v-else-if="canImport && data.categories.length > 0" class="text-xs text-smoke">{{ t('integrations.links.category.beverageHint') }}</p>

      <!-- One group per POS category, in the POS's own structure -->
      <section v-for="group in groups" :key="group.id" class="space-y-2" :data-testid="`pos-category-${group.id}`">
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <h2 class="text-sm font-semibold">
            {{ group.category?.name ?? t('integrations.links.category.none') }}
            <span class="font-normal text-smoke">({{ group.links.length }})</span>
          </h2>
          <div class="flex flex-wrap items-center gap-2">
            <label v-if="group.category && canImport" class="flex items-center gap-1.5 text-xs font-medium">
              <input
                type="checkbox"
                :checked="group.category.beverage"
                :disabled="headerBusy"
                @change="toggleBeverage(group.category)"
              />
              {{ t('integrations.links.category.beverage') }}
            </label>
            <span v-else-if="group.category?.beverage" class="chip-up">{{ t('integrations.links.category.beverage') }}</span>
            <BaseButton
              v-if="tab === 'pending' && canImport"
              variant="ghost"
              :disabled="headerBusy"
              @click="openWizard(group.links)"
            >
              {{ t('integrations.links.category.createAll', { n: group.links.length }) }}
            </BaseButton>
            <BaseButton
              v-if="tab === 'pending' && canEdit"
              variant="ghost"
              :disabled="headerBusy"
              @click="ignoreGroup(group)"
            >
              {{ t('integrations.links.category.ignore') }}
            </BaseButton>
            <BaseButton
              v-if="tab === 'ignored' && canEdit"
              variant="ghost"
              :disabled="headerBusy"
              @click="ignoreGroup(group, true)"
            >
              {{ t('integrations.links.category.restore') }}
            </BaseButton>
          </div>
        </div>

        <!-- Recipe 4: rows animate out as they're decided, with FLIP moves -->
        <TransitionGroup name="list" tag="div" class="relative space-y-2">
          <div v-for="link in group.links" :key="link.id" class="card space-y-2">
            <div class="flex items-start justify-between gap-3">
              <label class="flex min-w-0 items-start gap-2">
                <input
                  v-if="tab === 'pending' && canImport"
                  type="checkbox"
                  class="mt-1"
                  :checked="picked.has(link.id)"
                  @change="togglePick(link.id)"
                />
                <span class="min-w-0">
                  <span class="block text-sm font-medium [overflow-wrap:anywhere]">{{ link.name }}</span>
                  <span class="text-xs text-smoke">
                    {{ link.price !== null ? n(link.price, 'currency') : t('integrations.links.openPrice') }}
                  </span>
                </span>
              </label>
              <span v-if="link.status === 'auto'" class="chip-up shrink-0">{{ t('integrations.links.auto') }}</span>
            </div>

            <!-- Linked: the dish it counts as, drift, confirm / unlink -->
            <template v-if="tab === 'linked' || (tab === 'removed' && link.menuItemId)">
              <p class="text-sm" data-testid="pos-link-dish">
                <AppIcon name="arrow-right" class="icon-inline text-smoke" /> {{ dishById.get(link.menuItemId ?? '')?.name ?? '—' }}
              </p>
              <div v-if="drift(link) !== null" class="flex flex-wrap items-center gap-2">
                <p class="text-xs text-ember-700">
                  {{ t('integrations.links.drift', { menu: n(drift(link)!, 'currency'), pos: n(link.price ?? 0, 'currency') }) }}
                </p>
                <button
                  v-if="canImport && tab === 'linked'"
                  class="rounded-full border border-ember/40 bg-ember-50/60 px-2.5 py-1 text-xs font-medium hover:bg-ember-50"
                  :disabled="busy === link.id"
                  @click="applyPrice(link)"
                >
                  {{ t('integrations.links.applyPrice', { price: n(link.price ?? 0, 'currency') }) }}
                </button>
              </div>
              <div v-if="canEdit && tab === 'linked'" class="flex flex-wrap gap-2">
                <BaseButton
                  v-if="link.status === 'auto'"
                  :disabled="busy === link.id"
                  @click="decide(link, { action: 'confirm', menuItemId: link.menuItemId! })"
                >
                  {{ t('integrations.links.confirm') }}
                </BaseButton>
                <BaseButton variant="ghost" :disabled="busy === link.id" @click="decide(link, { action: 'unlink' })">
                  {{ t('integrations.links.unlink') }}
                </BaseButton>
              </div>
            </template>

            <!-- Pending: suggestions, any dish, or ignore -->
            <template v-else-if="tab === 'pending' && canEdit">
              <div v-if="link.candidates.length" class="flex flex-wrap items-center gap-2">
                <span class="text-xs text-smoke">{{ t('integrations.links.suggested') }}</span>
                <button
                  v-for="c in link.candidates"
                  :key="c.menuItemId"
                  class="rounded-full border border-ember/40 bg-ember-50/60 px-2.5 py-1 text-xs font-medium hover:bg-ember-50"
                  :disabled="busy === link.id"
                  @click="decide(link, { action: 'confirm', menuItemId: c.menuItemId })"
                >
                  {{ dishById.get(c.menuItemId)?.name ?? '—' }}
                </button>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <select
                  class="input w-auto max-w-64 px-2 py-1 text-xs"
                  :aria-label="t('integrations.links.pickDish')"
                  :disabled="busy === link.id"
                  @change="onPickDish(link, $event)"
                >
                  <option value="">{{ t('integrations.links.pickDish') }}</option>
                  <option v-for="d in data.dishes" :key="d.id" :value="d.id">{{ d.name }}</option>
                </select>
                <BaseButton variant="ghost" :disabled="busy === link.id" @click="decide(link, { action: 'ignore' })">
                  {{ t('integrations.links.ignore') }}
                </BaseButton>
              </div>
            </template>

            <!-- Ignored: back to the queue -->
            <div v-else-if="tab === 'ignored' && canEdit">
              <BaseButton variant="ghost" :disabled="busy === link.id" @click="decide(link, { action: 'unlink' })">
                {{ t('integrations.links.restore') }}
              </BaseButton>
            </div>

            <p v-if="tab === 'removed'" class="text-xs text-smoke">{{ t('integrations.links.removedHint') }}</p>
          </div>
        </TransitionGroup>
      </section>

      <!-- Bulk: create dishes for unmatched POS items (menu-scan wizard) -->
      <div v-if="tab === 'pending' && canImport && picked.size > 0" class="sticky bottom-4">
        <BaseButton variant="herb" class="w-full py-3" @click="openWizard(pickedLinks)">
          {{ t('integrations.links.importSelected', { n: picked.size }) }}
        </BaseButton>
      </div>
    </template>

    <MenuScanWizard
      v-model="wizardOpen"
      :seed="seed"
      :title="t('integrations.links.importTitle')"
      @saved="onImported"
    />
  </div>
</template>
