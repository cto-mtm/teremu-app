import { defineAsyncComponent, h, nextTick, type Component } from 'vue'
import { createRouter, createWebHistory, START_LOCATION } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import PageLoader from '../components/PageLoader.vue'
import PageLoadError from '../components/PageLoadError.vue'
import { track } from '../lib/analytics'

// ── Pages: navigate first, load after ───────────────────────────
// A plain lazy route (`component: () => import(...)`) makes vue-router
// download the page's code BEFORE committing the navigation — the click
// just hangs until it arrives. As an async component the route commits
// on click and the page shows a skeleton while its code loads (only if
// that takes >150 ms). Every page's code is also prefetched once the app
// is idle (below), so in practice the skeleton rarely appears.
// If the code can't load — after a deploy, the hashed files an open tab
// was built against are gone — one retry, then PageLoadError reloads the
// app onto the new files (once) instead of leaving a blank page.
const loaders: (() => Promise<unknown>)[] = []
const loaderOf = new WeakMap<Component, () => Promise<unknown>>()
function page(loader: () => Promise<{ default: Component }>): Component {
  loaders.push(loader)
  const component = defineAsyncComponent({
    loader,
    loadingComponent: () => h(PageLoader, { cards: 0, lines: 4 }),
    delay: 150,
    errorComponent: PageLoadError,
    onError: (_err, retry, fail, attempts) => (attempts <= 1 ? retry() : fail()),
  })
  loaderOf.set(component, loader)
  return component
}

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'pulse', component: page(() => import('../pages/PulsePage.vue')) },
    // The assistant's openScreen handoff builds `/{screen}` from one
    // placeholder; these two screens live elsewhere. Query params survive.
    { path: '/pulse', redirect: (to) => ({ path: '/', query: to.query }) },
    { path: '/setup', redirect: (to) => ({ path: '/setup/restaurant', query: to.query }) },
    { path: '/login', name: 'login', component: page(() => import('../pages/LoginPage.vue')) },
    { path: '/scan', name: 'scan', component: page(() => import('../pages/ScanPage.vue')) },
    // "Import your documents" (#14): a batch through the scanner's upload.
    { path: '/import', name: 'import', component: page(() => import('../pages/ImportPage.vue')) },
    // Bank statements (docs/bank-feeds.md): reconciliation only, no nav tab —
    // reached from the Pulse banner, Settings and the scanner.
    { path: '/bank', name: 'bank', component: page(() => import('../pages/BankPage.vue')) },
    { path: '/triage', name: 'triage', component: page(() => import('../pages/TriagePage.vue')) },
    { path: '/triage/:id', name: 'triage-detail', component: page(() => import('../pages/TriageDetailPage.vue')) },
    { path: '/menu', name: 'menu', component: page(() => import('../pages/MenuPage.vue')) },
    { path: '/menu/:id', name: 'dish-detail', component: page(() => import('../pages/DishDetailPage.vue')) },
    { path: '/pantry', name: 'pantry', component: page(() => import('../pages/PantryPage.vue')) },
    { path: '/pantry/:id', name: 'ingredient-detail', component: page(() => import('../pages/IngredientDetailPage.vue')) },
    { path: '/vendors', name: 'vendors', component: page(() => import('../pages/VendorsPage.vue')) },
    { path: '/vendors/:key', name: 'vendor-detail', component: page(() => import('../pages/VendorDetailPage.vue')) },
    { path: '/settings', name: 'settings', component: page(() => import('../pages/SettingsPage.vue')) },
    { path: '/integrations/:provider', name: 'pos-links', component: page(() => import('../pages/PosLinksPage.vue')) },
    { path: '/pricing', name: 'pricing', component: page(() => import('../pages/PricingPage.vue')) },
    // Find-your-restaurant first run (docs/restaurant-listing.md). Owners
    // only (guard below).
    { path: '/setup/restaurant', name: 'restaurant-setup', component: page(() => import('../pages/RestaurantSetupPage.vue')) },
    // Public legal pages (docs/us-market-readiness.md A2): Google's OAuth
    // review, the app stores and the consent screens all link here, so the
    // guard below lets signed-out visitors in.
    { path: '/privacy', name: 'privacy', component: page(() => import('../pages/LegalPage.vue')), props: { doc: 'privacy' } },
    { path: '/terms', name: 'terms', component: page(() => import('../pages/LegalPage.vue')), props: { doc: 'terms' } },
    // Catch-all 404. Required because Firebase Hosting rewrites every URL
    // to index.html — without this, typos render an empty RouterView.
    { path: '/:pathMatch(.*)*', name: 'not-found', component: page(() => import('../pages/NotFoundPage.vue')) },
  ],
  // A new page starts at the top; a same-path navigation (a query cleared
  // after a deep link, a tab mirrored into the URL) keeps the position.
  scrollBehavior: (to, from) => (to.path === from.path ? false : { top: 0 }),
})

// ── AUTH + PERMISSION GUARD ─────────────────────────────────────
// Waits for auth state AND the membership profile, keeps signed-out
// visitors on /login, and routes members only where their granular
// perms allow (falling back to the first area they CAN see).
import type { PermArea, PermLevel } from '../lib/types'

// Exported so the location-switch action (stores/location.ts) can reuse
// the exact same rules to redirect when a switch lands on a location
// where the caller's (possibly different) perms no longer permit the
// current route — instead of duplicating this table.
export const REQUIRED: Record<string, [PermArea, PermLevel] | null> = {
  pulse: ['finance', 'read'],
  scan: ['scan', 'read'],
  import: ['scan', 'read'],
  bank: ['finance', 'read'],
  triage: ['triage', 'read'],
  'triage-detail': ['triage', 'read'],
  menu: ['menu', 'read'],
  'dish-detail': ['menu', 'read'],
  pantry: ['pantry', 'read'],
  'ingredient-detail': ['pantry', 'read'],
  vendors: ['vendors', 'read'],
  'vendor-detail': ['vendors', 'read'],
  settings: null,
  'pos-links': ['integrations', 'read'],
  pricing: null,
  'restaurant-setup': null, // owner-only — checked in the guard
  login: null,
  privacy: null,
  terms: null,
  'not-found': null,
}

/** Routes anyone can open, signed in or not. */
export const PUBLIC = new Set(['login', 'privacy', 'terms'])

export const FALLBACK_ORDER: { name: string; area: PermArea }[] = [
  { name: 'pulse', area: 'finance' },
  { name: 'triage', area: 'triage' },
  { name: 'scan', area: 'scan' },
  { name: 'menu', area: 'menu' },
  { name: 'pantry', area: 'pantry' },
  { name: 'vendors', area: 'vendors' },
]

/** Routes a pending first-run setup doesn't redirect away from. */
// pos-links is reached FROM Settings (POS catalog review) — trapping it
// would send a new location's owner back to setup mid-task.
export const SETUP_EXEMPT = new Set(['restaurant-setup', 'settings', 'pricing', 'pos-links', 'login', 'privacy', 'terms', 'not-found'])

router.beforeEach(async (to, from) => {
  // Cold load: start the landing page's code now, alongside the auth
  // restore and GET /me the guard waits on below — otherwise its download
  // only begins once the route commits, after both (a serial step on
  // every full page load, and the longest one on the Vite dev server,
  // which serves the page's module graph unbundled).
  if (from === START_LOCATION) {
    for (const record of to.matched) {
      const load = record.components?.default && loaderOf.get(record.components.default)
      if (load) void load().catch(() => {})
    }
  }
  const auth = useAuthStore()
  await auth.whenReady()
  if (!auth.user && !PUBLIC.has(String(to.name))) {
    if (import.meta.env.DEV) {
      console.warn('[router guard] → login (user is null), target was:', to.name)
    }
    return {
      name: 'login',
      query: to.fullPath !== '/' ? { redirect: to.fullPath } : {},
    }
  }
  if (auth.user && to.name === 'login') {
    return { name: 'pulse' }
  }
  if (auth.user) {
    await auth.whenProfile()
    // A new owner sets up their restaurant first (or skips it, once).
    // Settings and pricing stay reachable so nobody is ever trapped.
    if (auth.listingSetupPending && !SETUP_EXEMPT.has(String(to.name))) {
      return { name: 'restaurant-setup' }
    }
    if (to.name === 'restaurant-setup' && auth.profile?.role !== 'owner') {
      const allowed = FALLBACK_ORDER.find((f) => auth.can(f.area))
      return { name: allowed?.name ?? 'settings' }
    }
    const required = REQUIRED[String(to.name)] ?? null
    if (required && !auth.can(required[0], required[1])) {
      const allowed = FALLBACK_ORDER.find((f) => auth.can(f.area))
      if (allowed && allowed.name !== to.name) return { name: allowed.name }
      return { name: 'settings' }
    }
  }
})

// ── ANALYTICS ───────────────────────────────────────────────────
// One screen_view per settled navigation, by route NAME (never the path:
// ids in /menu/:id etc. would split every dish into its own screen).
router.afterEach((to, _from, failure) => {
  if (!failure && typeof to.name === 'string') track('screen_view', { screen_name: to.name })
})

// ── VIEW TRANSITION WRAPPER ─────────────────────────────────────
// Every navigation becomes a view transition when the browser
// supports it. Pages opt into specific effects purely via CSS in
// assets/css/transitions.css — this file never changes per-page.
// Never call document.startViewTransition anywhere else.
router.beforeResolve(async (_to, from) => {
  if (from === START_LOCATION) return            // initial load: no transition
  if (!document.startViewTransition) return      // unsupported: navigate plainly
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return

  return new Promise<void>((resolve) => {
    document.startViewTransition(async () => {
      // Resolving lets vue-router commit the route inside the snapshot;
      // the transition then stays open until the new page is in the DOM
      // (route committed + one render flush) — never on a fixed promise,
      // or the "new" snapshot can still be the old page. Capped, so a
      // stuck navigation can never freeze the screen.
      const committed = new Promise<void>((done) => {
        const off = router.afterEach(() => {
          off()
          done()
        })
      })
      resolve()
      await Promise.race([committed.then(() => nextTick()), new Promise((r) => setTimeout(r, 1000))])
    })
  })
})

// Warm every page's code in the background once the first screen is up,
// so later clicks never wait on the network.
router.isReady().then(() => {
  const warm = () => loaders.forEach((load) => void load().catch(() => {}))
  if ('requestIdleCallback' in window) requestIdleCallback(warm, { timeout: 4000 })
  else setTimeout(warm, 2000)
})

export default router
