<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { CHART_COLORS, CHART_REST_COLOR } from '../lib/palette'
import PieChart, { type PieSlice } from './PieChart.vue'
import AppIcon from './AppIcon.vue'

/**
 * A donut beside its ranked list — the dashboard's two share-of-spend
 * views (Spend by category, Spend by vendor). The parent hands ranked
 * rows; this caps the pie at `maxSlices` plus one aggregated tail slice
 * and colors both the same way. Tapping a slice or a clickable row emits
 * its key.
 */
export interface BreakdownRow {
  key: string
  label: string
  value: number
  clickable?: boolean
  /** Shows a chevron: tapping goes one level deeper. */
  drills?: boolean
}

const { t, n } = useI18n()

const props = withDefaults(
  defineProps<{
    rows: BreakdownRow[]
    /** What each row's share is of (the shown total). */
    total: number
    centerValue: string
    centerLabel: string
    /** The pie's accessible name. */
    label: string
    maxSlices?: number
    /** List every row (reaching the tail the pie aggregates), or only the
     * slices — when the page already lists every row below. */
    listAll?: boolean
  }>(),
  { maxSlices: 9, listAll: true },
)

const emit = defineEmits<{ select: [key: string] }>()

const REST = '__rest'

const colored = computed(() =>
  props.rows.map((r, i) => ({
    ...r,
    color: i < props.maxSlices ? CHART_COLORS[i % CHART_COLORS.length] : CHART_REST_COLOR,
  })),
)

const slices = computed<PieSlice[]>(() => {
  const top: PieSlice[] = colored.value.slice(0, props.maxSlices).map((r) => ({
    key: r.key,
    label: r.label,
    value: r.value,
    color: r.color,
    clickable: !!r.clickable,
  }))
  const rest = colored.value.slice(props.maxSlices)
  if (rest.length > 0) {
    top.push({
      key: REST,
      label: t('pulse.drill.rest', { n: rest.length }),
      value: rest.reduce((s, x) => s + x.value, 0),
      color: CHART_REST_COLOR,
      clickable: false,
    })
  }
  return top
})

const list = computed(() => {
  const base = props.total || 1
  const rows = props.listAll
    ? colored.value
    : slices.value.map((s) => ({ ...s, drills: false }))
  return rows.map((r) => ({ ...r, share: r.value / base }))
})
</script>

<template>
  <div class="grid items-center gap-4 md:grid-cols-2">
    <PieChart
      :slices="slices"
      :center-value="centerValue"
      :center-label="centerLabel"
      :aria-label="label"
      @select="emit('select', $event)"
    />

    <div class="space-y-2">
      <component
        :is="row.clickable ? 'button' : 'div'"
        v-for="row in list"
        :key="row.key"
        class="block w-full text-left"
        :class="row.clickable ? 'group cursor-pointer' : ''"
        @click="row.clickable && emit('select', row.key)"
      >
        <div class="mb-0.5 flex items-center justify-between gap-2 text-xs">
          <span class="flex min-w-0 items-center gap-1.5">
            <span class="h-2 w-2 shrink-0 rounded-full" :style="{ background: row.color }" />
            <span class="truncate font-medium group-hover:text-ember-700">{{ row.label }}</span>
            <AppIcon v-if="row.drills" name="chevron-right" class="h-4 w-4 shrink-0 text-gray-300 group-hover:text-ember-700" />
          </span>
          <span class="shrink-0 text-smoke">{{ n(row.value, 'currency') }} · {{ n(row.share, 'percent') }}</span>
        </div>
        <div class="h-1.5 rounded-full bg-gray-100">
          <div class="h-1.5 rounded-full" :style="{ width: Math.max(2, row.share * 100) + '%', background: row.color }" />
        </div>
      </component>
    </div>
  </div>
</template>
