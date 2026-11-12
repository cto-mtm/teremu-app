<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { z } from 'zod'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { apiFetch } from '../lib/api'
import { track } from '../lib/analytics'
import { refreshPosData, summaryParts, type CatalogSummary } from '../lib/pos'
import { posError, type PosErrorAction } from '../lib/posErrors'
import {
  posConnectSchema,
  posIntegrationListSchema,
  posLocationListSchema,
  posOAuthResultSchema,
  posOrderSyncSchema,
  posSelectLocationSchema,
} from '../lib/schemas'
import { useAuthStore } from '../stores/auth'
import { useLocationStore } from '../stores/location'
import { useAppNotice } from '../composables/useAppNotice'
import BaseButton from './BaseButton.vue'
import AppIcon from './AppIcon.vue'

// POS connections (docs/pos.md): connect → pick the POS location that is
// this restaurant → review its products → disconnect. Provider-generic:
// it renders whatever GET /integrations lists. The provider's consent
// page is a full redirect; the API's OAuth callback brings the browser
// back here (?pos=complete&state&code) and this card finishes the flow.
type Integration = z.infer<typeof posIntegrationListSchema>[number]
type PosLocation = z.infer<typeof posLocationListSchema>[number]
type Message = { ok: boolean; text: string; action?: PosErrorAction; provider?: string }

const { t, d } = useI18n()
const auth = useAuthStore()
/** The app notice's count: re-read once a connect or disconnect changes it. */
const { refreshPos } = useAppNotice()
const location = useLocationStore()
const route = useRoute()
const router = useRouter()

const integrations = ref<Integration[]>([])
const locations = ref<Record<string, PosLocation[]>>({})
const picked = ref<Record<string, string>>({})
const picking = ref<Record<string, boolean>>({})
const busy = ref<string | null>(null)
const syncing = ref<string | null>(null)
const message = ref<Message | null>(null)
/** Just bound to a location: the "you're connected" card, with what the
 * first catalog pull found (null if that pull failed). */
const success = ref<Record<string, { summary: CatalogSummary | null }>>({})
/** "Sync now" is held until then (local clock, from the server's relative wait). */
const heldUntil = ref<Record<string, number>>({})
/** When the list was read: the server's relative times count from here. */
const loadedAt = ref(Date.now())
let unhold: ReturnType<typeof setTimeout> | undefined

const canEdit = computed(() => auth.can('integrations', 'edit'))
const onFreePlan = computed(() => auth.profile?.plan === 'free')

const RESULTS = ['connected', 'denied', 'forbidden', 'not_configured', 'invalid_state', 'failed'] as const

function fail(error: string, provider: string): void {
  const { code, action } = posError(error)
  message.value = { ok: false, text: t(`integrations.error.${code}`), action, provider }
}

const held = (i: Integration): boolean => heldUntil.value[i.provider] !== undefined

async function load(): Promise<void> {
  const res = await apiFetch('/integrations', undefined, posIntegrationListSchema)
  if (!res.ok) return
  integrations.value = res.data
  // Trust the server's hold; reload once it lifts so the button re-enables.
  clearTimeout(unhold)
  const now = Date.now()
  loadedAt.value = now
  const waits = res.data.flatMap((i) => (i.syncAvailableInMs !== null ? [[i.provider, i.syncAvailableInMs] as const] : []))
  heldUntil.value = Object.fromEntries(waits.map(([provider, ms]) => [provider, now + ms]))
  if (waits.length) unhold = setTimeout(() => void load(), Math.max(0, Math.min(...waits.map(([, ms]) => ms))))
  for (const i of res.data) {
    if (i.status === 'pending_location') void loadLocations(i.provider)
  }
}

async function loadLocations(provider: string): Promise<void> {
  const res = await apiFetch(`/integrations/${provider}/locations`, undefined, posLocationListSchema)
  if (!res.ok) {
    fail(res.error, provider)
    return
  }
  locations.value[provider] = res.data
  const current = integrations.value.find((i) => i.provider === provider)?.locationExternalId
  picked.value[provider] = current ?? res.data[0]?.externalId ?? ''
}

async function connect(provider: string): Promise<void> {
  busy.value = provider
  const res = await apiFetch(`/integrations/${provider}/connect`, { method: 'POST' }, posConnectSchema)
  if (res.ok) {
    window.location.href = res.data.url
    return
  }
  busy.value = null
  fail(res.error, provider)
}

async function startPicking(provider: string): Promise<void> {
  picking.value[provider] = true
  await loadLocations(provider)
}

async function saveLocation(provider: string): Promise<void> {
  busy.value = provider
  const res = await apiFetch(
    `/integrations/${provider}`,
    { method: 'PUT', body: JSON.stringify({ locationExternalId: picked.value[provider] }) },
    posSelectLocationSchema,
  )
  busy.value = null
  if (!res.ok) {
    fail(res.error, provider)
    return
  }
  picking.value[provider] = false
  message.value = null
  success.value[provider] = { summary: res.data.catalog }
  await Promise.all([load(), auth.reloadProfile()]) // may have filled base currency / timezone
  refreshPosData()
}

/** "Sincronizar ventas": pull sales now and rebuild the stale days. */
async function syncSales(provider: string): Promise<void> {
  syncing.value = provider
  message.value = null
  const res = await apiFetch(`/integrations/${provider}/orders/sync`, { method: 'POST' }, posOrderSyncSchema)
  syncing.value = null
  if (res.ok) {
    message.value = {
      ok: true,
      text: res.data.caughtUp ? t('integrations.salesDone', res.data.stored) : t('integrations.salesPartial'),
    }
    refreshPosData()
  } else {
    fail(res.error, provider)
  }
  await load() // last sync time, and when the next one is allowed
}

async function disconnect(provider: string): Promise<void> {
  if (!confirm(t('integrations.confirmDisconnect'))) return
  busy.value = provider
  const res = await apiFetch(`/integrations/${provider}`, { method: 'DELETE' })
  busy.value = null
  if (res.ok) {
    delete success.value[provider]
    // Nothing left to confirm: the app notice goes.
    await Promise.all([load(), refreshPos()])
  } else fail(res.error, provider)
}

function showResult(value: unknown): void {
  const result = RESULTS.find((r) => r === value)
  if (result) message.value = { ok: result === 'connected', text: t(`integrations.result.${result}`) }
}

/** Back from the provider: the API callback handed us `state` + `code`;
 * we finish as the signed-in user, which is what proves it's the same
 * person who started the connection (a forwarded link can't). */
async function completeOAuth(state: string, code: string): Promise<{ catalog: CatalogSummary | null } | null> {
  const res = await apiFetch(
    '/integrations/oauth',
    { method: 'POST', body: JSON.stringify({ state, code }) },
    posOAuthResultSchema,
  )
  showResult(res.ok ? res.data.result : 'failed')
  if (res.ok && res.data.result === 'connected') track('pos_connected')
  // Started from another of the user's locations — show it where it landed.
  if (res.ok && res.data.rid && res.data.rid !== auth.profile?.restaurantId) {
    await location.switchLocation(res.data.rid)
  }
  // `catalog` present: the connect also bound the only location.
  return res.ok && res.data.result === 'connected' && res.data.catalog !== undefined
    ? { catalog: res.data.catalog }
    : null
}

onMounted(async () => {
  const { pos, state, code } = route.query
  if (pos) void router.replace({ query: {} }) // the code must not linger in the URL
  let bound: { catalog: CatalogSummary | null } | null = null
  if (pos === 'complete' && typeof state === 'string' && typeof code === 'string') {
    bound = await completeOAuth(state, code)
  } else {
    showResult(pos)
  }
  await load()
  // A single-location merchant is bound during the connect itself: no
  // picker, so this is where it lands — same success card.
  const active = bound && integrations.value.find((i) => i.status === 'active')
  if (bound && active) {
    message.value = null
    success.value[active.provider] = { summary: bound.catalog }
    refreshPosData()
    void refreshPos() // what the import asks: the app notice
  }
})

onUnmounted(() => clearTimeout(unhold))
</script>

<template>
  <div class="card space-y-3">
    <div class="text-sm font-semibold">{{ t('integrations.title') }}</div>
    <p class="text-xs text-smoke">{{ t('integrations.desc') }}</p>
    <div v-if="message" class="flex flex-wrap items-center gap-2" role="status">
      <span :class="message.ok ? 'chip-down' : 'chip-up'" class="inline-block">{{ message.text }}</span>
      <BaseButton
        v-if="message.action === 'reconnect' && message.provider && canEdit"
        variant="ghost"
        :disabled="busy === message.provider"
        @click="connect(message.provider)"
      >
        {{ t('integrations.reconnect') }}
      </BaseButton>
      <RouterLink
        v-else-if="message.action === 'upgrade'"
        to="/pricing"
        class="text-xs font-medium text-ember-700 hover:underline"
      >
        {{ t('pricing.seePlans') }}
      </RouterLink>
    </div>

    <div
      v-for="i in integrations"
      :key="i.provider"
      class="space-y-2 rounded-xl border border-gray-100 p-3"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="text-sm font-medium">{{ t('integrations.provider.' + i.provider) }}</div>
        <span :class="i.status === 'active' ? 'chip-down' : i.status === 'needs_reauth' ? 'chip-up' : 'text-xs text-smoke'">
          {{ t('integrations.status.' + i.status) }}
        </span>
      </div>

      <p v-if="!i.available" class="text-xs text-smoke">{{ t('integrations.unavailable') }}</p>

      <template v-else>
        <p v-if="onFreePlan" class="text-xs text-smoke">
          {{ t('integrations.freeCap') }}
          <RouterLink to="/pricing" class="font-medium text-ember-700 hover:underline">{{ t('pricing.seePlans') }}</RouterLink>
        </p>
        <p v-if="i.status === 'needs_reauth'" class="text-xs text-coral-600">{{ t('integrations.reauthHint') }}</p>

        <!-- Just connected: say so, with what the first catalog pull found -->
        <div
          v-if="i.status === 'active' && success[i.provider]"
          class="space-y-2 rounded-xl border border-herb/60 bg-herb-50 p-3"
          data-testid="pos-success"
          role="status"
        >
          <p class="text-sm font-semibold text-herb-700">
            <AppIcon name="check" class="icon-inline" /> {{ t('integrations.success.title', { provider: t('integrations.provider.' + i.provider), location: i.locationName ?? '' }) }}
          </p>
          <p class="text-xs">
            {{
              success[i.provider]!.summary && success[i.provider]!.summary!.items > 0
                ? t('integrations.success.catalog', summaryParts(t, success[i.provider]!.summary!))
                : t('integrations.success.catalogEmpty')
            }}
          </p>
          <p class="text-xs">
            {{ i.backfilling ? t('integrations.success.salesImporting') : t('integrations.success.salesDone') }}
          </p>
          <div class="flex flex-wrap items-center gap-2">
            <RouterLink :to="{ name: 'pos-links', params: { provider: i.provider } }" class="btn-primary">
              {{ t('integrations.success.review') }}
            </RouterLink>
            <BaseButton variant="ghost" @click="delete success[i.provider]">{{ t('integrations.success.dismiss') }}</BaseButton>
          </div>
        </div>

        <p v-if="i.status === 'active' && i.locationName" class="text-xs">
          {{ t('integrations.connectedTo', { name: i.locationName }) }}
        </p>

        <!-- Sales: when they last arrived, and "sync now" -->
        <template v-if="i.status === 'active'">
          <p class="text-xs text-smoke">
            {{
              i.lastSyncAt
                ? t('integrations.salesSynced', { date: d(new Date(i.lastSyncAt), 'dateTime') })
                : t('integrations.salesNever')
            }}
          </p>
          <!-- Free pulls sales once each morning: say when -->
          <p v-if="i.salesSync === 'daily' && i.nextSyncInMs !== null && !i.backfilling" class="text-xs text-smoke">
            {{ t('integrations.salesNext', { date: d(new Date(loadedAt + i.nextSyncInMs), 'dateTime') }) }}
          </p>
          <div v-if="canEdit" class="flex flex-wrap items-center gap-2">
            <BaseButton
              variant="ghost"
              :disabled="syncing === i.provider || held(i)"
              @click="syncSales(i.provider)"
            >
              {{ syncing === i.provider ? t('integrations.syncingSales') : t('integrations.syncNow') }}
            </BaseButton>
            <!-- Only Free is ever held (1 manual sync a day); the cap note above links to the plans -->
            <span v-if="held(i)" class="text-xs text-smoke">
              {{ t('integrations.syncHeld', { date: d(new Date(heldUntil[i.provider]!), 'dateTime') }) }}
            </span>
          </div>
        </template>

        <RouterLink
          v-if="i.status === 'active'"
          :to="{ name: 'pos-links', params: { provider: i.provider } }"
          class="inline-block text-xs font-medium text-ember-700 hover:underline"
          :aria-label="i.pendingLinks > 0 ? t('integrations.reviewPending', { n: i.pendingLinks }) : undefined"
        >
          {{ t('integrations.review') }}
          <!-- What it asks (the app notice's count): products + sections to confirm -->
          <span
            v-if="i.pendingLinks > 0"
            class="badge-count ml-1 align-middle"
            data-testid="pos-pending-badge"
            aria-hidden="true"
          >
            {{ i.pendingLinks }}
          </span>
        </RouterLink>

        <!-- Location picker: required after connecting, optional to change later -->
        <div
          v-if="canEdit && (i.status === 'pending_location' || picking[i.provider]) && locations[i.provider]"
          class="space-y-1"
        >
          <p class="text-xs text-smoke">{{ t('integrations.locationHint') }}</p>
          <div class="flex flex-wrap items-center gap-2">
            <select v-model="picked[i.provider]" class="input w-auto" :aria-label="t('integrations.location')">
              <option v-for="loc in locations[i.provider]" :key="loc.externalId" :value="loc.externalId">
                {{ loc.name }} ({{ loc.currency }})
              </option>
            </select>
            <BaseButton :disabled="busy === i.provider || !picked[i.provider]" @click="saveLocation(i.provider)">
              {{ busy === i.provider ? t('common.action.saving') : t('common.action.save') }}
            </BaseButton>
          </div>
        </div>

        <div v-if="canEdit" class="flex flex-wrap items-center gap-2">
          <template v-if="i.status === 'not_connected' || i.status === 'disconnected' || i.status === 'needs_reauth'">
            <BaseButton :disabled="busy === i.provider" @click="connect(i.provider)">
              {{
                busy === i.provider
                  ? t('integrations.connecting')
                  : i.status === 'needs_reauth'
                    ? t('integrations.reconnect')
                    : t('integrations.connect')
              }}
            </BaseButton>
          </template>
          <BaseButton
            v-if="i.status === 'active' && !picking[i.provider]"
            variant="ghost"
            :disabled="busy === i.provider"
            @click="startPicking(i.provider)"
          >
            {{ t('integrations.changeLocation') }}
          </BaseButton>
          <BaseButton
            v-if="i.status === 'active' || i.status === 'pending_location' || i.status === 'needs_reauth'"
            variant="ghost"
            :disabled="busy === i.provider"
            @click="disconnect(i.provider)"
          >
            {{ t('integrations.disconnect') }}
          </BaseButton>
        </div>
      </template>
    </div>
  </div>
</template>
