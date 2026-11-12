<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { apiFetch } from '../lib/api'
import { formatMoney } from '../i18n'
import { upgradeFrom } from '../lib/plans'
import { billingUrlSchema } from '../lib/schemas'
import { useEmailWaiting } from '../composables/useEmailWaiting'
import { useAuthStore } from '../stores/auth'
import BaseButton from '../components/BaseButton.vue'
import AppIcon from '../components/AppIcon.vue'
import PageNavButton from '../components/PageNavButton.vue'

/**
 * In-app plan comparison. Copy mirrors PLAN_LIMITS on the server and
 * docs/business-model.md — if limits change there, update pricing.ts
 * (both locales) here. The upgrade CTA opens Stripe Checkout for the
 * chosen billing interval; the plan only flips once the webhook fires.
 */
const { t, locale } = useI18n()
const auth = useAuthStore()
const route = useRoute()
const router = useRouter()

const isOwner = computed(() => auth.profile?.role === 'owner')
const plan = computed(() => auth.profile?.plan)

const interval = ref<'month' | 'year'>('month')
const busy = ref(false)

const FREE_ITEMS = ['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8', 'i9', 'i10', 'i11'] as const
const PRO_ITEMS = ['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8', 'i9', 'i10', 'i11'] as const
const MAX_ITEMS = ['i1', 'i2', 'i3'] as const

// Where the owner came from (a paywall notice's ?reason=): read once, so
// the strip above the plans says why they are here. Left in the URL — a
// refresh shows the same page.
const reason = typeof route.query.reason === 'string' ? route.query.reason : null
const context = computed(() => {
  const next = upgradeFrom(plan.value ?? 'free')
  if (!next) return null // the top plan has nothing to sell
  if (reason === 'email_quota') return t(`pricing.context.emailQuota.${next}`, auth.profile?.emailWaiting ?? 0)
  if (reason === 'email_free' && plan.value === 'free') return t('pricing.context.emailFree')
  if (reason === 'scan_limit') return t(`pricing.context.scanLimit.${next}`)
  if (reason === 'history' && plan.value === 'free') return t('pricing.context.history')
  return null
})

// From the email paywall: who sent what is waiting, and about how much it
// adds up to when every hint is in the base currency.
const waiting = useEmailWaiting(() => context.value !== null && reason === 'email_quota')
const named = computed(() => {
  const senders = waiting.value?.senders ?? []
  if (!senders.length) return null
  const shown = senders.slice(0, 3)
  const rest = senders.length - shown.length
  const who = new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(
    rest ? [...shown, t('pricing.context.moreSuppliers', rest)] : shown,
  )
  const total = waiting.value?.amountTotal
  return total
    ? t('pricing.context.namedTotal', { who, amount: formatMoney(total.value, total.currency) })
    : t('pricing.context.named', { who })
})

// Back from Stripe without paying: say nothing changed, then clean the URL.
const cancelled = route.query.billing === 'cancelled'
onMounted(() => {
  if (cancelled) void router.replace({ query: { ...route.query, billing: undefined } })
})

async function upgrade(toPlan: 'pro' | 'max'): Promise<void> {
  busy.value = true
  const res = await apiFetch(
    '/billing/checkout',
    // From the email paywall: Stripe brings the owner back to the email
    // card, which imports what was waiting once the plan flips.
    {
      method: 'POST',
      body: JSON.stringify({
        plan: toPlan,
        interval: interval.value,
        returnCard: reason === 'email_quota' || reason === 'email_free' ? 'email' : undefined,
      }),
    },
    billingUrlSchema,
  )
  busy.value = false
  // Success → hand off to Stripe's hosted checkout page.
  if (res.ok) window.location.href = res.data.url
  else alert(t('settings.plan.checkoutPlaceholder'))
}

/** Already subscribed → plan changes go through the Stripe portal
 * (a second checkout would create a second, parallel subscription). */
async function changePlan(): Promise<void> {
  busy.value = true
  const res = await apiFetch('/billing/portal', { method: 'POST' }, billingUrlSchema)
  busy.value = false
  if (res.ok) window.location.href = res.data.url
  else alert(t('settings.plan.checkoutPlaceholder'))
}
</script>

<template>
  <div class="mx-auto max-w-3xl space-y-6">
    <PageNavButton />
    <div class="space-y-2 text-center">
      <h1 class="text-2xl font-bold">{{ t('pricing.title') }}</h1>
      <p class="mx-auto max-w-xl text-sm leading-relaxed text-smoke">{{ t('pricing.subtitle') }}</p>
    </div>

    <p v-if="cancelled" class="text-center text-sm text-smoke" role="status">{{ t('pricing.cancelled') }}</p>
    <div v-if="context" class="space-y-1 rounded-xl bg-ember-50 px-4 py-3 text-center text-sm text-ember-700">
      <p v-if="named" class="font-semibold">{{ named }}</p>
      <p>{{ context }}</p>
    </div>

    <!-- Billing interval toggle -->
    <div class="flex items-center justify-center">
      <div class="inline-flex items-center gap-1 rounded-full bg-gray-100 p-1 text-sm">
        <button
          class="rounded-full px-4 py-1.5 font-medium transition-colors"
          :class="interval === 'month' ? 'bg-white text-ink shadow-sm' : 'text-smoke'"
          @click="interval = 'month'"
        >
          {{ t('pricing.billing.month') }}
        </button>
        <button
          class="flex items-center gap-1.5 rounded-full px-4 py-1.5 font-medium transition-colors"
          :class="interval === 'year' ? 'bg-white text-ink shadow-sm' : 'text-smoke'"
          @click="interval = 'year'"
        >
          {{ t('pricing.billing.year') }}
          <span class="rounded-full bg-herb-50 px-1.5 py-0.5 text-[10px] font-semibold text-herb-700">
            {{ t('pricing.billing.saveBadge') }}
          </span>
        </button>
      </div>
    </div>

    <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <!-- Free -->
      <div class="card space-y-4" :class="plan === 'free' ? 'border-ember/50' : ''">
        <div class="flex items-center justify-between">
          <div class="text-sm font-semibold">{{ t('pricing.free.name') }}</div>
          <span v-if="plan === 'free'" class="chip-up">{{ t('pricing.current') }}</span>
        </div>
        <div>
          <span class="text-3xl font-bold">{{ t('pricing.free.price') }}</span>
          <span class="ml-1 text-xs text-smoke">{{ t('pricing.free.period') }}</span>
        </div>
        <p class="text-xs text-smoke">{{ t('pricing.free.tagline') }}</p>
        <ul class="space-y-2 text-sm">
          <li v-for="k in FREE_ITEMS" :key="k" class="flex gap-2">
            <AppIcon name="check" class="mt-0.5 h-4 w-4 shrink-0 text-herb-600" />
            <span>{{ t(`pricing.free.${k}`) }}</span>
          </li>
        </ul>
      </div>

      <!-- Pro -->
      <div
        class="card relative space-y-4 overflow-hidden"
        :class="plan === 'pro' ? 'border-herb/60' : 'border-ember/40'"
      >
        <div class="pointer-events-none absolute -top-16 -right-16 h-40 w-40 rounded-full bg-ember/10 blur-2xl" aria-hidden="true" />
        <div class="flex items-center justify-between">
          <div class="text-sm font-semibold text-gradient">{{ t('pricing.pro.name') }}</div>
          <span v-if="plan === 'pro'" class="chip-down">{{ t('pricing.current') }}</span>
        </div>
        <div>
          <span class="text-3xl font-bold">
            {{ interval === 'year' ? t('pricing.pro.priceYear') : t('pricing.pro.priceMonth') }}
          </span>
          <span class="ml-1 text-xs text-smoke">
            {{ interval === 'year' ? t('pricing.pro.periodYear') : t('pricing.pro.periodMonth') }}
          </span>
          <div v-if="interval === 'year'" class="mt-0.5 text-xs text-herb-700">{{ t('pricing.pro.yearlyEquiv') }}</div>
        </div>
        <p class="text-xs text-smoke">{{ t('pricing.pro.tagline') }}</p>
        <p class="text-xs font-semibold text-ink">{{ t('pricing.pro.includes') }}</p>
        <ul class="space-y-2 text-sm">
          <li v-for="k in PRO_ITEMS" :key="k" class="flex gap-2">
            <AppIcon name="check" class="mt-0.5 h-4 w-4 shrink-0 text-herb-600" />
            <span>{{ t(`pricing.pro.${k}`) }}</span>
          </li>
        </ul>
        <BaseButton v-if="isOwner && plan === 'free'" class="w-full" :disabled="busy" @click="upgrade('pro')">
          {{ busy ? t('common.action.saving') : t('pricing.upgradeCta') }}
        </BaseButton>
      </div>

      <!-- Max -->
      <div
        class="card relative space-y-4 overflow-hidden"
        :class="plan === 'max' ? 'border-herb/60' : ''"
      >
        <div class="flex items-center justify-between">
          <div class="text-sm font-semibold">{{ t('pricing.max.name') }}</div>
          <span v-if="plan === 'max'" class="chip-down">{{ t('pricing.current') }}</span>
        </div>
        <div>
          <span class="text-3xl font-bold">
            {{ interval === 'year' ? t('pricing.max.priceYear') : t('pricing.max.priceMonth') }}
          </span>
          <span class="ml-1 text-xs text-smoke">
            {{ interval === 'year' ? t('pricing.max.periodYear') : t('pricing.max.periodMonth') }}
          </span>
          <div v-if="interval === 'year'" class="mt-0.5 text-xs text-herb-700">{{ t('pricing.max.yearlyEquiv') }}</div>
        </div>
        <p class="text-xs text-smoke">{{ t('pricing.max.tagline') }}</p>
        <p class="text-xs font-semibold text-ink">{{ t('pricing.max.includes') }}</p>
        <ul class="space-y-2 text-sm">
          <li v-for="k in MAX_ITEMS" :key="k" class="flex gap-2">
            <AppIcon name="check" class="mt-0.5 h-4 w-4 shrink-0 text-herb-600" />
            <span>{{ t(`pricing.max.${k}`) }}</span>
          </li>
        </ul>
        <BaseButton v-if="isOwner && plan === 'free'" class="w-full" :disabled="busy" @click="upgrade('max')">
          {{ busy ? t('common.action.saving') : t('pricing.upgradeCtaMax') }}
        </BaseButton>
        <BaseButton v-else-if="isOwner && plan === 'pro'" variant="ghost" class="w-full" :disabled="busy" @click="changePlan">
          {{ busy ? t('common.action.saving') : t('pricing.changeCta') }}
        </BaseButton>
      </div>
    </div>

    <!-- Grupo — roadmap, not yet purchasable -->
    <div class="card flex flex-col items-center gap-1 py-4 text-center sm:flex-row sm:justify-center sm:gap-2">
      <span class="text-sm text-smoke">{{ t('pricing.grupo.note') }}</span>
      <a href="mailto:hola@teremu.app" class="text-sm font-medium text-ember-700 hover:underline">
        {{ t('pricing.grupo.cta') }}
      </a>
    </div>

    <p class="text-center text-xs text-smoke">{{ t('pricing.vat') }}</p>
  </div>
</template>
