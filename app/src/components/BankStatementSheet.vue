<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { bankNameForCode, type BankIntegrity, type StatementWarning } from '@teremu/shared'
import { CURRENCIES, DEFAULT_CURRENCY } from '../lib/schemas'
import type { Currency } from '../lib/types'
import { useAuthStore } from '../stores/auth'
import { useBankStore, type AccountChoice } from '../stores/bank'
import { currencyOptionLabel } from '../i18n'
import BottomSheet from './BottomSheet.vue'
import BaseButton from './BaseButton.vue'
import AppIcon from './AppIcon.vue'

/**
 * The statement preview (docs/bank-feeds.md §Reading statements): account,
 * period, movements, the balance check with the rows to look at, and the
 * first five movements read — which is also how the owner confirms, once,
 * the column mapping the model inferred for a new CSV / Excel layout.
 * Opens wherever the statement was dropped (the scanner, /bank) for the
 * head of the bank store's `staged` queue; saving lands on /bank.
 */
const { t, n, d } = useI18n()
const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const bank = useBankStore()

const current = computed(() => bank.staged[0] ?? null)
const open = computed({
  get: () => current.value !== null,
  set: (v: boolean) => {
    if (!v && current.value) bank.drop(current.value)
  },
})

// ── Working state, reset for every staged statement ──
const accountPick = ref<string>('new')
const label = ref('')
const last4 = ref('')
const currencyPick = ref<Currency>(DEFAULT_CURRENCY)
const busy = ref(false)
const error = ref<string | null>(null)

// ── What the sheet shows, whatever the source ──
interface View {
  format: string
  fileName: string
  bank: string | null
  periodFrom: string | null
  periodTo: string | null
  rows: { bookedOn: string; amountMinor: number; description: string }[]
  integrity: BankIntegrity
  warnings: StatementWarning[]
  fileCurrency: Currency | null
  last4: string | null
}

const view = computed<View | null>(() => {
  const s = current.value
  if (!s) return null
  if (s.kind === 'read') {
    const st = s.statement
    return {
      format: st.format,
      fileName: st.fileName || t('bank.preview.fromScanner'),
      bank: st.pending?.bankName ?? null,
      periodFrom: st.periodFrom,
      periodTo: st.periodTo,
      rows: st.pending?.rows ?? [],
      integrity: st.integrity,
      warnings: st.warnings as StatementWarning[],
      fileCurrency: st.currency,
      last4: st.pending?.last4 ?? null,
    }
  }
  const st = s.kind === 'parsed' ? s.statement : bank.readTable(s)
  return {
    format: st.format,
    fileName: s.fileName,
    bank: bankNameForCode(st.account.bankCode) ?? null,
    periodFrom: st.periodFrom ?? null,
    periodTo: st.periodTo ?? null,
    rows: st.rows,
    integrity: st.integrity,
    warnings: st.warnings,
    fileCurrency: st.account.currency ?? null,
    last4: st.account.last4 ?? null,
  }
})

/** A Norma 43 that doesn't reproduce its own footer is refused (a cut download). */
const refused = computed(() => view.value?.format === 'n43' && view.value.integrity === 'mismatch')
/** The model inferred this table's columns: the first rows below are how the owner checks them. */
const inferred = computed(() => current.value?.kind === 'table' && current.value.inferred)

watch(
  () => current.value?.key,
  () => {
    error.value = null
    busy.value = false
    const known = view.value?.last4 ? bank.activeAccounts.find((a) => a.last4 === view.value?.last4) : undefined
    accountPick.value = known?.id ?? (view.value?.last4 ? 'new' : (bank.activeAccounts[0]?.id ?? 'new'))
    label.value = ''
    last4.value = ''
    currencyPick.value = view.value?.fileCurrency ?? auth.profile?.currency ?? DEFAULT_CURRENCY
  },
  { immediate: true },
)

const pickedAccount = computed(() => bank.activeAccounts.find((a) => a.id === accountPick.value) ?? null)
const currency = computed<Currency>(() => view.value?.fileCurrency ?? pickedAccount.value?.currency ?? currencyPick.value)
const money = (minor: number) => n(minor / 100, { key: 'currency', currency: currency.value })
const day = (iso: string | null) => (iso ? d(new Date(`${iso}T12:00:00`), 'short') : '')
const totals = computed(() => {
  const rows = view.value?.rows ?? []
  return {
    out: rows.filter((r) => r.amountMinor < 0).reduce((s, r) => s + r.amountMinor, 0),
    in: rows.filter((r) => r.amountMinor > 0).reduce((s, r) => s + r.amountMinor, 0),
  }
})

/** Rows the checks point at (1-based in the warnings): broken ones, and signs corrected. */
const rowsFlagged = (code: 'balance_break' | 'sign_flipped') =>
  computed(() => (view.value?.warnings ?? []).filter((w) => w.code === code && w.row).map((w) => ({ row: w.row!, ...view.value!.rows[w.row! - 1] })).filter((r) => r.bookedOn))
const broken = rowsFlagged('balance_break')
const flipped = rowsFlagged('sign_flipped')
const notes = computed(() => (view.value?.warnings ?? []).filter((w) => w.code !== 'balance_break' && w.code !== 'sign_flipped'))
const warningText = (w: StatementWarning) =>
  w.code === 'rows_skipped' ? t('bank.warning.rows_skipped', { n: w.count ?? 0 }, w.count ?? 0) : t(`bank.warning.${w.code}`, { gap: money(Math.abs(w.gapMinor ?? 0)) })

const canSave = computed(() => !!view.value && view.value.rows.length > 0 && !refused.value && !busy.value)

async function save() {
  const s = current.value
  if (!s || !canSave.value) return
  busy.value = true
  error.value = null
  const account: AccountChoice =
    accountPick.value === 'new'
      ? { new: { ...(label.value.trim() ? { label: label.value.trim() } : {}), ...(/^[A-Za-z0-9]{4}$/.test(last4.value) ? { last4: last4.value } : {}) } }
      : { id: accountPick.value }
  const err = await bank.confirm(s, account, currency.value)
  busy.value = false
  if (err) {
    error.value = err
    return
  }
  if (bank.staged.length === 0 && route.name !== 'bank') void router.push('/bank')
}
</script>

<template>
  <BottomSheet v-model="open" :label="t('bank.preview.title')">
    <div v-if="current && view" class="space-y-4" data-testid="bank-sheet">
      <div>
        <div class="text-sm font-semibold">{{ t('bank.preview.title') }}</div>
        <p class="truncate text-xs text-smoke">{{ view.fileName }} · {{ t(`bank.format.${view.format}`) }}</p>
        <p v-if="bank.staged.length > 1" class="text-xs text-smoke">{{ t('bank.preview.more', { n: bank.staged.length - 1 }, bank.staged.length - 1) }}</p>
      </div>

      <!-- A new spreadsheet layout: the model read its columns; the rows below are the check -->
      <div v-if="inferred" class="flex items-start gap-2 rounded-xl bg-ember-50 px-3 py-2 text-xs" data-testid="bank-inferred">
        <AppIcon name="zap" class="mt-0.5 h-4 w-4 shrink-0 text-ember" />
        <p>{{ t('bank.preview.inferred') }}</p>
      </div>

      <!-- Account -->
      <div class="space-y-2">
        <label class="block text-xs font-semibold" for="bank-account">{{ t('bank.preview.account') }}</label>
        <select id="bank-account" v-model="accountPick" class="input" data-testid="bank-account">
          <option v-for="a in bank.activeAccounts" :key="a.id" :value="a.id">{{ a.label }}</option>
          <option value="new">{{ t('bank.preview.newAccount') }}</option>
        </select>
        <div v-if="accountPick === 'new'" class="flex gap-2">
          <input
            v-model="label"
            class="input min-w-0 flex-1"
            :placeholder="view.bank ? `${view.bank} ••${view.last4 ?? ''}` : t('bank.preview.labelPlaceholder')"
            :aria-label="t('bank.preview.label')"
            maxlength="60"
          />
          <input
            v-if="!view.last4"
            v-model="last4"
            class="input w-24"
            :placeholder="t('bank.preview.last4')"
            :aria-label="t('bank.preview.last4')"
            maxlength="4"
            inputmode="numeric"
          />
        </div>
        <div v-if="accountPick === 'new' && !view.fileCurrency">
          <label class="block text-xs font-semibold" for="bank-currency">{{ t('bank.preview.currency') }}</label>
          <select id="bank-currency" v-model="currencyPick" class="input">
            <option v-for="c in CURRENCIES" :key="c" :value="c">{{ currencyOptionLabel(c) }}</option>
          </select>
        </div>
      </div>

      <!-- Summary -->
      <dl class="grid grid-cols-2 gap-2 text-xs">
        <div>
          <dt class="text-smoke">{{ t('bank.preview.period') }}</dt>
          <dd class="font-semibold">{{ t('bank.statement.period', { from: day(view.periodFrom), to: day(view.periodTo) }) }}</dd>
        </div>
        <div>
          <dt class="text-smoke">{{ t('bank.preview.movements') }}</dt>
          <dd class="font-semibold" data-testid="bank-row-count">{{ view.rows.length }}</dd>
        </div>
        <div>
          <dt class="text-smoke">{{ t('bank.preview.out') }}</dt>
          <dd class="font-semibold">{{ money(totals.out) }}</dd>
        </div>
        <div>
          <dt class="text-smoke">{{ t('bank.preview.in') }}</dt>
          <dd class="font-semibold">{{ money(totals.in) }}</dd>
        </div>
      </dl>

      <!-- The balance check -->
      <div
        class="flex items-start gap-2 rounded-xl px-3 py-2 text-xs"
        :class="view.integrity === 'mismatch' ? 'bg-coral/10 text-coral' : 'bg-black/5'"
        data-testid="bank-integrity"
      >
        <AppIcon :name="view.integrity === 'reconciled' ? 'check' : view.integrity === 'mismatch' ? 'alert-triangle' : 'info'" class="mt-0.5 h-4 w-4 shrink-0" />
        <div class="min-w-0 flex-1 space-y-1">
          <div class="font-semibold">{{ t(`bank.integrity.${view.integrity}`) }}</div>
          <p>{{ t(`bank.integrityHint.${view.integrity}`) }}</p>
          <p v-for="(w, i) in notes" :key="i">{{ warningText(w) }}</p>
          <p v-if="refused">{{ t('bank.preview.refused') }}</p>
        </div>
      </div>

      <!-- Rows the balances point at: broken (never corrected) and signs the balances proved wrong -->
      <div v-if="broken.length || flipped.length" class="space-y-2" data-testid="bank-flagged">
        <div v-if="broken.length">
          <div class="mb-1 text-xs font-semibold text-coral">{{ t('bank.preview.broken') }}</div>
          <ul class="divide-y divide-black/5 text-xs">
            <li v-for="r in broken.slice(0, 10)" :key="`b${r.row}`" class="flex items-center justify-between gap-3 py-1.5">
              <span class="shrink-0 text-smoke">{{ t('bank.preview.rowN', { n: r.row }) }} · {{ day(r.bookedOn) }}</span>
              <span class="min-w-0 flex-1 truncate">{{ r.description }}</span>
              <span class="shrink-0 font-semibold tabular-nums">{{ money(r.amountMinor) }}</span>
            </li>
          </ul>
        </div>
        <div v-if="flipped.length">
          <div class="mb-1 text-xs font-semibold">{{ t('bank.preview.flipped') }}</div>
          <ul class="divide-y divide-black/5 text-xs">
            <li v-for="r in flipped.slice(0, 10)" :key="`f${r.row}`" class="flex items-center justify-between gap-3 py-1.5">
              <span class="shrink-0 text-smoke">{{ t('bank.preview.rowN', { n: r.row }) }} · {{ day(r.bookedOn) }}</span>
              <span class="min-w-0 flex-1 truncate">{{ r.description }}</span>
              <span class="shrink-0 font-semibold tabular-nums">{{ money(r.amountMinor) }}</span>
            </li>
          </ul>
        </div>
      </div>

      <!-- First movements: also the check of an inferred column mapping -->
      <div>
        <div class="mb-1 text-xs font-semibold">{{ t('bank.preview.first') }}</div>
        <ul class="divide-y divide-black/5 text-xs" data-testid="bank-first-rows">
          <li v-for="(r, i) in view.rows.slice(0, 5)" :key="i" class="flex items-center justify-between gap-3 py-1.5">
            <span class="shrink-0 text-smoke">{{ day(r.bookedOn) }}</span>
            <span class="min-w-0 flex-1 truncate">{{ r.description }}</span>
            <span class="shrink-0 font-semibold tabular-nums" :class="r.amountMinor < 0 ? 'text-coral' : 'text-herb-700'">{{ money(r.amountMinor) }}</span>
          </li>
        </ul>
        <p v-if="inferred" class="mt-1 text-xs text-smoke">{{ t('bank.preview.inferredWrong') }}</p>
      </div>

      <p v-if="error" class="text-xs font-semibold text-coral" role="alert">{{ t(`bank.error.${error}`) }}</p>

      <!-- Full-width, stacked: the phone's floating menu button sits over the bottom-right corner -->
      <div class="flex flex-col gap-2 sm:flex-row-reverse">
        <BaseButton class="w-full sm:w-auto" :disabled="!canSave" data-testid="bank-save" @click="save">
          {{ busy ? t('bank.preview.saving') : view.integrity === 'mismatch' ? t('bank.preview.confirmAnyway') : t('bank.preview.confirm') }}
        </BaseButton>
        <BaseButton class="w-full sm:w-auto" variant="ghost" @click="open = false">{{ t('bank.preview.cancel') }}</BaseButton>
      </div>
    </div>
  </BottomSheet>
</template>
