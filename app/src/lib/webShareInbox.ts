import type { InboxItem } from './shareTarget'

/**
 * The PWA's share inbox (docs/share-target.md, "Web"). The service worker
 * (public/sw.js) receives the manifest `share_target` POST and parks each
 * shared file in Cache Storage under `/__share-inbox/<ms>-<index>-<name>`;
 * this is the page side of that store. The names below must match sw.js.
 */

const SHARE_CACHE = 'teremu-share-inbox'
/** A share nobody confirmed in a week is dropped, not shown. */
export const SHARE_TTL_MS = 7 * 24 * 60 * 60 * 1000

const available = (): boolean => typeof caches !== 'undefined'

/** The `<ms>` stamp of a key, or null when it doesn't parse. */
function stampOf(url: string): number | null {
  const m = /\/__share-inbox\/(\d+)-/.exec(new URL(url, 'http://x').pathname)
  return m ? Number(m[1]) : null
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/**
 * Shared files waiting, in share order. Never creates the cache; deletes
 * entries older than `SHARE_TTL_MS` on the way.
 */
export async function listWebShares(now = Date.now()): Promise<InboxItem[]> {
  if (!available() || !(await caches.has(SHARE_CACHE))) return []
  const cache = await caches.open(SHARE_CACHE)
  const keys = await cache.keys()
  const expired = keys.filter((req) => {
    const stamp = stampOf(req.url)
    return stamp !== null && now - stamp > SHARE_TTL_MS
  })
  await Promise.all(expired.map((req) => cache.delete(req)))
  const items = await Promise.all(
    keys
      .filter((req) => !expired.includes(req))
      .map(async (req): Promise<InboxItem | null> => {
        const res = await cache.match(req)
        if (!res) return null
        const raw = res.headers.get('X-File-Name')
        const last = new URL(req.url, 'http://x').pathname.split('/').pop() ?? ''
        const name = decode(raw ?? last.replace(/^\d+-\d+-/, '')) || 'shared'
        return { path: req.url, name, mimeType: res.headers.get('Content-Type') ?? '' }
      }),
  )
  return items.filter((i): i is InboxItem => i !== null).sort((a, b) => a.path.localeCompare(b.path))
}

export async function loadWebShare(item: InboxItem): Promise<File | null> {
  try {
    const res = await (await caches.open(SHARE_CACHE)).match(item.path)
    if (!res) return null
    const blob = await res.blob()
    return new File([blob], item.name, { type: item.mimeType || blob.type })
  } catch {
    return null
  }
}

export async function clearWebShares(paths: string[]): Promise<void> {
  if (!available() || !(await caches.has(SHARE_CACHE))) return
  const cache = await caches.open(SHARE_CACHE)
  await Promise.all(paths.map((p) => cache.delete(p)))
}
