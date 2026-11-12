/**
 * Shared test fixtures. Authenticated specs import { test, expect } from
 * here (instead of '@playwright/test') so every context gets the
 * suppressions below.
 *
 * One first-run overlay would otherwise sit on top of the app:
 * MobileLauncher — the full-screen hub AppShell auto-opens once per app
 * session on phones (after a person's first session). Its "seen" flag
 * lives in sessionStorage, which storageState does NOT carry, so EVERY
 * mobile-project test would open on the launcher instead of the page it
 * navigated to. Killed here by setting the flag before the app mounts.
 * (The first-login tour is gone: a new owner gets the first-steps card on
 * Pulse, which auth.setup.ts hides for the shared owner.)
 */
import { test as base, expect, type BrowserContext } from '@playwright/test'

/** Same key AppShell.vue checks before auto-opening the mobile launcher. */
export async function suppressMobileLauncher(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    try {
      sessionStorage.setItem('teremu-launcher-seen', '1')
    } catch {
      /* no-op */
    }
  })
}

export const test = base.extend({
  context: async ({ context }, use) => {
    await suppressMobileLauncher(context)
    await use(context)
  },
})

export { expect }
