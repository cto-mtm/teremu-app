<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter, RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useInvoicesStore } from '../stores/invoices'
import { useKitchenStore } from '../stores/kitchen'
import { useListingStore } from '../stores/listing'
import { useAuthStore } from '../stores/auth'
import { PUBLIC } from '../router'
import { AssistantModal, useAssistant } from '@mtmcya/assistant/vue'
import BootLoader from './BootLoader.vue'
import LocationSwitcher from './LocationSwitcher.vue'
import MobileLauncher from './MobileLauncher.vue'
import AppIcon from './AppIcon.vue'
import AppNotice from './AppNotice.vue'
import OnboardingWizard from './OnboardingWizard.vue'
import PwaBanners from './PwaBanners.vue'
import { useRange } from '../composables/useRange'
import { useAppNotice } from '../composables/useAppNotice'
import { useBrowserNotify } from '../composables/useBrowserNotify'
import { isNotifyMessage } from '../lib/browserNotify'
import logoColor from '../assets/logo-color.svg'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const invoicesStore = useInvoicesStore()
const kitchenStore = useKitchenStore()
const listingStore = useListingStore()
const authStore = useAuthStore()

// Chromeless routes: the scanner owns the viewport, login has no nav, and
// the public legal pages have none for a signed-out visitor.
const bare = computed(
  () => route.name === 'scan' || route.name === 'login' || (!authStore.user && PUBLIC.has(String(route.name))),
)
// Focused flows keep the nav but lose the phone FABs: the restaurant
// setup's sticky action bar sits exactly where they float.
const focused = computed(() => route.name === 'restaurant-setup')

// The app notice slot (docs/pos.md §The notice): at most one notice, the
// one useAppNotice picks — the POS products to confirm, else last month's
// bank statement. Not on chromeless or focused pages.
const {
  winner: noticeId,
  pos: posNotice,
  bank: bankNotice,
  lowStock: lowStockNotice,
  busy: noticeBusy,
  putOffPos,
  putOffBank,
  lowStockDone,
  lowStockLater,
} = useAppNotice(() => !!authStore.user && !bare.value && !focused.value)
const notice = computed(() =>
  noticeId.value === 'posPending'
    ? posNotice.value
    : noticeId.value === 'bankStatement'
      ? bankNotice.value
      : noticeId.value === 'lowStock'
        ? lowStockNotice.value
        : null,
)
// The POS notice's one way to put it off is its "Más tarde"; the bank
// reminder's are "Recordarme en 3 días" (secondary) and "Este mes no"; the
// low-stock one's are "Ya lo pedí" (secondary) and "Más tarde" (today).
function dismissNotice(): void {
  if (noticeId.value === 'posPending') void putOffPos()
  else if (noticeId.value === 'bankStatement') void putOffBank('dismiss')
  else if (noticeId.value === 'lowStock') lowStockLater()
}
function secondaryNotice(): void {
  if (noticeId.value === 'bankStatement') void putOffBank('snooze')
  else if (noticeId.value === 'lowStock') lowStockDone()
}

// Browser reminders (lib/browserNotify.ts): the notice in the slot is also
// raised as a system notification when the person is looking elsewhere, with
// its action and "later" as buttons. The service worker reports a click.
const browserNotify = useBrowserNotify()
function raiseNotice(): void {
  const n = notice.value
  if (!n) return
  void browserNotify.maybeRaise({
    id: n.id,
    title: n.title,
    body: n.body,
    url: n.to ? router.resolve(n.to).fullPath : '/',
    actionLabel: n.actionLabel,
    dismissLabel: n.dismissLabel,
  })
}
function onWorkerMessage(e: MessageEvent): void {
  if (!isNotifyMessage(e.data)) return
  if (e.data.type === 'teremu-notify-open') void router.push(e.data.url)
  // "Later" on a notification means what it means on the banner, if that notice is still the one showing.
  else if (e.data.id === noticeId.value) dismissNotice()
}
watch(notice, raiseNotice)
onMounted(() => {
  document.addEventListener('visibilitychange', raiseNotice)
  navigator.serviceWorker?.addEventListener('message', onWorkerMessage)
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', raiseNotice)
  navigator.serviceWorker?.removeEventListener('message', onWorkerMessage)
})
// Mobile: the sidebar is an off-canvas drawer toggled by the hamburger;
// from md up it's always visible and this flag is ignored.
const navOpen = ref(false)
watch(() => route.path, () => (navOpen.value = false))

// The shared assistant (@mtmcya/assistant): opened from its FAB (bottom-
// right on desktop, bottom-left on phones); the server scopes
// every tool by the member's perms. It keeps one
// conversation per person PER LOCATION, so a location switch resets the
// client state (and the keyed modal below remounts its transcript).
const assistant = useAssistant()
const assistantOpen = assistant.isOpen
watch(() => authStore.profile?.restaurantId, () => void assistant.reset())
// The menu-setup interview adds dishes and ingredients from the chat:
// pick those up when it closes (within the member's own perms flags).
watch(assistantOpen, (open) => {
  if (!open && dataScope.value) void kitchenStore.refresh(undefined, ['ingredients', 'menu'])
})

// Mobile launcher (full-screen hub). Auto-opens ONCE per app session on
// phones — the "land on the menu, then dive into pages" flow — then
// it's reopened on demand via the bottom-right FAB. sessionStorage (not
// localStorage) so it re-greets on a fresh launch but never nags across
// in-app navigations. Never on desktop (the sidebar is always visible),
// and it yields to the first-login onboarding tour: a brand-new user
// sees the tour, and the launcher waits for their next session / the FAB
// (checking onboarding's own localStorage key rather than its ref, which
// is declared below). Keyed on the profile's PRESENCE, not the object:
// every reloadProfile() swaps it, and once the tour has closed that would
// pop the launcher mid-session on the next currency/plan/locale save.
const launcherOpen = ref(false)
const LAUNCHER_SEEN = 'teremu-launcher-seen'
watch(
  () => [authStore.ready, authStore.user, !!authStore.profile] as const,
  ([ready, user, hasProfile]) => {
    if (!ready || !user || !hasProfile) return
    const isMobile = matchMedia('(max-width: 767px)').matches
    const onboardingPending = !localStorage.getItem(`teremu-onboarded:${user.uid}`)
    if (isMobile && !onboardingPending && !sessionStorage.getItem(LAUNCHER_SEEN)) {
      launcherOpen.value = true
      sessionStorage.setItem(LAUNCHER_SEEN, '1')
    }
  },
  { immediate: true },
)

// First-login tour: per DEVICE (localStorage, keyed by uid so shared
// tablets behave). Skipping counts as seen; closing it marks it seen.
// It waits for "find your restaurant" (docs/restaurant-listing.md): the
// tour makes more sense once the owner's own restaurant is in.
const onboardingOpen = ref(false)
const onboardingKey = (uid: string) => `teremu-onboarded:${uid}`
// Also not while the owner is still ON the setup page: finishing it marks
// setup done, and the tour must not cover the "¡Listo!" screen.
watch(
  () =>
    [authStore.profile, authStore.user, authStore.listingSetupPending, route.name, listingStore.handoff, bare.value] as const,
  ([profile, user, setupPending, routeName, handoff, isBare]) => {
    if (
      profile &&
      user &&
      !setupPending &&
      routeName !== 'restaurant-setup' &&
      // …nor over a chromeless page: the scanner owns the viewport (a
      // /scan link or shared file can be a new member's first screen).
      !isBare &&
      // …nor over the recipe wizard the setup hands off to (MenuPage).
      !handoff &&
      !localStorage.getItem(onboardingKey(user.uid))
    ) {
      onboardingOpen.value = true
    }
  },
  { immediate: true },
)
watch(onboardingOpen, (isOpen) => {
  if (!isOpen && authStore.user) {
    localStorage.setItem(onboardingKey(authStore.user.uid), '1')
  }
})

// Nav filtered by the member's granular perms (server enforces too).
const tabs = computed(() =>
  [
    { to: '/', label: t('shell.tab.pulse'), icon: 'pulse' as const, show: authStore.can('finance') },
    { to: '/scan', label: t('shell.tab.scan'), icon: 'scan' as const, show: authStore.can('scan') },
    { to: '/triage', label: t('shell.tab.triage'), icon: 'triage' as const, badge: invoicesStore.triageCount, show: authStore.can('triage') },
    { to: '/menu', label: t('shell.tab.menu'), icon: 'menu' as const, show: authStore.can('menu') },
    { to: '/pantry', label: t('shell.tab.pantry'), icon: 'pantry' as const, show: authStore.can('pantry') },
    { to: '/vendors', label: t('shell.tab.vendors'), icon: 'vendors' as const, show: authStore.can('vendors') },
  ].filter((tab) => tab.show),
)

// Section-aware active state so /triage/:id still highlights Triage.
const isActive = (to: string): boolean =>
  to === '/' ? route.path === '/' : route.path.startsWith(to)

// The chart range tabs (#9) need their whole window of invoices loaded:
// a range past the list's own 180 days (Year) widens what the store
// pages through. Registered before the data watcher so the first load
// already uses it. (Revenue and expenses always load 366 days.)
// Only once /me has landed: before it the plan is unknown, so a Free
// owner's stored Year range read as 366 days and widened the boot load
// past the 12 weeks that plan's charts show. 0 until then — this watcher
// is created before the data one, so on the profile's arrival it runs
// first, in the same flush, and the first load already has the window.
const { days: rangeDays } = useRange()
const loadDays = computed(() => (authStore.profile ? rangeDays.value : 0))
watch(loadDays, (days) => void invoicesStore.ensureDays(days), { immediate: true })

// Load the member's data when WHO/WHERE they are changes — the location,
// role or perms — and only hit endpoints they can read. Keyed on that
// scope rather than the profile object: /me returns a fresh object on
// every reloadProfile() (currency/plan/rename saves), and refetching
// every dataset — invoices alone ~220 KB — for a label change is waste.
const dataScope = computed(() => {
  const p = authStore.profile
  return authStore.ready && authStore.user && p ? `${p.restaurantId}|${p.role}|${JSON.stringify(p.perms)}` : null
})
watch(
  dataScope,
  (scope) => {
    if (!scope) return
    if (authStore.can('triage') || authStore.can('finance') || authStore.can('vendors')) {
      void invoicesStore.refresh()
    }
    void kitchenStore.refresh({
      ingredients: authStore.can('pantry') || authStore.can('menu') || authStore.can('triage'),
      menu: authStore.can('menu') || authStore.can('finance') || authStore.can('pantry'),
      revenue: authStore.can('finance'),
      expenses: authStore.can('finance') || authStore.can('vendors'),
      contacts: authStore.can('pantry') || authStore.can('vendors'),
    })
  },
  { immediate: true },
)

// Bounce to /login on sign-out (the route guard only runs on
// navigation, not on auth-state changes).
// The route is in the source too: on a cold load of a public page the
// first run happens before the router has resolved anything (no name
// yet), and that must not read as "a private page" — it re-runs once the
// route is known.
watch(
  () => [authStore.ready, authStore.user, route.name] as const,
  ([ready, user, name]) => {
    if (name == null) return
    if (ready && !user && !PUBLIC.has(String(name))) {
      if (import.meta.env.DEV) {
        console.warn('[AppShell] redirecting to login — user is null, current route:', route.name)
      }
      void router.replace({ name: 'login' })
    }
  },
  { immediate: true },
)
</script>

<template>
  <div class="flex min-h-screen">
    <!-- Mobile hamburger (md+ has the persistent sidebar instead) -->
    <button
      v-if="authStore.user && !bare"
      class="glass fixed top-3 left-3 z-30 flex h-10 w-10 items-center justify-center rounded-xl shadow-card md:hidden"
      :aria-label="t('shell.openNav')"
      @click="navOpen = true"
    >
      <svg viewBox="0 0 24 24" class="h-5 w-5 text-ink" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M4 6h16M4 12h16M4 18h16" />
      </svg>
    </button>

    <!-- Backdrop for the mobile drawer. Drawer + backdrop sit above the
         mobile FABs (z-55) and the install card (z-56), below the launcher
         and the assistant (z-60). -->
    <div
      v-if="navOpen"
      class="fixed inset-0 z-[57] bg-black/30 backdrop-blur-sm md:hidden"
      aria-hidden="true"
      @click="navOpen = false"
    />

    <!-- Left nav: off-canvas drawer on mobile, sticky sidebar from md up -->
    <aside
      v-if="authStore.user && !bare"
      class="pt-safe pb-safe glass fixed inset-y-0 left-0 z-[58] flex h-screen w-[280px] max-w-[85vw] shrink-0 flex-col border-y-0 border-l-0 transition-transform duration-200 md:sticky md:top-0 md:z-auto md:w-56 md:max-w-none md:translate-x-0"
      :class="navOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'"
    >
      <div class="flex items-center justify-between px-4 py-4 md:px-3 md:py-5">
        <RouterLink
          to="/"
          class="font-display flex items-center gap-2 text-lg font-extrabold tracking-tight"
        >
          <img :src="logoColor" alt="" aria-hidden="true" class="h-8 w-8 shrink-0" />
          <span><span class="text-gradient">Teremu</span><span class="text-ember">.</span></span>
        </RouterLink>
        <button
          class="flex h-8 w-8 items-center justify-center rounded-lg text-smoke hover:bg-gray-100 hover:text-ink md:hidden"
          :aria-label="t('shell.closeNav')"
          @click="navOpen = false"
        >
          <AppIcon name="x" class="h-5 w-5 shrink-0" />
        </button>
      </div>

      <LocationSwitcher v-if="authStore.profile" />

      <nav class="flex-1 space-y-1 px-3 md:px-2">
        <RouterLink
          v-for="tab in tabs"
          :key="tab.to"
          :to="tab.to"
          class="relative flex items-center gap-3 rounded-xl px-3 py-3 text-sm font-medium md:py-2.5"
          :class="isActive(tab.to) ? 'bg-ember-50 text-ember-700' : 'text-smoke hover:bg-gray-50 hover:text-ink'"
          :aria-label="tab.label"
        >
          <AppIcon :name="tab.icon" class="h-5 w-5 shrink-0" />
          <span>{{ tab.label }}</span>
          <span
            v-if="tab.badge"
            class="badge-count ml-auto"
          >
            {{ tab.badge }}
          </span>
        </RouterLink>
      </nav>

      <div class="space-y-1 px-3 pb-5 md:px-2 md:pb-4">
        <!-- The assistant is a FAB on every viewport (below), not a nav row. -->
        <RouterLink
          to="/settings"
          class="flex items-center gap-3 rounded-xl px-3 py-3 text-sm font-medium md:py-2.5"
          :class="isActive('/settings') ? 'bg-ember-50 text-ember-700' : 'text-smoke hover:bg-gray-50 hover:text-ink'"
          :aria-label="t('shell.settings')"
        >
          <AppIcon name="settings" class="h-5 w-5 shrink-0" />
          <span>{{ t('shell.settings') }}</span>
        </RouterLink>
      </div>
    </aside>

    <!-- pt-14 on mobile clears the floating hamburger -->
    <main :class="bare ? 'flex-1' : 'min-w-0 flex-1 px-4 pt-14 pb-6 md:px-8 md:py-6'">
      <!-- The auth guard holds navigation until the auth state is known,
           so the slot is empty during that first beat. -->
      <div v-if="!authStore.ready || (authStore.user && !authStore.profile)" class="hidden" />
      <div v-else :class="bare ? '' : 'mx-auto w-full max-w-4xl'">
        <!-- The notice slot: above the page, outside the routed view so it
             never moves on navigation (its own view-transition group keeps
             it out of the page cross-fade). One notice at a time: when
             the POS one is answered or put off, the bank one takes over
             (out-in, keyed by id). On phones it sits under the hamburger
             row (pt-14) and clears a status-bar inset taller than that. -->
        <Transition name="app-notice" mode="out-in">
          <div v-if="notice" :key="notice.id" class="app-notice-slot mb-4 md:mb-6">
            <AppNotice v-bind="notice" :busy="noticeBusy" @dismiss="dismissNotice" @secondary="secondaryNotice" />
          </div>
        </Transition>
        <slot />
      </div>
    </main>

    <!-- Full-screen loader shown right after login while the profile loads -->
    <BootLoader v-if="!authStore.ready || (authStore.user && !authStore.profile)" />

    <!-- Keyed on the active location: it reasons over one restaurant's
         data, so switching locations must remount it (fresh transcript)
         rather than carry the old one across (see multi-location-plan.md). -->
    <AssistantModal v-if="authStore.user" :key="authStore.profile?.restaurantId" />

    <!-- FABs. Phone: the assistant bottom-left (secondary: white, ember
         icon) and the launcher bottom-right (primary). Desktop (md+): the
         launcher is phone-only (the sidebar is the nav), so the assistant
         takes the bottom-right corner as the one primary FAB. Hidden on
         bare routes (the scanner owns the viewport) and focused flows
         (setup); the assistant one also steps aside while either overlay
         is up. -->
    <template v-if="authStore.user && authStore.profile && !bare && !focused">
      <button
        v-show="!launcherOpen && !assistantOpen"
        class="pb-safe fixed bottom-4 left-4 z-[55] flex h-14 w-14 items-center justify-center rounded-full border border-ember-200 bg-white text-ember-700 shadow-lg transition-transform active:scale-90 md:right-6 md:bottom-6 md:left-auto md:border-transparent md:bg-ember md:text-white"
        :aria-label="t('assistant.open')"
        @click="assistant.open()"
      >
        <AppIcon name="assistant" class="h-6 w-6 shrink-0" />
      </button>
      <button
        class="pb-safe fixed right-4 bottom-4 z-[55] flex h-14 w-14 items-center justify-center rounded-full bg-ember text-white shadow-lg transition-transform active:scale-90 md:hidden"
        :aria-label="t('shell.launcher.open')"
        @click="launcherOpen = true"
      >
        <svg viewBox="0 0 24 24" class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </svg>
      </button>
      <MobileLauncher v-model="launcherOpen" />
    </template>

    <OnboardingWizard v-if="authStore.user" v-model="onboardingOpen" />

    <!-- Offline notice (always) + "install the app" card (signed in, on a
         normal page, not over another overlay). -->
    <PwaBanners
      :installable="!!authStore.profile && !bare && !focused && !onboardingOpen && !launcherOpen && !assistantOpen"
    />
  </div>
</template>
