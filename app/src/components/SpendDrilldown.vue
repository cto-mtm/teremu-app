<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useKitchenStore } from '../stores/kitchen'
import { useAuthStore } from '../stores/auth'
import { isGroupNode, spendTree, type SpendNode } from '../lib/domain'
import { useRange } from '../composables/useRange'
import type { Invoice } from '../lib/types'
import PieBreakdown, { type BreakdownRow } from './PieBreakdown.vue'
import AppIcon from './AppIcon.vue'

/**
 * Dashboard → top of Overview: hierarchical spend pie with breadcrumbs.
 * Drill path: everything → Food / Beverage / Supplies (categoryGroup,
 * #12) or an expense tag → category → subcategory → ingredient. Leaves
 * deep-link into Pantry / Vendors.
 */
const { t, n } = useI18n()
const router = useRouter()
const kitchen = useKitchenStore()
const auth = useAuthStore()

/** docs: the dashboard's breakdown set (`realtimeSpend().breakdownDocs`
 * — every factura with its lines whole, plus the approved albaranes no
 * factura covers yet). Passed in so reconciliation runs once, in the
 * page. */
const props = defineProps<{ docs: Invoice[] }>()
// Over the selected range (Pulse's RangeTabs, #9).
const { window: win } = useRange()
const tree = computed(() => spendTree(win.value, props.docs, kitchen.expenses, kitchen.ingredientMap))

// The drill state is a path of child keys; the trail re-walks the live
// tree so a data refresh can never leave us pointing at a stale node.
const path = ref<string[]>([])
const trail = computed<SpendNode[]>(() => {
  const nodes = [tree.value]
  let cursor = tree.value
  for (const key of path.value) {
    const next = cursor.children.find((c) => c.key === key)
    if (!next) break
    nodes.push(next)
    cursor = next
  }
  return nodes
})
const current = computed(() => trail.value[trail.value.length - 1])

function nodeLabel(node: SpendNode): string {
  if (node.label) return node.label
  if (isGroupNode(node)) return t('pulse.drill.group.' + node.group)
  switch (node.kind) {
    case 'root':
      return t('pulse.drill.all')
    case 'category':
      return t('common.category.' + node.key)
    case 'subcategory':
      return t('common.subcategory.' + node.key)
    case 'uncategorized':
      return t('pulse.drill.uncategorized')
    default:
      return node.key
  }
}

/** Where a click on this node leads: deeper, to a page, or nowhere. */
function target(node: SpendNode): 'drill' | 'link' | null {
  if (node.children.length > 0) return 'drill'
  if (node.kind === 'ingredient' && node.ingredientId && kitchen.ingredientMap.has(node.ingredientId))
    return 'link'
  if (node.kind === 'vendor' && auth.can('vendors')) return 'link'
  return null
}

function open(key: string): void {
  const child = current.value.children.find((c) => c.key === key)
  if (!child) return
  const to = target(child)
  // The validated trail (any stale tail already dropped) plus the new key.
  if (to === 'drill') path.value = [...trail.value.slice(1).map((node) => node.key), key]
  else if (to === 'link' && child.kind === 'ingredient') void router.push(`/pantry/${child.ingredientId}`)
  else if (to === 'link') void router.push(`/vendors/${child.key}`)
}

function jumpTo(depth: number): void {
  path.value = path.value.slice(0, depth)
}

const rows = computed<BreakdownRow[]>(() =>
  current.value.children.map((c) => ({
    key: c.key,
    label: nodeLabel(c),
    value: c.total,
    clickable: target(c) != null,
    drills: target(c) === 'drill',
  })),
)
</script>

<template>
  <div class="card">
    <div class="mb-1 flex items-center justify-between text-sm">
      <span class="font-semibold">{{ t('pulse.drill.title') }}</span>
      <span class="text-[11px] text-smoke">{{ t('pulse.drill.hint') }}</span>
    </div>

    <div v-if="tree.total <= 0" class="py-8 text-center text-sm text-smoke">
      {{ t('pulse.drill.empty') }}
    </div>

    <template v-else>
      <!-- Breadcrumbs: every ancestor is one tap away -->
      <nav class="mb-3 flex flex-wrap items-center gap-1 text-xs" :aria-label="t('pulse.drill.title')">
        <template v-for="(node, i) in trail" :key="i">
          <AppIcon v-if="i > 0" name="chevron-right" class="h-3.5 w-3.5 text-gray-300" />
          <span v-if="i === trail.length - 1" class="font-semibold text-ink" aria-current="page">
            {{ nodeLabel(node) }}
          </span>
          <button v-else class="text-smoke underline decoration-gray-300 hover:text-ember-700" @click="jumpTo(i)">
            {{ nodeLabel(node) }}
          </button>
        </template>
      </nav>

      <!-- The ranked list doubles as the legend and reaches the tail
           slices the pie aggregates away -->
      <Transition name="fade" mode="out-in">
        <PieBreakdown
          :key="trail.length + ':' + current.key"
          :rows="rows"
          :total="current.total"
          :center-value="n(current.total, 'currency')"
          :center-label="nodeLabel(current)"
          :label="t('pulse.drill.title') + ' · ' + nodeLabel(current)"
          @select="open"
        />
      </Transition>
    </template>
  </div>
</template>
