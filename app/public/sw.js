// Teremu service worker — deliberately minimal. It exists so the browser
// treats Teremu as an installable app, and for ONE route: the Web Share
// Target (docs/share-target.md). It caches no app files: every other
// request falls through untouched (no respondWith), so it goes to the
// network exactly as without a worker. Teremu is online-only: when
// offline the app shows a notice instead (src/lib/pwa.ts). Don't add
// caching here without a plan for stale deploys.
//
// Share target: the manifest's `share_target` POSTs the shared photos /
// PDFs here as multipart `files`. We park them in Cache Storage (the
// "share inbox", read by src/lib/webShareInbox.ts — keep the names in
// sync) and 303 to the scanner, which shows its confirm card. Nothing is
// uploaded from here; the scanner's own ingest() does that.

const SHARE_ACTION = '/share-target'
const SHARE_CACHE = 'teremu-share-inbox'
const SHARE_PREFIX = '/__share-inbox/'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'POST') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin || url.pathname !== SHARE_ACTION) return
  event.respondWith(receiveShare(req))
})

function accepted(file) {
  return (
    file.size > 0 &&
    (file.type.startsWith('image/') || file.type === 'application/pdf' || /\.pdf$/i.test(file.name))
  )
}

async function receiveShare(req) {
  try {
    const form = await req.formData()
    const files = form.getAll('files').filter((f) => typeof f !== 'string' && accepted(f))
    if (files.length > 0) {
      const cache = await caches.open(SHARE_CACHE)
      const stamp = Date.now()
      await Promise.all(
        files.map((file, i) => {
          const name = file.name || `shared-${i + 1}`
          // `<ms>-<index>-<name>`: sorted keys keep share order, like the
          // native inbox.
          const key = `${SHARE_PREFIX}${stamp}-${String(i).padStart(3, '0')}-${encodeURIComponent(name)}`
          return cache.put(
            key,
            new Response(file, {
              headers: {
                'Content-Type': file.type || 'application/octet-stream',
                'X-File-Name': encodeURIComponent(name),
              },
            }),
          )
        }),
      )
    }
  } catch (err) {
    // A broken share still lands on the scanner rather than an error page.
    console.warn('[sw] share target failed', err)
  }
  return Response.redirect(new URL('./scan', self.registration.scope).href, 303)
}
