<script lang="ts">
/**
 * The app's one icon set — a 24×24 stroke glyph keyed by name. Every icon
 * in the UI comes from here: no emoji, no text glyphs (check marks, crosses,
 * warning signs, angle quotes) as icons (docs/i18n.md; guarded by
 * src/lib/noEmoji.test.ts). The nav glyphs
 * (pulse … assistant) are hand-drawn; the rest is Lucide path data
 * (https://lucide.dev, ISC license), inlined so there is no icon dependency.
 *
 * Purely presentational: size and colour come from the parent's classes
 * (`class="h-4 w-4 text-coral"`); it is aria-hidden, so an icon-only button
 * carries its own aria-label. A filled variant (stars) is `fill-current`;
 * a large, light glyph can pass `stroke-width` (default 2).
 */
type El = readonly [tag: 'path' | 'circle' | 'rect', attrs: Record<string, string>]

const p = (d: string): El => ['path', { d }]

const SPARKLE: readonly El[] = [
  p('M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z'),
  p('M19 15l.6 1.9L21.5 17.5l-1.9.6L19 20l-.6-1.9L16.5 17.5l1.9-.6L19 15Z'),
]

const ICONS = {
  // ── nav (hand-drawn; shared by the sidebar and the mobile launcher) ──
  pulse: [p('M3 12h4l3-8 4 16 3-8h4')],
  scan: [p('M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2'), ['circle', { cx: '12', cy: '12', r: '3.5' }]],
  triage: [p('M4 4h16v12l-4 4H8l-4-4z'), p('M4 13h5l1.5 2h3L15 13h5')],
  menu: [p('M3 11h18M5 11a7 7 0 0 1 14 0M8 19h8M12 19v-3')],
  pantry: [p('M4 8h16v12H4zM4 8l2-4h12l2 4M12 12v4')],
  vendors: [p('M1 5h14v11H1zM15 9h4l4 4v3h-8z'), ['circle', { cx: '6', cy: '18.5', r: '1.8' }], ['circle', { cx: '18', cy: '18.5', r: '1.8' }]],
  assistant: SPARKLE,
  settings: [
    ['circle', { cx: '12', cy: '12', r: '3' }],
    p('M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.03-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.56-1.03 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.09a1.7 1.7 0 0 0 1.03-1.56V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.09a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.56 1.03z'),
  ],

  // ── actions & indicators (Lucide) ──
  check: [p('M20 6 9 17l-5-5')],
  x: [p('M18 6 6 18'), p('m6 6 12 12')],
  plus: [p('M5 12h14'), p('M12 5v14')],
  minus: [p('M5 12h14')],
  'chevron-left': [p('m15 18-6-6 6-6')],
  'chevron-right': [p('m9 18 6-6-6-6')],
  'chevron-up': [p('m18 15-6-6-6 6')],
  'chevron-down': [p('m6 9 6 6 6-6')],
  'arrow-left': [p('m12 19-7-7 7-7'), p('M19 12H5')],
  'arrow-right': [p('M5 12h14'), p('m12 5 7 7-7 7')],
  'arrow-up': [p('m5 12 7-7 7 7'), p('M12 19V5')],
  'arrow-down': [p('M12 5v14'), p('m19 12-7 7-7-7')],
  'alert-triangle': [p('m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3'), p('M12 9v4'), p('M12 17h.01')],
  // The app's own info glyph (r9, short stem) — the explainer buttons' look.
  info: [['circle', { cx: '12', cy: '12', r: '9' }], p('M12 11v5M12 8v.01')],
  'circle-help': [['circle', { cx: '12', cy: '12', r: '10' }], p('M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3'), p('M12 17h.01')],
  'equal-not': [p('M5 9h14'), p('M5 15h14'), p('M19 5 5 19')],
  dot: [['circle', { cx: '12', cy: '12', r: '5', fill: 'currentColor', stroke: 'none' }]],
  star: [
    p('M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z'),
  ],
  sparkles: SPARKLE,
  maximize: [p('M15 3h6v6'), p('M9 21H3v-6'), p('M21 3l-7 7'), p('M3 21l7-7')],
  zap: [p('M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z')],

  // ── objects (Lucide) ──
  mail: [['rect', { width: '20', height: '16', x: '2', y: '4', rx: '2' }], p('m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7')],
  lock: [['rect', { width: '18', height: '11', x: '3', y: '11', rx: '2', ry: '2' }], p('M7 11V7a5 5 0 0 1 10 0v4')],
  store: [
    p('m2 7 4.41-4.41A2 2 0 0 1 7.83 2h8.34a2 2 0 0 1 1.42.59L22 7'),
    p('M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8'),
    p('M15 22v-4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4'),
    p('M2 7h20'),
    p('M22 7v3a2 2 0 0 1-2 2a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 16 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 12 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 8 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 4 12a2 2 0 0 1-2-2V7'),
  ],
  message: [p('M7.9 20A9 9 0 1 0 4 16.1L2 22Z')],
  book: [p('M12 7v14'), p('M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z')],
  globe: [['circle', { cx: '12', cy: '12', r: '10' }], p('M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20'), p('M2 12h20')],
  camera: [p('M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z'), ['circle', { cx: '12', cy: '13', r: '3' }]],
  'trending-up': [p('M22 7 13.5 15.5 8.5 10.5 2 17'), p('M16 7h6v6')],
  users: [p('M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'), ['circle', { cx: '9', cy: '7', r: '4' }], p('M22 21v-2a4 4 0 0 0-3-3.87'), p('M16 3.13a4 4 0 0 1 0 7.75')],
  'map-pin': [p('M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0'), ['circle', { cx: '12', cy: '10', r: '3' }]],
  clock: [['circle', { cx: '12', cy: '12', r: '10' }], p('M12 6v6l4 2')],
  search: [['circle', { cx: '11', cy: '11', r: '8' }], p('m21 21-4.3-4.3')],
  'more-horizontal': [['circle', { cx: '12', cy: '12', r: '1' }], ['circle', { cx: '19', cy: '12', r: '1' }], ['circle', { cx: '5', cy: '12', r: '1' }]],
  'refresh-cw': [
    p('M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8'),
    p('M21 3v5h-5'),
    p('M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16'),
    p('M8 16H3v5'),
  ],
  phone: [
    p('M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z'),
  ],
} satisfies Record<string, readonly El[]>

export type AppIconName = keyof typeof ICONS
</script>

<script setup lang="ts">
const props = withDefaults(defineProps<{ name: AppIconName; strokeWidth?: number | string }>(), { strokeWidth: 2 })
</script>

<template>
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="props.strokeWidth" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <component :is="el[0]" v-for="(el, i) in ICONS[props.name]" :key="i" v-bind="el[1]" />
  </svg>
</template>
