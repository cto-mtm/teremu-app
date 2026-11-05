<script setup lang="ts">
/**
 * Full-screen image viewer (docs/client-feedback-2026-11-plan.md §3):
 * pinch / wheel zoom, drag to pan, double-tap toggles 1× / 2.5×, swipe
 * down / Escape / the close button dismiss. Optional page switcher for
 * multi-page scans (v-model:page). Labels come from the caller's i18n.
 * Animation: Recipe 7 in transitions.css (transform + opacity only).
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useZoomPan } from '../composables/useZoomPan'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  src: string | null
  alt: string
  /** Dialog name. */
  label: string
  closeLabel: string
  zoomInLabel: string
  zoomOutLabel: string
  pageCount?: number
  /** "Page 2 of 3", already formatted. */
  pageLabel?: string
  prevLabel?: string
  nextLabel?: string
  /** Focus target on close when the opener is gone (e.g. re-rendered while paging). */
  returnFocus?: HTMLElement | null
}>()
const open = defineModel<boolean>({ required: true })
const page = defineModel<number>('page', { default: 1 })

const dialog = ref<HTMLElement | null>(null)
const stage = ref<HTMLElement | null>(null)
const closeBtn = ref<HTMLButtonElement | null>(null)

function close(): void {
  open.value = false
}
const { zoomed, dragY, settling, contentStyle, contentClass, boxStyle, reset, zoomBy } = useZoomPan(stage, {
  mode: 'full',
  onDismiss: close,
})
// The backdrop fades as the image is swiped down.
const backdropStyle = computed(() => ({ opacity: Math.max(0.35, 1 - dragY.value / 400) }))
const pages = computed(() => props.pageCount ?? 1)

function go(delta: number): void {
  const next = page.value + delta
  if (next >= 1 && next <= pages.value) page.value = next
}
watch(
  () => props.src,
  () => reset(),
)

// ── Focus: into the dialog on open, back to the opener on close ───
let opener: HTMLElement | null = null
watch(
  open,
  async (isOpen) => {
    if (isOpen) {
      opener = document.activeElement as HTMLElement | null
      reset()
      document.addEventListener('keydown', onKey)
      document.documentElement.style.overflow = 'hidden'
      await nextTick()
      closeBtn.value?.focus()
    } else {
      document.removeEventListener('keydown', onKey)
      document.documentElement.style.overflow = ''
      const target = opener?.isConnected && opener !== document.body ? opener : props.returnFocus
      target?.focus?.()
      opener = null
    }
  },
)
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKey)
  document.documentElement.style.overflow = ''
})

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault()
    close()
  } else if (e.key === 'Tab') trap(e)
  else if (e.ctrlKey || e.metaKey || e.altKey) return
  else if (e.key === 'ArrowLeft' && pages.value > 1) go(-1)
  else if (e.key === 'ArrowRight' && pages.value > 1) go(1)
  else if (e.key === '+' || e.key === '=') zoomBy(1.5)
  else if (e.key === '-') zoomBy(1 / 1.5)
  else if (e.key === '0') reset(true)
}
// Keep Tab inside the dialog (aria-modal).
function trap(e: KeyboardEvent): void {
  // Visible only: the zoom buttons are `hidden` below `sm`.
  const els = [...(dialog.value?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])].filter(
    (el) => el.offsetParent !== null,
  )
  if (!els.length) return
  const first = els[0]!
  const lastEl = els[els.length - 1]!
  const active = document.activeElement
  if (e.shiftKey && (active === first || !dialog.value?.contains(active))) {
    e.preventDefault()
    lastEl.focus()
  } else if (!e.shiftKey && (active === lastEl || !dialog.value?.contains(active))) {
    e.preventDefault()
    first.focus()
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="lightbox">
      <div
        v-if="open"
        ref="dialog"
        class="fixed inset-0 z-[59] flex flex-col"
        role="dialog"
        aria-modal="true"
        :aria-label="label"
        data-testid="image-lightbox"
      >
        <div
          class="absolute inset-0 bg-black/90"
          :class="{ 'lightbox-backdrop-settle': settling }"
          :style="backdropStyle"
          aria-hidden="true"
        />

        <div
          ref="stage"
          class="lightbox-stage relative min-h-0 flex-1 overflow-hidden select-none"
          :class="zoomed ? 'cursor-grab' : 'cursor-zoom-in'"
          :style="boxStyle"
        >
          <img
            v-if="src"
            :src="src"
            :alt="alt"
            draggable="false"
            class="h-full w-full object-contain will-change-transform"
            :class="contentClass"
            :style="contentStyle"
          />
        </div>

        <!-- Controls sit outside the gesture stage so taps on them stay clicks. -->
        <div class="pointer-events-none absolute inset-x-0 top-0 flex justify-end gap-2 p-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
          <button
            type="button"
            class="pointer-events-auto hidden h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white sm:flex"
            :aria-label="zoomOutLabel"
            @click="zoomBy(1 / 1.5)"
          >
            <AppIcon name="minus" class="h-5 w-5 shrink-0" />
          </button>
          <button
            type="button"
            class="pointer-events-auto hidden h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white sm:flex"
            :aria-label="zoomInLabel"
            @click="zoomBy(1.5)"
          >
            <AppIcon name="plus" class="h-5 w-5 shrink-0" />
          </button>
          <button
            ref="closeBtn"
            type="button"
            class="pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white"
            :aria-label="closeLabel"
            @click="close"
          >
            <AppIcon name="x" class="h-5 w-5 shrink-0" />
          </button>
        </div>

        <div
          v-if="pages > 1"
          class="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-xs font-semibold"
        >
          <button
            type="button"
            class="pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white disabled:opacity-30"
            :disabled="page <= 1"
            :aria-label="prevLabel"
            @click="go(-1)"
          >
            <AppIcon name="chevron-left" class="h-5 w-5 shrink-0" />
          </button>
          <span class="rounded-full bg-white/15 px-3 py-2 text-white" aria-live="polite">{{ pageLabel }}</span>
          <button
            type="button"
            class="pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white disabled:opacity-30"
            :disabled="page >= pages"
            :aria-label="nextLabel"
            @click="go(1)"
          >
            <AppIcon name="chevron-right" class="h-5 w-5 shrink-0" />
          </button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
