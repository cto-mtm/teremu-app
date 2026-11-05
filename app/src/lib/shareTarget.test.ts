import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Router } from 'vue-router'
import type { InboxItem } from './shareTarget'

// The share bridge: an inbox — the PWA's Cache Storage (lib/webShareInbox,
// mocked here) or the native plugin (mocked registerPlugin) → pendingShare
// → the scanner → releaseShared() clears it.

const native = vi.hoisted(() => ({
  on: false,
  files: [] as { path: string; name: string; mimeType: string }[],
  clear: vi.fn(async (_opts: { paths: string[] }) => undefined),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => native.on, convertFileSrc: (p: string) => `native:${p}` },
  registerPlugin: () => ({
    getPending: async () => ({ files: native.files }),
    clear: (opts: { paths: string[] }) => native.clear(opts),
    addListener: async () => ({ remove: async () => undefined }),
  }),
}))
vi.mock('@capacitor/app', () => ({ App: { addListener: vi.fn() } }))

const store = new Map<string, { item: InboxItem; body: string | null }>()
const clearWebShares = vi.fn(async (paths: string[]) => {
  paths.forEach((p) => store.delete(p))
})
vi.mock('./webShareInbox', () => ({
  listWebShares: async () => [...store.values()].map((v) => v.item),
  loadWebShare: async (item: InboxItem) => {
    const v = store.get(item.path)
    return v && v.body !== null ? new File([v.body], item.name, { type: item.mimeType }) : null
  },
  clearWebShares: (paths: string[]) => clearWebShares(paths),
}))

function put(path: string, name: string, mimeType: string, body: string | null = 'x'): void {
  store.set(path, { item: { path, name, mimeType }, body })
}

function fakeRouter(current = 'dashboard'): Router & { push: ReturnType<typeof vi.fn> } {
  return {
    currentRoute: { value: { name: current } },
    push: vi.fn(async () => undefined),
  } as unknown as Router & { push: ReturnType<typeof vi.fn> }
}

async function freshModule() {
  vi.resetModules()
  return import('./shareTarget')
}

beforeEach(() => {
  store.clear()
  clearWebShares.mockClear()
  native.on = false
  native.files = []
  native.clear.mockClear()
})

describe('web share target → pendingShare', () => {
  it('turns stored shares into one pending batch, in order, and opens the scanner', async () => {
    put('/__share-inbox/1-000-a.jpg', 'a.jpg', 'image/jpeg')
    put('/__share-inbox/1-001-b.pdf', 'b.pdf', 'application/pdf')
    const { checkShares, pendingShare } = await freshModule()
    const router = fakeRouter()

    await checkShares(router)

    expect(pendingShare.value?.files.map((f) => [f.name, f.type])).toEqual([
      ['a.jpg', 'image/jpeg'],
      ['b.pdf', 'application/pdf'],
    ])
    expect(pendingShare.value?.paths).toEqual(['/__share-inbox/1-000-a.jpg', '/__share-inbox/1-001-b.pdf'])
    expect(router.push).toHaveBeenCalledWith({ name: 'scan' })
  })

  it('does nothing when the inbox is empty', async () => {
    const { checkShares, pendingShare } = await freshModule()
    const router = fakeRouter()
    await checkShares(router)
    expect(pendingShare.value).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
  })

  it('does not navigate when already on the scanner', async () => {
    put('/__share-inbox/1-000-a.jpg', 'a.jpg', 'image/jpeg')
    const { checkShares, pendingShare } = await freshModule()
    const router = fakeRouter('scan')
    await checkShares(router)
    expect(pendingShare.value?.files).toHaveLength(1)
    expect(router.push).not.toHaveBeenCalled()
  })

  it('joins a second share to the waiting batch without duplicating the first', async () => {
    put('/__share-inbox/1-000-a.jpg', 'a.jpg', 'image/jpeg')
    const { checkShares, pendingShare } = await freshModule()
    const router = fakeRouter()
    await checkShares(router)
    put('/__share-inbox/2-000-c.jpg', 'c.jpg', 'image/jpeg')
    await checkShares(router)
    expect(pendingShare.value?.files.map((f) => f.name)).toEqual(['a.jpg', 'c.jpg'])
  })

  it('drops unreadable entries from the store', async () => {
    put('/__share-inbox/1-000-a.jpg', 'a.jpg', 'image/jpeg')
    // Listed but unreadable (e.g. evicted between keys() and match()).
    const ghost = '/__share-inbox/1-001-ghost.jpg'
    put(ghost, 'ghost.jpg', 'image/jpeg', null)
    const { checkShares, pendingShare } = await freshModule()
    await checkShares(fakeRouter())
    expect(pendingShare.value?.paths).toEqual(['/__share-inbox/1-000-a.jpg'])
    expect(clearWebShares).toHaveBeenCalledWith([ghost])
  })

  it('releaseShared() clears the batch and its stored files, and a racing pull cannot resurrect them', async () => {
    put('/__share-inbox/1-000-a.jpg', 'a.jpg', 'image/jpeg')
    const { checkShares, pendingShare, releaseShared } = await freshModule()
    const router = fakeRouter()
    await checkShares(router)

    // Delete not yet applied when the next pull lists the store.
    clearWebShares.mockImplementationOnce(async () => {})
    releaseShared()
    expect(pendingShare.value).toBeNull()
    expect(clearWebShares).toHaveBeenCalledWith(['/__share-inbox/1-000-a.jpg'])

    await checkShares(router)
    expect(pendingShare.value).toBeNull()
  })
})

describe('opening the scanner', () => {
  it('keeps the batch but does not push /scan when the member lacks scan permission', async () => {
    put('/__share-inbox/1-000-a.jpg', 'a.jpg', 'image/jpeg')
    const { registerShareTarget, checkShares, pendingShare } = await freshModule()
    const router = fakeRouter()
    registerShareTarget(router, { canScan: async () => false })
    await checkShares(router)
    expect(pendingShare.value?.files).toHaveLength(1)
    expect(router.push).not.toHaveBeenCalled()
  })
})

describe('sign-out', () => {
  it('discardAllShares() drops the pending batch and empties the inbox', async () => {
    put('/__share-inbox/1-000-a.jpg', 'a.jpg', 'image/jpeg')
    const { checkShares, pendingShare, discardAllShares } = await freshModule()
    const router = fakeRouter()
    await checkShares(router)
    put('/__share-inbox/2-000-b.jpg', 'b.jpg', 'image/jpeg') // not pulled yet
    await discardAllShares()
    expect(pendingShare.value).toBeNull()
    expect(clearWebShares).toHaveBeenCalledWith(['/__share-inbox/1-000-a.jpg', '/__share-inbox/2-000-b.jpg'])
    expect(store.size).toBe(0)
  })
})

describe('native inbox → pendingShare', () => {
  it('pulls from the plugin, loads via convertFileSrc, and releaseShared() calls clear({ paths })', async () => {
    native.on = true
    native.files = [{ path: '/inbox/1-0-a.jpg', name: 'a.jpg', mimeType: 'image/jpeg' }]
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe('native:/inbox/1-0-a.jpg')
      return new Response('img', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const { checkShares, pendingShare, releaseShared } = await freshModule()
      const router = fakeRouter()
      await checkShares(router)
      expect(pendingShare.value?.files.map((f) => [f.name, f.type])).toEqual([['a.jpg', 'image/jpeg']])
      expect(pendingShare.value?.paths).toEqual(['/inbox/1-0-a.jpg'])
      expect(router.push).toHaveBeenCalledWith({ name: 'scan' })
      expect(clearWebShares).not.toHaveBeenCalled()

      releaseShared()
      expect(pendingShare.value).toBeNull()
      expect(native.clear).toHaveBeenCalledWith({ paths: ['/inbox/1-0-a.jpg'] })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
