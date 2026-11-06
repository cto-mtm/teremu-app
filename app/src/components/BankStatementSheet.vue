<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { bankNameForCode, mappingComplete, presetById, type ColumnMapping, type ColumnRole, type StatementWarning } from '@teremu/shared'
import { CURRENCIES } from '../lib/schemas'
import type { Currency } from '../lib/types'
import { useAuthStore } from '../stores/auth'
import { useBankStore, type AccountChoice } from '../stores/bank'
import { currencyOptionLabel } from '../i18n'
import BottomSheet from './BottomSheet.vue'
import BaseButton from './BaseButton.vue'
import AppIcon from './AppIcon.vue'

/**
 * The statement preview (docs/bank-feeds.md §The monthly loop, step 2):
 * account, period, movements, the balance check, and — the first time a
 * CSV / Excel layout is seen — the column mapper. Opens wherever the
 * statement was dropped (the scanner, /bank) for the head of the bank
 * store's `staged` queue; saving lands on /bank.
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
const mapping = ref<ColumnMapping | null>(null)
const editing = ref(false)
const accountPick = ref<string>('new')
const label = ref('')
const last4 = ref('')
const currencyPick = ref<Currency>('EUR')
const busy = ref(false)
const error = ref<string | null>(null)

// ── What the sheet shows, whatever the source ──
interface View {
  format: string
  bank: string | null
  periodFrom: string | null
  periodTo: string | null
  rows: { bookedOn: string; amountMinor: number; description: string }[]
  integrity: 'balanced' | 'unchecked' | 'mismatch'
  warnings: StatementWarning[]
  fileCurrency: Currency | null
  last4: string | null
}

const tableStatement = computed(() => {
  const s = current.value
  return s?.kind === 'table' && mapping.value && mappingComplete(mapping.value) ? bank.readTable(s, mapping.value) : null
})

const view = computed<View | null>(() => {
  const s = current.value
  if (!s) return null
  if (s.kind === 'pdf') {
    const st = s.statement
    return {
      format: st.format,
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
  const st = s.kind === 'parsed' ? s.statement : tableStatement.value
  if (!st) return null
  return {
    format: st.format,
    bank: bankNameForCode(st.account.bankCode) ?? presetById(st.presetId)?.bank ?? null,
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

watch(
  () => current.value?.key,
  () => {
    const s = current.value
    error.value = null
    busy.value = false
    mapping.value = s?.kind === 'table' ? (s.layout.mapping ?? s.layout.guess) : null
    editing.value = s?.kind === 'table' && !s.layout.mapping
    const known = view.value?.last4 ? bank.activeAccounts.find((a) => a.last4 === view.value?.last4) : undefined
    accountPick.value = known?.id ?? (view.value?.last4 ? 'new' : (bank.activeAccounts[0]?.id ?? 'new'))
    label.value = ''
    last4.value = ''
    currencyPick.value = view.value?.fileCurrency ?? auth.profile?.currency ?? 'EUR'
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
const warningText = (w: StatementWarning) =>
  w.code === 'rows_skipped'
    ? t('bank.warning.rows_skipped', { n: w.count ?? 0 }, w.count ?? 0)
    : t(`bank.warning.${w.code}`, { gap: money(Math.abs(w.gapMinor ?? 0)), row: w.row ?? 0 })

// ── The mapper: one role per column ──
const SINGLE_ROLES = ['date', 'valueDate', 'amount', 'debit', 'credit', 'balance', 'reference', 'checkNumber'] as const
const ROLES: (ColumnRole | 'ignore')[] = ['ignore', 'date', 'description', 'amount', 'debit', 'credit', 'valueDate', 'balance', 'reference', 'checkNumber']
const table = computed(() => (current.value?.kind === 'table' ? current.value : null))
const columns = computed(() => {
  const s = table.value
  if (!s) return 0
  return Math.max(s.layout.header?.length ?? 0, ...s.table.slice(s.layout.headerRow + 1, s.layout.headerRow + 6).map((r) => r.length))
})
const sampleRows = computed(() => (table.value ? table.value.table.slice(table.value.layout.headerRow + 1, table.value.layout.headerRow + 6) : []))

function roleOf(i: number): ColumnRole | 'ignore' {
  const m = mapping.value
  if (!m) return 'ignore'
  if (m.description.includes(i)) return 'description'
  return SINGLE_ROLES.find((r) => m[r] === i) ?? 'ignore'
}

function setRole(i: number, role: ColumnRole | 'ignore') {
  const m: ColumnMapping = { ...(mapping.value ?? { date: -1, description: [] }), description: [...(mapping.value?.description ?? [])] }
  m.description = m.description.filter((c) => c !== i)
  for (const r of SINGLE_ROLES) if (m[r] === i) r === 'date' ? (m.date = -1) : delete m[r]
  if (role === 'description') m.description = [...m.description, i].sort((a, b) => a - b)
  else if (role === 'date') m.date = i
  else if (role !== 'ignore') {
    m[role] = i
    // One signed amount, or debit + credit — never both.
    if (role === 'amount') {
      delete m.debit
      delete m.credit
    } else if (role === 'debit' || role === 'credit') delete m.amount
  }
  mapping.value = m
}

function setInvert(on: boolean) {
  if (mapping.value) mapping.value = { ...mapping.value, invertSign: on || undefined }
}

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
  const tableArgs =
    s.kind === 'table' && tableStatement.value && mapping.value
      ? { statement: tableStatement.value, mapping: mapping.value, saveMapping: editing.value || !s.layout.preset }
      : undefined
  const err = await bank.confirm(s, account, currency.value, tableArgs)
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
    <div v-if="current" class="space-y-4" data-testid="bank-sheet">
      <div>
        <div class="text-sm font-semibold">{{ t('bank.preview.title') }}</div>
        <p class="truncate text-xs text-smoke">
          {{ current.kind === 'pdf' ? current.statement.fileName : current.fileName }}
          · {{ t(`bank.format.${view?.format ?? (table?.format ?? 'csv')}`) }}
        </p>
        <p v-if="bank.staged.length > 1" class="text-xs text-smoke">{{ t('bank.preview.more', { n: bank.staged.length - 1 }, bank.staged.length - 1) }}</p>
      </div>

      <!-- A known layout: shown once, correctable -->
      <div v-if="table?.layout.preset && !editing" class="flex items-center justify-between gap-2 rounded-xl bg-ember-50 px-3 py-2 text-xs">
        <span>{{ t('bank.preview.preset', { bank: table.layout.preset.bank }) }}</span>
        <button class="font-semibold underline" @click="editing = true">{{ t('bank.preview.presetWrong') }}</button>
      </div>

      <!-- The mapper: the first rows, one role per column -->
      <div v-if="table && editing" class="space-y-2" data-testid="bank-mapper">
        <div class="text-sm font-semibold">{{ t('bank.mapper.title') }}</div>
        <p class="text-xs text-smoke">{{ t('bank.mapper.hint') }}</p>
        <div class="overflow-x-auto">
          <table class="min-w-full text-xs">
            <thead>
              <tr>
                <th v-for="i in columns" :key="i" class="p-1 text-left align-bottom">
                  <select
                    class="w-28 rounded-lg border border-black/10 bg-white p-1 text-xs"
                    :aria-label="t('bank.mapper.column', { n: i })"
                    :data-testid="`bank-role-${i - 1}`"
                    :value="roleOf(i - 1)"
                    @change="setRole(i - 1, ($event.target as HTMLSelectElement).value as ColumnRole | 'ignore')"
                  >
                    <option v-for="r in ROLES" :key="r" :value="r">{{ t(`bank.mapper.role.${r}`) }}</option>
                  </select>
                  <div class="mt-1 truncate font-semibold text-smoke">{{ table.layout.header?.[i - 1] ?? '' }}</div>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, r) in sampleRows" :key="r" class="border-t border-black/5">
                <td v-for="i in columns" :key="i" class="max-w-[7rem] truncate p-1">{{ row[i - 1] ?? '' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <label v-if="mapping?.amount !== undefined" class="flex items-center gap-2 text-xs">
          <input type="checkbox" :checked="!!mapping?.invertSign" @change="setInvert(($event.target as HTMLInputElement).checked)" />
          {{ t('bank.mapper.invert') }}
        </label>
        <p v-if="!tableStatement" class="text-xs text-coral">{{ t('bank.mapper.incomplete') }}</p>
      </div>
      <button v-else-if="table" class="text-xs font-semibold underline" @click="editing = true">{{ t('bank.mapper.edit') }}</button>

      <template v-if="view">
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
          <AppIcon :name="view.integrity === 'balanced' ? 'check' : view.integrity === 'mismatch' ? 'alert-triangle' : 'info'" class="mt-0.5 h-4 w-4 shrink-0" />
          <div class="space-y-1">
            <div class="font-semibold">{{ t(`bank.integrity.${view.integrity}`) }}</div>
            <p v-for="(w, i) in view.warnings" :key="i">{{ warningText(w) }}</p>
            <p v-if="refused">{{ t('bank.preview.refused') }}</p>
          </div>
        </div>

        <!-- First movements -->
        <div>
          <div class="mb-1 text-xs font-semibold">{{ t('bank.preview.first') }}</div>
          <ul class="divide-y divide-black/5 text-xs">
            <li v-for="(r, i) in view.rows.slice(0, 5)" :key="i" class="flex items-center justify-between gap-3 py-1.5">
              <span class="shrink-0 text-smoke">{{ day(r.bookedOn) }}</span>
              <span class="min-w-0 flex-1 truncate">{{ r.description }}</span>
              <span class="shrink-0 font-semibold tabular-nums" :class="r.amountMinor < 0 ? 'text-coral' : 'text-herb-700'">{{ money(r.amountMinor) }}</span>
            </li>
          </ul>
        </div>
      </template>

      <p v-if="error" class="text-xs font-semibold text-coral" role="alert">{{ t(`bank.error.${error}`) }}</p>

      <div class="flex justify-end gap-2">
        <BaseButton variant="ghost" @click="open = false">{{ t('bank.preview.cancel') }}</BaseButton>
        <BaseButton :disabled="!canSave" data-testid="bank-save" @click="save">
          {{ busy ? t('bank.preview.saving') : t('bank.preview.confirm') }}
        </BaseButton>
      </div>
    </div>
  </BottomSheet>
</template>
