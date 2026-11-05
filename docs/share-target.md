# Share target — "Share → Teremu" from Photos, WhatsApp, Files…

Status: **native** (2026-10-22) — code written, **not yet run on a device**.
The native shells (`app/android`, `app/ios`) have never been generated (see
`docs/mobile-release-plan.md`), so none of it has been compiled. **Web /
PWA** (2026-11-05) — Web Share Target written, unit-tested at the
store → `pendingShare` seam, **not yet tried on an installed Android PWA**
(see "Web (installed PWA)" below).

A restaurant shares a photo or PDF of an invoice from any app; Teremu shows
up in the system share sheet, opens on the scanner with the files waiting
behind a one-tap card (**Escanear** / **Descartar**, plus "pages of one
invoice" when several photos came in), and **Escanear** sends them through
the scanner's normal upload path (`ingest()` in `ScanPage.vue`, the same
function the gallery / PDF pickers use). Nothing else uploads files.

## Pieces

| Piece | Where | Does |
|---|---|---|
| Local Capacitor plugin `ShareTarget` | `app/plugins/share-target/` (an app dependency, `file:plugins/share-target`) | Holds shared files in an on-disk **inbox**; `getPending()` lists them, `clear({ paths })` deletes them, `shareReceived` nudges the web app |
| Android intent filters | `app/plugins/share-target/android/src/main/AndroidManifest.xml` | `SEND` / `SEND_MULTIPLE` for `image/*` and `application/pdf`. The manifest merger folds them into `com.teremu.app.MainActivity`, so the app manifest needs **no hand edit** |
| iOS Share Extension | `app/plugins/share-target/ios-extension/` (template — Xcode target added by hand once, below) | Copies photos / PDFs into the App Group `group.com.teremu.app` → `SharedInbox/`, re-encodes HEIC to JPEG, opens `teremu://share` |
| Web bridge | `app/src/lib/shareTarget.ts`, registered in `main.ts` | Pulls the inbox (native: plugin, loads files via `Capacitor.convertFileSrc` → `File`; PWA: `lib/webShareInbox.ts`), puts them in `pendingShare`, navigates to `/scan` |
| PWA share target | `share_target` in `app/public/manifest.webmanifest` **and** `manifest.es.webmanifest`; fetch handler in `app/public/sw.js`; page side `app/src/lib/webShareInbox.ts` | The OS share sheet POSTs the files to `/share-target`; the service worker parks them in Cache Storage and 303s to `/scan` |
| Scanner card | `app/src/pages/ScanPage.vue` (`scanShared` / `discardShared`) | Confirms, then `ingest()`s; `releaseShared()` deletes the stored copies — native inbox files or PWA cache entries |

## Why pull, not push

The share intent / extension finishes before the WebView has registered
any listener on a cold start, and an event fired then is lost (this is
exactly what's wrong with `@capgo/capacitor-share-target` v7, which also
hardcodes its App Group id, so we don't use it). Files go to disk first, and
the web app asks for them: at boot (right after it registers the listener,
so a share copied in between is caught by one or the other), on `App`
`resume`, and on the plugin's `shareReceived` nudge (sent with
`retainUntilConsumed`). The PWA inbox (Cache Storage, below) is pulled the
same way, once at boot — every web share is a fresh navigation. In both,
files are deleted only after the scanner took them, so:

- **Signed out:** `/scan` → the guard parks them on `/login?redirect=/scan`;
  `pendingShare` holds the batch in memory and the card appears after
  sign-in. If the WebView / tab reloads in between, the next boot finds the
  files in the inbox (on disk, or in Cache Storage) again.
- **Already running:** Android `onNewIntent` / iOS `teremu://share` or
  `didBecomeActive` → nudge → pull. A second share before the first was
  confirmed joins the same card.
- **No scan permission:** the bridge doesn't push `/scan` at all
  (`registerShareTarget(router, { canScan })` in `main.ts` asks the auth
  store), so the member isn't bounced off the scanner on every boot; the
  batch just waits in memory.
- **First-run setup pending:** the guard sends them elsewhere; the batch
  waits until they open the scanner.
- **Explicit sign-out:** `signOut()` in `stores/auth.ts` calls
  `discardAllShares()`, which drops the pending batch and empties the
  inbox (native or PWA), so a share never outlives the account.
- **PWA only — 7-day expiry:** `listWebShares()` deletes cache entries
  whose `<ms>` stamp is older than 7 days instead of showing them.

The inbox is `cache/shared-inbox` (Android) and `Caches/shared-inbox` (iOS,
where the plugin moves files from the App Group so the WebView may load
them). Files are written as `*.part` and renamed when complete, and named
`<ms>-<index>-<original name>` so the list stays in share order.

## Web (installed PWA)

Chrome on Android lists an **installed** Teremu PWA in the share sheet
(WhatsApp, Photos, Files…) because both manifests declare a
`share_target`: `POST ./share-target`, `multipart/form-data`, one `files`
param accepting `image/*` and `application/pdf`. iOS Safari has no Web
Share Target — iPhone stays on the native extension. Desktop Chrome
supports it too (installed PWA), it's just rarely used there.

Existing installs only get the share-sheet entry once Chrome refreshes the
installed manifest (it checks roughly daily when the app is launched) — or
right away on reinstall. A fresh install has it immediately.

1. The share sheet navigates the PWA window with that POST. The service
   worker (`app/public/sw.js`) answers it **before the network**: it reads
   the form, keeps the `files` that are images or PDFs, writes each to the
   Cache Storage cache `teremu-share-inbox` under
   `/__share-inbox/<ms>-<index>-<name>` (original name in an
   `X-File-Name` header, type in `Content-Type`) and returns
   `303 → /scan`. A broken form still 303s, so the user never sees an
   error page.
2. The app boots on `/scan`; `registerShareTarget()` does one pull at boot
   off native (every share is a fresh navigation, so there's no resume /
   nudge to wait for). `lib/webShareInbox.ts` lists the cache (sorted keys
   = share order), loads each entry as a `File`, and the bridge fills
   `pendingShare` exactly as for the native inbox — same confirm card,
   same `ingest()`. Signed-out → the login redirect holds the batch in
   memory; a reload before confirming finds the entries in the cache
   again.
3. `releaseShared()` deletes the batch's cache entries (the "paths" are the
   cache keys).

The worker is otherwise unchanged: it still caches no app files and calls
`respondWith` only for that one POST, so every other request (including
`index.html` and `/assets/**`, see the no-cache / missing-chunk rules in
`firebase/firebase.json`) goes to the network exactly as before. The
cache-name and key prefix are duplicated in `sw.js` and
`webShareInbox.ts` (the worker is a plain public file, not bundled) —
change both together.

**Not handled by the worker** (worker unregistered, site data cleared, a
browser that installed the PWA but never activated the worker): the POST
reaches Firebase Hosting, which would answer a POST on a static path with
an error. `firebase.json` has a `redirects` entry `/share-target → /scan`
(302, which the browser follows as a GET), so the user lands on the
scanner without the files and can share again (by then the worker is
active). The files of that one share are lost — Hosting has nowhere to
put them. This fallback has not been exercised against real Hosting.

CSP: nothing to add. The share POST is a browser navigation handled by
the worker, not a page form (`form-action 'self'` doesn't apply; the
action is same-origin anyway); `worker-src 'self'` already covers
`/sw.js`; Cache Storage isn't a CSP fetch.

## One-time native setup

**Android** — nothing beyond `npx cap sync android` (it picks up the plugin
and its manifest). Reopening Teremu from Recents re-delivers the original
share intent; the plugin ignores `FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`.

**iOS** (in Xcode, after `npx cap add ios` + `npx cap sync ios`):

1. *File → New → Target → Share Extension*, name `ShareExtension`, embed in
   `App`. Replace its generated `ShareViewController.swift` and `Info.plist`
   with the ones in `app/plugins/share-target/ios-extension/`; delete the
   generated storyboard (the template has no `NSExtensionMainStoryboard`).
   Deployment target ≥ the app's.
2. *Signing & Capabilities → + App Groups* → `group.com.teremu.app` on
   **both** `App` and `ShareExtension` (the template
   `ShareExtension.entitlements` has it). Register the group and the
   extension's bundle id (`com.teremu.app.ShareExtension`) in the Apple
   developer portal; the release workflow needs a provisioning profile for
   the extension too.
3. App target `Info.plist` → URL Types → scheme `teremu` (what the extension
   opens). The stock Capacitor `AppDelegate` already forwards it as
   `.capacitorOpenURL`.

The App Group id lives in three places that must match:
`capacitor.config.ts` → `plugins.ShareTarget.appGroupId`,
`ShareViewController.swift` → `appGroupId`, and both entitlements.

If opening the host app from the extension ever stops working (Apple has
tightened it before), nothing is lost: the files stay in the App Group and
the app picks them up the next time it becomes active.

## Not covered

- Web Share Target on iOS (Safari doesn't support it) and in a
  non-installed browser tab (the share sheet only lists installed PWAs).
- A mixed photo + PDF share on Android arrives as `*/*` and doesn't match
  the filters; share them separately.
- Text / links shared to Teremu are ignored.
