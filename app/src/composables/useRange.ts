import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'
import { todayFor } from '../lib/dates'
import { axisTicks, bucketFirstDay, DEFAULT_RANGE, PAID_RANGES, RANGE_KEY, RANGES, rangeWindow, windowDays, type Range } from '../lib/range'

/**
 * The chart time range — ONE choice for the whole app
 * (docs/client-feedback-2026-11-plan.md #9): the owner picks it once, on
 * Pulse or any detail page, and every chart and stat card follows.
 * Module-level state, so every caller shares it; persisted per device in
 * localStorage (a convenience, so every access is guarded — private mode
 * or blocked storage just means the default).
 *
 * Free plan: Quarter and Year go past its 90-day history. They can be
 * picked (the tabs show the upsell), but the data stays on 12 weeks —
 * `effective` — so no chart ever claims a period it cannot show.
 */
const STORAGE_KEY = 'teremu-range'

function readStored(): Range {
  try {
    const v = localStorage.getItem(STORAGE_KEY)
    return (RANGES as readonly string[]).includes(v ?? '') ? (v as Range) : DEFAULT_RANGE
  } catch {
    return DEFAULT_RANGE
  }
}

const selected = ref<Range>(readStored())

// "Today" moves at the restaurant's midnight: re-read it when the app
// comes back to the foreground and every few minutes while open.
const tick = ref(0)
if (typeof window !== 'undefined') {
  const bump = () => (tick.value += 1)
  window.setInterval(bump, 5 * 60_000)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') bump()
  })
}

export function useRange() {
  const auth = useAuthStore()

  // Unknown until /me lands: no lock flash for a Pro owner on Year.
  const locked = computed(() => auth.profile?.plan === 'free' && PAID_RANGES.includes(selected.value))
  const effective = computed<Range>(() => (locked.value ? '12w' : selected.value))
  const today = computed(() => {
    void tick.value
    return todayFor(auth.profile?.timezone)
  })
  const window_ = computed(() =>
    rangeWindow(
      effective.value,
      today.value,
      auth.profile?.countryProfile?.weekStartsOn ?? 1,
      auth.profile?.timezone ?? null,
    ),
  )
  /** Days of history the selected range needs loaded. */
  const days = computed(() => windowDays(window_.value))

  const { t, d } = useI18n()
  /** "últimas 4 semanas" / "este trimestre" — what a stat card covers. */
  const period = computed(() => t('range.period.' + RANGE_KEY[effective.value]))
  /** An axis label for a bucket start: "3 nov" for days and weeks, "nov" for months. */
  const tickLabel = (start: string): string =>
    d(new Date(start + 'T12:00:00'), window_.value.bucket === 'month' ? 'month' : 'weekday')
  /** Bucket `i`'s label (its first counted day: a quarter's first week
   * reads "1 oct", not the Monday before). */
  const bucketLabel = (i: number): string => tickLabel(bucketFirstDay(window_.value, i))
  /** The labelled buckets of the current window, at most `max`. */
  const ticks = (max: number) => {
    const win = window_.value
    return axisTicks(win, max).map((i) => ({ i, start: win.starts[i], label: bucketLabel(i) }))
  }

  function select(range: Range): void {
    selected.value = range
    try {
      localStorage.setItem(STORAGE_KEY, range)
    } catch {
      /* storage unavailable: the choice lasts this session */
    }
  }

  return { range: selected, effective, locked, window: window_, days, today, period, tickLabel, bucketLabel, ticks, select }
}
