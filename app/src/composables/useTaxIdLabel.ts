import { computed, type ComputedRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../stores/auth'

/**
 * What a business tax id is called for this restaurant: the country pack's
 * acronym (CIF/NIF · EIN · RIF, from `countryProfile`), else the generic
 * `common.taxIdGeneric`. One place, so Settings and the vendor page agree.
 */
export function useTaxIdLabel(): ComputedRef<string> {
  const { t } = useI18n()
  const auth = useAuthStore()
  return computed(() => auth.profile?.countryProfile?.taxIdLabel || t('common.taxIdGeneric'))
}
