import { foldName } from '@teremu/shared'

/**
 * Settings tabs (docs/assistant-refinement-plan.md §7). Every card lives in
 * exactly one group; a `?card=` deep link opens the group of its card.
 * Language and units are per PERSON (everyone sees them), so they sit in
 * "You", apart from the restaurant's own settings.
 */
export const SETTINGS_GROUPS = ['you', 'restaurant', 'money', 'connections', 'team', 'plan'] as const
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number]

/** Cards the page draws: the vocabulary's `SETTINGS_CARDS`, plus the four that are not deep-link targets. */
export type SettingsCardName =
  | 'plan' | 'location' | 'listing' | 'language' | 'units' | 'region' | 'currency' | 'tax' | 'labor'
  | 'integrations' | 'email' | 'import' | 'bank' | 'team' | 'export' | 'notifications' | 'analytics' | 'legal' | 'health'

export const CARD_GROUP: Record<SettingsCardName, SettingsGroup> = {
  language: 'you',
  units: 'you',
  notifications: 'you',
  analytics: 'you',
  legal: 'you',
  location: 'restaurant',
  listing: 'restaurant',
  region: 'restaurant',
  currency: 'money',
  tax: 'money',
  labor: 'money',
  export: 'money',
  integrations: 'connections',
  email: 'connections',
  bank: 'connections',
  import: 'connections',
  team: 'team',
  plan: 'plan',
  health: 'plan',
}

/** The groups that have at least one card this person can see, in tab order. */
export function visibleGroups(allowed: (card: SettingsCardName) => boolean): SettingsGroup[] {
  const cards = Object.keys(CARD_GROUP) as SettingsCardName[]
  return SETTINGS_GROUPS.filter((g) => cards.some((c) => CARD_GROUP[c] === g && allowed(c)))
}

/**
 * Cards whose text (titles, descriptions: whatever `texts` returns) contains
 * every word of the query, ignoring case and accents. Empty query = null
 * (no search active).
 */
export function matchCards(query: string, texts: (card: SettingsCardName) => string): Set<SettingsCardName> | null {
  const words = foldName(query).split(/\s+/).filter(Boolean)
  if (!words.length) return null
  const hit = new Set<SettingsCardName>()
  for (const card of Object.keys(CARD_GROUP) as SettingsCardName[]) {
    const text = foldName(texts(card))
    if (words.every((w) => text.includes(w))) hit.add(card)
  }
  return hit
}
