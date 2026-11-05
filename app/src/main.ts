import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import { i18n } from './i18n'
import { registerNative } from './lib/native'
import { registerShareTarget } from './lib/shareTarget'
import { registerPwa } from './lib/pwa'
import { assistant } from '@mtmcya/assistant/vue'
import MenuItemProposalCard from './components/MenuItemProposalCard.vue'
import { API_BASE_URL } from './lib/api'
import { idToken } from './lib/firebase'
import { getActiveRid } from './lib/activeLocation'
import { screenDenied } from './lib/assistantAccess'
import { useAuthStore } from './stores/auth'
import { reloadOnce } from './lib/reloadOnce'
import { captureSignupSource } from './lib/signupSource'
import './assets/css/main.css'
import './assistant/theme.css'

// `?src=` from the website's CTA, before the router can rewrite the URL.
captureSignupSource()

const app = createApp(App)
app.use(createPinia())
app.use(router)
app.use(i18n)
// The shared MTM assistant (@mtmcya/assistant). Same identity + active
// location headers as apiFetch; the modal is mounted by AppShell.
app.use(assistant, {
  endpoint: `${API_BASE_URL}/assistant`,
  getIdToken: idToken,
  headers: (): Record<string, string> => {
    const rid = getActiveRid()
    return rid ? { 'X-Restaurant-Id': rid } : {}
  },
  router,
  locale: i18n.global.locale,
  // Currency is resolved server-side now (manifest.currency) and sent to
  // the modal via ClientMeta — no longer a client plugin option.
  title: 'Teremu',
  // A drafted dish/prep shows its recipe by name, not as JSON.
  cards: { proposeMenuItem: MenuItemProposalCard },
  // The openScreen handoff is one row for every screen (gated by app:read
  // only), so the app checks the member's own permissions before going:
  // otherwise the router would bounce them to another screen while the
  // chat says "opening your grocery list". lib/assistantAccess.ts is pure.
  navigate: (target) => {
    if (target.name !== 'screen') return
    const auth = useAuthStore()
    if (!screenDenied(target.params, { can: auth.can, role: auth.profile?.role })) return
    alert(i18n.global.t('assistant.noAccess'))
    return true
  },
  examples: {
    es: ['¿Qué platos tienen menos margen?', '¿A cuánto está el tomate?', 'Últimas facturas', 'Ventas de los últimos 30 días'],
    en: ['Which dishes have the lowest margin?', 'Latest invoices', 'Sales in the last 30 days'],
  },
})
app.mount('#app')

// A lazy chunk that no longer exists — a deploy since this tab loaded —
// fires this before the import rejects. Reload onto the new files once;
// if that just happened, let the error through (the router shows
// PageLoadError with a Retry button). The entry itself is covered by
// Hosting serving index.html with no-cache (firebase/firebase.json).
window.addEventListener('vite:preloadError', (event) => {
  if (reloadOnce()) event.preventDefault()
})

// Android hardware back button, no-op in the browser.
registerNative(router)
// Photos / PDFs shared into Teremu from other apps → the scanner (native inbox, or the PWA share target).
registerShareTarget(router, {
  // Signed out → yes (the guard parks the share on /login?redirect=/scan);
  // a member without scan permission → no, or every boot would bounce.
  canScan: async () => {
    const auth = useAuthStore()
    await auth.whenReady()
    if (!auth.user) return true
    await auth.whenProfile()
    return auth.can('scan')
  },
})
// Install offer + offline notice (src/lib/pwa.ts). Install bits no-op natively.
registerPwa()
