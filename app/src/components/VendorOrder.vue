<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { vendorKey, type GroceryRow } from '../lib/domain'
import { mailtoLink } from '../lib/mailto'
import { whatsappLink } from '../lib/phone'
import { useAuthStore } from '../stores/auth'
import { useKitchenStore } from '../stores/kitchen'
import AppIcon from './AppIcon.vue'

/**
 * One vendor's order: the message, and the ways to send it. Teremu never
 * sends it: Email opens the owner's own mail app (mailto:), WhatsApp opens
 * a chat (wa.me), Copy puts it on the clipboard. A vendor with no email or
 * phone saved gets the way to add one instead, so the buttons can work.
 * Used by the Pantry's grocery sheet and the vendor page
 * (docs/assistant-refinement-plan.md §2, §3).
 */
const props = defineProps<{ vendor: string; rows: GroceryRow[]; heading?: boolean }>()
const { t, n } = useI18n()
const auth = useAuthStore()
const kitchen = useKitchenStore()

const contact = computed(() => kitchen.vendorContacts.find((c) => c.vendorKey === vendorKey(props.vendor)))

const lines = computed(() => props.rows.filter((r) => r.suggestedQty > 0))

/** The order as text: what WhatsApp opens with, the email body, and "copy order". */
const text = computed(() =>
  [
    `${t('pantry.grocery.title')} - ${props.vendor}:`,
    ...lines.value.map((r) => `• ${r.ingredient.name}: ${n(r.suggestedQty)} ${t('common.unit.' + r.ingredient.unit)}`),
  ].join('\n'),
)

const emailUrl = computed(() => mailtoLink(contact.value?.email ?? '', t('pantry.grocery.emailSubject'), text.value))
// A phone typed without a country code gets the restaurant's (B5).
const dialCode = computed(() => auth.profile?.countryProfile?.dialCode ?? null)
const whatsappUrl = computed(() => whatsappLink(contact.value?.phone ?? '', dialCode.value, text.value))

const copied = ref(false)
async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(text.value)
    copied.value = true
    setTimeout(() => (copied.value = false), 2500)
  } catch {
    alert(t('pantry.grocery.copyFailed'))
  }
}
</script>

<template>
  <div class="space-y-1.5" data-testid="vendor-order">
    <div class="flex items-center justify-between gap-2">
      <div v-if="heading !== false" class="text-xs font-semibold text-smoke uppercase">{{ vendor }}</div>
      <div v-if="lines.length" class="ml-auto flex gap-1.5">
        <a
          v-if="emailUrl"
          :href="emailUrl"
          class="rounded-full bg-ember-50 px-2.5 py-1 text-[11px] font-semibold text-ember-700 hover:bg-ember-100"
        >
          {{ t('pantry.grocery.sendEmail') }}
        </a>
        <a
          v-if="whatsappUrl"
          :href="whatsappUrl"
          target="_blank"
          rel="noopener"
          class="rounded-full bg-herb-50 px-2.5 py-1 text-[11px] font-semibold text-herb-700 hover:bg-herb-100"
        >
          WhatsApp
        </a>
        <button class="rounded-full bg-gray-100 px-2.5 py-1 text-[11px] font-semibold text-smoke hover:bg-gray-200" @click="copy">
          {{ copied ? t('pantry.grocery.orderCopied') : t('pantry.grocery.copyOrder') }}
          <AppIcon v-if="copied" name="check" class="icon-inline" />
        </button>
      </div>
    </div>
    <details v-if="lines.length" class="text-[11px] text-smoke">
      <summary class="cursor-pointer">{{ t('pantry.order.preview') }}</summary>
      <pre class="mt-1 rounded-lg bg-gray-50 p-2 font-sans whitespace-pre-wrap" data-testid="vendor-order-text">{{ text }}</pre>
    </details>
    <p v-if="lines.length && !emailUrl && !whatsappUrl" class="text-[11px] text-smoke" data-testid="vendor-order-nocontact">
      {{ t('pantry.grocery.noContact') }}
      <RouterLink
        v-if="auth.can('vendors')"
        :to="`/vendors/${vendorKey(vendor)}`"
        class="font-semibold text-ember-700 hover:underline"
      >
        {{ t('pantry.order.addContact') }}
      </RouterLink>
    </p>
  </div>
</template>
