# Teremu

AI-powered invoice scanning, dish-margin tracking, and intelligent inventory for independent restaurants.

**Who we build for:** the owner-chef who does it all (one small shop, truck or café; owner = cook = cashier = buyer). Read `docs/persona-owner-chef.md` before designing a flow or writing user-facing copy: phone-first, a few minutes between services, no daily logging, no counting.

## Project Structure

npm **workspaces** monorepo (root `package.json` → `["shared", "app", "firebase", "firebase/functions"]`).

- `shared/` — `@teremu/shared`: schema **vocabulary** (units, categories, doc type, permissions) imported by both the app and the API. Build with `npm run build --workspace @teremu/shared` (must run before typechecking the others).
- `app/` — Vue 3 + Vite web app, wrapped by Capacitor for iOS/Android
- `firebase/` — Firebase Hosting config + Cloud Functions API (invoice OCR, pantry, margins) + emulator scripts
- `docs/` — Internal documentation (read `docs/animations.md` before touching any animation, `docs/i18n.md` before touching any user-facing string, `docs/llm.md` before touching any AI call — all LLM traffic goes through `firebase/functions/src/llm.ts`; the provider is env config, never hardcoded in callers — `docs/pos.md` before touching any POS/integration code, `docs/multi-currency.md` before touching any money field, money formatter, or anything under `firebase/functions/src/{fx,countries}/` — three currencies, document / base / display, "it's timezones"; country-specific behaviour lives only in a country pack — `docs/partner-api.md` before touching `firebase/functions/src/partners/`, the `payments` collection, owner invites or the money the Stripe webhook records — the partner hub's private `partnerApi` function; the rest of Teremu imports only `partners/hooks.ts` — `docs/mtmcya-mailer.md` before touching any email code — all mail goes through `sendMail()` in `firebase/functions/src/mail.ts` to the shared mtmcya-mailer; no SMTP / SES SDK / `mail` collection — `docs/prep-recipes.md` before touching how recipes are costed or expanded — one walk, `plateCost` / `expandUsage` / `subMultiplier` in `shared/src/cost.ts`; preps are never sold — `docs/share-target.md` before touching `app/plugins/share-target/` or `app/src/lib/shareTarget.ts` — shared files are pulled from an on-disk (native) or Cache Storage (PWA) inbox and go through the scanner's own `ingest()` — and `docs/real-samples.md` before touching the real client corpus in `docs/samples/real/` — gitignored client data, never copied into a committed path)

## Ports (non-negotiable)

- Never hardcode a port. Every port comes from the repo-root `ports.json` (`firebase/firebase.json` is the only other copy, kept in sync by `scripts/check-ports.mjs`); browser code and Cloud Functions code never import it.

## Schemas (shared vs mirrored)

- The shared **vocabulary** (enums + `permsSchema`) lives ONLY in `shared/src/vocab.ts`. Add a unit / category / permission area there once — never redeclare it in `app` or `functions`.
- The **entity/request schemas** are intentionally NOT shared: `firebase/functions/src/models.ts` parses untrusted input strictly; `app/src/lib/schemas.ts` validates responses leniently and adds `id`. A change to an entity shape still touches both files by design.
- Both packages are on **zod v4**. The functions build is **esbuild** (`firebase/functions/esbuild.mjs`), which inlines `@teremu/shared` into `lib/index.js` and keeps runtime deps external, so the deployed artifact is self-contained. Typecheck with `tsc --noEmit` (functions) — esbuild does not typecheck. Deploy via `node scripts/deploy.mjs`.

## Development

- **Do not** run `vite build`, `npm run build`, `cap sync`, or any build commands unless explicitly asked.
- **Do not** prompt the user asking if they would like to run a build.
- The dev server (`npm run dev` in `app/`) and the Firebase emulators (`npm run emulators` in `firebase/`) are managed by the user separately.
- `npm run seed` seeds the small dev dataset; `npm run seed -- --profile <name>` / `--all` seed the deterministic demo profiles (read `docs/demo-profiles.md` before touching `firebase/functions/src/demo/` or a receipt photo under `docs/samples/dummy/` — the Harbor Bistro numbers are pinned by a test because published videos depend on them).
- Local dev never needs a real Firebase project — the emulators run offline under the `demo-app` project id. Without an `NVIDIA_API_KEY`, receipt OCR falls back to a randomized offline mock so the whole flow works offline (exact assertions on real OCR go through record/replay — `docs/real-samples.md`).
- Use `npm` as the package manager (not yarn or pnpm).
- Three test tiers, all in the pre-deploy gate (read `docs/testing.md` before adding tests): `npm run test:unit` (= `npm test`; `shared/src` + `app/src/lib`, no emulator), `npm run test:integration:exec` (`firebase/functions/test/`, boots its own emulators — and stops running ones) and `npm run test:e2e` (Playwright, `e2e/` — read `e2e/README.md` before adding or fixing a spec). **Don't** run them unless asked, and never as a substitute for a build.

## i18n rules (non-negotiable)

- No hardcoded user-facing strings in templates or stores — every string is a key in a per-feature module under `src/i18n/locales/`, resolved with `useI18n()`'s `t()`.
- `es` is the authored source of truth; `en` is typed `typeof es`, so adding a string means adding the key to **both** locales in the same change (enforced at compile time).

## Animation rules (non-negotiable)

- Page-to-page animation goes through the View Transitions wrapper in `src/router/index.ts` — never call `document.startViewTransition` anywhere else.
- Hero transitions = matching `view-transition-name` on source and target, derived from the item id. Names must be unique per page.
- Animate only `transform` and `opacity`. Durations 200–350ms.
- All transition CSS lives in `src/assets/css/transitions.css`, organized as numbered recipes.
- Every animation must degrade gracefully: reduced-motion and unsupported browsers get instant navigation.
