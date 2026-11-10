<script setup lang="ts">
import { computed, watch } from 'vue'
import { useRoute, useRouter, RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { ref } from 'vue'
import { useInvoicesStore } from '../stores/invoices'
import { useKitchenStore } from '../stores/kitchen'
import { useAuthStore } from '../stores/auth'
import { sameTaxId, taxIdLooksValid, vendorKey } from '@teremu/shared'
import { useTaxIdLabel } from '../composables/useTaxIdLabel'
import { useGrocery } from '../composables/useGrocery'
import {
  vendorExpensesFor,
  vendorInvoicesFor,
  vendorSuppliedLines,
  vendorSpendTotals,
  vendorSummaries,
} from '../lib/domain'
import { useRange } from '../composables/useRange'
import MiniBars from '../components/MiniBars.vue'
import RangeTabs from '../components/RangeTabs.vue'
import BaseButton from '../components/BaseButton.vue'
import VendorOrder from '../components/VendorOrder.vue'
import AppIcon from '../components/AppIcon.vue'

/** One vendor: every invoice they sent and every ingredient they supply. */
const { t, n, d } = useI18n()
const route = useRoute()
const router = useRouter()
const invoicesStore = useInvoicesStore()
const kitchen = useKitchenStore()

const key = computed(() => String(route.params.key))
const summary = computed(() =>
  vendorSummaries(invoicesStore.invoices, kitchen.expenses).find((v) => v.key === key.value),
)
// Spend per bucket of the selected range (RangeTabs, #9).
const { window: win, ticks, bucketLabel } = useRange()
const trend = computed(() => vendorSpendTotals(win.value, invoices.value, key.value))
const trendTitles = computed(() => trend.value.map((v, i) => `${bucketLabel(i)} · ${n(v, 'currency')}`))

// ── Ordering contact (email for orders, phone for WhatsApp) ─────
const auth = useAuthStore()
// What the grocery list would order from this vendor now (same rows as the Pantry sheet).
const { byVendor: groceryByVendor } = useGrocery()
const orderRows = computed(() => {
  const rows = groceryByVendor.value.find((g) => g.vendor && vendorKey(g.vendor) === key.value)?.rows ?? []
  return rows.some((r) => r.suggestedQty > 0) ? rows : []
})
const contact = computed(() => kitchen.vendorContacts.find((c) => c.vendorKey === key.value))
const contactEmail = ref('')
const contactPhone = ref('')
const contactTaxId = ref('')
const contactSaved = ref(false)
watch(
  contact,
  (c) => {
    contactEmail.value = c?.email ?? ''
    contactPhone.value = c?.phone ?? ''
    contactTaxId.value = c?.taxId ?? ''
  },
  { immediate: true },
)

// ── Tax id (CIF / NIF · EIN · RIF — the country pack's label) ───
// Typed in the contact card, or filed by the first approved invoice that
// printed one. A later invoice with a different id is a note, never an
// overwrite; the format check is a hint only (docs/client-feedback-2026-11-plan.md #8).
const profile = computed(() => auth.profile?.countryProfile)
const taxIdLabel = useTaxIdLabel()
const taxId = computed(() => contact.value?.taxId ?? null)
const taxIdWrong = computed(() => !taxIdLooksValid(taxId.value, profile.value?.taxIdPattern))
const taxIdConflicts = computed(() => contact.value?.taxIdConflicts ?? [])
// Two vendor names, one tax id: probably one business under two spellings.
// Only a hint — merging vendors needs a vendor alias table (not built).
const sameTaxIdAs = computed(() =>
  taxId.value
    ? kitchen.vendorContacts.filter((c) => c.vendorKey !== key.value && sameTaxId(c.taxId, taxId.value)).map((c) => c.name)
    : [],
)

async function saveContact(): Promise<void> {
  if (!summary.value) return
  const ok = await kitchen.saveVendorContact(
    key.value,
    summary.value.name,
    contactEmail.value.trim(),
    contactPhone.value.trim(),
    // Sent only when edited, so saving an email keeps the conflict notes.
    contactTaxId.value.trim() !== (contact.value?.taxId ?? '') ? contactTaxId.value.trim() : undefined,
  )
  if (ok) {
    contactSaved.value = true
    setTimeout(() => (contactSaved.value = false), 2000)
  }
}

// Shared domain helpers — the dashboard's Providers tab derives the
// same views, so the two surfaces can never drift.
const vendorExpenses = computed(() => vendorExpensesFor(kitchen.expenses, key.value))
// Documents open in Triage: only linked for a member who may read it
// (otherwise the route guard would bounce the click elsewhere).
const canOpenDocs = computed(() => auth.can('triage'))
const docLink = (id: string | null | undefined): string | null => (id && canOpenDocs.value ? `/triage/${id}` : null)
const invoices = computed(() => vendorInvoicesFor(invoicesStore.invoices, key.value))
const supplied = computed(() => vendorSuppliedLines(invoices.value))
</script>

<template>
  <div v-if="!summary" class="py-10 text-center text-sm text-smoke">
    {{ t('vendors.detail.notFound') }}
  </div>

  <div v-else class="space-y-4">
    <div class="flex items-center gap-3">
      <button class="text-smoke" :aria-label="t('common.action.back')" @click="router.push('/vendors')"><AppIcon name="arrow-left" class="h-5 w-5 shrink-0" /></button>
      <div class="min-w-0 flex-1">
        <!-- HERO TARGET: same name as the list card -->
        <h1
          class="truncate text-xl leading-tight font-bold"
          :style="{ viewTransitionName: 'vendor-' + summary.key }"
        >
          {{ summary.name }}
        </h1>
        <div v-if="taxId" class="text-xs text-smoke">
          {{ taxIdLabel }} {{ taxId }}
          <span v-if="taxIdWrong" class="text-ember-700">· {{ t('vendors.detail.taxIdLooksWrong', { label: taxIdLabel }) }}</span>
        </div>
        <div class="text-xs text-smoke">
          {{ t('vendors.receipts', { n: summary.invoiceCount }, summary.invoiceCount) }} · {{ n(summary.totalSpend, 'currency') }}
        </div>
      </div>
    </div>

    <!-- Tax id notes: a later invoice printed a different id; another vendor shares this one -->
    <div v-if="taxIdConflicts.length || sameTaxIdAs.length" class="card space-y-1 text-xs">
      <div v-for="c in taxIdConflicts" :key="c.invoiceId + c.taxId" class="text-ember-700">
        {{ t('vendors.detail.taxIdConflict', { label: taxIdLabel, taxId: c.taxId }) }}
        <RouterLink :to="`/triage/${c.invoiceId}`" class="underline">{{ t('vendors.detail.taxIdConflictOpen') }}</RouterLink>
      </div>
      <div v-for="name in sameTaxIdAs" :key="name" class="text-smoke">
        {{ t('vendors.detail.taxIdShared', { label: taxIdLabel, vendor: name }) }}
      </div>
    </div>

    <template v-if="invoices.length">
      <RangeTabs />
      <div class="card">
        <div class="mb-2 text-sm font-semibold">{{ t('vendors.detail.trendTitle') }}</div>
        <MiniBars v-if="trend.some((v) => v > 0)" :values="trend" :height="64" :ticks="ticks(4)" :titles="trendTitles" />
        <p v-else class="text-xs text-smoke">{{ t('range.empty') }}</p>
      </div>
    </template>

    <!-- What to order from them now (the grocery list's lines), with the ways to send it -->
    <div v-if="orderRows.length" class="card space-y-2" data-testid="vendor-suggested-order">
      <div class="text-sm font-semibold">{{ t('pantry.order.suggested') }}</div>
      <p class="text-xs text-smoke">{{ t('pantry.order.suggestedDesc') }}</p>
      <VendorOrder :vendor="summary.name" :rows="orderRows" :heading="false" />
    </div>

    <!-- Ordering contact: feeds the grocery list's send buttons -->
    <div v-if="auth.can('pantry', 'edit')" class="card space-y-2">
      <div class="text-sm font-semibold">{{ t('vendors.detail.contactTitle') }}</div>
      <div class="flex flex-wrap gap-2">
        <input v-model="contactEmail" type="email" class="input min-w-40 flex-1" :placeholder="t('vendors.detail.contactEmail')" />
        <input v-model="contactPhone" class="input min-w-32 flex-1" :placeholder="t('vendors.detail.contactPhone')" />
        <input
          v-model="contactTaxId"
          class="input min-w-32 flex-1"
          maxlength="32"
          :aria-label="taxIdLabel"
          :placeholder="profile?.taxIdExample ? `${taxIdLabel} (${profile.taxIdExample})` : taxIdLabel"
        />
        <BaseButton variant="ghost" @click="saveContact">
          {{ contactSaved ? t('vendors.detail.contactSaved') : t('common.action.save') }}
          <AppIcon v-if="contactSaved" name="check" class="h-4 w-4 shrink-0" />
        </BaseButton>
      </div>
    </div>

    <div v-if="vendorExpenses.length" class="card p-0">
      <div class="px-4 pt-3 pb-1 text-sm font-semibold">{{ t('vendors.detail.expensesTitle') }}</div>
      <div class="divide-y divide-gray-100">
        <!-- A bill approved as an expense opens its document (read-only,
             with the photo); a manual entry has none to open. -->
        <component
          :is="docLink(e.invoiceId) ? RouterLink : 'div'"
          v-for="e in vendorExpenses"
          :key="e.id"
          :to="docLink(e.invoiceId) ?? undefined"
          class="group flex items-center justify-between gap-2 px-4 py-3"
          :class="docLink(e.invoiceId) ? 'hover:bg-gray-50' : ''"
          data-testid="vendor-expense-row"
        >
          <div class="min-w-0">
            <div class="text-sm font-medium">{{ e.tag }}</div>
            <div class="truncate text-xs text-smoke">
              {{ d(new Date(e.date + 'T12:00:00'), 'short') }}<template v-if="e.note"> · {{ e.note }}</template>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-2 text-sm font-semibold">
            {{ n(e.amount, 'currency') }}
            <AppIcon v-if="docLink(e.invoiceId)" name="chevron-right" class="h-4 w-4 shrink-0 text-gray-300 group-hover:text-ember-700" />
          </div>
        </component>
      </div>
    </div>

    <div v-if="invoices.length" class="card p-0">
      <div class="px-4 pt-3 pb-1 text-sm font-semibold">{{ t('vendors.detail.receiptsTitle') }}</div>
      <div class="divide-y divide-gray-100">
        <!-- Clickable: opens the read-only receipt with the original photo -->
        <component
          :is="docLink(inv.id) ? RouterLink : 'div'"
          v-for="inv in invoices"
          :key="inv.id"
          :to="docLink(inv.id) ?? undefined"
          class="group flex items-center justify-between gap-2 px-4 py-3"
          :class="docLink(inv.id) ? 'hover:bg-gray-50' : ''"
        >
          <div>
            <div class="text-sm font-medium">
              {{ inv.invoiceDate ? d(new Date(inv.invoiceDate + 'T12:00:00'), 'short') : '—' }}
            </div>
            <div class="text-xs text-smoke">{{ t('vendors.detail.items', { n: inv.lineItems.length }, inv.lineItems.length) }}</div>
          </div>
          <div class="flex shrink-0 items-center gap-2 text-sm font-semibold">
            {{ n(inv.total ?? 0, 'currency') }}
            <AppIcon v-if="docLink(inv.id)" name="chevron-right" class="h-4 w-4 shrink-0 text-gray-300 group-hover:text-ember-700" />
          </div>
        </component>
      </div>
    </div>

    <div v-if="supplied.length" class="card p-0">
      <div class="px-4 pt-3 pb-1 text-sm font-semibold">{{ t('vendors.detail.ingredientsTitle') }}</div>
      <div class="divide-y divide-gray-100">
        <component
          :is="line.ingredientId && kitchen.ingredientMap.has(line.ingredientId) ? RouterLink : 'div'"
          v-for="line in supplied"
          :key="line.key"
          :to="line.ingredientId ? `/pantry/${line.ingredientId}` : undefined"
          class="flex items-center justify-between px-4 py-3"
          :class="line.ingredientId && kitchen.ingredientMap.has(line.ingredientId) ? 'hover:bg-gray-50' : ''"
        >
          <div class="text-sm font-medium">{{ line.name }}</div>
          <div class="text-xs text-smoke">
            {{ t('vendors.detail.lastPaid', { price: n(line.unitPrice, 'currency'), unit: t('common.unit.' + line.unit) }) }}
          </div>
        </component>
      </div>
    </div>
  </div>
</template>
