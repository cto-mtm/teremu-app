import { computed, ref, watch } from 'vue'
import { useAuthStore } from '../stores/auth'
import { useInvoicesStore } from '../stores/invoices'
import { useKitchenStore } from '../stores/kitchen'
import type { AppIconName } from '../components/AppIcon.vue'

/**
 * A new owner's first three steps (FirstSteps.vue on the home screen —
 * what replaced the six-beat first-login tour; docs/persona-owner-chef.md:
 * no setup project, nothing to learn before the first win). Menu in →
 * snap the next receipt → approve it, and the dish costs go from
 * estimated to real. Each step is DONE from the data, never from a
 * click, so it can't nag about something already done.
 *
 * `visible` also decides Pulse's quiet first-week layout: while the card
 * shows on an empty workspace, the dashboard says what will appear
 * instead of charting zeros. Hiding the card (per device, keyed by uid)
 * brings the full dashboard back.
 */
export interface FirstStep {
  key: 'menu' | 'scan' | 'approve'
  icon: AppIconName
  done: boolean
  to: string
}

const HIDDEN_PREFIX = 'teremu-first-steps-hidden:'
// Module-level: the card and the page that lays out around it agree.
const hiddenFor = ref<string | null>(null) // the uid hidden on this device

function readHidden(uid: string): boolean {
  try {
    return localStorage.getItem(HIDDEN_PREFIX + uid) === '1'
  } catch {
    return false
  }
}

export function useFirstSteps() {
  const auth = useAuthStore()
  const kitchen = useKitchenStore()
  const invoices = useInvoicesStore()

  const uid = computed(() => auth.user?.uid ?? null)
  watch(
    uid,
    (id) => {
      if (id && readHidden(id)) hiddenFor.value = id
    },
    { immediate: true },
  )
  const hidden = computed(() => !!uid.value && hiddenFor.value === uid.value)

  function hide(): void {
    if (!uid.value) return
    hiddenFor.value = uid.value
    try {
      localStorage.setItem(HIDDEN_PREFIX + uid.value, '1')
    } catch {
      /* private mode: hidden for this visit only */
    }
  }

  const steps = computed<FirstStep[]>(() => [
    { key: 'menu', icon: 'menu', done: kitchen.dishes.length > 0, to: '/menu' },
    { key: 'scan', icon: 'camera', done: invoices.invoices.length > 0, to: '/scan' },
    {
      key: 'approve',
      icon: 'check',
      done: invoices.approved.length > 0,
      // Something waiting → review it; nothing yet → the scanner first.
      to: invoices.triageCount > 0 ? '/triage' : '/scan',
    },
  ])
  const next = computed(() => steps.value.find((s) => !s.done))
  const doneCount = computed(() => steps.value.filter((s) => s.done).length)
  /** Only for whoever does all three (menu + scan + review), until done. */
  const visible = computed(
    () => !hidden.value && !!next.value && auth.can('scan') && auth.can('triage', 'edit') && auth.can('menu'),
  )

  return { steps, next, doneCount, visible, hide }
}
