<script setup lang="ts">
import { computed } from 'vue'
import AxisTicks from './AxisTicks.vue'

/** Tiny SVG bar chart — sibling of Sparkline, same house rules.
 * `ticks` (useRange().ticks) labels a few bars under the axis; `titles`
 * gives each bar its hover text. */
const props = withDefaults(
  defineProps<{
    values: number[]
    height?: number
    color?: string
    ticks?: { i: number; start: string; label: string }[]
    titles?: string[]
  }>(),
  { height: 64, color: '#ff751f', ticks: undefined, titles: undefined },
)

const W = 300
const PAD = 4

const slot = computed(() => (W - 2 * PAD) / Math.max(1, props.values.length))
const bars = computed(() => {
  const max = Math.max(1, ...props.values)
  const barW = slot.value * 0.6
  return props.values.map((v, i) => {
    const h = ((props.height - 2 * PAD) * v) / max
    return {
      x: PAD + i * slot.value + (slot.value - barW) / 2,
      y: props.height - PAD - h,
      w: barW,
      h,
    }
  })
})
const axis = computed(() =>
  (props.ticks ?? []).map((tk) => ({ key: tk.start, label: tk.label, pct: ((PAD + (tk.i + 0.5) * slot.value) / W) * 100 })),
)
</script>

<template>
  <div>
    <svg :viewBox="`0 0 ${W} ${height}`" class="h-auto w-full" aria-hidden="true">
      <line :x1="PAD" :x2="W - PAD" :y1="height - PAD" :y2="height - PAD" stroke="#E5E7EB" />
      <rect v-for="(b, i) in bars" :key="i" :x="b.x" :y="b.y" :width="b.w" :height="Math.max(1, b.h)" :fill="color" rx="1.5">
        <title v-if="titles?.[i]">{{ titles[i] }}</title>
      </rect>
    </svg>
    <AxisTicks v-if="axis.length" :ticks="axis" />
  </div>
</template>
