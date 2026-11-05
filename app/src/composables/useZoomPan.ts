import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { IDENTITY, panBy, toggleAt, zoomAt, type ZoomView } from '../lib/zoom'

/**
 * Pinch / pan / wheel zoom on an image (docs/client-feedback-2026-11-plan.md §3).
 *
 * `box` is the untransformed frame (its size is the content's unscaled
 * size); bind `contentStyle` + `contentClass` on the element inside it.
 * Same pointer-map pattern as MenuMatrix's chart gestures (one pointer
 * pans, two pinch), on a CSS transform instead of a viewBox.
 *
 * - `inline`: the image in a scrolling card. One finger keeps scrolling
 *   the page until zoomed; two fingers pinch (their touchmove is
 *   prevented so the browser doesn't zoom the page); ctrl/⌘ + wheel
 *   zooms (a trackpad pinch), a plain wheel scrolls.
 * - `full`: the lightbox stage. Every gesture is ours: wheel zooms,
 *   double-tap toggles 1× / 2.5×, and a one-finger drag down at 1×
 *   reports `dragY` and calls `onDismiss` past the threshold.
 */
export interface ZoomPanOptions {
  mode: 'inline' | 'full'
  onDismiss?: () => void
}

const TAP_SLOP = 8
const DOUBLE_TAP_MS = 300
const DISMISS_PX = 100
const SETTLE_MS = 260

export function useZoomPan(box: Ref<HTMLElement | null>, opts: ZoomPanOptions) {
  const view = ref<ZoomView>({ ...IDENTITY })
  const zoomed = computed(() => view.value.s > 1.01)
  /** Swipe-down offset (full mode, at 1×). */
  const dragY = ref(0)
  /** True while a release animates back (double-tap, snap-back). */
  const settling = ref(false)
  /** The last gesture moved or pinched: a click right after it is not a tap. */
  const gestured = ref(false)

  const size = () => ({ w: box.value?.clientWidth ?? 0, h: box.value?.clientHeight ?? 0 })
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  function settle(): void {
    settling.value = true
    clearTimeout(settleTimer)
    settleTimer = setTimeout(() => (settling.value = false), SETTLE_MS)
  }
  function set(v: ZoomView, animate = false): void {
    if (animate) settle()
    view.value = v
  }
  function reset(animate = false): void {
    dragY.value = 0
    set({ ...IDENTITY }, animate)
  }
  /** Zoom around the box centre (buttons, keys). */
  function zoomBy(k: number): void {
    const { w, h } = size()
    set(zoomAt(view.value, w / 2, h / 2, k, w, h), true)
  }

  const contentStyle = computed(() => {
    const { s, x, y } = view.value
    return {
      transform: `translate3d(${x}px, ${y + dragY.value}px, 0) scale(${s})`,
      transformOrigin: '0 0',
    }
  })
  const contentClass = computed(() => ({ 'zoom-settle': settling.value }))
  // Touch: inline lets one finger scroll the page until the image is zoomed.
  const boxStyle = computed(() => ({
    touchAction: opts.mode === 'full' || zoomed.value ? 'none' : 'pan-x pan-y',
  }))

  // ── Pointers ────────────────────────────────────────────────────
  const pointers = new Map<number, { x: number; y: number }>()
  let last: { x: number; y: number; dist: number } | null = null
  let start = { x: 0, y: 0 }
  let travel = 0
  let maxPointers = 0
  let lastTap = { t: 0, x: 0, y: 0 }

  function local(e: MouseEvent) {
    const r = box.value?.getBoundingClientRect()
    return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) }
  }
  function snapshot() {
    const ps = [...pointers.values()]
    const a = ps[0]!
    const b = ps[1] ?? a
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, dist: Math.hypot(a.x - b.x, a.y - b.y) }
  }
  function listen(on: boolean): void {
    const fn = on ? window.addEventListener : window.removeEventListener
    fn('pointermove', onMove)
    fn('pointerup', onUp)
    fn('pointercancel', onUp)
  }
  /** Drop a gesture in flight (the box went away mid-pinch). */
  function cancel(): void {
    listen(false)
    pointers.clear()
    last = null
    dragY.value = 0
  }

  function onDown(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    if (pointers.size === 0) {
      travel = 0
      maxPointers = 0
      gestured.value = false
      settling.value = false
      start = local(e)
      listen(true)
    }
    pointers.set(e.pointerId, local(e))
    maxPointers = Math.max(maxPointers, pointers.size)
    last = snapshot()
    if (opts.mode === 'full') e.preventDefault()
  }

  function onMove(e: PointerEvent): void {
    if (!pointers.has(e.pointerId) || !last) return
    pointers.set(e.pointerId, local(e))
    const now = snapshot()
    const dx = now.x - last.x
    const dy = now.y - last.y
    travel += Math.hypot(dx, dy)
    const { w, h } = size()
    if (pointers.size >= 2) {
      let v = view.value
      if (last.dist > 0 && now.dist > 0) v = zoomAt(v, now.x, now.y, now.dist / last.dist, w, h)
      view.value = panBy(v, dx, dy, w, h)
      dragY.value = 0
      gestured.value = true
    } else if (zoomed.value) {
      view.value = panBy(view.value, dx, dy, w, h)
      if (travel > TAP_SLOP) gestured.value = true
    } else if (opts.mode === 'full' && maxPointers === 1) {
      dragY.value = Math.max(0, now.y - start.y)
      if (travel > TAP_SLOP) gestured.value = true
    }
    last = now
  }

  function onUp(e: PointerEvent): void {
    if (!pointers.has(e.pointerId)) return
    const p = local(e)
    pointers.delete(e.pointerId)
    last = pointers.size ? snapshot() : null
    if (pointers.size) return
    listen(false)
    if (opts.mode !== 'full') return
    if (dragY.value > 0) {
      if (dragY.value > DISMISS_PX && e.type !== 'pointercancel') opts.onDismiss?.()
      else {
        settle()
        dragY.value = 0
      }
      return
    }
    if (e.type === 'pointercancel') return
    if (maxPointers === 1 && travel <= TAP_SLOP) {
      const now = performance.now()
      if (now - lastTap.t < DOUBLE_TAP_MS && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) {
        const { w, h } = size()
        set(toggleAt(view.value, p.x, p.y, w, h), true)
        lastTap.t = 0
      } else lastTap = { t: now, x: p.x, y: p.y }
    }
  }

  function onWheel(e: WheelEvent): void {
    const pinch = e.ctrlKey || e.metaKey
    if (opts.mode === 'inline' && !pinch) return
    e.preventDefault()
    const p = local(e)
    const { w, h } = size()
    // A trackpad pinch (ctrl + wheel) sends small deltas; a mouse wheel big ones.
    settling.value = false
    view.value = zoomAt(view.value, p.x, p.y, Math.exp(-e.deltaY * (pinch ? 0.01 : 0.002)), w, h)
  }

  // Two-finger touches: keep the browser from zooming / scrolling the page
  // so the pointer stream stays ours (iOS ignores touch-action pinch rules).
  function onTouch(e: TouchEvent): void {
    if (!e.cancelable) return
    if (e.touches.length >= 2 || (opts.mode === 'full' && e.type === 'touchmove')) e.preventDefault()
  }

  function attach(el: HTMLElement, on: boolean): void {
    const fn = on ? el.addEventListener.bind(el) : el.removeEventListener.bind(el)
    fn('pointerdown', onDown as EventListener)
    fn('wheel', onWheel as EventListener, { passive: false } as AddEventListenerOptions)
    fn('touchstart', onTouch as EventListener, { passive: false } as AddEventListenerOptions)
    fn('touchmove', onTouch as EventListener, { passive: false } as AddEventListenerOptions)
  }
  // The element the listeners are on (box.value may already be null on unmount).
  let bound: HTMLElement | null = null
  watch(
    box,
    (el) => {
      if (bound) {
        attach(bound, false)
        cancel()
      }
      bound = el
      if (el) attach(el, true)
    },
    { immediate: true, flush: 'post' },
  )
  onBeforeUnmount(() => {
    if (bound) attach(bound, false)
    bound = null
    cancel()
    clearTimeout(settleTimer)
  })

  return { zoomed, dragY, settling, gestured, contentStyle, contentClass, boxStyle, reset, zoomBy }
}
