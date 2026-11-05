import type { z } from 'zod'
import type { posMatchSummarySchema } from './schemas'
import { useKitchenStore } from '../stores/kitchen'

/** What a catalog pull / match run left in the review queue (the API's MatchSummary). */
export type CatalogSummary = z.infer<typeof posMatchSummarySchema>

type Translate = (key: string, plural: number) => string

/** The three pluralized pieces `integrations.success.catalog` /
 * `integrations.links.synced` / `…matched` interpolate. */
export const summaryParts = (t: Translate, s: CatalogSummary) => ({
  items: t('integrations.count.items', s.items),
  linked: t('integrations.count.linked', s.linked),
  pending: t('integrations.count.pending', s.pending),
})

/** POS data moved (a bind, a sales sync, a catalog run, a mapping change):
 * reload what Pulse and the menu read — revenue, pantry depletion, dish
 * attribution — so they change without a page reload. Call from a
 * component (it uses the store). */
export function refreshPosData(): void {
  void useKitchenStore().refresh(undefined, ['revenue', 'ingredients', 'menu'])
}
