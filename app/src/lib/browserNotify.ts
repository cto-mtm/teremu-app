/**
 * Browser reminders (Settings → You → Notifications). No server and no
 * push service: while Teremu is open (a background tab or the installed
 * app's window), the app-notice that would be shown (low stock, POS products
 * to confirm, the bank statement) is also raised as a system notification
 * when the person is looking elsewhere, with its action as a button. Closed
 * app, no notification: that needs push (docs/assistant-refinement-plan.md §6).
 *
 * This file is the pure part: the setting, the "once" rule and the payload
 * the service worker (public/sw.js) understands. Unit-tested.
 */

export interface NotifySetting {
  /** The person turned reminders on, on THIS device (the browser's permission is per device too). */
  enabled: boolean
  /** notice id -> `<signature>|<day>` of the last one raised. */
  sent: Record<string, string>
}

export const EMPTY_NOTIFY: NotifySetting = { enabled: false, sent: {} }

export const NOTIFY_KEY = 'teremu-notify'

/** A stored value that is not the expected shape is "off". */
export function parseNotify(raw: string | null): NotifySetting {
  if (!raw) return EMPTY_NOTIFY
  try {
    const v = JSON.parse(raw) as Partial<NotifySetting>
    const sent: Record<string, string> = {}
    if (v.sent && typeof v.sent === 'object') {
      for (const [k, s] of Object.entries(v.sent)) if (typeof s === 'string') sent[k] = s
    }
    return { enabled: v.enabled === true, sent }
  } catch {
    return EMPTY_NOTIFY
  }
}

/**
 * Raise a notice as a system notification? Only when reminders are on, the
 * person is not looking at the app (`hidden`), and this exact notice
 * (`signature`: its id and text, so "2 products" differs from "3") was not
 * already raised today. A notice still waiting tomorrow is raised again.
 */
export function shouldNotify(setting: NotifySetting, id: string, signature: string, day: string, hidden: boolean): boolean {
  if (!setting.enabled || !hidden) return false
  return setting.sent[id] !== `${signature}|${day}`
}

export function markSent(setting: NotifySetting, id: string, signature: string, day: string): NotifySetting {
  return { ...setting, sent: { ...setting.sent, [id]: `${signature}|${day}` } }
}

/** What the service worker needs to show it and to act on a click. */
export interface NotifyPayload {
  id: string
  title: string
  body?: string
  /** Path the click opens (a resolved router location). */
  url: string
  /** The notice's action button, when it has one. */
  actionLabel?: string
  /** Its "later" button. */
  dismissLabel: string
}

/** Messages the service worker posts to an open window. */
export type NotifyMessage =
  | { type: 'teremu-notify-open'; id: string; url: string }
  | { type: 'teremu-notify-later'; id: string }

/** An in-app path only: never another site, never a protocol-relative `//host`. */
const inApp = (url: string): boolean => url.startsWith('/') && !url.startsWith('//')

export function isNotifyMessage(data: unknown): data is NotifyMessage {
  if (!data || typeof data !== 'object') return false
  const m = data as Record<string, unknown>
  if (typeof m.id !== 'string') return false
  return (m.type === 'teremu-notify-open' && typeof m.url === 'string' && inApp(m.url)) || m.type === 'teremu-notify-later'
}
