import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { apiFetch } from '../lib/api'
import { bankNoticeActive, pickNotice, posNoticeActive } from '../lib/appNotice'
import { posNoticeResponseSchema } from '../lib/schemas'
import { useAuthStore } from '../stores/auth'

/**
 * The app notice that wins right now (lib/appNotice.ts: at most one), from
 * the profile — GET /me already applied permissions and each person's own
 * "later" — and the route. AppShell draws the POS one in its slot; Pulse's
 * bank banner asks whether it is its turn. `chrome`: whether the current
 * page has the app's chrome (AppShell knows; elsewhere it is a normal page).
 */
export function useAppNotice(chrome: () => boolean = () => true) {
  const { t } = useI18n()
  const route = useRoute()
  const auth = useAuthStore()

  const posPending = computed(() => auth.profile?.posPending ?? null)
  const routeName = computed(() => (route.name ? String(route.name) : null))

  const winner = computed(() =>
    pickNotice({
      posPending: posNoticeActive({
        pending: posPending.value,
        chrome: chrome(),
        routeName: routeName.value,
        routeProvider: typeof route.params.provider === 'string' ? route.params.provider : null,
      }),
      bankStatement: bankNoticeActive({ due: !!auth.profile?.bankStatementDue, routeName: routeName.value }),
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

  /** "Más tarde": hidden for this person until the POS's next business
   * day, server-side (it follows them) — with the counts they saw, so more
   * waiting than that brings it back at once. */
  const busy = ref(false)
  async function putOffPos(): Promise<void> {
    const p = posPending.value
    if (!p || !auth.profile || busy.value) return
    busy.value = true
    const res = await apiFetch('/me/notices/pos-pending', { method: 'PUT', body: JSON.stringify(p) }, posNoticeResponseSchema)
    busy.value = false
    if (res.ok && auth.profile) auth.profile = { ...auth.profile, posPending: res.data.posPending ?? null }
  }

  /** Re-read the count alone (after an answer on the review page): the
   * notice is right the moment the owner leaves it. */
  async function refreshPos(): Promise<void> {
    const res = await apiFetch('/me/notices/pos-pending', undefined, posNoticeResponseSchema)
    if (res.ok && auth.profile) auth.profile = { ...auth.profile, posPending: res.data.posPending ?? null }
  }

  return { winner, pos, busy, putOffPos, refreshPos }
}
