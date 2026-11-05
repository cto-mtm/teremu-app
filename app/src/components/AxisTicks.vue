<script setup lang="ts">
/**
 * The x-axis labels under a hand-rolled chart: a few labels placed at
 * their bucket's x (as a % of the chart width), never one per bar — the
 * dataviz rule for recessive, selective axes. The first label hugs the
 * left edge and the last the right one so neither is clipped on a phone.
 * Pair with useRange().ticks(max) and the chart's own x position.
 */
defineProps<{ ticks: { key: string; pct: number; label: string }[] }>()
</script>

<template>
  <div class="relative mt-1 h-3 text-[10px] leading-3 text-smoke" aria-hidden="true">
    <span
      v-for="(tk, i) in ticks"
      :key="tk.key"
      class="absolute top-0 whitespace-nowrap"
      :style="{
        left: tk.pct + '%',
        transform: i === 0 && tk.pct < 8 ? 'none' : i === ticks.length - 1 && tk.pct > 92 ? 'translateX(-100%)' : 'translateX(-50%)',
      }"
    >
      {{ tk.label }}
    </span>
  </div>
</template>
