<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { currencySymbol } from '../i18n'
import { apiFetch, apiUpload } from '../lib/api'
import { compressReceipt } from '../lib/compress'
import { foldName, ingredientKeys, normalizeName } from '../lib/domain'
import { costPrice } from '@teremu/shared'
import { convertQty } from '../lib/units'
import { menuScanResponseSchema, recipeDraftsResponseSchema } from '../lib/schemas'
import { useKitchenStore } from '../stores/kitchen'
import type { DraftLine, MenuItem, Unit } from '../lib/types'
import BaseButton from './BaseButton.vue'
import AppIcon from './AppIcon.vue'

/**
 * Menu-scan wizard — the anti-Haddock setup flow. Photo of the printed
 * menu → AI extracts every dish+price → tap-to-import → one batch AI
 * call drafts recipes from the pantry (which already knows real prices)
 * → tweak quantities → save. A 40-dish menu is live, with margins,
 * in a couple of minutes instead of an evening of dropdowns.
 */
const { t, n } = useI18n()
const kitchen = useKitchenStore()
const open = defineModel<boolean>({ required: true })

// Other sources of dishes (a POS catalog — see PosLinksPage) skip the
// photo: they open the wizard straight at "pick" with their own list,
// and get back which dish each of their entries became. A seed entry with
// a menuItemId is a dish that ALREADY exists (an imported menu — see
// docs/restaurant-listing.md): saving updates its recipe in place.
const props = defineProps<{
  seed?: {
    key: string
    name: string
    price: number | null
    menuItemId?: string
    /** The source's own grouping (a POS category) → the dish section. */
    section?: string | null
    origin?: MenuItem['origin']
  }[]
  title?: string
  /** The seed was already reviewed (the imported menu, docs/restaurant-
   * listing.md): skip "pick" and go straight to the AI drafts. */
  autoDraft?: boolean
}>()
const emit = defineEmits<{ saved: [created: { key: string; menuItemId: string }[]] }>()
const seeded = computed(() => (props.seed?.length ?? 0) > 0)

type Step = 'capture' | 'pick' | 'drafts' | 'done'
const step = ref<Step>('capture')
const busy = ref(false)
const saving = ref(false)
const errorMsg = ref('')

interface WizardDish {
  key?: string // the seed entry this dish came from, if any
  menuItemId?: string // an existing dish: update instead of create
  name: string
  price: string // editable as text
  section: string | null
  origin?: MenuItem['origin']
  selected: boolean
  lines: DraftLine[]
}
const dishes = ref<WizardDish[]>([])
const selected = computed(() => dishes.value.filter((d) => d.selected))
const savedCount = ref(0)
const saveProgress = ref(0)

function reset(): void {
  step.value = 'capture'
  dishes.value = []
  errorMsg.value = ''
  busy.value = false
  savedCount.value = 0
}

function close(): void {
  open.value = false
  reset()
}

// ── Step 1: capture ─────────────────────────────────────────────
async function onPhoto(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = '' // same file can be re-picked after an error
  if (!file) return
  busy.value = true
  errorMsg.value = ''
  try {
    const blob = await compressReceipt(file)
    const res = await apiUpload('/menu/scan', blob, menuScanResponseSchema)
    if (!res.ok) {
      errorMsg.value = res.error.includes('not_a_menu')
        ? t('menu.scan.notMenu')
        : res.error.includes('unreadable')
          ? t('menu.scan.unreadable')
          : t('menu.scan.scanFailed')
      return
    }
    // Accumulate across pages, dedupe by normalized name.
    const seen = new Set(dishes.value.map((d) => normalizeName(d.name)))
    for (const d of res.data.dishes) {
      if (seen.has(normalizeName(d.name))) continue
      seen.add(normalizeName(d.name))
      dishes.value.push({
        name: d.name,
        price: d.price != null ? String(d.price) : '',
        section: d.section,
        origin: 'menu_scan',
        selected: true,
        lines: [],
      })
    }
    if (dishes.value.length > 0) step.value = 'pick'
    else errorMsg.value = t('menu.scan.unreadable')
  } catch {
    errorMsg.value = t('menu.scan.scanFailed')
  } finally {
    busy.value = false
  }
}

/** Dishes grouped by menu section, preserving extraction order. */
const sections = computed(() => {
  const groups = new Map<string, WizardDish[]>()
  for (const d of dishes.value) {
    const key = d.section ?? ''
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(d)
  }
  return [...groups.entries()]
})

// ── Step 2 → 3: AI recipe drafts ────────────────────────────────
async function requestDrafts(): Promise<void> {
  if (selected.value.length === 0) {
    errorMsg.value = t('menu.scan.nothingSelected')
    return
  }
  busy.value = true
  errorMsg.value = ''
  step.value = 'drafts'
  const res = await apiFetch(
    '/menu/draft-recipes',
    { method: 'POST', body: JSON.stringify({ dishes: selected.value.map((d) => d.name) }) },
    recipeDraftsResponseSchema,
  )
  busy.value = false
  if (!res.ok) {
    errorMsg.value = t('menu.scan.draftFailed')
    step.value = 'pick'
    return
  }
  const byDish = new Map(res.data.drafts.map((d) => [normalizeName(d.dish), d.lines]))
  for (const dish of dishes.value) {
    if (dish.selected) dish.lines = (byDish.get(normalizeName(dish.name)) ?? []).map((l) => ({ ...l }))
  }
}

/** Estimated plate cost: pantry prices first (a real one, else its
 * estimate — shared costPrice), then the AI's typical price for a new
 * ingredient. `priced` = how many lines got a price; none = unknown. */
function estCost(dish: WizardDish): { cost: number; complete: boolean; estimated: boolean; priced: number } {
  let cost = 0
  let complete = true
  let estimated = false
  let priced = 0
  for (const line of dish.lines) {
    const ing = line.ingredientId ? kitchen.ingredientMap.get(line.ingredientId) : undefined
    const p = ing ? costPrice(ing) : null
    const inUnit = ing && p ? convertQty(line.qty, line.unit, ing.unit) : null
    if (ing && p && inUnit != null) {
      cost += inUnit * p.price
      estimated ||= p.estimated
      priced += 1
      continue
    }
    // A new ingredient (or a catalog one with no price yet): the draft's estimate.
    const inEstUnit = line.estPrice != null && line.estPriceUnit ? convertQty(line.qty, line.unit, line.estPriceUnit) : null
    if (inEstUnit != null) {
      cost += inEstUnit * line.estPrice!
      estimated = true
      priced += 1
      continue
    }
    complete = false
  }
  return { cost, complete, estimated, priced }
}

/** null = no price known for any line: the margin is unknown, never 100 %. */
function estMargin(dish: WizardDish): number | null {
  const price = Number(dish.price)
  const c = estCost(dish)
  if (!(price > 0) || dish.lines.length === 0 || c.priced === 0) return null
  return ((price - c.cost) / price) * 100
}

/** The estimate per STOCK unit for a new ingredient, or undefined when
 * the draft's price unit doesn't convert (150 g priced "each"). */
function estPerStockUnit(line: DraftLine, stockUnit: Unit): number | undefined {
  if (line.estPrice == null || !line.estPriceUnit) return undefined
  const perStock = convertQty(1, stockUnit, line.estPriceUnit)
  return perStock == null || perStock <= 0 ? undefined : +(line.estPrice * perStock).toFixed(4)
}

// Seeded open: load the seed and start at "pick" (or straight at the
// drafts). Immediate, and declared after everything it touches: the
// parent may open the wizard in its own setup (MenuPage's deep link from
// the setup "done" screen), before this component exists — a lazy watch
// would never see that first `true` and leave the photo step showing.
watch(
  open,
  (isOpen) => {
    if (!isOpen || !seeded.value) return
    reset()
    dishes.value = props.seed!.map((s) => ({
      key: s.key,
      name: s.name,
      price: s.price != null ? String(s.price) : '',
      section: s.section ?? null,
      origin: s.origin,
      menuItemId: s.menuItemId,
      selected: true,
      lines: [],
    }))
    step.value = 'pick'
    if (props.autoDraft) void requestDrafts()
  },
  { immediate: true },
)

// ── Save ────────────────────────────────────────────────────────
/** Stock unit for an AI-proposed new ingredient (recipes use g/ml,
 * pantries buy kg/L). */
function stockUnitFor(u: Unit): Unit {
  if (u === 'g') return 'kg'
  if (u === 'ml') return 'L'
  if (u === 'oz') return 'lb'
  if (u === 'floz') return 'qt'
  return u
}

async function saveAll(withRecipes: boolean): Promise<void> {
  if (selected.value.length === 0) {
    errorMsg.value = t('menu.scan.nothingSelected')
    return
  }
  busy.value = true
  saving.value = true
  errorMsg.value = ''
  saveProgress.value = 0
  // New-ingredient cache: the same proposed ingredient across several
  // dishes ("Olive Oil") must be created exactly once. Keyed by every
  // key an ingredient answers to (folded name + aliases), so a draft
  // never recreates an aliased ingredient.
  const created = new Map<string, string>(
    kitchen.ingredients.flatMap((i) => ingredientKeys(i).map((k) => [k, i.id] as const)),
  )
  let ok = 0
  const createdFromSeed: { key: string; menuItemId: string }[] = []
  for (const dish of selected.value) {
    const recipe = []
    if (withRecipes) {
      for (const line of dish.lines) {
        let ingredientId = line.ingredientId
        if (!ingredientId) {
          const key = foldName(line.name)
          ingredientId = created.get(key) ?? created.get(normalizeName(line.name)) ?? null
          if (!ingredientId) {
            const unit = stockUnitFor(line.unit)
            const ing = await kitchen.addIngredient(line.name, unit, line.category, undefined, undefined, estPerStockUnit(line, unit))
            if (!ing) continue // duplicate race or failure — skip the line, keep the dish
            created.set(key, ing.id)
            ingredientId = ing.id
          }
        }
        if (line.qty > 0) recipe.push({ ingredientId, qty: line.qty, unit: line.unit })
      }
    }
    const existing = dish.menuItemId ? kitchen.menuItems.find((m) => m.id === dish.menuItemId) : undefined
    // An existing dish that's gone (deleted meanwhile) is skipped — never
    // re-created as a duplicate.
    if (dish.menuItemId && !existing) {
      saveProgress.value += 1
      continue
    }
    const saved = existing
      ? // Update in place: keep its target and other fields; a recipe only
        // replaces the old one when drafts were requested.
        await kitchen.saveMenuItem(
          {
            name: dish.name,
            price: Number(dish.price) || 0,
            targetMarginPct: existing.targetMarginPct,
            prepMinutes: existing.prepMinutes,
            recipe: withRecipes ? recipe : existing.recipe,
            active: existing.active,
          },
          existing.id,
        )
      : // A new dish keeps its menu section (printed heading or POS
        // category) and where it came from. (A POS drinks tag follows when
        // the page links the dish to its item — the server sets it.)
        await kitchen.saveMenuItem({
          name: dish.name,
          price: Number(dish.price) || 0,
          targetMarginPct: 70,
          recipe,
          active: true,
          section: dish.section?.trim().slice(0, 80) || null,
          ...(dish.origin ? { origin: dish.origin } : {}),
        })
    if (saved) {
      ok += 1
      if (dish.key) createdFromSeed.push({ key: dish.key, menuItemId: saved.id })
    }
    saveProgress.value += 1
  }
  busy.value = false
  saving.value = false
  savedCount.value = ok
  step.value = 'done'
  if (createdFromSeed.length > 0) emit('saved', createdFromSeed)
}
</script>

<template>
  <Transition name="list">
    <div
      v-if="open"
      data-sheet
      class="fixed inset-0 z-40 flex items-end justify-center bg-black/30 backdrop-blur-sm sm:items-center"
      @click="close"
    >
      <div
        class="flex max-h-[90vh] w-full flex-col gap-4 overflow-auto rounded-t-2xl bg-white/95 p-5 backdrop-blur-md sm:max-w-lg sm:rounded-2xl"
        @click.stop
      >
        <div class="flex items-center justify-between">
          <h2 class="text-lg font-bold">{{ title ?? t('menu.scan.title') }}</h2>
          <button class="text-xs font-medium text-smoke hover:text-ink" @click="close">
            {{ t('common.action.cancel') }}
          </button>
        </div>

        <p v-if="errorMsg" class="rounded-xl bg-coral-50 px-3 py-2 text-sm text-coral-600">
          {{ errorMsg }}
        </p>

        <!-- ── Step 1: capture ─────────────────────────────────── -->
        <template v-if="step === 'capture'">
          <p class="text-sm leading-relaxed text-smoke">{{ t('menu.scan.captureHint') }}</p>
          <label class="btn-primary flex w-full cursor-pointer items-center justify-center gap-2 py-3">
            <AppIcon name="camera" class="h-5 w-5 shrink-0" />
            {{ busy ? t('menu.scan.reading') : t('menu.scan.takePhoto') }}
            <input
              type="file"
              accept="image/*"
              capture="environment"
              class="hidden"
              :disabled="busy"
              @change="onPhoto"
            />
          </label>
        </template>

        <!-- ── Step 2: tap to import ───────────────────────────── -->
        <template v-else-if="step === 'pick'">
          <p class="text-sm text-smoke">{{ t('menu.scan.pickHint', { n: dishes.length }) }}</p>
          <div class="space-y-3">
            <div v-for="[section, group] in sections" :key="section" class="space-y-1.5">
              <div v-if="section" class="text-xs font-semibold text-smoke uppercase">{{ section }}</div>
              <div
                v-for="dish in group"
                :key="dish.name"
                class="flex items-center gap-2 rounded-xl border p-2 transition-colors"
                :class="dish.selected ? 'border-ember/40 bg-ember-50/60' : 'border-gray-100 opacity-60'"
              >
                <button
                  class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs"
                  :class="dish.selected ? 'border-ember bg-ember text-white' : 'border-gray-300 text-transparent'"
                  :aria-label="dish.name"
                  @click="dish.selected = !dish.selected"
                >
                  <AppIcon name="check" class="h-3.5 w-3.5 shrink-0" />
                </button>
                <div class="min-w-0 flex-1 truncate text-sm font-medium" @click="dish.selected = !dish.selected">
                  {{ dish.name }}
                </div>
                <input
                  v-model="dish.price"
                  type="number"
                  inputmode="decimal"
                  step="0.01"
                  class="input w-20 px-2 py-1 text-right text-sm"
                  :placeholder="t('menu.editor.menuPrice', { symbol: currencySymbol })"
                />
              </div>
            </div>
          </div>
          <label v-if="!seeded" class="btn-ghost flex cursor-pointer items-center justify-center">
            <AppIcon v-if="!busy" name="plus" class="h-4 w-4 shrink-0" />
            {{ busy ? t('menu.scan.reading') : t('menu.scan.addPage') }}
            <input type="file" accept="image/*" capture="environment" class="hidden" :disabled="busy" @change="onPhoto" />
          </label>
          <div class="grid grid-cols-2 gap-2">
            <BaseButton variant="ghost" :disabled="busy" @click="saveAll(false)">
              {{ t('menu.scan.importOnly') }}
            </BaseButton>
            <BaseButton :disabled="busy" @click="requestDrafts">
              <span class="inline-flex items-center gap-1.5">
                <AppIcon name="sparkles" class="h-4 w-4 shrink-0" />
                {{ t('menu.scan.draftCta') }}
              </span>
            </BaseButton>
          </div>
        </template>

        <!-- ── Step 3: review drafts ───────────────────────────── -->
        <template v-else-if="step === 'drafts'">
          <div v-if="busy && !saving" class="flex flex-col items-center gap-3 py-10 text-center">
            <AppIcon name="sparkles" stroke-width="1.6" class="h-10 w-10 animate-pulse text-ember" />
            <p class="text-sm text-smoke">{{ t('menu.scan.drafting') }}</p>
          </div>
          <template v-else>
            <p class="text-sm leading-relaxed text-smoke">{{ t('menu.scan.draftsHint') }}</p>
            <div class="space-y-3">
              <div v-for="dish in selected" :key="dish.name" class="card space-y-2">
                <div class="flex items-baseline justify-between gap-2">
                  <div class="min-w-0 truncate text-sm font-semibold">{{ dish.name }}</div>
                  <div class="shrink-0 text-xs text-smoke">
                    <template v-if="estMargin(dish) == null">{{ t('menu.scan.needsPrices') }}</template>
                    <template v-else>
                      {{ t('menu.scan.estCost', { cost: n(estCost(dish).cost, 'currency') }) }}<template v-if="!estCost(dish).complete">*</template>
                      <span class="ml-1 font-semibold" :class="estMargin(dish)! >= 70 ? 'text-herb-700' : 'text-coral-600'">
                        {{ n(estMargin(dish)! / 100, 'percentWhole') }} {{ t('menu.scan.estMargin') }}
                      </span>
                    </template>
                  </div>
                </div>
                <p v-if="dish.lines.length === 0" class="text-xs text-smoke">{{ t('menu.scan.noLines') }}</p>
                <div v-for="(line, i) in dish.lines" :key="i" class="flex items-center gap-2 text-sm">
                  <button
                    class="shrink-0 text-smoke hover:text-coral-600"
                    :aria-label="t('triage.detail.removeLine')"
                    @click="dish.lines.splice(i, 1)"
                  >
                    <AppIcon name="x" class="h-4 w-4 shrink-0" />
                  </button>
                  <span class="min-w-0 flex-1 truncate">
                    {{ line.name }}
                    <span
                      v-if="!line.ingredientId"
                      class="ml-1 rounded-full bg-herb-50 px-1.5 py-0.5 text-[10px] font-semibold text-herb-700"
                    >
                      {{ t('menu.scan.newBadge') }}
                    </span>
                  </span>
                  <input
                    v-model.number="line.qty"
                    type="number"
                    inputmode="decimal"
                    step="0.01"
                    class="input w-20 px-2 py-1 text-right"
                  />
                  <span class="w-10 shrink-0 text-xs text-smoke">{{ t('common.unit.' + line.unit) }}</span>
                </div>
              </div>
            </div>
            <p v-if="selected.some((d) => d.lines.some((l) => !l.ingredientId))" class="text-xs text-smoke">
              {{ t('menu.scan.newHint') }}
            </p>
            <BaseButton variant="herb" class="w-full py-3" :disabled="busy" @click="saveAll(true)">
              {{
                saving
                  ? t('menu.scan.saving', { done: saveProgress, total: selected.length })
                  : t('menu.scan.saveAll', { n: selected.length })
              }}
            </BaseButton>
          </template>
        </template>

        <!-- ── Step 4: done ────────────────────────────────────── -->
        <template v-else>
          <div class="flex flex-col items-center gap-3 py-6 text-center">
            <svg viewBox="0 0 24 24" class="h-12 w-12 text-herb-600" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21.8 10.1A10 10 0 1 1 12 2" />
              <path d="m8.5 11.5 3 3L22 4" />
            </svg>
            <h3 class="text-lg font-bold">{{ t('menu.scan.doneTitle') }}</h3>
            <p class="max-w-sm text-sm leading-relaxed text-smoke">
              {{ t('menu.scan.doneBody', { n: savedCount }, savedCount) }}
            </p>
            <BaseButton @click="close">{{ t('menu.scan.close') }}</BaseButton>
          </div>
        </template>
      </div>
    </div>
  </Transition>
</template>
