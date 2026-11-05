import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { App } from '@capacitor/app'
import { shallowRef } from 'vue'
import type { Router } from 'vue-router'
import { clearWebShares, listWebShares, loadWebShare } from './webShareInbox'

/**
 * System share-sheet target (docs/share-target.md). Photos / PDFs shared
 * into Teremu from Photos, WhatsApp, Files… wait in an inbox — on disk,
 * owned by the native plugin (app/plugins/share-target), or, in the
 * installed PWA, in Cache Storage filled by the service worker's
 * `share_target` handler (public/sw.js, lib/webShareInbox.ts). We PULL
 * them — at boot, on resume and when the plugin nudges — load them as
 * Files and open the scanner, which shows them for confirmation and sends
 * them through its normal upload path. The stored files are deleted only
 * once the scanner took (or discarded) them, so a share made while
 * signed out simply waits through the login redirect, and survives a
 * reload.
 */

/** A file waiting in an inbox: a native file path, or a PWA cache key. */
export interface InboxItem {
  /** What the inbox's `clear()` takes. */
  path: string
  name: string
  mimeType: string
}

interface ShareTargetPlugin {
  getPending(): Promise<{ files: InboxItem[] }>
  clear(options: { paths: string[] }): Promise<void>
  addListener(event: 'shareReceived', listener: () => void): Promise<PluginListenerHandle>
}

const ShareTarget = registerPlugin<ShareTargetPlugin>('ShareTarget')

/** One place shared files wait: the native inbox or the PWA's cache. */
interface Inbox {
  list(): Promise<InboxItem[]>
  load(item: InboxItem): Promise<File | null>
  clear(paths: string[]): Promise<void>
}

const nativeInbox: Inbox = {
  list: async () => (await ShareTarget.getPending()).files,
  async load(item) {
    try {
      const res = await fetch(Capacitor.convertFileSrc(item.path))
      if (!res.ok) return null
      const blob = await res.blob()
      return new File([blob], item.name, { type: item.mimeType || blob.type })
    } catch {
      return null
    }
  },
  clear: (paths) => ShareTarget.clear({ paths }),
}

const webInbox: Inbox = { list: listWebShares, load: loadWebShare, clear: clearWebShares }

const inbox = (): Inbox => (Capacitor.isNativePlatform() ? nativeInbox : webInbox)

export interface SharedBatch {
  files: File[]
  /** Inbox paths (native files or cache keys) behind `files`, deleted by `releaseShared()`. */
  paths: string[]
}

/** The share waiting for the scanner, or null. */
export const pendingShare = shallowRef<SharedBatch | null>(null)

let draining: Promise<void> | null = null
// Paths already handed to clear() — a pull racing the delete mustn't
// resurrect them.
const released = new Set<string>()

/**
 * Whether opening the scanner for a share makes sense: true while signed
 * out (the guard parks it on /login?redirect=/scan), false for a member
 * without scan permission — the guard would bounce every push. Set by
 * `registerShareTarget()`; absent means always.
 */
type CanScan = () => Promise<boolean>
let canScan: CanScan = async () => true

async function drain(router: Router): Promise<void> {
  const box = inbox()
  const files = await box.list()
  const known = new Set(pendingShare.value?.paths ?? [])
  const fresh = files.filter((f) => !known.has(f.path) && !released.has(f.path))
  if (fresh.length === 0) return

  const loaded = await Promise.all(fresh.map((f) => box.load(f)))
  const unreadable = fresh.filter((_, i) => !loaded[i]).map((f) => f.path)
  if (unreadable.length > 0) void box.clear(unreadable).catch(() => {})
  const ok = fresh.filter((_, i) => loaded[i])
  if (ok.length === 0) return

  // A second share before the first was confirmed joins the same batch.
  const prev = pendingShare.value
  pendingShare.value = {
    files: [...(prev?.files ?? []), ...(loaded.filter(Boolean) as File[])],
    paths: [...(prev?.paths ?? []), ...ok.map((f) => f.path)],
  }
  // The auth guard parks a signed-out user on /login?redirect=/scan; the
  // batch is held here until the scanner mounts after sign-in.
  // A member without scan permission keeps the batch in memory (the
  // sign-out clear or the 7-day PWA expiry drops it) instead of being
  // bounced off /scan on every boot.
  if (router.currentRoute.value.name !== 'scan' && (await canScan())) void router.push({ name: 'scan' })
}

/** One serialized pull from the inbox; resolves when it is done (never rejects). */
export function checkShares(router: Router): Promise<void> {
  // Serialized: boot, resume and the plugin nudge often fire together.
  draining = (draining ?? Promise.resolve())
    .then(() => drain(router))
    .catch((err) => console.warn('[shareTarget] drain failed', err))
  return draining
}

/** The scanner took (or discarded) the batch — drop it and its stored files. */
export function releaseShared(): void {
  const batch = pendingShare.value
  pendingShare.value = null
  if (!batch) return
  batch.paths.forEach((p) => released.add(p))
  void inbox()
    .clear(batch.paths)
    .catch((err) => console.warn('[shareTarget] clear failed', err))
}

/**
 * Explicit sign-out: drop the waiting batch AND everything still in the
 * inbox, so a share never outlives the account it was meant for.
 */
export async function discardAllShares(): Promise<void> {
  pendingShare.value = null
  try {
    const box = inbox()
    const paths = (await box.list()).map((f) => f.path)
    paths.forEach((p) => released.add(p))
    if (paths.length > 0) await box.clear(paths)
  } catch (err) {
    console.warn('[shareTarget] discard failed', err)
  }
}

export function registerShareTarget(router: Router, opts: { canScan?: CanScan } = {}): void {
  if (opts.canScan) canScan = opts.canScan
  if (!Capacitor.isNativePlatform()) {
    // PWA: every share is a fresh navigation (the service worker 303s the
    // share POST to /scan), so one pull at boot catches it. No Cache
    // Storage → listWebShares() is empty.
    void checkShares(router)
    return
  }
  // Listener first, then the first pull: a share copied in between is
  // caught by one or the other (docs/share-target.md).
  void ShareTarget.addListener('shareReceived', () => void checkShares(router)).then(() => checkShares(router))
  void App.addListener('resume', () => void checkShares(router))
}
