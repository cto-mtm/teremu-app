import { computed, ref } from 'vue'
import { isNative } from '../lib/pwa'
import { localDay } from '../lib/lowStock'
import { markSent, NOTIFY_KEY, parseNotify, shouldNotify, type NotifyPayload, type NotifySetting } from '../lib/browserNotify'

/**
 * Browser reminders (lib/browserNotify.ts): the permission, this device's
 * on/off, and raising a notice as a system notification through the
 * service worker (public/sw.js), which gives it its buttons and brings the
 * app forward on a click. Module-level state: the Settings card and the
 * app shell share one setting. Not offered in the native shell (a local
 * notification plugin would be its own change) or where the browser has no
 * Notification API.
 */
const read = (): NotifySetting => {
  try {
    return parseNotify(localStorage.getItem(NOTIFY_KEY))
  } catch {
    return parseNotify(null)
  }
}

/** How long the app must stay out of sight before a notice is raised. */
const SETTLE_MS = 3000

const setting = ref<NotifySetting>(read())
const permission = ref<NotificationPermission>(typeof Notification === 'undefined' ? 'denied' : Notification.permission)

function save(next: NotifySetting): void {
  setting.value = next
  try {
    localStorage.setItem(NOTIFY_KEY, JSON.stringify(next))
  } catch {
    /* private mode / full storage: it lasts until reload */
  }
}

/** ctions (the buttons) is not in lib.dom's NotificationOptions yet: Chromium-based browsers support it. */
type OptionsWithActions = NotificationOptions & { actions?: { action: string; title: string }[] }

/** Show a notification: through the worker when there is one (buttons), else plain. */
async function show(n: NotifyPayload): Promise<void> {
  const base = { body: n.body, tag: n.id, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png' }
  const reg = await navigator.serviceWorker?.getRegistration()
  if (reg) {
    const options: OptionsWithActions = {
      ...base,
      data: { id: n.id, url: n.url },
      actions: [...(n.actionLabel ? [{ action: 'open', title: n.actionLabel }] : []), { action: 'later', title: n.dismissLabel }],
    }
    await reg.showNotification(n.title, options)
  } else {
    new Notification(n.title, base)
  }
}

export function useBrowserNotify() {
  const supported = computed(() => !isNative() && typeof Notification !== 'undefined')
  const enabled = computed(() => supported.value && permission.value === 'granted' && setting.value.enabled)

  /** Ask the browser (from a tap, never on load: a refusal cannot be asked again) and turn reminders on. */
  async function enable(): Promise<void> {
    if (!supported.value) return
    permission.value = await Notification.requestPermission()
    if (permission.value === 'granted') save({ ...setting.value, enabled: true })
  }

  function disable(): void {
    save({ ...setting.value, enabled: false })
  }

  /**
   * Raise this notice if reminders are on, the person is elsewhere and it
   * was not raised today. Waits SETTLE_MS and asks again: closing or
   * reloading the tab also turns it "hidden", and a notification on the way
   * out would be noise (an unloading page never gets to the timer).
   */
  function maybeRaise(n: NotifyPayload): void {
    if (!enabled.value || document.visibilityState !== 'hidden') return
    window.setTimeout(() => void raiseNow(n), SETTLE_MS)
  }

  async function raiseNow(n: NotifyPayload): Promise<void> {
    if (!enabled.value) return
    const signature = `${n.id}:${n.title}`
    const day = localDay()
    if (!shouldNotify(setting.value, n.id, signature, day, document.visibilityState === 'hidden')) return
    save(markSent(setting.value, n.id, signature, day))
    try {
      await show(n)
    } catch {
      /* the browser refused: nothing to do, the in-app notice is still there */
    }
  }

  return { supported, permission, enabled, enable, disable, maybeRaise, show }
}
