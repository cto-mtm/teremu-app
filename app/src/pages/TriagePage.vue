<script lang="ts">
import { ref } from 'vue'
import type { z } from 'zod'
import { emailStatusSchema } from '../lib/schemas'

type EmailStatus = z.infer<typeof emailStatusSchema>

// The waiting-invoices banner, once dismissed, stays away for the rest of
// the app session (module scope: survives leaving Triage, not a reload).
const waitingDismissed = ref(false)

// The empty queue's email prompt asks GET /email once per location and
// app session — not on every empty render.
const inboxStatus = new Map<string, Promise<EmailStatus | null>>()
</script>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useInvoicesStore } from '../stores/invoices'
import { useKitchenStore } from '../stores/kitchen'
import { useAuthStore } from '../stores/auth'
import { reconcileDeliveryNotes, reconciliationCandidates, type ReconciliationRow } from '../lib/domain'
import type { Invoice } from '../lib/types'
import InvoiceCard from '../components/InvoiceCard.vue'
import PageLoader from '../components/PageLoader.vue'
import UpgradeNotice from '../components/UpgradeNotice.vue'
import WaitingInvoiceRow from '../components/WaitingInvoiceRow.vue'
import BaseButton from '../components/BaseButton.vue'
import { useEmailConnect } from '../composables/useEmailConnect'
import { useEmailWaiting } from '../composables/useEmailWaiting'
import { apiFetch } from '../lib/api'
import { upgradeFrom } from '../lib/plans'
import { approvableAsIs } from '../lib/batchImport'
import CurrencyConfirmSheet from '../components/CurrencyConfirmSheet.vue'
import { DEFAULT_CURRENCY } from '../lib/schemas'

const { t, n, d } = useI18n()
const store = useInvoicesStore()
const kitchen = useKitchenStore()
const auth = useAuthStore()
const canEdit = computed(() => auth.can('triage', 'edit'))
const showInfo = ref(false)

// Invoices the scan meter holds in the inbox (GET /me): shown here, where
// they would land, with the way to let them in. Not on the top plan.
const emailWaiting = computed(() =>
  upgradeFrom(auth.profile?.plan ?? 'free') && !waitingDismissed.value ? (auth.profile?.emailWaiting ?? 0) : 0,
)
// Which invoices, by name: the banner lists them and the first three sit
// at the top of the queue as locked ghost cards.
const waiting = useEmailWaiting(() => emailWaiting.value > 0)
const ghosts = computed(() => (emailWaiting.value > 0 ? (waiting.value?.items.slice(0, 3) ?? []) : []))
/** A ghost card is not an invoice: the owner goes to the plans, anyone
 * else to the banner that explains it. */
const router = useRouter()
function openWaiting(): void {
  if (auth.profile?.role === 'owner') void router.push({ path: '/pricing', query: { reason: 'email_quota' } })
  else document.getElementById('waiting-banner')?.scrollIntoView({ block: 'center' })
}

// An empty queue invites the owner to connect an inbox — or, when one is
// being checked, says the invoices are on their way. Only once the app
// may advertise email import (Gmail verified) and for someone who may
// connect one.
const emailPrompt = ref<{ provider: string } | 'working' | null>(null)
const { busy: emailBusy, connect: connectEmail } = useEmailConnect()
const emailFailed = ref(false)
watch(
  () => store.loaded && !store.loading && store.pending.length === 0 && Boolean(auth.profile?.features.emailImport) && auth.can('integrations', 'edit'),
  async (empty) => {
    const rid = auth.profile?.restaurantId
    if (!empty || !rid) return
    if (!inboxStatus.has(rid)) {
      inboxStatus.set(rid, apiFetch('/email', undefined, emailStatusSchema).then((res) => (res.ok ? res.data : null)))
    }
    const status = await inboxStatus.get(rid)
    if (!status) return
    const provider = status.providers.find((p) => p.available)?.provider
    if (!status.inboxes.length) emailPrompt.value = provider ? { provider } : null
    else emailPrompt.value = status.inboxes.some((i) => i.working) ? 'working' : null
  },
  { immediate: true },
)
async function onConnectEmail(provider: string): Promise<void> {
  emailFailed.value = (await connectEmail(provider)) !== null
}

// Albarán ↔ factura pairing: automatic from scans, manually resolvable.
// The pantry prices value unpriced albarán lines, the way Pulse does.
const reconciliation = computed(() => reconcileDeliveryNotes(store.invoices, kitchen.ingredientMap))

// Link options for every row, computed once per data change — not per
// render (each call filters + sorts every invoice). The matcher's near
// miss leads the list. Matched rows get the list too: a wrong automatic
// pair is corrected the same way, and that correction is the gap data.
const candidatesByNote = computed(
  () =>
    new Map(
      reconciliation.value.map((row) => [
        row.note.id,
        reconciliationCandidates(store.invoices, row.note, row.nearMiss?.invoice.id).filter((c) => c.id !== row.match?.id),
      ]),
    ),
)
const nearMissGap = (row: ReconciliationRow): string =>
  n(Math.abs(row.nearMiss?.gapPct ?? 0) / 100, 'percent')
function candidatesFor(note: Invoice): Invoice[] {
  return candidatesByNote.value.get(note.id) ?? []
}

// ── Batch import filter (#14) ───────────────────────────────────────
// ?batch=<id> narrows the queue to one import's documents (the import's
// summary links here); the chip turns it on for the latest batch and off.
const route = useRoute()
const batch = computed(() => (typeof route.query.batch === 'string' && route.query.batch) || null)
const latestBatch = computed(() => {
  let latest: Invoice | null = null
  for (const inv of store.pending) if (inv.batchId && (!latest || inv.createdAt > latest.createdAt)) latest = inv
  return latest?.batchId ?? null
})
const shownBatch = computed(() => batch.value ?? latestBatch.value)
const batchCount = computed(() => store.pending.filter((i) => i.batchId === shownBatch.value).length)
const shown = computed(() => (batch.value ? store.pending.filter((i) => i.batchId === batch.value) : store.pending))
function toggleBatch(): void {
  const rest = { ...route.query }
  delete rest.batch
  void router.replace({ query: batch.value ? rest : { ...rest, batch: shownBatch.value } })
}

// Approve-all: the batch's documents with nothing for a person to look at
// (lib/batchImport.ts approvableAsIs), approved as read through the same
// route as one by one. The rest stay in the queue.
const approvable = computed(() =>
  batch.value ? shown.value.filter((i) => approvableAsIs(i, auth.profile?.currency ?? DEFAULT_CURRENCY)) : [],
)
const approving = ref<{ done: number; total: number } | null>(null)
const approveFailed = ref(0)
// The first approval locks the base currency: the same one-time prompt as
// Triage detail (CurrencyConfirmSheet) comes first while it is only inferred.
const currencyOpen = ref(false)
const needsCurrencyPrompt = computed(() => {
  const p = auth.profile
  return Boolean(p && !p.currencyLocked && p.currencyChosen === false)
})
function onApproveAll(): void {
  if (!approvable.value.length || approving.value) return
  if (needsCurrencyPrompt.value) currencyOpen.value = true
  else void approveAll()
}
async function approveAll(): Promise<void> {
  // Oldest document first, one at a time: each approval rolls prices in
  // document order, so the newest price is the one that stays.
  const docs = [...approvable.value].sort((a, b) => (a.invoiceDate ?? '').localeCompare(b.invoiceDate ?? '') || a.createdAt - b.createdAt)
  if (!docs.length || approving.value) return
  if (!confirm(t('import.triage.approveAllConfirm', { n: docs.length }))) return
  approving.value = { done: 0, total: docs.length }
  approveFailed.value = 0
  for (const inv of docs) {
    const ok = await store.approve(inv.id, inv.vendorName, inv.invoiceDate, inv.lineItems, inv.docType, inv.currency ? { currency: inv.currency } : {})
    if (!ok) approveFailed.value += 1
    approving.value.done += 1
  }
  approving.value = null
  // The first approval just locked the base currency — let /me say so.
  if (!auth.profile?.currencyLocked) void auth.reloadProfile()
}

/** Drop a scan that will never be an invoice out of the inbox. */
async function dismiss(id: string): Promise<void> {
  if (!confirm(t('triage.dismissConfirm'))) return
  if (!(await store.discard(id))) alert(t('triage.dismissFailed'))
}

/** Undo a mistaken dismissal — the scan returns to the inbox as it was. */
async function restore(id: string): Promise<void> {
  if (!(await store.discard(id, false))) alert(t('triage.restoreFailed'))
}

// A manual link also tells the server what the matcher had paired the
// note with (nothing for an unmatched row, nothing for a pair the person
// made themselves) — the gap it records is how the matcher's bands get
// tuned from real clients.
async function linkNote(row: ReconciliationRow, invoiceId: string): Promise<void> {
  if (!invoiceId) return
  const autoMatchId = row.note.reconInvoiceId ? null : (row.match?.id ?? null)
  await store.reconcile(row.note.id, { invoiceId, autoMatchId })
}

// The shell loads invoices at sign-in; only refetch here when that data
// is stale. While scans are processing, poll THOSE invoices so OCR
// results appear without a reload (no realtime channel — the client has
// no Firebase SDK) — never the whole list every 4 s.
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  void store.refresh({ maxAgeMs: 30_000 })
  timer = setInterval(() => {
    for (const inv of store.invoices) if (inv.status === 'processing') void store.refreshOne(inv.id)
  }, 4000)
})
onUnmounted(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex items-center gap-2">
        <h1 class="text-xl font-bold">{{ t('triage.title') }}</h1>
        <button
          class="flex h-6 w-6 items-center justify-center rounded-full text-smoke hover:bg-gray-100 hover:text-ink"
          :class="showInfo ? 'bg-ember-50 text-ember-700' : ''"
          :aria-label="t('triage.info.open')"
          @click="showInfo = !showInfo"
        >
          <svg viewBox="0 0 24 24" class="h-4.5 w-4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v5M12 8v.01" />
          </svg>
        </button>
      </div>
      <RouterLink to="/scan" class="btn-primary self-start sm:self-auto">{{ t('pulse.scanCta') }}</RouterLink>
    </div>

    <UpgradeNotice
      v-if="emailWaiting > 0"
      id="waiting-banner"
      reason="email_quota"
      :title="t('email.paused', emailWaiting)"
      :items="waiting?.items"
      :count="waiting?.waiting"
      dismissible
      @dismiss="waitingDismissed = true"
    />

    <!-- What-is-this explainer modal -->
    <Teleport to="body">
      <Transition name="fade">
        <div
          v-if="showInfo"
          class="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
          @click.self="showInfo = false"
        >
          <div class="w-full max-w-sm rounded-xl bg-white p-5 shadow-lg space-y-3">
            <div class="flex items-center justify-between">
              <h2 class="text-sm font-semibold text-ink">{{ t('triage.title') }}</h2>
              <button
                class="flex h-6 w-6 items-center justify-center rounded-full text-smoke hover:bg-gray-100 hover:text-ink"
                :aria-label="t('triage.info.close')"
                @click="showInfo = false"
              >
                <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div class="space-y-2 text-sm leading-relaxed text-smoke">
              <p>{{ t('triage.info.p1') }}</p>
              <p>{{ t('triage.info.p2') }}</p>
              <p>{{ t('triage.info.p3') }}</p>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- Batch import (#14): filter the queue to one import, approve what has no warnings -->
    <div v-if="shownBatch && (batch || batchCount > 0)" class="flex flex-wrap items-center gap-2">
      <button
        class="rounded-full px-3 py-1 text-xs font-semibold"
        :class="batch ? 'bg-ember text-white' : 'bg-gray-100 text-ink hover:bg-gray-200'"
        :aria-pressed="Boolean(batch)"
        :aria-label="batch ? t('import.triage.chipClear') : undefined"
        data-testid="triage-batch-chip"
        @click="toggleBatch"
      >
        {{ t('import.triage.chip', { n: batchCount }) }}<span v-if="batch" aria-hidden="true"> ✕</span>
      </button>
      <BaseButton
        v-if="batch && canEdit && approvable.length"
        variant="herb"
        :disabled="approving !== null"
        data-testid="triage-approve-all"
        @click="onApproveAll"
      >
        {{ approving ? t('import.triage.approving', approving) : t('import.triage.approveAll', { n: approvable.length }, approvable.length) }}
      </BaseButton>
      <p v-if="approveFailed" class="w-full text-xs text-coral-600" role="alert">
        {{ t('import.triage.approveFailed', { n: approveFailed }, approveFailed) }}
      </p>
    </div>

    <!-- First approval of a location: confirm the base currency (then approve-all goes on; a change stops it) -->
    <CurrencyConfirmSheet v-model="currencyOpen" @proceed="approveAll" />

    <!-- Locked: invoices the plan's limit holds in the inbox, not in the queue yet -->
    <div v-if="ghosts.length" class="space-y-2">
      <WaitingInvoiceRow
        v-for="item in ghosts"
        :key="item.id"
        :item="item"
        ghost
        class="cursor-pointer"
        role="button"
        tabindex="0"
        @click="openWaiting"
        @keydown.enter="openWaiting"
      />
    </div>

    <PageLoader v-if="!store.loaded || (store.loading && !store.invoices.length)" :cards="0" :lines="4" />

    <div v-else-if="store.pending.length === 0" class="card space-y-3 py-10 text-center text-sm text-smoke">
      <p>{{ t('triage.empty') }}</p>
      <template v-if="emailPrompt === 'working'">
        <p>
          {{ t('triage.emptyEmailWorking') }}
          <RouterLink to="/settings?card=email" class="font-medium text-ember-700 hover:underline">{{ t('triage.emptyEmailLink') }}</RouterLink>
        </p>
      </template>
      <template v-else-if="emailPrompt">
        <p>📧 {{ t('triage.emptyEmail') }}</p>
        <p v-if="emailFailed" class="text-xs text-coral-600" role="alert">{{ t('email.error.generic') }}</p>
        <BaseButton :disabled="emailBusy" @click="onConnectEmail(emailPrompt.provider)">
          {{ emailBusy ? t('email.connecting') : t('email.connect', { provider: t('email.provider.' + emailPrompt.provider) }) }}
        </BaseButton>
      </template>
    </div>

    <div v-else-if="batch && shown.length === 0" class="card py-6 text-center text-sm text-smoke">
      {{ t('import.triage.empty') }}
    </div>

    <!-- Recipe 4: rows animate in/out (approve removes them) with FLIP moves -->
    <TransitionGroup v-else name="list" tag="div" class="relative space-y-2">
      <InvoiceCard
        v-for="inv in shown"
        :key="inv.id"
        :invoice="inv"
        :can-dismiss="canEdit"
        @dismiss="dismiss"
      />
    </TransitionGroup>

    <!-- Reconciliation report: every delivery note vs its invoice -->
    <div v-if="reconciliation.length" class="card p-0">
      <div class="px-4 pt-3 pb-1 text-sm font-semibold">{{ t('triage.recon.title') }}</div>
      <div class="divide-y divide-gray-100">
        <div v-for="row in reconciliation" :key="row.note.id" class="space-y-1 px-4 py-3">
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0 flex-1">
              <!-- Long legal names ("DISTRIBUCIONES GASTRONÓMICAS DEL LEVANTE, S.L.") wrap instead of
                   widening the page; date · total stay together as one unit. -->
              <RouterLink :to="`/triage/${row.note.id}`" class="block text-sm font-medium [overflow-wrap:anywhere] hover:text-ember-700">
                {{ row.note.vendorName ?? '—' }}
                <span class="whitespace-nowrap text-xs text-smoke">
                  · {{ row.note.invoiceDate ? d(new Date(row.note.invoiceDate + 'T12:00:00'), 'short') : '' }}
                  · {{ n(row.note.total ?? 0, 'currency') }}
                </span>
              </RouterLink>
              <div
                class="text-xs"
                :class="row.status === 'matched' ? 'text-herb-700' : row.status === 'unmatched' ? 'text-coral-600' : 'text-ember-700'"
              >
                {{
                  row.status === 'matched'
                    ? t('triage.recon.matched', { date: row.match?.invoiceDate ? d(new Date(row.match.invoiceDate + 'T12:00:00'), 'short') : '—' })
                    : row.status === 'unmatched'
                      ? t('triage.recon.unmatched')
                      : t('triage.recon.mismatch')
                }}
              </div>
            </div>
            <span
              class="shrink-0"
              :class="row.status === 'matched' ? 'chip-down' : 'chip-up'"
            >
              {{ row.status === 'matched' ? '✓' : row.status === 'unmatched' ? '?' : '≠' }}
            </span>
          </div>
          <p v-for="diff in row.diffs" :key="diff.name" class="text-xs text-smoke">
            {{ t('triage.recon.diff', { name: diff.name, note: n(diff.notePrice, 'currency'), invoice: n(diff.invoicePrice, 'currency') }) }}
          </p>
          <!-- Near miss: the factura the matcher almost paired, one tap away -->
          <p v-if="row.nearMiss" class="flex flex-wrap items-center gap-x-2 text-xs text-smoke">
            <span>
              {{
                t('triage.recon.nearMiss', {
                  date: row.nearMiss.invoice.invoiceDate ? d(new Date(row.nearMiss.invoice.invoiceDate + 'T12:00:00'), 'short') : '—',
                  total: n(row.nearMiss.invoice.total ?? 0, 'currency'),
                  gap: nearMissGap(row),
                })
              }}
            </span>
            <button v-if="canEdit" class="font-semibold text-ember-700 hover:underline" @click="linkNote(row, row.nearMiss.invoice.id)">
              {{ t('triage.recon.nearMissLink') }}
            </button>
          </p>
          <!-- Manual resolution: link to the right invoice, or close the row -->
          <div v-if="canEdit" class="flex flex-wrap items-center gap-2 pt-1">
            <select
              class="input w-auto max-w-full px-2 py-1 text-xs"
              @change="linkNote(row, ($event.target as HTMLSelectElement).value)"
            >
              <option value="">{{ t(row.match ? 'triage.recon.relinkPlaceholder' : 'triage.recon.linkPlaceholder') }}</option>
              <option v-for="cand in candidatesFor(row.note)" :key="cand.id" :value="cand.id">
                {{
                  t('triage.recon.linkOption', {
                    vendor: cand.vendorName ?? '—',
                    date: cand.invoiceDate ? d(new Date(cand.invoiceDate + 'T12:00:00'), 'short') : '—',
                    total: n(cand.total ?? 0, 'currency'),
                  })
                }}
              </option>
            </select>
            <button
              class="rounded-full bg-herb-50 px-2.5 py-1 text-[11px] font-semibold text-herb-700 hover:bg-herb-100"
              @click="store.reconcile(row.note.id, { handled: true })"
            >
              ✓ {{ t('triage.recon.markHandled') }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <template v-if="store.approved.length > 0">
      <h2 class="pt-2 text-sm font-semibold text-smoke">{{ t('triage.recentTitle') }}</h2>
      <div class="space-y-2">
        <!-- Clickable: opens the read-only receipt with the original photo -->
        <RouterLink
          v-for="inv in store.approved.slice(0, 5)"
          :key="inv.id"
          :to="`/triage/${inv.id}`"
          class="card flex items-center justify-between py-3 hover:border-ember/40"
        >
          <div>
            <div class="text-sm font-medium">
              {{ inv.docType === 'payslip' ? t('triage.detail.payslip.title') : (inv.vendorName ?? t('triage.detail.invoiceFallback')) }}
            </div>
            <div class="text-xs text-smoke">
              {{ inv.invoiceDate ? d(new Date(inv.invoiceDate + 'T12:00:00'), 'short') : '' }}
            </div>
          </div>
          <!-- Approved amounts are base; a converted document wears its printed currency as a chip -->
          <div class="flex items-center gap-2 text-sm font-semibold">
            <span v-if="inv.printed && inv.currency" class="chip-up">{{ inv.currency }}</span>
            {{ n(inv.total ?? 0, 'currency') }}
          </div>
        </RouterLink>
      </div>
    </template>

    <!-- Dismissed scans: kept, not deleted — a mistaken dismissal is
         undone from here (the API puts the scan back where it was). -->
    <template v-if="canEdit && store.discarded.length > 0">
      <h2 class="pt-2 text-sm font-semibold text-smoke">{{ t('triage.discardedTitle') }}</h2>
      <div class="space-y-2">
        <div
          v-for="inv in store.discarded"
          :key="inv.id"
          class="card flex items-center justify-between py-3 opacity-70"
        >
          <div class="min-w-0">
            <!-- A dismissed scan is mostly junk (failed OCR) — neutral "Scan", not "Invoice" -->
            <div class="truncate text-sm font-medium">{{ inv.vendorName || t('triage.detail.scanFallback') }}</div>
            <div class="text-xs text-smoke">{{ d(new Date(inv.createdAt), 'short') }}</div>
          </div>
          <button
            class="shrink-0 rounded-full bg-gray-100 px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-gray-200"
            @click="restore(inv.id)"
          >
            {{ t('triage.restore') }}
          </button>
        </div>
      </div>
    </template>
  </div>
</template>
