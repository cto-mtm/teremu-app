/**
 * Auth setup project — signs in as the owner through the Auth emulator's
 * Google picker, skips "find your restaurant", walks the first-login tour,
 * and saves the authenticated storageState so every other test starts
 * already signed in.
 *
 * This IS the onboarding test. It verifies the whole cold-start path a
 * brand-new restaurant takes — sign in → server bootstraps the workspace
 * (tenancy.ts) → find your restaurant (skipped) → tour → dashboard —
 * while producing the auth state the rest of the suite consumes.
 *
 * The email is a fixed constant: global-setup wipes the Auth emulator
 * before every run, so there is nothing to collide with.
 */
import { test as setup, expect } from '@playwright/test'
import { STORAGE_STATE, TEST_OWNER } from '../constants'
import { signInWithGoogle } from '../flows/auth.flow'

setup('sign in with Google and land on the first steps', async ({ page }) => {
  // ── 1. Sign in through the emulator's fake Google account picker ──
  await signInWithGoogle(page, TEST_OWNER)

  // ── 2. First authed call bootstraps the restaurant, which starts with
  // "find your restaurant" pending (docs/restaurant-listing.md) — a new
  // owner lands there, not on the dashboard ──
  await expect(page).toHaveURL(/\/setup\/restaurant$/, { timeout: 20_000 })
  await expect(page.getByRole('heading', { name: 'Encuentra tu restaurante', level: 1 })).toBeVisible()

  // Skip it: the rest of the suite works on an empty workspace, and the
  // skip is final (POST /listing/skip) — no spec gets redirected again.
  await page.getByRole('button', { name: 'Prefiero empezar de cero' }).click()

  // ── 3. The dashboard greets a new owner with three first steps (no tour),
  // and a quiet first-week card instead of charts of zeros ──
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('heading', { name: 'Panel de control' })).toBeVisible({ timeout: 20_000 })
  const steps = page.getByTestId('first-steps')
  await expect(steps).toBeVisible()
  await expect(steps.getByText('0 de 3 hechos')).toBeVisible()
  await expect(page.getByTestId('first-step-menu')).toHaveAttribute('aria-current', 'step')
  // Cold functions emulator: the dashboard's data can take a while on the first spec.
  await expect(page.getByTestId('pulse-fresh')).toBeVisible({ timeout: 30_000 })

  // ── 4. Hide them: the full dashboard comes back. The flag is per device
  // (localStorage, saved below), so every other spec sees the real
  // dashboard on this empty workspace ──
  await steps.getByRole('button', { name: 'Ocultar' }).click()
  await expect(steps).toBeHidden()
  await expect(page.getByTestId('pulse-fresh')).toBeHidden()
  await expect(page.getByText('Gasto por categoría')).toBeVisible()

  // ── 6. Save authenticated state ──
  // indexedDB: true is ESSENTIAL — Firebase Auth keeps its session in
  // IndexedDB, which storageState skips by default. Without it every
  // "authenticated" test silently starts signed out on the login page.
  // localStorage rides along by default, which is what carries the
  // first-steps "hidden" flag set above.
  await page.context().storageState({ path: STORAGE_STATE, indexedDB: true })
})
