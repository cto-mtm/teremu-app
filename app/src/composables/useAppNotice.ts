import { computed, onScopeDispose, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { apiFetch } from '../lib/api'
import { bankNoticeActive, lowStockNoticeActive, pickNotice, posNoticeActive } from '../lib/appNotice'
import { GROCERY_COVER_DAYS, groceryList } from '../lib/domain'
import {
  bannerRows,
  EMPTY_LOW_STOCK,
  localDay,
  lowStockKey,
  markDone,
  parseLowStock,
  pruneDone,
  snooze,
  type LowStockState,
} from '../lib/lowStock'
import { bankNoticeResponseSchema, posNoticeResponseSchema } from '../lib/schemas'
import { useAuthStore } from '../stores/auth'
import { useKitchenStore } from '../stores/kitchen'

/**
 * The app notice that wins right now (lib/appNotice.ts: at most one), from
 * the profile — GET /me already applied permissions and each person's own
 * "later" — the route, and (low stock only) the kitchen store plus this
 * browser's own answers, with the copy and actions AppShell's slot draws.
 * `chrome`: whether the current page has the app's chrome (AppShell knows;
 * elsewhere it is a normal page).
 */
export function useAppNotice(chrome: () => boolean = () => true) {
  const { t, d } = useI18n()
  const route = useRoute()
  const auth = useAuthStore()

  const kitchen = useKitchenStore()

  const posPending = computed(() => auth.profile?.posPending ?? null)
  const bankDue = computed(() => auth.profile?.bankStatementDue ?? null)
  const routeName = computed(() => (route.name ? String(route.name) : null))

  // ── Low stock: the grocery list's rows, answered in this browser ──────
  const restaurantId = computed(() => auth.profile?.restaurantId ?? null)
  const lowState = ref<LowStockState>(EMPTY_LOW_STOCK)
  const today = ref(localDay())
  watch(
    restaurantId,
    (rid) => {
      try {
        lowState.value = rid ? parseLowStock(localStorage.getItem(lowStockKey(rid))) : EMPTY_LOW_STOCK
      } catch {
        lowState.value = EMPTY_LOW_STOCK
      }
    },
    { immediate: true },
  )
  function saveLowState(next: LowStockState): void {
    lowState.value = next
    const rid = restaurantId.value
    if (!rid) return
    try {
      localStorage.setItem(lowStockKey(rid), JSON.stringify(next))
    } catch {
      /* private mode / full storage: the answer lasts until reload */
    }
  }
  const groceryRows = computed(() =>
    auth.can('pantry') ? groceryList(kitchen.ingredients, kitchen.menuItems, kitchen.revenue, GROCERY_COVER_DAYS) : [],
  )
  const lowShown = computed(() => bannerRows(groceryRows.value, lowState.value, today.value))
  // Restocked ingredients forget their "done" — only against a finished
  // load: the store is empty after a location switch (reset) and before
  // the first load, and pruning then would forget every "done".
  watch(groceryRows, (rows) => {
    if (!kitchen.loaded || kitchen.loading) return
    const next = pruneDone(lowState.value, rows)
    if (next !== lowState.value) saveLowState(next)
  })
  // A new day wakes a "later": checked on navigation and when the app
  // comes back to the foreground (a tablet left open overnight).
  const refreshDay = (): void => {
    today.value = localDay()
  }
  watch(() => route.fullPath, refreshDay)
  document.addEventListener('visibilitychange', refreshDay)
  onScopeDispose(() => document.removeEventListener('visibilitychange', refreshDay))

  const winner = computed(() =>
    pickNotice({
      lowStock: lowStockNoticeActive({ count: lowShown.value.length, chrome: chrome() }),
      posPending: posNoticeActive({
        pending: posPending.value,
        chrome: chrome(),
        routeName: routeName.value,
        routeProvider: typeof route.params.provider === 'string' ? route.params.provider : null,
      }),
      bankStatement: bankNoticeActive({ due: !!bankDue.value, chrome: chrome() }),
    }),
  )

  /** "Square: 2 productos y 1 sección por confirmar" → the review page. */
  const pos = computed(() => {
    const p = posPending.value
    if (!p) return null
    const provider = t(`integrations.provider.${p.provider}`)
    const products = p.questions > 0 ? t('shell.notice.pos.products', { n: p.questions }, p.questions) : ''
    const sections = p.sections > 0 ? t('shell.notice.pos.sections', { n: p.sections }, p.sections) : ''
    const what = products && sections ? t('shell.notice.pos.both', { products, sections }) : products || sections
    return {
      id: 'posPending',
      icon: 'store' as const,
      title: t('shell.notice.pos.title', { provider, what }),
      body: t('shell.notice.pos.body', { provider }),
      to: { name: 'pos-links', params: { provider: p.provider } },
      actionLabel: t('shell.notice.pos.review'),
      dismissLabel: t('shell.notice.pos.later'),
    }
  })

  /**
   * "Sube el extracto de octubre" (an account lacks it) or, with no account
   * yet but last month's invoices or expenses in, "Sube tu extracto de
   * octubre y te diremos qué pagos no tienen factura". Upload opens the one
   * scanner (statements come in like every document); members who can't
   * scan only get the two ways to put it off.
   */
  const bank = computed(() => {
    const due = bankDue.value
    if (!due) return null
    // Mid-month at noon: no timezone can move it into a neighbouring month.
    const month = d(new Date(`${due.period}-15T12:00:00`), 'monthLong')
    const first = due.kind === 'first'
    const missing = due.accounts.length > 1 ? ` ${t('bank.banner.accounts', { accounts: due.accounts.map((a) => a.label).join(', ') })}` : ''
    return {
      id: 'bankStatement',
      icon: 'book' as const,
      title: first ? t('bank.banner.firstTitle', { month }) : t('bank.banner.title', { month }),
      body: first ? t('bank.banner.firstBody') : `${t('bank.banner.body')}${missing}`,
      ...(auth.can('scan') ? { to: { name: 'scan' }, actionLabel: t('bank.banner.upload') } : {}),
      secondaryLabel: t('bank.banner.snooze'),
      dismissLabel: t('bank.banner.dismiss'),
    }
  })

  /** "Tomate, Aceite y 2 más se acaban pronto" → the grocery list. */
  const lowStock = computed(() => {
    const rows = lowShown.value
    if (!rows.length) return null
    const shown = rows.slice(0, 3).map((r) => r.ingredient.name)
    const more = rows.length - shown.length
    const names = more > 0 ? t('shell.notice.lowStock.more', { names: shown.join(', '), n: more }) : shown.join(', ')
    return {
      id: 'lowStock',
      icon: 'pantry' as const,
      title: t('shell.notice.lowStock.title', { names }, rows.length),
      body: t('shell.notice.lowStock.body'),
      to: { name: 'pantry', query: { sheet: 'grocery' } },
      actionLabel: t('shell.notice.lowStock.open'),
      secondaryLabel: t('shell.notice.lowStock.done'),
      dismissLabel: t('shell.notice.lowStock.later'),
    }
  })
  /** "Ya lo pedí": quiet until they stop being low and run low again. */
  function lowStockDone(): void {
    saveLowState(markDone(lowState.value, lowShown.value))
  }
  /** "Más tarde": back tomorrow. */
  function lowStockLater(): void {
    saveLowState(snooze(lowState.value, today.value))
  }

  const busy = ref(false)

  /** "Más tarde": hidden for this person until the POS's next business
   * day, server-side (it follows them) — with the counts they saw, so more
   * waiting than that brings it back at once. */
  async function putOffPos(): Promise<void> {
    const p = posPending.value
    if (!p || !auth.profile || busy.value) return
    busy.value = true
    const res = await apiFetch('/me/notices/pos-pending', { method: 'PUT', body: JSON.stringify(p) }, posNoticeResponseSchema)
    busy.value = false
    if (res.ok && auth.profile) auth.profile = { ...auth.profile, posPending: res.data.posPending ?? null }
  }

  /** "Recordarme en 3 días" / "Este mes no": per person and month,
   * server-side (it follows them across devices). On a failure the notice
   * still steps aside for now; GET /me brings it back on the next load. */
  async function putOffBank(action: 'snooze' | 'dismiss'): Promise<void> {
    const due = bankDue.value
    if (!due || !auth.profile || busy.value) return
    busy.value = true
    const res = await apiFetch(
      '/me/notices/bank-statement',
      { method: 'PUT', body: JSON.stringify({ period: due.period, action }) },
      bankNoticeResponseSchema,
    )
    busy.value = false
    if (auth.profile) auth.profile = { ...auth.profile, bankStatementDue: res.ok ? (res.data.bankStatementDue ?? null) : null }
  }

  /** Re-read the count alone (after an answer on the review page): the
   * notice is right the moment the owner leaves it. */
  async function refreshPos(): Promise<void> {
    const res = await apiFetch('/me/notices/pos-pending', undefined, posNoticeResponseSchema)
    if (res.ok && auth.profile) auth.profile = { ...auth.profile, posPending: res.data.posPending ?? null }
  }

  return { winner, pos, bank, lowStock, busy, putOffPos, putOffBank, refreshPos, lowStockDone, lowStockLater }
}
