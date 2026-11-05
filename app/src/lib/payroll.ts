import { isPayslipPeriod } from '@teremu/shared'

/**
 * The title a payslip shows wherever a vendor name would go (#16): the
 * Triage card and the detail page's header are a paired hero, so both
 * call this — "Nóminas · octubre de 2026", or "Nóminas" without a period.
 * `t` / `d` are the caller's useI18n() functions.
 */
export function payrollTitle(
  t: (key: string, named?: Record<string, unknown>) => string,
  d: (value: Date, key: string) => string,
  period: string | null | undefined,
): string {
  return isPayslipPeriod(period)
    ? t('triage.detail.payslip.titlePeriod', { period: d(new Date(`${period}-15T12:00:00`), 'monthYear') })
    : t('triage.detail.payslip.title')
}
