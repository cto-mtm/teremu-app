<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { BANK_DISMISS_REASONS, INVOICE_PAYMENT_METHODS, type BankDismissReason, type InvoicePaymentMethod } from '@teremu/shared'
import { useAuthStore } from '../stores/auth'
import { useBankStore } from '../stores/bank'
import { useKitchenStore } from '../stores/kitchen'
import type { BankDoc, BankStatement, BankTx } from '../lib/types'
import { DEFAULT_CURRENCY } from '../lib/schemas'
import BaseButton from '../components/BaseButton.vue'
import BottomSheet from '../components/BottomSheet.vue'
import PageLoader from '../components/PageLoader.vue'
import AppIcon from '../components/AppIcon.vue'
import BankStatementSheet from '../components/BankStatementSheet.vue'
import PageNavButton from '../components/PageNavButton.vue'

/**
 * /bank — the reconciliation (docs/bank-feeds.md §Reconciliation UI): one
 * month, three lists — paid with no receipt, receipt not paid, matched and
 * suggested — and the statements behind them. No upload of its own:
 * statements come in through the scanner like every other document.
 * Reached from the Pulse card and banner, Settings and the scanner — no nav tab.
 */
const { t, d, n } = useI18n()
const router = useRouter()
const auth = useAuthStore()
const bank = useBankStore()
const kitchen = useKitchenStore()
const canEdit = computed(() => auth.can('finance', 'edit'))
const reviewError = ref<string | null>(null)
const actionError = ref(false)

onMounted(() => {
  void bank.load()
  void bank.loadRecon()
})

const recon = computed(() => bank.recon)
const month = computed({
  get: () => recon.value?.month ?? '',
  set: (m: string) => void bank.loadRecon(m),
})
const monthLabel = (m: string) => d(new Date(`${m}-15T12:00:00`), 'monthYear')
const accountLabel = (id: string | null) => bank.accounts.find((a) => a.id === id)?.label ?? ''
const day = (iso: string | null) => (iso ? d(new Date(`${iso}T12:00:00`), 'short') : '')
/** The restaurant's base currency: the counts' totals are in it. */
const base = computed(() => recon.value?.base ?? auth.profile?.currency ?? DEFAULT_CURRENCY)
const money = (minor: number | null, currency?: string | null) =>
  minor === null ? '' : n(Math.abs(minor) / 100, { key: 'currency', currency: currency ?? base.value })
const docTitle = (doc: BankDoc) => doc.vendorName || t(`bank.recon.kind.${doc.label}`)

async function act(p: Promise<boolean>) {
  actionError.value = !(await p)
}

// ── Link a movement to a document ──
const linkFor = ref<BankTx | null>(null)
const linkOpen = computed({ get: () => linkFor.value !== null, set: (v) => !v && (linkFor.value = null) })
/** Its candidates first, then every open document by how close its amount is. */
const linkOptions = computed(() => {
  const tx = linkFor.value
  if (!tx || !recon.value) return []
  const target = Math.abs(tx.amountMinor)
  const seen = new Set(tx.candidates.map((c) => `${c.kind}/${c.id}`))
  const rest = recon.value.linkable.filter((doc) => !seen.has(`${doc.kind}/${doc.id}`))
  return [...tx.candidates, ...rest.sort((a, b) => Math.abs((a.amountMinor ?? 0) - target) - Math.abs((b.amountMinor ?? 0) - target))].slice(0, 30)
})
async function link(doc: BankDoc) {
  const tx = linkFor.value
  linkFor.value = null
  if (tx) await act(bank.resolve(tx.key, { action: 'link', kind: doc.kind, id: doc.id }))
}

// ── Quick expense ──
const expenseFor = ref<BankTx | null>(null)
const expenseOpen = computed({ get: () => expenseFor.value !== null, set: (v) => !v && (expenseFor.value = null) })
const expTag = ref('')
const expVendor = ref('')
const expBusy = ref(false)
function openExpense(tx: BankTx) {
  expenseFor.value = tx
  expTag.value = ''
  expVendor.value = tx.counterparty ?? ''
  if (auth.can('finance')) void kitchen.refresh(undefined, ['expenses'])
}
async function saveExpense() {
  const tx = expenseFor.value
  if (!tx || !expTag.value.trim()) return
  expBusy.value = true
  await act(bank.quickExpense(tx.key, { date: tx.bookedOn, amount: Math.abs(tx.amountMinor) / 100, tag: expTag.value.trim(), vendorName: expVendor.value.trim() || undefined }))
  expBusy.value = false
  expenseFor.value = null
}

// ── Dismiss with a reason / paid another way: an inline choice per row ──
const dismissing = ref<string | null>(null)
const dismissReason = ref<BankDismissReason>('personal')
async function dismiss(tx: BankTx) {
  dismissing.value = null
  await act(bank.resolve(tx.key, { action: 'dismiss', reason: dismissReason.value }))
}
const paying = ref<string | null>(null)
const payMethod = ref<InvoicePaymentMethod>('cash')
async function markPaid(doc: BankDoc) {
  paying.value = null
  await act(bank.markPaid(doc.id, payMethod.value))
}
const showDismissed = ref(false)

async function review(s: BankStatement) {
  reviewError.value = await bank.review(s.id)
}

async function remove(s: BankStatement) {
  if (!confirm(t('bank.statement.confirmDelete'))) return
  await bank.remove(s.id)
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <div class="flex items-center gap-2">
          <PageNavButton />
          <h1 class="text-xl font-bold">{{ t('bank.title') }}</h1>
        </div>
        <p class="text-xs text-smoke">{{ t('bank.subtitle') }}</p>
      </div>
      <BaseButton v-if="canEdit && auth.can('scan')" data-testid="bank-upload" @click="router.push('/scan')">
        <AppIcon name="scan" class="h-4 w-4 shrink-0" /> {{ t('bank.upload') }}
      </BaseButton>
    </div>

    <PageLoader v-if="!bank.loaded || !bank.reconLoaded" :cards="0" :lines="4" />
    <template v-else>
      <p v-if="bank.error || bank.reconError" class="card text-sm text-coral" role="alert">{{ t('bank.loadFailed') }}</p>

      <div v-if="bank.statements.length === 0" class="card space-y-2 py-8 text-center text-sm text-smoke">
        <p>{{ t('bank.empty') }}</p>
        <p class="text-xs">{{ t('bank.uploadHint') }}</p>
      </div>

      <template v-else>
        <!-- ── The month's reconciliation ── -->
        <section v-if="recon" class="space-y-4" data-testid="bank-recon">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <label class="flex items-center gap-2 text-sm font-semibold">
              <span class="sr-only">{{ t('bank.recon.month') }}</span>
              <select v-model="month" class="input w-auto" data-testid="bank-month">
                <option v-if="!recon.months.includes(recon.month)" :value="recon.month">{{ monthLabel(recon.month) }}</option>
                <option v-for="m in recon.months" :key="m" :value="m">{{ monthLabel(m) }}</option>
              </select>
            </label>
            <p class="text-xs text-smoke" data-testid="bank-counts">
              {{ t('bank.recon.summary', { n: recon.counts.outflows, matched: recon.counts.matched }, recon.counts.outflows) }}
            </p>
          </div>
          <p v-if="actionError" class="text-xs font-semibold text-coral" role="alert">{{ t('bank.recon.actionFailed') }}</p>

          <!-- Paid, no receipt -->
          <div class="space-y-2">
            <h2 class="text-sm font-semibold">
              {{ t('bank.recon.paidNoReceipt') }}
              <span class="font-normal text-smoke">· {{ recon.counts.paidNoReceipt }} · {{ money(recon.counts.paidNoReceiptMinor) }}</span>
            </h2>
            <p v-if="recon.paidNoReceipt.length === 0" class="card text-xs text-smoke">{{ t('bank.recon.paidNoReceiptEmpty') }}</p>
            <ul v-else class="card divide-y divide-black/5 p-0" data-testid="bank-paid-no-receipt">
              <li v-for="tx in recon.paidNoReceipt" :key="tx.key" class="space-y-2 px-4 py-3 text-sm" :data-testid="`bank-tx-${tx.key.slice(0, 8)}`">
                <div class="flex items-center justify-between gap-3">
                  <div class="min-w-0">
                    <div class="truncate font-semibold">{{ tx.description || tx.counterparty }}</div>
                    <div class="text-xs text-smoke">{{ day(tx.bookedOn) }} · {{ accountLabel(tx.accountId) }}</div>
                  </div>
                  <span class="shrink-0 font-semibold tabular-nums text-coral">{{ money(tx.amountMinor, tx.currency) }}</span>
                </div>
                <p v-if="tx.candidates.length" class="text-xs text-smoke">
                  {{ t('bank.recon.candidates', { n: tx.candidates.length }, tx.candidates.length) }}
                </p>
                <div v-if="canEdit" class="flex flex-wrap gap-2">
                  <BaseButton variant="ghost" data-testid="bank-link" @click="linkFor = tx">{{ t('bank.recon.link') }}</BaseButton>
                  <BaseButton v-if="auth.can('scan')" variant="ghost" @click="router.push('/scan')">{{ t('bank.recon.scan') }}</BaseButton>
                  <BaseButton variant="ghost" data-testid="bank-quick-expense" @click="openExpense(tx)">{{ t('bank.recon.quickExpense') }}</BaseButton>
                  <BaseButton v-if="dismissing !== tx.key" variant="ghost" data-testid="bank-dismiss" @click="dismissing = tx.key">{{ t('bank.recon.dismiss') }}</BaseButton>
                  <div v-else class="flex flex-wrap items-center gap-2">
                    <select v-model="dismissReason" class="input w-auto py-1 text-xs" :aria-label="t('bank.recon.dismissReason')" data-testid="bank-dismiss-reason">
                      <option v-for="r in BANK_DISMISS_REASONS" :key="r" :value="r">{{ t(`bank.recon.reason.${r}`) }}</option>
                    </select>
                    <BaseButton data-testid="bank-dismiss-confirm" @click="dismiss(tx)">{{ t('bank.recon.dismiss') }}</BaseButton>
                    <BaseButton variant="ghost" @click="dismissing = null">{{ t('bank.recon.cancel') }}</BaseButton>
                  </div>
                </div>
              </li>
            </ul>
          </div>

          <!-- Receipt, not paid -->
          <div class="space-y-2">
            <h2 class="text-sm font-semibold">
              {{ t('bank.recon.receiptNotPaid') }}
              <span class="font-normal text-smoke">· {{ recon.counts.receiptNotPaid }} · {{ money(recon.counts.receiptNotPaidMinor) }}</span>
            </h2>
            <p v-if="recon.receiptNotPaid.length === 0" class="card text-xs text-smoke">{{ t('bank.recon.receiptNotPaidEmpty') }}</p>
            <ul v-else class="card divide-y divide-black/5 p-0" data-testid="bank-receipt-not-paid">
              <li v-for="doc in recon.receiptNotPaid" :key="doc.id" class="space-y-2 px-4 py-3 text-sm">
                <div class="flex items-center justify-between gap-3">
                  <div class="min-w-0">
                    <div class="truncate font-semibold">{{ docTitle(doc) }}</div>
                    <div class="text-xs text-smoke">{{ day(doc.date) }} · {{ t(`bank.recon.kind.${doc.label}`) }}</div>
                  </div>
                  <span class="shrink-0 font-semibold tabular-nums">{{ money(doc.amountMinor, doc.currency) }}</span>
                </div>
                <div v-if="canEdit" class="flex flex-wrap items-center gap-2">
                  <BaseButton v-if="paying !== doc.id" variant="ghost" data-testid="bank-paid-other" @click="paying = doc.id">{{ t('bank.recon.paidOther') }}</BaseButton>
                  <template v-else>
                    <select v-model="payMethod" class="input w-auto py-1 text-xs" :aria-label="t('bank.recon.paidOther')">
                      <option v-for="m in INVOICE_PAYMENT_METHODS" :key="m" :value="m">{{ t(`bank.recon.method.${m}`) }}</option>
                    </select>
                    <BaseButton data-testid="bank-paid-other-confirm" @click="markPaid(doc)">{{ t('bank.recon.save') }}</BaseButton>
                    <BaseButton variant="ghost" @click="paying = null">{{ t('bank.recon.cancel') }}</BaseButton>
                  </template>
                </div>
              </li>
            </ul>
          </div>

          <!-- Matched and suggested -->
          <div class="space-y-2">
            <h2 class="text-sm font-semibold">
              {{ t('bank.recon.matched') }}
              <span class="font-normal text-smoke">· {{ recon.counts.matched + recon.counts.suggested }}</span>
            </h2>
            <p v-if="recon.matched.length === 0" class="card text-xs text-smoke">{{ t('bank.recon.matchedEmpty') }}</p>
            <ul v-else class="card divide-y divide-black/5 p-0" data-testid="bank-matched">
              <li v-for="tx in recon.matched" :key="tx.key" class="space-y-2 px-4 py-3 text-sm">
                <div class="flex items-center justify-between gap-3">
                  <div class="min-w-0">
                    <div class="truncate font-semibold">{{ tx.description || tx.counterparty }}</div>
                    <div class="text-xs text-smoke">
                      {{ day(tx.bookedOn) }}
                      <template v-for="doc in tx.links" :key="doc.id"> · {{ docTitle(doc) }} {{ day(doc.date) }}</template>
                    </div>
                  </div>
                  <span class="shrink-0 font-semibold tabular-nums">{{ money(tx.amountMinor, tx.currency) }}</span>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <span
                    class="rounded-full px-2 py-0.5 text-xs font-semibold"
                    :class="tx.status === 'suggested' ? 'bg-ember-50 text-ember-600' : 'bg-herb-50 text-herb-700'"
                  >
                    {{ tx.status === 'suggested' ? t('bank.recon.suggested') : tx.by === 'manual' ? t('bank.recon.byYou') : t('bank.recon.auto') }}
                  </span>
                  <template v-if="canEdit">
                    <BaseButton v-if="tx.status === 'suggested'" data-testid="bank-confirm" @click="act(bank.resolve(tx.key, { action: 'confirm' }))">
                      <AppIcon name="check" class="h-4 w-4" /> {{ t('bank.recon.confirm') }}
                    </BaseButton>
                    <BaseButton variant="ghost" data-testid="bank-unlink" @click="act(bank.resolve(tx.key, { action: 'unlink' }))">
                      {{ tx.status === 'suggested' ? t('bank.recon.notThis') : t('bank.recon.unlink') }}
                    </BaseButton>
                  </template>
                </div>
              </li>
            </ul>
          </div>

          <!-- Dismissed: out of the way, reopenable -->
          <div v-if="recon.dismissed.length" class="space-y-2">
            <button class="text-xs font-semibold text-smoke underline" @click="showDismissed = !showDismissed">
              {{ t('bank.recon.dismissedToggle', { n: recon.dismissed.length }, recon.dismissed.length) }}
            </button>
            <ul v-if="showDismissed" class="card divide-y divide-black/5 p-0">
              <li v-for="tx in recon.dismissed" :key="tx.key" class="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                <div class="min-w-0">
                  <div class="truncate">{{ tx.description || tx.counterparty }}</div>
                  <div class="text-xs text-smoke">{{ day(tx.bookedOn) }} · {{ tx.dismissReason ? t(`bank.recon.reason.${tx.dismissReason}`) : '' }}</div>
                </div>
                <span class="shrink-0 tabular-nums">{{ money(tx.amountMinor, tx.currency) }}</span>
                <BaseButton v-if="canEdit" variant="ghost" @click="act(bank.resolve(tx.key, { action: 'reopen' }))">{{ t('bank.recon.reopen') }}</BaseButton>
              </li>
            </ul>
          </div>
        </section>

        <!-- ── Accounts and statements ── -->
        <section v-if="bank.accounts.length" class="space-y-2">
          <h2 class="text-sm font-semibold">{{ t('bank.accounts') }}</h2>
          <div class="flex flex-wrap gap-2">
            <span
              v-for="a in bank.accounts"
              :key="a.id"
              class="rounded-full border border-black/10 bg-white px-3 py-1 text-xs"
              :class="a.status === 'archived' ? 'opacity-60' : ''"
            >
              <span class="font-semibold">{{ a.label }}</span>
              <span v-if="a.coveredThrough" class="text-smoke"> · {{ t('bank.coveredThrough', { date: day(a.coveredThrough) }) }}</span>
            </span>
          </div>
        </section>

        <section class="space-y-2">
          <h2 class="text-sm font-semibold">{{ t('bank.statements') }}</h2>
          <ul class="card divide-y divide-black/5 p-0" data-testid="bank-statements">
            <li v-for="s in bank.statements" :key="s.id" class="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <div class="min-w-0 flex-1">
                <div class="truncate font-semibold">
                  {{ s.accountId ? accountLabel(s.accountId) : s.fileName || t('bank.preview.fromScanner') }}
                </div>
                <div class="text-xs text-smoke">
                  {{ t('bank.statement.period', { from: day(s.periodFrom), to: day(s.periodTo) }) }}
                  · {{ t(`bank.format.${s.format}`) }}
                  · {{ t('bank.statement.rows', { n: s.counts.rows }, s.counts.rows) }}
                </div>
              </div>
              <span
                class="rounded-full px-2 py-0.5 text-xs font-semibold"
                :class="s.integrity === 'mismatch' ? 'bg-coral/10 text-coral' : 'bg-black/5 text-smoke'"
              >
                {{ s.status === 'confirmed' ? t(`bank.integrity.${s.integrity}`) : t(`bank.statement.status.${s.status}`) }}
              </span>
              <BaseButton v-if="canEdit && (s.status === 'preview' || s.status === 'review')" variant="ghost" data-testid="bank-review" @click="review(s)">
                {{ t('bank.statement.review') }}
              </BaseButton>
              <button
                v-if="canEdit"
                class="rounded-full p-1.5 text-smoke hover:text-coral"
                :aria-label="t('bank.statement.delete')"
                @click="remove(s)"
              >
                <AppIcon name="x" class="h-4 w-4" />
              </button>
            </li>
          </ul>
          <p v-if="reviewError" class="text-xs text-coral" role="alert">{{ t(`bank.error.${reviewError}`) }}</p>
        </section>
      </template>
    </template>

    <!-- Link a movement to a document -->
    <BottomSheet v-model="linkOpen" :label="t('bank.recon.linkTitle')">
      <div v-if="linkFor" class="space-y-3" data-testid="bank-link-sheet">
        <div>
          <div class="text-sm font-semibold">{{ t('bank.recon.linkTitle') }}</div>
          <p class="text-xs text-smoke">{{ linkFor.description }} · {{ day(linkFor.bookedOn) }} · {{ money(linkFor.amountMinor, linkFor.currency) }}</p>
        </div>
        <p v-if="linkOptions.length === 0" class="text-xs text-smoke">{{ t('bank.recon.linkNone') }}</p>
        <ul v-else class="divide-y divide-black/5 text-sm">
          <li v-for="doc in linkOptions" :key="`${doc.kind}/${doc.id}`">
            <button class="flex w-full items-center justify-between gap-3 py-2 text-left" data-testid="bank-link-option" @click="link(doc)">
              <span class="min-w-0">
                <span class="block truncate font-semibold">{{ docTitle(doc) }}</span>
                <span class="text-xs text-smoke">{{ day(doc.date) }} · {{ t(`bank.recon.kind.${doc.label}`) }}</span>
              </span>
              <span class="shrink-0 tabular-nums">{{ money(doc.amountMinor, doc.currency) }}</span>
            </button>
          </li>
        </ul>
      </div>
    </BottomSheet>

    <!-- Quick expense: the movement as an expense, through the normal path -->
    <BottomSheet v-model="expenseOpen" :label="t('bank.recon.expenseTitle')">
      <div v-if="expenseFor" class="space-y-3" data-testid="bank-expense-sheet">
        <div>
          <div class="text-sm font-semibold">{{ t('bank.recon.expenseTitle') }}</div>
          <p class="text-xs text-smoke">{{ day(expenseFor.bookedOn) }} · {{ money(expenseFor.amountMinor, expenseFor.currency) }}</p>
        </div>
        <!-- Expenses are in base: a foreign account's payment needs a rate (Triage's step), not this sheet -->
        <p v-if="expenseFor.currency !== base" class="rounded-xl bg-ember-50 px-3 py-2 text-xs" data-testid="bank-expense-foreign">
          {{ t('bank.recon.expenseForeign', { currency: expenseFor.currency }) }}
        </p>
        <label v-else class="block text-xs font-semibold">
          {{ t('bank.recon.expenseTag') }}
          <input v-model="expTag" class="input mt-1" list="bank-expense-tags" maxlength="40" data-testid="bank-expense-tag" />
          <datalist id="bank-expense-tags">
            <option v-for="tag in kitchen.expenseTags" :key="tag" :value="tag" />
          </datalist>
        </label>
        <label v-if="expenseFor.currency === base" class="block text-xs font-semibold">
          {{ t('bank.recon.expenseVendor') }}
          <input v-model="expVendor" class="input mt-1" maxlength="80" />
        </label>
        <!-- Full-width, stacked: the phone's floating menu button sits over the bottom-right corner -->
        <div class="flex flex-col gap-2 sm:flex-row-reverse">
          <BaseButton
            v-if="expenseFor.currency === base"
            class="w-full sm:w-auto"
            :disabled="expBusy || !expTag.trim()"
            data-testid="bank-expense-save"
            @click="saveExpense"
          >
            {{ t('bank.recon.save') }}
          </BaseButton>
          <BaseButton class="w-full sm:w-auto" variant="ghost" @click="expenseFor = null">{{ t('bank.recon.cancel') }}</BaseButton>
        </div>
      </div>
    </BottomSheet>

    <BankStatementSheet />
  </div>
</template>
