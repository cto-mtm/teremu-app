import type { z } from 'zod'
import type { posMatchSummarySchema } from './schemas'
import { useKitchenStore } from '../stores/kitchen'

/** What a catalog pull / match run left in the review queue (the API's MatchSummary). */
export type CatalogSummary = z.infer<typeof posMatchSummarySchema>

type Translate = (key: string, plural: number) => string

/** The pluralized pieces `integrations.success.catalog` /
 * `integrations.links.synced` interpolate. */
export const summaryParts = (t: Translate, s: CatalogSummary) => ({
  dishes: t('integrations.count.dishes', s.dishes),
  created: t('integrations.count.created', s.created),
  pending: t('integrations.count.toConfirm', s.pending),
})

/** POS data moved (a bind, a sales sync, a catalog run, a mapping change):
 * reload what Pulse and the menu read — revenue, pantry depletion, dish
 * attribution — so they change without a page reload. Call from a
 * component (it uses the store). */
export function refreshPosData(): void {
  void useKitchenStore().refresh(undefined, ['revenue', 'ingredients', 'menu'])
}
