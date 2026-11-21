import { onRequest, type Request } from "firebase-functions/v2/https";
import {
  DEFAULT_TIMEZONE,
  EMPLOYER_COST_MISSING,
  exportDatasetSchema,
  payslipAmount,
  payslipDate,
  quarterStartOf,
  todayIn,
  withReviewerTaxes,
  type TaxSetting,
} from "@teremu/shared";
import { defineSecret } from "firebase-functions/params";
import { logger } from "firebase-functions/v2";
import { FieldPath, FieldValue, getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import type { Response } from "express";
import { ZodError } from "zod";
import { handleCors } from "./helpers/cors.js";
import { setSecurityHeaders } from "./helpers/securityHeaders.js";
import { REGION } from "./region.js";
import { can, emailKey, requireMember, type Member } from "./tenancy.js";
import {
  approveAsExpenseSchema,
  approveInvoiceSchema,
  checkoutSchema,
  completePosOAuthSchema,
  countSchema,
  recipeUseSchema,
  aliasesSchema,
  archiveSchema,
  mergeIngredientSchema,
  rerateSchema,
  taxesQuerySchema,
  createIngredientSchema,
  DEFAULT_LOCALE,
  DEFAULT_RESTAURANT_NAME,
  discardSchema,
  createImportSchema,
  fileHashSchema,
  updateImportSchema,
  draftRecipesSchema,
  expenseSchema,
  inviteSchema,
  localeSchema,
  mailProviderSchema,
  memberDocSchema,
  menuItemSchema,
  normalizeName,
  OWNER_PERMS,
  posCategoryUpdateSchema,
  posConfirmSectionsSchema,
  posLinkActionSchema,
  posProviderSchema,
  reconcileSchema,
  listingCommitSchema,
  listingImportCreateSchema,
  listingReviewSchema,
  listingUpdateSchema,
  listingVerifyConfirmSchema,
  listingVerifyStartSchema,
  listingWebsiteSchema,
  newRestaurantSetupFields,
  restaurantProfileSchema,
  revenueSchema,
  selectPosLocationSchema,
  updateRestaurantSchema,
  updateIngredientSchema,
  updateLocaleSchema,
  updateMemberSchema,
  bankNoticeSchema,
  posNoticeSchema,
  confirmBankStatementSchema,
  createBankStatementSchema,
  createExpenseSchema,
  reprocessSchema,
  inferMappingSchema,
  invoicePaymentSchema,
  resolveBankTxSchema,
  updateBankAccountSchema,
  type BankAccountDoc,
  vendorContactSchema,
  type ExpenseDoc,
  type InvoiceDoc,
  type Locale,
  type MemberDoc,
  type MembershipDoc,
  type MenuItemDoc,
} from "./models.js";
import { toNodeHandler } from "@mtmcya/assistant/node";
import { assistant, type AssistantPrincipal } from "./assistant/manifest.js";
import { draftRecipes, extractMenu, type CatalogEntry } from "./menuscan.js";
import { buildExport } from "./exports.js";
import { mergeIngredients, setAliases } from "./merge.js";
import { consumeMailQuota, inviteEmail, mailAccepted, mailKeyHash, sendMail } from "./mail.js";
import { consumeScan, getPlanInfo, MAX_FREE_LOCATIONS_PER_OWNER, monthKey, PLAN_LIMITS, planOf, refundScan, upgradeFrom } from "./plan.js";
import {
  billingConfigured,
  cancelSubscription,
  createCheckoutSession,
  createPortalSession,
  STRIPE_SECRET_KEY,
} from "./billing.js";
import { activated, renamed } from "./partners/hooks.js";
import { z } from "zod";
import {
  approveInvoice,
  rerateInvoice,
  deleteRevenue,
  processInvoiceImage,
  readAgain,
  rereadClears,
  storedPages,
  recordRevenue,
  RequestError,
  resolveFx,
  updateRevenue,
  fileVendorTaxId,
  forgetBuyerTaxId,
  forgetPayslipText,
  taxIdToFile,
} from "./pipeline.js";
import { convertTotals, toBaseTotal } from "./fx/convert.js";
import { hasTaxBlock } from "./taxes.js";
import { serializeInvoice, taxesPaid } from "./invoiceView.js";
import { packFor, profileOf, taxSettingFor } from "./countries/index.js";
import { listingBackend } from "./listing/index.js";
import { adoptedCurrency } from "./baseCurrency.js";
import { createImport, importView, loadImport, placeInUse, readMenu, readWebsite } from "./listing/jobs.js";
import { consumeDaily } from "./helpers/dailyCap.js";
import { commitImport, PlaceLinkedToYourLocation, releaseClaim } from "./listing/commit.js";
import { listingStatus, unlinkListing, updateListing } from "./listing/settings.js";
import { confirmVerification, requestReview, startVerification } from "./listing/verify.js";
import { POS_SECRETS } from "./pos/index.js";
import {
  completeOAuth,
  detachRestaurant,
  disconnect,
  listIntegrations,
  listLocations,
  selectLocation,
  startConnect,
} from "./pos/connections.js";
import {
  confirmSections,
  ignoreCategory,
  keepServerOwned,
  listLinks,
  rematch,
  rematchAfterMenuChange,
  setCategoryBeverage,
  syncCatalog,
  updateLink,
} from "./pos/catalog.js";
import { claimManualSync, releaseManualSync, syncOrders } from "./pos/orders.js";
import { dismissPosNotice, posNoticeFor } from "./pos/notice.js";
import { projectDirtyDays } from "./pos/project.js";
import { posCoversDate } from "./pos/days.js";
import {
  completeOAuth as completeEmailOAuth,
  detachRestaurant as detachEmail,
  disconnect as disconnectInbox,
  emailStatus,
  startConnect as startEmailConnect,
} from "./email/oauth.js";
import { EMAIL_SECRETS, emailImportOffered } from "./email/index.js";
import type { ConnectionDoc as EmailConnectionDoc } from "./email/store.js";
import { resumeAfterPlanChange } from "./email/planChange.js";
import { nextSyncAt, rememberApprovedSender, syncDue, syncInbox, waitingItems, WAITING_ITEMS } from "./email/sync.js";
import { recordOutcome } from "./email/stats.js";
import { thumbFor } from "./thumbs.js";
import { contentHash, findDuplicate } from "./dedupe.js";
import * as batches from "./imports.js";
import { accountView, BANK_ACCOUNT_KEY, accountsCol, listAccounts, releaseBankClaims, setStatementNotice, statementDue } from "./bank/accounts.js";
import { confirmReadStatement, createPdfStatement, createStatement, deleteStatement, getStatement, listStatements, MAX_PDF_BYTES } from "./bank/statements.js";
import { inferMapping } from "./bank/mapping.js";
import { markBankDirty, reconcileAfterChange, reconciliationView, resolveTransaction, txRef } from "./bank/reconcile.js";
import { dropRoutedStatement } from "./bank/statements.js";

// LLM provider key (see llm.ts — the secret keeps its historical name
// but holds whichever provider's key). In the emulator, put it in
// functions/.secret.local or export it in your shell — or set nothing
// and OCR runs in mock mode, which is the designed offline behavior.
const NVIDIA_API_KEY = defineSecret("NVIDIA_API_KEY");

// Windowed list queries (Firestore best practice: bound reads by a time
// window + generous limit instead of unbounded scans; long-range
// analytics belong in rollup docs — see docs/architecture.md).
const DAY_MS = 86_400_000;

// Multi-page invoice cap: pages after the first are quota-free, so this
// is the cost guard (each page is one more image into the OCR call).
const MAX_INVOICE_PAGES = 8;
// Re-inviting the same person resends the email at most this often; the
// daily caps in consumeMailQuota (mail.ts) bound everything else.
const INVITE_RESEND_COOLDOWN_MS = 3_600_000;
const LIST_PAGE = 500;
// A list cursor: `<order value>_<doc id>` — the last doc's ordered field
// (epoch ms for invoices' createdAt, YYYY-MM-DD for revenue / expenses'
// date) and its id. startAfter(value, id) needs no lookup read, survives
// the doc being deleted, and breaks ties on the field by id.
const CURSOR_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A `?month=YYYY-MM` the bank routes accept; anything else is ignored (the default month). */
const monthParam = (raw: unknown): string | undefined => (typeof raw === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw) ? raw : undefined);
function parseCursor(raw: unknown, kind: "ms" | "day"): { value: number | string; id: string } | null {
  if (typeof raw !== "string") return null;
  const cut = raw.indexOf("_");
  if (cut <= 0) return null;
  const value = raw.slice(0, cut);
  const id = raw.slice(cut + 1);
  if (!CURSOR_ID.test(id)) return null;
  if (kind === "ms") return /^\d{1,16}$/.test(value) ? { value: Number(value), id } : null;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? { value, id } : null;
}
/** A batch file's name from its `X-File-Name` header (URI-encoded: headers
 * are Latin-1, names are not). Path and control characters are dropped;
 * shown in the import list only. */
function headerFileName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // Not encoded after all: keep it as sent.
  }
  return name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
}
const windowDays = (req: Request, fallback: number): number => {
  const n = Number(req.query.days);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 3650) : fallback;
};

const json = (res: Response, status: number, body: unknown) =>
  res.status(status).json(body);

const forbidden = (res: Response) => json(res, 403, { error: "forbidden" });
/** Who answers the POS review page's questions: every decision makes,
 * archives or reprices a dish, so it is the menu's call too (docs/pos.md). */
const answersPos = (member: Member): boolean => can(member, "integrations", "edit") && can(member, "menu", "edit");

const withId = (d: FirebaseFirestore.QueryDocumentSnapshot) => ({ id: d.id, ...d.data() });

/**
 * Invoice wire shape — view shaping is SERVER-side (docs/multi-currency.md):
 * canonical amounts (`total`, line `unitPrice`/`total`) are BASE whenever
 * `fx` is present and the printed figures move under `printed`; before a
 * rate exists there is nothing to swap, so canonical = printed and
 * `currency` tells Triage what to format with. The base figures are
 * COPIED from what approval wrote — never recomputed here.
 */
/** Member perms → the assistant's `<area>:<read|write>` strings. Owners get everything. */
function permissionList(m: Member): string[] {
  if (m.role === "owner") return ["*"];
  // `app:read` is the baseline every signed-in member holds: it gates only
  // the assistant's own help/capabilities tool (no restaurant data), so a
  // member with every area set to "none" can still ask what the app does.
  const perms = ["app:read"];
  for (const [area, level] of Object.entries(m.perms)) {
    if (area === "scan") {
      if (level) perms.push("scan:write");
    } else if (level === "edit") {
      perms.push(`${area}:read`, `${area}:write`);
    } else if (level === "read") {
      perms.push(`${area}:read`);
    }
  }
  return perms;
}

// serializeInvoice (the wire shape, base-currency canonical slots) lives in
// invoiceView.ts beside taxesPaid, which the assistant shares.
const invoiceView = (d: FirebaseFirestore.DocumentSnapshot) =>
  serializeInvoice(d.id, d.data() as InvoiceDoc);

async function route(req: Request, res: Response): Promise<unknown> {
  const db = getFirestore();
  // e.g. "/invoices/abc123/approve" -> ["invoices", "abc123", "approve"]
  const seg = req.path.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const [head, id, action] = seg;
  const m = req.method;

  // ── health (the only public route) ────────────────────────────
  if (m === "GET" && head === "health" && seg.length === 1) {
    return json(res, 200, { ok: true, ts: new Date().toISOString() });
  }

  // ── auth gate: resolve membership (bootstraps on first sign-in) ─
  // Every call after /me names its location (X-Restaurant-Id), so the
  // plan read starts alongside auth instead of after it. The result is
  // used ONLY if the verified member really belongs to that location.
  const headerRid = typeof req.headers["x-restaurant-id"] === "string" ? req.headers["x-restaurant-id"] : "";
  const speculativePlan =
    headerRid && req.headers.authorization ? getPlanInfo(headerRid).catch(() => null) : null;
  const member = await requireMember(req);
  if (!member) return json(res, 401, { error: "unauthenticated" });
  const rid = member.rid;
  const col = (name: string) => db.collection("restaurants").doc(rid).collection(name);
  const restaurantName = async (): Promise<string> =>
    ((await db.collection("restaurants").doc(rid).get()).get("name") as string | undefined) ??
    DEFAULT_RESTAURANT_NAME;
  // The caller's UI language, stored per person on users/{uid} — emails
  // they trigger are written in it. Unset (never synced yet) → default.
  const userLocale = async (): Promise<Locale> =>
    localeSchema.catch(DEFAULT_LOCALE).parse((await db.doc(`users/${member.uid}`).get()).get("locale"));
  // Freemium gates: one plan read per request, enforced server-side.
  const planInfo = (rid === headerRid && (await speculativePlan)) || (await getPlanInfo(rid));
  // The menu-price tax setting, resolved ONCE (countries/index.ts
  // taxSettingFor): GET /me ships it and the assistant's fact names it.
  const tax = taxSettingFor(planInfo.country, planInfo);
  // The tier a paywalled action would need — null when already on the
  // top plan, so the client can turn "limit reached" into a real upgrade
  // CTA instead of a dead-end message (and never nag a max user to upgrade).
  const upgradeTo = upgradeFrom(planInfo.plan);
  const paywall = (code: string) =>
    json(res, 402, { error: code, plan: planInfo.plan, upgradeTo });
  const cappedDays = (fallback: number): number =>
    Math.min(windowDays(req, fallback), planInfo.limits.historyDays);
  // Windowed lists, newest first, in pages of LIST_PAGE: a window that
  // holds more than one page (a year of a busy Pro's invoices — the chart
  // range tabs, docs/client-feedback-2026-11-plan.md #9) continues with
  // `?after=<nextAfter>`. `?paged=1` answers `{ items, nextAfter }`
  // (null on the last page), so the page size lives only here; without it
  // the route answers the bare array it always has. A malformed cursor is
  // a 400, never a silent restart.
  const listPage = async (
    q: FirebaseFirestore.Query,
    field: string,
    kind: "ms" | "day",
    view: (d: FirebaseFirestore.QueryDocumentSnapshot) => unknown,
  ): Promise<unknown> => {
    let ordered = q.orderBy(field, "desc").orderBy(FieldPath.documentId(), "desc");
    if (req.query.after !== undefined) {
      const cursor = parseCursor(req.query.after, kind);
      if (!cursor) return json(res, 400, { error: "bad_cursor" });
      ordered = ordered.startAfter(cursor.value, cursor.id);
    }
    const snap = await ordered.limit(LIST_PAGE).get();
    const items = snap.docs.map(view);
    if (req.query.paged !== "1") return json(res, 200, items);
    const last = snap.docs[snap.docs.length - 1];
    const nextAfter = snap.docs.length === LIST_PAGE && last ? `${last.get(field)}_${last.id}` : null;
    return json(res, 200, { items, nextAfter });
  };

  // ── who am I (drives client-side gating) ──────────────────────
  if (m === "GET" && head === "me" && seg.length === 1) {
    // Multi-location switcher data: every restaurant this uid belongs
    // to, with the bits needed to render + pick one. One extra doc read
    // per location — negligible for realistic membership counts.
    const [membershipsSnap, userSnap] = await Promise.all([
      db.collection(`users/${member.uid}/memberships`).get(),
      db.doc(`users/${member.uid}`).get(),
    ]);
    const locations = await Promise.all(
      membershipsSnap.docs.map(async (m2) => {
        const restSnap = await db.collection("restaurants").doc(m2.id).get();
        const membership = m2.data() as MembershipDoc;
        const plan = planOf(restSnap.get("plan"));
        return {
          rid: m2.id,
          name: (restSnap.get("name") as string | undefined) ?? DEFAULT_RESTAURANT_NAME,
          role: membership.role,
          plan,
          // Billing is per location (see docs/business-model.md §3) — the
          // Grupo tier is just paid plans × N locations, each on its own cadence.
          interval: plan === "free" ? null : restSnap.get("planInterval") === "year" ? "year" : "month",
        };
      })
    );
    // The base currency locks once any invoice is approved (Principle 3
    // in docs/multi-currency.md) — one bounded read so Settings can say so.
    const anyApproved = await col("invoices").where("status", "==", "approved").limit(1).get();
    return json(res, 200, {
      restaurantId: rid,
      role: member.role,
      perms: member.perms,
      email: member.email,
      // Per person, not per location. null until the app first syncs it —
      // the client then saves its current language (see stores/auth.ts).
      locale: localeSchema.nullable().catch(null).parse(userSnap.get("locale") ?? null),
      plan: planInfo.plan,
      usage: { scans: planInfo.scanCount, scanLimit: planInfo.limits.scans },
      // Emailed invoices the meter is holding this month — every paywall
      // surface shows the number (docs/email-quota-paywall-plan.md).
      emailWaiting: planInfo.emailQuotaWaiting,
      // Stripe's view of the subscription: "past_due" = paid, card failing.
      billing: { status: planInfo.subscriptionStatus },
      laborRatePerHour: planInfo.laborRatePerHour,
      currency: planInfo.currency,
      currencyLocked: !anyApproved.empty,
      // False while the base currency is only inferred from the country:
      // Triage asks the reviewer to confirm it before the first approval
      // locks it (docs/multi-currency.md § Settings).
      currencyChosen: planInfo.currencyChosen,
      country: planInfo.country,
      timezone: planInfo.timezone,
      fxDefaultSource: planInfo.fxDefaultSource,
      fxOptIns: planInfo.fxOptIns,
      // Data-only view of the country pack: the client renders from this
      // and carries no per-country code (docs/multi-currency.md).
      countryProfile: profileOf(packFor(planInfo.country)),
      // Owner overrides of the pack's menu-price tax setting (A6); null = pack.
      pricesIncludeTax: planInfo.pricesIncludeTax,
      salesTaxRate: planInfo.salesTaxRate,
      // Resolved once, server-side (countries/index.ts taxSettingFor): the
      // margin math in the app and the assistant read the same value.
      tax,
      // "Find your restaurant" first-run step (docs/restaurant-listing.md):
      // the app sends an owner of a `pending` location to /setup/restaurant.
      setupListing: planInfo.setupListing,
      // Whether the import can run here (a Places backend is configured):
      // the app hides its entry points otherwise instead of a 501.
      listingAvailable: listingBackend() !== null,
      // What the app may advertise. emailImport: invite owners to connect
      // an inbox (onboarding prompts) — off while the OAuth app is unverified.
      features: { emailImport: emailImportOffered() },
      // The monthly "upload last month's statement" reminder (docs/bank-feeds.md
      // §The monthly loop; the app notice slot): finance editors only, after
      // their own snooze / dismiss; null otherwise.
      bankStatementDue: can(member, "finance", "edit") ? await statementDue(rid, member.uid, planInfo.timezone) : null,
      // The app-wide "POS products to confirm" notice (docs/pos.md §The notice):
      // members who can answer the review page's questions, after their own
      // "Más tarde"; null otherwise.
      posPending: answersPos(member) ? await posNoticeFor(rid, member.uid) : null,
      locations,
    });
  }

  // ── the caller's UI language (per person, any location) ───────
  if (m === "PUT" && head === "me" && id === "locale" && seg.length === 2) {
    const body = updateLocaleSchema.parse(req.body);
    await db.doc(`users/${member.uid}`).set({ locale: body.locale }, { merge: true });
    return json(res, 200, { ok: true });
  }

  // ── the bank statement banner: snooze / dismiss, per person and month ─
  if (m === "PUT" && head === "me" && id === "notices" && action === "bank-statement" && seg.length === 3) {
    if (!can(member, "finance", "edit")) return forbidden(res);
    const body = bankNoticeSchema.parse(req.body);
    await setStatementNotice(rid, member.uid, planInfo.timezone, body.period, body.action);
    return json(res, 200, { bankStatementDue: await statementDue(rid, member.uid, planInfo.timezone) });
  }

  // ── the POS notice: its count alone (the review page refreshes it after
  // each answer), and "Más tarde", per person until the next business day ─
  if (m === "GET" && head === "me" && id === "notices" && action === "pos-pending" && seg.length === 3) {
    return json(res, 200, { posPending: answersPos(member) ? await posNoticeFor(rid, member.uid) : null });
  }
  if (m === "PUT" && head === "me" && id === "notices" && action === "pos-pending" && seg.length === 3) {
    if (!answersPos(member)) return forbidden(res);
    await dismissPosNotice(rid, member.uid, posNoticeSchema.parse(req.body));
    return json(res, 200, { posPending: await posNoticeFor(rid, member.uid) });
  }

  // ── "find your restaurant" first-run step (docs/restaurant-listing.md) ─
  // Skipping is one tap and final: the owner can import later from the
  // Menu page or Settings. Never demotes a finished import to skipped.
  if (m === "POST" && head === "listing" && id === "skip" && seg.length === 2) {
    if (member.role !== "owner") return forbidden(res);
    if (planInfo.setupListing === "done") return json(res, 200, { setupListing: "done" });
    await db.collection("restaurants").doc(rid).set({ setupListing: "skipped" }, { merge: true });
    return json(res, 200, { setupListing: "skipped" });
  }

  // ── listing import: search → import → website → menu → commit ──
  // Owner-only (staff join a restaurant someone already set up). The
  // client drives one short call per step — see listing/jobs.ts.
  if (head === "listing") {
    if (member.role !== "owner") return forbidden(res);
    // The Settings card — the owner's own data, no Google call needed.
    if (m === "GET" && seg.length === 1) return json(res, 200, await listingStatus(rid));
    if (m === "PUT" && seg.length === 1) {
      await updateListing(rid, listingUpdateSchema.parse(req.body));
      return json(res, 200, await listingStatus(rid));
    }
    if (m === "POST" && id === "unlink" && seg.length === 2) {
      await unlinkListing(rid, member.uid);
      return json(res, 200, await listingStatus(rid));
    }
    if (m === "POST" && id === "review" && seg.length === 2) {
      const { note } = listingReviewSchema.parse(req.body ?? {});
      return json(res, 200, await requestReview({ rid, uid: member.uid }, note));
    }
    if (m === "POST" && id === "verify" && action === "confirm" && seg.length === 3) {
      const { code } = listingVerifyConfirmSchema.parse(req.body);
      return json(res, 200, await confirmVerification({ rid, uid: member.uid }, code));
    }
    const backend = listingBackend({ rid });
    if (!backend) return json(res, 501, { error: "listing_unavailable" });
    const language = await userLocale();
    if (m === "POST" && id === "verify" && seg.length === 2) {
      const { email } = listingVerifyStartSchema.parse(req.body);
      return json(res, 200, await startVerification(backend, { rid, uid: member.uid, language }, email));
    }
    if (m === "GET" && id === "search" && seg.length === 2) {
      const q = String(req.query.q ?? "").trim().slice(0, 120);
      if (q.length < 3) return json(res, 200, { results: [] }); // free: no Google call
      if (!(await consumeDaily(rid, "listingSearches"))) return json(res, 429, { error: "search_limit" });
      const session = typeof req.query.session === "string" ? req.query.session.slice(0, 64) : undefined;
      const results = await backend.places.autocomplete(q, { session, country: planInfo.country, language });
      return json(res, 200, { results });
    }
    // Photos + reviews, live: shown during review, never stored.
    if (m === "GET" && id === "place" && action && seg[3] === "media" && seg.length === 4) {
      if (!(await placeInUse(rid, action))) return forbidden(res);
      if (!(await consumeDaily(rid, "listingMedia"))) return json(res, 429, { error: "media_limit" });
      return json(res, 200, await backend.places.media(action, { language }));
    }
    if (id === "imports") {
      if (m === "POST" && seg.length === 2) {
        const body = listingImportCreateSchema.parse(req.body);
        const created = await createImport(backend, { rid, uid: member.uid, language }, body);
        return json(res, 201, importView(created.id, created.job));
      }
      const sub = seg[3];
      if (action && m === "GET" && seg.length === 3) return json(res, 200, importView(action, await loadImport(rid, action)));
      if (action && m === "POST" && seg.length === 4) {
        if (sub === "website") {
          const { url } = listingWebsiteSchema.parse(req.body ?? {});
          return json(res, 200, importView(action, await readWebsite(backend, rid, action, url)));
        }
        if (sub === "menu") return json(res, 200, importView(action, await readMenu(backend, rid, action)));
        if (sub === "commit") {
          try {
            return json(res, 200, await commitImport({ rid, uid: member.uid }, action, listingCommitSchema.parse(req.body)));
          } catch (err) {
            if (err instanceof PlaceLinkedToYourLocation) {
              return json(res, 409, { error: err.code, locationName: err.locationName });
            }
            throw err;
          }
        }
      }
    }
  }

  // ── purchase tax (the Pulse "IVA soportado" card, #7) ─────────
  // Approved documents by invoiceDate in [from, to], summed by THE shared
  // function (@teremu/shared sumTaxesPaid — the app never re-adds them):
  // food and expense bills, credit memos subtracted, delivery notes out,
  // canonical (base) amounts. The range is capped by the plan's history
  // window; `cappedFrom` says where it was cut, so the card can say so.
  // Read by invoiceView.ts `taxesPaid`, which the assistant's
  // getTaxSummary calls too — one load, one sum, one number.
  if (m === "GET" && head === "taxes" && seg.length === 1) {
    if (!can(member, "finance")) return forbidden(res);
    const q = taxesQuerySchema.parse(req.query);
    if (q.from > q.to) return json(res, 400, { error: "from_after_to" });
    return json(res, 200, await taxesPaid(rid, q, { timezone: planInfo.timezone, historyDays: planInfo.limits.historyDays }));
  }

  // ── data exports: the books as CSV (docs/assistant-refinement-plan.md §5) ──
  // Time-gated like the charts, but by CALENDAR period: Free exports the
  // current quarter, a paid plan any period (a rolling window would cut the
  // previous quarter for anyone filing in the first weeks of the next).
  if (m === "GET" && head === "exports" && seg.length === 2) {
    const dataset = exportDatasetSchema.safeParse(id);
    if (!dataset.success) return json(res, 404, { error: "unknown_dataset" });
    // The books are finance; the invoices behind them are triage's too.
    const invoices = dataset.data === "invoices" || dataset.data === "invoice-lines";
    if (!can(member, "finance") || (invoices && !can(member, "triage"))) return forbidden(res);
    const q = taxesQuerySchema.parse(req.query);
    if (q.from > q.to) return json(res, 400, { error: "from_after_to" });
    if (planInfo.plan === "free" && q.from < quarterStartOf(todayIn(planInfo.timezone))) return paywall("export_history");
    const file = await buildExport(
      { rid, locale: await userLocale(), currency: planInfo.currency, timezone: planInfo.timezone, historyDays: planInfo.limits.historyDays },
      dataset.data,
      q.from,
      q.to,
    );
    res
      .set("Content-Type", "text/csv; charset=utf-8")
      .set("Content-Disposition", `attachment; filename="${file.filename}"`)
      .set("Cache-Control", "private, no-store")
      .set("Access-Control-Expose-Headers", "Content-Disposition, X-Export-Truncated");
    if (file.truncated) res.set("X-Export-Truncated", "1");
    // The BOM makes Excel read the accents as UTF-8.
    return res.status(200).send("\uFEFF" + file.csv);
  }

  // ── invoices ──────────────────────────────────────────────────
  if (head === "invoices") {
    if (m === "GET" && seg.length === 1) {
      if (!can(member, "triage") && !can(member, "finance") && !can(member, "vendors"))
        return forbidden(res);
      const cutoff = Date.now() - cappedDays(180) * DAY_MS;
      return listPage(col("invoices").where("createdAt", ">=", cutoff), "createdAt", "ms", invoiceView);
    }
    if (m === "POST" && seg.length === 1) {
      if (!can(member, "scan")) return forbidden(res);
      // Raw binary upload (no base64 — 25% smaller on the wire).
      const contentType = String(req.headers["content-type"] ?? "");
      if (!contentType.startsWith("image/")) {
        return json(res, 415, { error: "send the receipt as a raw image body (image/jpeg)" });
      }
      const buffer = req.rawBody;
      if (!buffer || buffer.length === 0) return json(res, 400, { error: "empty image body" });
      if (buffer.length > 10 * 1024 * 1024) return json(res, 413, { error: "image too large (10 MB max)" });
      // A batch import's upload (#14, imports.ts): the batch must exist
      // in THIS restaurant and still be open.
      const importId = typeof req.headers["x-import-id"] === "string" ? req.headers["x-import-id"] : "";
      if (importId && !CURSOR_ID.test(importId)) return json(res, 400, { error: "bad_import_id" });
      const batch = importId ? await batches.loadImport(rid, importId) : null;
      if (importId && !batch) return json(res, 404, { error: "import_not_found" });
      if (batch && batch.status !== "open") return json(res, 409, { error: "import_finished" });
      const fileName = importId ? headerFileName(req.headers["x-file-name"]) : undefined;
      // The original file's fingerprint (dedupe.ts): the photo or PDF the
      // client picked, hashed before it was compressed or rendered.
      const rawFileHash = String(req.headers["x-file-hash"] ?? "");
      const fileHash = fileHashSchema.safeParse(rawFileHash).success ? rawFileHash : null;
      // Idempotency: the same bytes uploaded twice (double-tap, retry
      // after a timed-out response, a file that already came by email)
      // must not create a second invoice — or burn a second scan, so this
      // runs BEFORE the quota. Exact hash match only: two camera shots of
      // the same paper are different bytes and legitimately two scans.
      const imageHash = contentHash(buffer);
      const hashes = fileHash && fileHash !== imageHash ? [imageHash, fileHash] : [imageHash];
      const dupId = await findDuplicate(rid, hashes);
      if (dupId) {
        if (batch) {
          // The same file into its own batch (a retry after a lost
          // response): that document IS the answer — idempotent, not a duplicate.
          const twin = await col("invoices").doc(dupId).get();
          if (twin.get("batchId") === importId) return json(res, 200, invoiceView(twin));
          await batches.recordDuplicate(rid, importId, fileName ?? "", dupId);
        }
        return json(res, 409, { error: "duplicate_image", id: dupId });
      }
      // Monthly scan quota (the freemium value metric) — atomic. A batch
      // upload takes its slot in the same transaction (imports.ts
      // reserveUpload): read now, or "deferred" when the meter is full —
      // never past the files the batch declared, nor past the deferred
      // queue's cap.
      let deferred = false;
      // The month this read spends (stamped on the document below).
      let charged: string | null = null;
      if (batch) {
        const slot = await batches.reserveUpload(rid, importId);
        if (slot === "not_found") return json(res, 404, { error: "import_not_found" });
        if (slot === "finished") return json(res, 409, { error: "import_finished" });
        if (slot === "full") return json(res, 409, { error: "import_full" });
        if (slot === "deferred_cap") return paywall("import_deferred_cap");
        deferred = slot === "deferred";
        if (!deferred) charged = monthKey(planInfo.timezone);
      } else {
        const quota = await consumeScan(rid);
        if (!quota.ok) return paywall("scan_limit");
        charged = quota.period;
      }
      // Multi-page capture: the client will follow up with
      // POST /invoices/:id/pages and PUT /invoices/:id/complete. The
      // pagesPending field tells the Storage trigger to stand down. A
      // deferred single page carries it too, true until its file is saved
      // (the release reads only pagesPending == false), so it isn't read now.
      const morePages = req.headers["x-more-pages"] === "1";
      const ref = col("invoices").doc();
      const imagePath = `receipts/${rid}/${ref.id}.jpg`;
      const doc: InvoiceDoc = {
        status: deferred ? "deferred" : "processing",
        docType: "invoice",
        vendorName: null,
        invoiceDate: null,
        imagePath,
        ...(morePages ? { imagePaths: [imagePath], pagesPending: true } : deferred ? { pagesPending: true } : {}),
        imageHashes: hashes,
        ...(batch ? { batchId: importId, fileName: fileName ?? "" } : {}),
        // The month this read spent (a deferred one spends it on release):
        // a document the classifier routes to bank statements gives it back.
        ...(charged ? { scanPeriod: charged } : {}),
        lineItems: [],
        total: null,
        warnings: [],
        expenseTag: null,
        error: null,
        createdAt: Date.now(),
        approvedAt: null,
      };
      // Doc BEFORE file: the Storage trigger reads the doc to decide
      // whether to process, so the file must never land first.
      await ref.set(doc);
      await getStorage().bucket().file(imagePath).save(buffer, {
        contentType: "image/jpeg",
      });
      // The file is in: a deferred single page is now ready for the release.
      if (deferred && !morePages) {
        await ref.update({ pagesPending: false });
        doc.pagesPending = false;
      }
      // Respond immediately — the Storage trigger (onReceiptUploaded)
      // picks the file up and runs OCR in the background, so the
      // scanner never blocks between shots.
      return json(res, 201, { id: ref.id, ...doc });
    }
    if (seg.length >= 2 && id) {
      const ref = col("invoices").doc(id);
      if (m === "GET" && seg.length === 2) {
        if (!can(member, "triage")) return forbidden(res);
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        return json(res, 200, invoiceView(snap));
      }
      if (m === "GET" && action === "image") {
        if (!can(member, "triage")) return forbidden(res);
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        const inv = snap.data() as InvoiceDoc;
        const paths = inv.imagePaths ?? (inv.imagePath ? [inv.imagePath] : []);
        if (paths.length === 0) return json(res, 404, { error: "no image for this invoice" });
        // ?page=N (1-based) — anything out of range falls back to page 1.
        const page = Number(req.query.page);
        const idx = Number.isInteger(page) && page >= 1 && page <= paths.length ? page - 1 : 0;
        const [buffer] = await getStorage().bucket().file(paths[idx]).download();
        res.set("Content-Type", "image/jpeg").set("Cache-Control", "private, max-age=3600");
        return res.status(200).send(buffer);
      }
      if (m === "GET" && action === "thumb") {
        if (!can(member, "triage")) return forbidden(res);
        // The Triage card's thumbnail (#10): rendered at ingest, or now on
        // first miss (documents from before thumbnails). Same auth, tenancy
        // and private cache as the image route. 404 = nothing to show (a
        // text-only email invoice): the card keeps its icon.
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        const thumb = await thumbFor(rid, id, snap.data() as InvoiceDoc);
        if (!thumb) return json(res, 404, { error: "no image for this invoice" });
        res.set("Content-Type", "image/jpeg").set("Cache-Control", "private, max-age=3600");
        return res.status(200).send(thumb);
      }
      if (m === "POST" && action === "pages") {
        if (!can(member, "scan")) return forbidden(res);
        // Another page of an open multi-page capture. Quota-free: the
        // invoice consumed one scan at creation; pages are capped instead.
        const contentType = String(req.headers["content-type"] ?? "");
        if (!contentType.startsWith("image/")) {
          return json(res, 415, { error: "send the page as a raw image body (image/jpeg)" });
        }
        const buffer = req.rawBody;
        if (!buffer || buffer.length === 0) return json(res, 400, { error: "empty image body" });
        if (buffer.length > 10 * 1024 * 1024) return json(res, 413, { error: "image too large (10 MB max)" });
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        const inv = snap.data() as InvoiceDoc;
        if (!inv.pagesPending) return json(res, 400, { error: "invoice is not accepting pages" });
        const paths = inv.imagePaths ?? [inv.imagePath];
        if (paths.length >= MAX_INVOICE_PAGES) {
          return json(res, 400, { error: `page limit reached (${MAX_INVOICE_PAGES})` });
        }
        // Idempotency within the capture: the same page double-added
        // (double-tap, retry) must not appear twice in the document.
        const pageHash = contentHash(buffer);
        const hashes = inv.imageHashes ?? [];
        if (hashes.includes(pageHash)) return json(res, 409, { error: "duplicate_page" });
        // One level deeper than page 1 on purpose — the Storage trigger's
        // path regex must not fire for additional pages.
        const pagePath = `receipts/${rid}/${id}/p${paths.length + 1}.jpg`;
        await getStorage().bucket().file(pagePath).save(buffer, { contentType: "image/jpeg" });
        await ref.update({ imagePaths: [...paths, pagePath], imageHashes: [...hashes, pageHash] });
        return json(res, 201, { id, pages: paths.length + 1 });
      }
      if (m === "PUT" && action === "complete") {
        if (!can(member, "scan")) return forbidden(res);
        // Close a multi-page capture: no more pages coming — run the
        // pipeline once over every page (the trigger stood down for this
        // doc, see onReceiptUploaded).
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        const inv = snap.data() as InvoiceDoc;
        if (!inv.pagesPending) return json(res, 400, { error: "invoice has no pending pages" });
        await ref.update({ pagesPending: false });
        // A deferred batch document (#14) is complete but not read yet:
        // the hourly release reads it once the meter allows.
        if (inv.status !== "deferred") await processInvoiceImage(rid, id, inv.imagePaths ?? [inv.imagePath]);
        return json(res, 200, invoiceView(await ref.get()));
      }
      if (m === "PUT" && action === "approve") {
        if (!can(member, "triage", "edit")) return forbidden(res);
        const body = approveInvoiceSchema.parse(req.body);
        // What OCR read decides whether its vendor tax id may be filed.
        const ocr = (await ref.get()).data() as InvoiceDoc | undefined;
        // A deferred batch document (#14) has not been read: nothing to approve yet.
        if (ocr?.status === "deferred") return json(res, 409, { error: "deferred" });
        // Its stock is already in the pantry (approveInvoice re-checks this
        // inside its transaction, for two approvals racing).
        if (ocr?.status === "approved") return json(res, 409, { error: "already_approved" });
        // A payslip (#16) is never a purchase: it approves through
        // PUT /invoices/:id/expense, which files its Staff expense.
        if ((body.docType ?? ocr?.docType) === "payslip") return json(res, 400, { error: "payslip_is_expense" });
        const updated = await approveInvoice(
          rid, id, body.vendorName, body.invoiceDate, body.lineItems, body.docType ?? "invoice",
          // Base comes from the restaurant doc (planInfo), never the body.
          { base: planInfo.currency, currency: body.currency, fx: body.fx, uid: member.uid },
          ocr ? taxIdToFile(ocr, body.vendorName) : null,
          // The reviewer's printed-total corrections (#7), and the tax they
          // typed when the read found none, if any.
          { total: body.total, subtotal: body.subtotal, taxes: body.taxes },
          packFor(planInfo.country),
        );
        // An approved emailed document vouches for its sender (email stage 0)
        // and counts toward its inbox's junk rate (email/stats.ts).
        await Promise.all([rememberApprovedSender(rid, updated), recordOutcome(updated, "approved"), markBankDirty(rid, [updated.invoiceDate]), activated(rid)]);
        return json(res, 200, serializeInvoice(id, updated));
      }
      if (m === "PUT" && action === "rate") {
        if (!can(member, "triage", "edit")) return forbidden(res);
        const { rate } = rerateSchema.parse(req.body);
        const updated = await rerateInvoice(rid, id, rate, member.uid);
        await markBankDirty(rid, [updated.invoiceDate]);
        return json(res, 200, serializeInvoice(id, updated));
      }
      if (m === "PUT" && action === "expense") {
        if (!can(member, "triage", "edit")) return forbidden(res);
        // Non-food bill: record a tagged expense, archive the invoice.
        const body = approveAsExpenseSchema.parse(req.body);
        const tag = body.tag;
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        const inv = snap.data() as InvoiceDoc;
        if (inv.status === "deferred") return json(res, 409, { error: "deferred" });
        // Its expense is already filed (re-checked in the transaction below).
        if (inv.status === "approved") return json(res, 409, { error: "already_approved" });
        // A payslip (#16): the reviewer's figures (else OCR's) decide the
        // amount — the employer cost, else the gross with a warning kept on
        // the record. No vendor: the sheet's parties are the restaurant and
        // its people, and neither is a supplier. The type the reviewer sent
        // wins: a payslip re-typed as a bill files as a bill, figures gone.
        const docType = body.docType ?? (body.payslip ? "payslip" : inv.docType);
        const payslip = docType === "payslip" ? (body.payslip ?? inv.payslip) : undefined;
        if (docType === "payslip" && !(payslipAmount(payslip) > 0)) return json(res, 400, { error: "payslip_amount_missing" });
        // The reviewer's header edits win over the OCR draft.
        const vendorName = payslip ? null : body.vendorName !== undefined ? body.vendorName?.trim() || null : inv.vendorName;
        // A payslip lands on its period's last day (never after today).
        const sentDate = body.invoiceDate !== undefined ? body.invoiceDate : inv.invoiceDate;
        const invoiceDate = payslip ? payslipDate(payslip.period, sentDate, todayIn(planInfo.timezone)) : sentDate;
        const printedTotal = payslip
          ? payslipAmount(payslip)
          : (inv.total ?? +inv.lineItems.reduce((s, l) => s + l.total, 0).toFixed(2));
        // A bill always carries money, so the priced-lines test is the
        // total itself: foreign + a total ⇒ the reviewer's rate is required.
        const fx = resolveFx(
          { base: planInfo.currency, currency: body.currency, fx: body.fx, uid: member.uid },
          printedTotal > 0 ? [{ name: "total", qty: 1, unit: "each", unitPrice: printedTotal, total: printedTotal }] : [],
        );
        const amount = fx ? toBaseTotal(printedTotal, fx.rate) : printedTotal;
        // A bill whose tax the read missed: the reviewer's rows become its
        // block (subtotal = gross − Σ taxes) so the Pulse tax card counts
        // it. The expense amount stays the gross total.
        const typed = payslip
          ? null
          : withReviewerTaxes(inv, printedTotal, body.taxes, packFor(planInfo.country).purchaseTax?.kind ?? "vat", printedTotal);
        const billBlock = typed ? { total: typed.total, subtotal: typed.subtotal, taxes: typed.taxes } : null;
        const expense: ExpenseDoc = {
          date: invoiceDate ?? todayIn(planInfo.timezone),
          amount,
          tag: tag.trim(),
          tagKey: normalizeName(tag),
          vendorName,
          note: null,
          createdAt: Date.now(),
          invoiceId: id,
          // Labour % spreads a payslip over the month it covers.
          ...(payslip?.period ? { period: payslip.period } : {}),
        };
        // Re-typed as a payslip by hand: the same scrub OCR does (pipeline.ts).
        const forget = payslip ? await forgetPayslipText(ref, inv) : {};
        // The expense and the approval in one transaction that re-reads the
        // status: of two approvals racing, only one files an expense.
        await db.runTransaction(async (tx) => {
          if ((await tx.get(ref)).get("status") === "approved") throw new RequestError("already_approved", 409);
          tx.create(col("expenses").doc(), expense);
          tx.update(ref, {
            status: "approved",
            vendorName,
            invoiceDate,
            expenseTag: tag.trim(),
            ...forget,
            ...(docType !== inv.docType ? { docType } : {}),
            ...(!payslip && inv.payslip ? { payslip: FieldValue.delete() } : {}),
            // A payslip keeps the reviewed figures, no lines, no tax block,
            // and its total becomes the amount filed (the rerate path reads it).
            ...(payslip
              ? {
                  docType: "payslip",
                  payslip,
                  total: printedTotal,
                  lineItems: [],
                  vendorTaxId: null,
                  subtotal: FieldValue.delete(),
                  discount: FieldValue.delete(),
                  taxes: FieldValue.delete(),
                  linePricesIncludeTax: FieldValue.delete(),
                  taxAttribution: FieldValue.delete(),
                }
              : {}),
            ...(billBlock ? { ...billBlock, linePricesIncludeTax: FieldValue.delete(), taxAttribution: FieldValue.delete() } : {}),
            currency: body.currency ?? planInfo.currency,
            // The bill keeps its printed tax block (#7) — the Pulse tax card
            // counts it through this invoice; a foreign one gets base twins.
            ...(fx
              ? { fx, ...(hasTaxBlock({ ...inv, ...billBlock }) && !payslip ? convertTotals({ ...inv, ...billBlock }, fx.rate) : {}), baseTotal: amount }
              : { fx: FieldValue.delete(), baseTotal: FieldValue.delete() }),
            // Approval clears the review warnings — except that a payslip filed
            // at its GROSS (no employer cost printed) says so for good.
            warnings: payslip && !(payslip.employerCost != null && payslip.employerCost > 0) ? [EMPLOYER_COST_MISSING] : [],
            error: null,
            approvedAt: Date.now(),
          });
        });
        // A bill's seller tax id files on its vendor like an invoice's
        // (a payslip has no seller).
        if (!payslip) await fileVendorTaxId(rid, vendorName, taxIdToFile(inv, vendorName), id);
        await Promise.all([rememberApprovedSender(rid, inv), recordOutcome(inv, "approved"), markBankDirty(rid, [invoiceDate]), activated(rid)]);
        return json(res, 200, invoiceView(await ref.get()));
      }
      if (m === "PUT" && action === "payment") {
        // "Paid another way" (docs/bank-feeds.md §Reconciliation UI): out of
        // "receipt, not paid" without a bank movement; null undoes it.
        if (!can(member, "finance", "edit")) return forbidden(res);
        const { method } = invoicePaymentSchema.parse(req.body);
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        await ref.update({ payment: method ? { method, at: Date.now(), by: member.uid } : FieldValue.delete() });
        await markBankDirty(rid, [snap.get("invoiceDate") as string | null]);
        return json(res, 200, invoiceView(await ref.get()));
      }
      if (m === "PUT" && action === "reconcile") {
        if (!can(member, "triage", "edit")) return forbidden(res);
        const body = reconcileSchema.parse(req.body);
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        if ((snap.data() as InvoiceDoc).docType !== "delivery_note")
          return json(res, 400, { error: "only delivery notes reconcile" });
        const patch: Record<string, unknown> = {};
        if (body.invoiceId !== undefined) patch.reconInvoiceId = body.invoiceId;
        if (body.handled !== undefined) patch.reconHandled = body.handled;
        // A manual link is ground truth the matcher missed (or got wrong):
        // record how far the note sat from the invoice the person chose,
        // so the matcher's bands can be tuned from real clients, not
        // guesses. Logged too, for an aggregate read without a query.
        if (body.invoiceId) {
          const target = await col("invoices").doc(body.invoiceId).get();
          const note = snap.data() as InvoiceDoc;
          const target_ = target.exists ? (target.data() as InvoiceDoc) : null;
          if (target_) {
            // Base amounts (docs/multi-currency.md): the line value the app
            // compares, never a document-currency figure.
            const lineValue = (d: InvoiceDoc): number => {
              const lines = d.lineItems.reduce((s, l) => s + Math.max(0, l.baseTotal ?? l.total), 0);
              return lines > 0 ? lines : (d.baseTotal ?? d.total ?? 0);
            };
            const names = new Set(target_.lineItems.map((l) => normalizeName(l.name)).filter(Boolean));
            const mine = note.lineItems.map((l) => normalizeName(l.name)).filter(Boolean);
            const noteValue = lineValue(note);
            const invoiceValue = lineValue(target_);
            const gap = {
              invoiceId: body.invoiceId,
              autoMatchId: body.autoMatchId ?? null,
              noteValue,
              invoiceValue,
              gapPct: invoiceValue > 0 ? +(((noteValue - invoiceValue) / invoiceValue) * 100).toFixed(1) : null,
              overlap: mine.length ? +(mine.filter((n) => names.has(n)).length / mine.length).toFixed(2) : 0,
              unpricedLines: note.lineItems.filter((l) => !(l.total > 0)).length,
              at: Date.now(),
            };
            patch.reconGap = gap;
            logger.info("recon_gap", { rid, noteId: id, ...gap });
          }
        }
        await ref.update(patch);
        return json(res, 200, invoiceView(await ref.get()));
      }
      if (m === "PUT" && action === "discard") {
        if (!can(member, "triage", "edit")) return forbidden(res);
        const { discarded } = discardSchema.parse(req.body);
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        const inv = snap.data() as InvoiceDoc;
        if (discarded && inv.status === "deferred") {
          // A batch document still waiting for the meter (#14): out of the
          // queue, never read, nothing spent.
          await batches.discardDeferred(rid, id);
        } else if (!discarded && inv.status === "discarded" && inv.wasDeferred) {
          // …and back into the queue, if it has room.
          if ((await batches.restoreDeferred(rid, id)) === "deferred_cap") return paywall("import_deferred_cap");
        } else if (discarded) {
          // Only a scan that has come to rest. "processing" is excluded
          // because the background OCR would write its own status right
          // over the dismissal; "approved" already moved stock and money.
          if (inv.status !== "needs_review" && inv.status !== "failed")
            return json(res, 400, { error: `cannot discard a ${inv.status} invoice` });
          await ref.update({ status: "discarded" });
          // Nobody chose to scan an emailed document: dismissing a misfire
          // gives its scan back (same month only — plan.ts refundScan).
          if (inv.source === "email") await Promise.all([refundScan(rid, id), recordOutcome(inv, "discarded")]);
        } else {
          if (inv.status !== "discarded")
            return json(res, 400, { error: "invoice is not discarded" });
          // Taking a refunded document back spends its scan again — unless
          // it was refunded because it is a bank statement (never a scan).
          if (inv.source === "email" && inv.scanRefunded && !inv.error?.startsWith("bank_statement")) {
            const quota = await consumeScan(rid);
            if (!quota.ok) return paywall("scan_limit");
            await ref.update({ scanRefunded: false, scanPeriod: quota.period });
          }
          await recordOutcome(inv, "restored");
          // Back to where it was: OCR either failed or produced a draft.
          await ref.update({ status: inv.error ? "failed" : "needs_review" });
        }
        return json(res, 200, invoiceView(await ref.get()));
      }
      if (m === "POST" && action === "reprocess") {
        if (!can(member, "triage", "edit")) return forbidden(res);
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        const inv = snap.data() as InvoiceDoc;
        // An approved document's stock and money are applied: a fresh read
        // would overwrite the reviewed lines and drop its totals block while
        // the stock stays. Re-checked in the transaction below.
        if (inv.status === "approved") return json(res, 409, { error: "already_approved" });
        // A deferred batch document has not spent its scan yet: only the
        // release (imports.ts) reads it, through the meter. A multi-page one
        // whose capture was abandoned mid-upload is unstuck — with the pages
        // it has — and left for the release, not read here.
        if (inv.status === "deferred") {
          if (inv.pagesPending) await ref.update({ pagesPending: false });
          return json(res, 200, invoiceView(await ref.get()));
        }
        // An emailed document that was never stored (fetch_failed, or an
        // unreadable file) has nothing to re-read: no extraction call.
        if (!storedPages(inv).length && !inv.email?.textPath) return json(res, 409, { error: "nothing_to_reprocess" });
        // "Not a bank statement — read it as an invoice" on a document the
        // classifier routed (docs/bank-feeds.md): its unsaved statement goes,
        // it is never routed again, and as an invoice it spends its scan.
        if (reprocessSchema.parse(req.body ?? {}).asInvoice) {
          if (!inv.error?.startsWith("bank_statement")) return json(res, 409, { error: "not_a_routed_statement" });
          if (inv.scanRefunded) {
            const quota = await consumeScan(rid);
            if (!quota.ok) return paywall("scan_limit");
            await ref.update({ scanRefunded: false, scanPeriod: quota.period });
          }
          if (inv.bankStatementId) await dropRoutedStatement(rid, inv.bankStatementId);
          await ref.update({ notBankStatement: true, bankStatementId: FieldValue.delete() });
        }
        // A multi-page capture abandoned mid-upload retries with the
        // pages it has — clearing pagesPending unsticks it for good.
        await db.runTransaction(async (tx) => {
          if ((await tx.get(ref)).get("status") === "approved") throw new RequestError("already_approved", 409);
          tx.update(ref, {
            status: "processing",
            error: null,
            ...rereadClears(),
            ...(inv.pagesPending ? { pagesPending: false } : {}),
          });
        });
        await readAgain(rid, id, inv);
        return json(res, 200, invoiceView(await ref.get()));
      }
      if (m === "GET" && action === "text") {
        if (!can(member, "triage")) return forbidden(res);
        // The text the model read — Triage shows it for an invoice that was
        // written in an email body (there is no image of it).
        const snap = await ref.get();
        if (!snap.exists) return json(res, 404, { error: "invoice not found" });
        const textPath = (snap.data() as InvoiceDoc).email?.textPath;
        if (!textPath) return json(res, 404, { error: "no text for this invoice" });
        const [buffer] = await getStorage().bucket().file(textPath).download();
        return json(res, 200, { text: buffer.toString("utf8") });
      }
    }
  }

  // ── batch import (#14, imports.ts) ────────────────────────────
  // The pre-check and the batch's progress. The documents themselves go
  // up through POST /invoices (X-Import-Id), the scanner's own path.
  if (head === "imports") {
    if (m === "POST" && seg.length === 1) {
      if (!can(member, "scan")) return forbidden(res);
      const { files } = createImportSchema.parse(req.body);
      return json(res, 201, await batches.createImport(rid, member.uid, files, planInfo));
    }
    if (m === "GET" && seg.length === 1) {
      if (!can(member, "scan") && !can(member, "triage")) return forbidden(res);
      return json(res, 200, await batches.listImports(rid));
    }
    if (id && seg.length === 2) {
      if (!CURSOR_ID.test(id)) return json(res, 404, { error: "import_not_found" });
      if (m === "GET") {
        if (!can(member, "scan") && !can(member, "triage")) return forbidden(res);
        const batch = await batches.loadImport(rid, id);
        if (!batch) return json(res, 404, { error: "import_not_found" });
        // ?ids=a,b,c — only the rows the client still sees reading (the poll).
        const ids =
          typeof req.query.ids === "string"
            ? [...new Set(req.query.ids.split(",").filter((x) => CURSOR_ID.test(x)))].slice(0, 30)
            : undefined;
        return json(res, 200, await batches.importView(rid, id, batch, ids));
      }
      if (m === "PUT") {
        if (!can(member, "scan")) return forbidden(res);
        const body = updateImportSchema.parse(req.body);
        const batch = await batches.loadImport(rid, id);
        if (!batch) return json(res, 404, { error: "import_not_found" });
        await batches.updateImport(rid, id, body);
        return json(res, 200, await batches.importView(rid, id, (await batches.loadImport(rid, id))!));
      }
    }
  }

  // ── bank statements and reconciliation (docs/bank-feeds.md) ───
  // Structured files are parsed on the device and arrive as rows (a CSV /
  // Excel layout no account knows yet asks POST /bank/mappings once); PDFs
  // are read here and wait in preview / review. finance: read to view,
  // edit to upload or resolve.
  if (head === "bank") {
    try {
      if (id === "accounts") {
        if (m === "GET" && seg.length === 2) {
          if (!can(member, "finance")) return forbidden(res);
          return json(res, 200, await listAccounts(rid));
        }
        if (m === "PUT" && action && seg.length === 3) {
          if (!can(member, "finance", "edit")) return forbidden(res);
          const body = updateBankAccountSchema.parse(req.body);
          if (!CURSOR_ID.test(action)) return json(res, 404, { error: "account_not_found" });
          const ref = accountsCol(rid).doc(action);
          if (!(await ref.get()).exists) return json(res, 404, { error: "account_not_found" });
          if (Object.keys(body).length) await ref.update(body);
          // An archived account's coverage no longer counts for "receipt, not paid".
          if (body.status) await markBankDirty(rid, []);
          return json(res, 200, accountView(action, (await ref.get()).data() as BankAccountDoc));
        }
      }
      if (id === "mappings" && m === "POST" && seg.length === 2) {
        if (!can(member, "finance", "edit")) return forbidden(res);
        const body = inferMappingSchema.parse(req.body);
        return json(res, 200, await inferMapping(rid, body.rows));
      }
      if (id === "reconciliation" && m === "GET" && seg.length === 2) {
        if (!can(member, "finance")) return forbidden(res);
        return json(res, 200, await reconciliationView(rid, monthParam(req.query.month)));
      }
      if (id === "transactions" && action && seg[3] === "resolve" && m === "POST" && seg.length === 4) {
        if (!can(member, "finance", "edit")) return forbidden(res);
        if (!/^[0-9a-f]{64}$/.test(action)) return json(res, 404, { error: "transaction_not_found" });
        if (req.query.month !== undefined && !monthParam(req.query.month)) return json(res, 400, { error: "invalid month" });
        const body = resolveBankTxSchema.parse(req.body);
        await resolveTransaction(rid, member.uid, action, body);
        // A person's decision frees or claims documents: the view re-runs the matcher.
        await markBankDirty(rid, []);
        return json(res, 200, await reconciliationView(rid, monthParam(req.query.month)));
      }
      if (id === "statements") {
        if (m === "GET" && seg.length === 2) {
          if (!can(member, "finance")) return forbidden(res);
          return json(res, 200, await listStatements(rid));
        }
        if (m === "POST" && seg.length === 2) {
          if (!can(member, "finance", "edit")) return forbidden(res);
          return json(res, 201, await createStatement(rid, member.uid, createBankStatementSchema.parse(req.body), planInfo));
        }
        if (m === "POST" && action === "pdf" && seg.length === 3) {
          if (!can(member, "finance", "edit")) return forbidden(res);
          if (!String(req.headers["content-type"] ?? "").startsWith("application/pdf")) {
            return json(res, 415, { error: "send the statement as a raw application/pdf body" });
          }
          const buffer = req.rawBody;
          if (!buffer || buffer.length === 0) return json(res, 400, { error: "empty body" });
          if (buffer.length > MAX_PDF_BYTES) return json(res, 413, { error: "pdf_too_large" });
          // Checked and queued here; read in the background (onBankStatementQueued).
          return json(res, 202, await createPdfStatement(rid, member.uid, buffer, headerFileName(req.headers["x-file-name"])));
        }
        if (action && action !== "pdf") {
          if (!CURSOR_ID.test(action)) return json(res, 404, { error: "statement_not_found" });
          if (m === "GET" && seg.length === 3) {
            if (!can(member, "finance")) return forbidden(res);
            return json(res, 200, await getStatement(rid, action));
          }
          if (m === "DELETE" && seg.length === 3) {
            if (!can(member, "finance", "edit")) return forbidden(res);
            return json(res, 200, await deleteStatement(rid, action));
          }
          if (m === "POST" && seg[3] === "confirm" && seg.length === 4) {
            if (!can(member, "finance", "edit")) return forbidden(res);
            const body = confirmBankStatementSchema.parse(req.body);
            return json(res, 200, await confirmReadStatement(rid, member.uid, action, body.account, body.currency, planInfo));
          }
        }
      }
    } catch (err) {
      if (!(err instanceof RequestError)) throw err;
      // An account or statement allowance at its plan's cap is a paywall, like scans.
      if (err.status === 402) return paywall(err.code);
      const dupId = (err as RequestError & { id?: string }).id;
      return json(res, err.status, { error: err.code, ...(dupId ? { id: dupId } : {}) });
    }
  }

  // ── ingredients ───────────────────────────────────────────────
  if (head === "ingredients") {
    if (m === "GET" && seg.length === 1) {
      // Triage too: linking an invoice line to an existing ingredient
      // needs the catalog (names, units, stock) for the picker.
      if (!can(member, "pantry") && !can(member, "menu") && !can(member, "triage")) return forbidden(res);
      const snap = await col("ingredients").orderBy("name").get();
      return json(res, 200, snap.docs.map(withId));
    }
    if (m === "POST" && seg.length === 1) {
      // Menu-edit also qualifies: creating an ingredient mid-recipe is
      // exactly the cold-start flow this exists for.
      if (!can(member, "pantry", "edit") && !can(member, "menu", "edit")) return forbidden(res);
      const body = createIngredientSchema.parse(req.body);
      const nameKey = normalizeName(body.name);
      if (!nameKey) return json(res, 400, { error: "invalid name" });
      const dup = await col("ingredients").where("nameKey", "==", nameKey).limit(1).get();
      if (!dup.empty) return json(res, 409, { error: "ingredient already exists" });
      const doc = {
        name: body.name.trim(),
        nameKey,
        unit: body.unit,
        category: body.category,
        subcategory: body.subcategory ?? null,
        lastUnitPrice: body.lastUnitPrice ?? null,
        prevUnitPrice: null,
        lastPriceAt: body.lastUnitPrice != null ? Date.now() : null,
        ...(body.estUnitPrice != null ? { estUnitPrice: body.estUnitPrice } : {}),
        lastVendorName: null,
        theoreticalQty: body.theoreticalQty ?? 0,
        lastCountQty: null,
        lastCountAt: null,
      };
      const ref = await col("ingredients").add(doc);
      return json(res, 201, { id: ref.id, ...doc });
    }
    if (m === "PUT" && id && seg.length === 2) {
      if (!can(member, "pantry", "edit")) return forbidden(res);
      const body = updateIngredientSchema.parse(req.body);
      // Omitted subcategory clears it — a category change invalidates the
      // old pairing, so "keep whatever was there" is never correct.
      await col("ingredients").doc(id).update({
        category: body.category,
        subcategory: body.subcategory ?? null,
      });
      const snap = await col("ingredients").doc(id).get();
      return json(res, 200, { id, ...snap.data() });
    }
    if (m === "PUT" && id && action === "recipe-use") {
      if (!can(member, "pantry", "edit")) return forbidden(res);
      const { notInRecipes } = recipeUseSchema.parse(req.body);
      const ref = col("ingredients").doc(id);
      if (!(await ref.get()).exists) return json(res, 404, { error: "ingredient not found" });
      await ref.update({ notInRecipes });
      const snap = await ref.get();
      return json(res, 200, { id, ...snap.data() });
    }
    if (m === "PUT" && id && action === "archive") {
      if (!can(member, "pantry", "edit")) return forbidden(res);
      const { archived } = archiveSchema.parse(req.body);
      const ref = col("ingredients").doc(id);
      if (!(await ref.get()).exists) return json(res, 404, { error: "ingredient not found" });
      await ref.update({ archived });
      const snap = await ref.get();
      return json(res, 200, { id, ...snap.data() });
    }
    if (m === "POST" && id && action === "merge") {
      if (!can(member, "pantry", "edit")) return forbidden(res);
      const { into } = mergeIngredientSchema.parse(req.body);
      if (into === id) return json(res, 400, { error: "same_ingredient" });
      const merged = await mergeIngredients(rid, id, into);
      return json(res, 200, { id: into, ...merged });
    }
    if (m === "PUT" && id && action === "aliases") {
      if (!can(member, "pantry", "edit")) return forbidden(res);
      const { aliases } = aliasesSchema.parse(req.body);
      const updated = await setAliases(rid, id, aliases);
      return json(res, 200, { id, ...updated });
    }
    if (m === "PUT" && id && action === "count") {
      if (!can(member, "pantry", "edit")) return forbidden(res);
      const { qty } = countSchema.parse(req.body);
      // Monthly true-up: the physical count overwrites the AI estimate
      // and becomes the new baseline the system recalibrates from.
      await col("ingredients").doc(id).update({
        theoreticalQty: qty,
        lastCountQty: qty,
        lastCountAt: Date.now(),
      });
      const snap = await col("ingredients").doc(id).get();
      return json(res, 200, { id, ...snap.data() });
    }
  }

  // ── menu items ────────────────────────────────────────────────
  // A prep (docs/prep-recipes.md) is never sold: no price, no target.
  const menuItemBody = (raw: unknown) => {
    const { yield: batch, ...item } = menuItemSchema.parse(raw);
    return item.kind === "prep" ? { ...item, price: 0, targetMarginPct: 0, yield: batch } : item;
  };
  if (head === "menu-items") {
    if (m === "GET" && seg.length === 1) {
      if (!can(member, "menu") && !can(member, "finance") && !can(member, "pantry"))
        return forbidden(res);
      const snap = await col("menuItems").orderBy("name").get();
      return json(res, 200, snap.docs.map(withId));
    }
    if (m === "POST" && seg.length === 1) {
      if (!can(member, "menu", "edit")) return forbidden(res);
      // `beverage` and the POS price/archive marks are server-owned: a new
      // dish gets them when it links to a POS item.
      const { beverage: _b, priceSource: _s, posPrice: _p, posArchivedAt: _a, ownerPrice: _o, posKept: _k, ...body } = menuItemBody(req.body);
      const ref = await col("menuItems").add(body);
      // A new dish may be what a POS catalog item was waiting for.
      await rematchAfterMenuChange(rid);
      return json(res, 201, { id: ref.id, ...body });
    }
    if (m === "PUT" && id && seg.length === 2) {
      if (!can(member, "menu", "edit")) return forbidden(res);
      const { beverage: _b, posPrice: _p, posArchivedAt: _a, ownerPrice: _o, posKept: _k, ...edit } = menuItemBody(req.body);
      const stored = (await col("menuItems").doc(id).get()).data() as Partial<MenuItemDoc> | undefined;
      const body = keepServerOwned(edit, stored);
      await col("menuItems").doc(id).set(body);
      // Renamed / deactivated dishes re-match (and release dangling links).
      await rematchAfterMenuChange(rid);
      return json(res, 200, { id, ...body });
    }
  }

  // ── menu-scan wizard (photo → dishes → AI recipe drafts) ──────
  // Deliberately NOT metered by consumeScan: menu setup is onboarding
  // (1-3 photos, once) and gating it would kill activation — the exact
  // pain point competitors have. Cost guards: a per-member cooldown and a
  // per-restaurant daily cap (helpers/dailyCap.ts, docs/business-model.md §3).
  if (head === "menu" && m === "POST" && seg.length === 2) {
    if (!can(member, "menu", "edit")) return forbidden(res);
    const memberRef = col("members").doc(member.uid);
    const lastMenuAiAt = ((await memberRef.get()).get("lastMenuAiAt") as number | undefined) ?? 0;
    if (Date.now() - lastMenuAiAt < 5_000) {
      return json(res, 429, { error: "one menu AI call every 5 seconds" });
    }
    if (!(await consumeDaily(rid, "menuAi"))) return json(res, 429, { error: "menu_ai_limit" });
    await memberRef.update({ lastMenuAiAt: Date.now() });

    if (id === "scan") {
      const contentType = String(req.headers["content-type"] ?? "");
      if (!contentType.startsWith("image/")) {
        return json(res, 415, { error: "send the menu photo as a raw image body (image/jpeg)" });
      }
      const buffer = req.rawBody;
      if (!buffer || buffer.length === 0) return json(res, 400, { error: "empty image body" });
      if (buffer.length > 10 * 1024 * 1024) return json(res, 413, { error: "image too large (10 MB max)" });
      const result = await extractMenu(buffer.toString("base64"));
      if (result.unreadable) return json(res, 422, { error: "unreadable" });
      if (result.notMenu) return json(res, 422, { error: "not_a_menu" });
      return json(res, 200, { dishes: result.dishes });
    }

    if (id === "draft-recipes") {
      const { dishes } = draftRecipesSchema.parse(req.body);
      const snap = await col("ingredients").orderBy("name").limit(300).get();
      const catalog: CatalogEntry[] = snap.docs.map((d) => ({
        id: d.id,
        name: d.get("name") as string,
        unit: d.get("unit") as CatalogEntry["unit"],
        ...(Array.isArray(d.get("aliases")) ? { aliases: d.get("aliases") as string[] } : {}),
      }));
      const drafts = await draftRecipes(dishes, catalog, { country: planInfo.country ?? "unknown", currency: planInfo.currency });
      return json(res, 200, { drafts });
    }
  }

  // ── revenue ───────────────────────────────────────────────────
  if (head === "revenue") {
    if (m === "GET" && seg.length === 1) {
      if (!can(member, "finance")) return forbidden(res);
      const cutoff = todayIn(planInfo.timezone, Date.now() - cappedDays(365) * DAY_MS);
      return listPage(col("revenue").where("date", ">=", cutoff), "date", "day", withId);
    }
    if (m === "POST" && seg.length === 1) {
      if (!can(member, "finance", "edit")) return forbidden(res);
      const body = revenueSchema.parse(req.body);
      // The POS already reports this day's sales: a manual entry on top
      // would count them twice (docs/pos.md §Projection — manual collision).
      if (await posCoversDate(rid, body.date)) return json(res, 409, { error: "pos_covers_date" });
      // Echo the full entity (incl. createdAt) so the app's zod schema
      // can validate the response like any other RevenueEntry.
      const { id: revId, createdAt } = await recordRevenue(rid, body.date, body.amount, body.itemsSold);
      return json(res, 201, { id: revId, ...body, createdAt });
    }
    if (m === "PUT" && id && seg.length === 2) {
      if (!can(member, "finance", "edit")) return forbidden(res);
      const body = revenueSchema.parse(req.body);
      const ok = await updateRevenue(rid, id, body.date, body.amount, body.itemsSold);
      if (!ok) return json(res, 404, { error: "revenue entry not found" });
      const snap = await col("revenue").doc(id).get();
      return json(res, 200, { id, ...snap.data() });
    }
    if (m === "DELETE" && id && seg.length === 2) {
      if (!can(member, "finance", "edit")) return forbidden(res);
      const ok = await deleteRevenue(rid, id);
      if (!ok) return json(res, 404, { error: "revenue entry not found" });
      return json(res, 200, { ok: true });
    }
  }

  // ── expenses (non-food spend, tagged) ─────────────────────────
  if (head === "expenses") {
    if (m === "GET" && seg.length === 1) {
      if (!can(member, "finance") && !can(member, "vendors")) return forbidden(res);
      const cutoff = todayIn(planInfo.timezone, Date.now() - cappedDays(365) * DAY_MS);
      return listPage(col("expenses").where("date", ">=", cutoff), "date", "day", withId);
    }
    if (m === "PUT" && id && seg.length === 2) {
      if (!can(member, "finance", "edit")) return forbidden(res);
      const body = expenseSchema.parse(req.body);
      const ref = col("expenses").doc(id);
      const snap = await ref.get();
      if (!snap.exists) return json(res, 404, { error: "expense not found" });
      const before = snap.get("date") as string;
      await ref.update({
        date: body.date,
        amount: body.amount,
        tag: body.tag.trim(),
        tagKey: normalizeName(body.tag),
        vendorName: body.vendorName?.trim() || null,
        note: body.note?.trim() || null,
      });
      await markBankDirty(rid, [before, body.date]);
      const fresh = await ref.get();
      return json(res, 200, { id, ...fresh.data() });
    }
    if (m === "DELETE" && id && seg.length === 2) {
      if (!can(member, "finance", "edit")) return forbidden(res);
      const ref = col("expenses").doc(id);
      const snap = await ref.get();
      if (!snap.exists) return json(res, 404, { error: "expense not found" });
      await ref.delete();
      await markBankDirty(rid, [snap.get("date") as string]);
      return json(res, 200, { ok: true });
    }
    if (m === "POST" && seg.length === 1) {
      if (!can(member, "finance", "edit")) return forbidden(res);
      const body = createExpenseSchema.parse(req.body);
      // The bank page's quick expense names the movement it explains.
      if (body.bankTxKey) {
        const tx = await txRef(rid, body.bankTxKey).get();
        if (!tx.exists) return json(res, 404, { error: "transaction_not_found" });
        if ((tx.get("amountMinor") as number) >= 0) return json(res, 409, { error: "not_an_outflow" });
        // An expense is in base: a movement of a foreign-currency account
        // needs a rate first (Triage's step), so it is not filed from here.
        if (tx.get("currency") !== planInfo.currency) return json(res, 409, { error: "currency_mismatch" });
      }
      // Tag gate (free: 3 distinct tags). Existing tags always pass.
      if (Number.isFinite(planInfo.limits.expenseTags)) {
        const tagKey = normalizeName(body.tag);
        const existing = await col("expenses").where("tagKey", "==", tagKey).limit(1).get();
        if (existing.empty) {
          const all = await col("expenses").limit(500).get();
          const distinct = new Set(all.docs.map((doc) => doc.get("tagKey") as string));
          if (distinct.size >= planInfo.limits.expenseTags) return paywall("expense_tag_limit");
        }
      }
      const doc: ExpenseDoc = {
        date: body.date,
        amount: body.amount,
        tag: body.tag.trim(),
        tagKey: normalizeName(body.tag),
        vendorName: body.vendorName?.trim() || null,
        note: body.note?.trim() || null,
        createdAt: Date.now(),
      };
      const ref = await col("expenses").add(doc);
      if (body.bankTxKey) await resolveTransaction(rid, member.uid, body.bankTxKey, { action: "link", kind: "expense", id: ref.id });
      await markBankDirty(rid, [doc.date]);
      return json(res, 201, { id: ref.id, ...doc });
    }
  }

  // ── leave a location (non-owners only; owners must delete it) ──
  if (head === "members" && m === "DELETE" && id === "me" && seg.length === 2) {
    if (member.role === "owner") {
      return json(res, 400, { error: "owners cannot leave — delete the location instead" });
    }
    const batch = db.batch();
    batch.delete(col("members").doc(member.uid));
    batch.delete(db.doc(`users/${member.uid}/memberships/${rid}`));
    await batch.commit();
    return json(res, 200, { ok: true });
  }

  // ── members & invites (owner only) ────────────────────────────
  if (head === "members") {
    if (member.role !== "owner") return forbidden(res);
    if (m === "GET" && seg.length === 1) {
      const [membersSnap, invitesSnap] = await Promise.all([
        col("members").get(),
        db.collection("invites").where("restaurantId", "==", rid).get(),
      ]);
      return json(res, 200, {
        members: membersSnap.docs.map((d) => {
          const parsed = memberDocSchema.safeParse(d.data());
          return { uid: d.id, ...(parsed.success ? parsed.data : d.data()) };
        }),
        invites: invitesSnap.docs.map((d) => ({
          emailKey: d.id,
          email: d.get("email"),
          perms: d.get("perms"),
        })),
      });
    }
    if (m === "POST" && seg.length === 1) {
      const body = inviteSchema.parse(req.body);
      // Seat gate: members + pending invites count against the plan.
      const [membersSnap, invitesSnap] = await Promise.all([
        col("members").get(),
        db.collection("invites").where("restaurantId", "==", rid).get(),
      ]);
      if (membersSnap.size + invitesSnap.size >= planInfo.limits.members) {
        return paywall("member_limit");
      }
      // Deterministic id per (email, location) — re-inviting the same
      // person to the same location overwrites in place rather than
      // creating a duplicate; a second location gets its own doc.
      const key = emailKey(body.email);
      const inviteId = `${key}_${rid}`;
      const inviteRef = db.collection("invites").doc(inviteId);
      const toEmail = body.email.trim();
      const createdAt = Date.now();
      // Re-inviting resends the email, but at most once per cooldown —
      // inside it the invite (e.g. new perms) still updates, silently.
      // The timestamp lives under the restaurant, not on the invite, so
      // cancelling and re-inviting can't reset it.
      const inviteMailRef = col("inviteMail").doc(key);
      const lastMailedAt = (await inviteMailRef.get()).get("mailedAt") as number | undefined;
      const cooledDown = !lastMailedAt || createdAt - lastMailedAt >= INVITE_RESEND_COOLDOWN_MS;
      await inviteRef.set({
        emailKey: key,
        restaurantId: rid,
        email: toEmail,
        perms: body.perms,
        createdAt,
      });
      // Best-effort: the invite exists either way (attaching happens on
      // sign-in, not via the email link), so a mail failure is only
      // logged. Keyed per invite write, so a re-invite past the cooldown
      // resends. The cooldown starts only once the mailer took the
      // message, so a failed send can be retried straight away.
      const quota = cooledDown ? await consumeMailQuota(rid, member.uid, toEmail, "staff-invite") : null;
      if (quota && !quota.ok) logger.warn("invite mail skipped: daily mail cap", { rid, limit: quota.limit });
      if (quota?.ok) {
        const [locale, name] = await Promise.all([userLocale(), restaurantName()]);
        const sent = await sendMail({
          ...inviteEmail({ locale, toEmail, inviterEmail: member.email, restaurantName: name }),
          to: toEmail,
          replyTo: member.email,
          kind: "staff-invite",
          idempotencyKey: `invite-${mailKeyHash(inviteId)}-${createdAt}`,
        });
        if (mailAccepted(sent)) await inviteMailRef.set({ mailedAt: createdAt });
      }
      return json(res, 201, { ok: true });
    }
    if (m === "PUT" && id && seg.length === 2) {
      const body = updateMemberSchema.parse(req.body);
      const ref = col("members").doc(id);
      const snap = await ref.get();
      if (!snap.exists) return json(res, 404, { error: "member not found" });
      if ((snap.data() as MemberDoc).role === "owner")
        return json(res, 400, { error: "owner perms cannot be reduced" });
      await ref.update({ perms: body.perms });
      return json(res, 200, { ok: true });
    }
    if (m === "DELETE" && id && seg.length === 2) {
      if (id === member.uid) return json(res, 400, { error: "owners cannot remove themselves" });
      // Location-scoped: only this restaurant's member doc and this
      // user's index entry for this rid. Their other locations (and
      // users/{uid} itself) are untouched.
      const batch = db.batch();
      batch.delete(col("members").doc(id));
      batch.delete(db.doc(`users/${id}/memberships/${rid}`));
      await batch.commit();
      return json(res, 200, { ok: true });
    }
  }

  // ── restaurants (locations) ────────────────────────────────────
  if (head === "restaurants") {
    if (m === "POST" && seg.length === 1) {
      // Any signed-in caller can spin up a new location — they become
      // its owner. Not scoped to the active rid; free plan to start.
      const body = restaurantProfileSchema.parse(req.body);
      // Free locations per owner are capped (plan.ts) — each one brings
      // its own scan and mail allowance. Not transactional: a burst of
      // parallel creates could overshoot by a few, which the per-user
      // mail cap still bounds. Single-field query (no composite index);
      // the plan filter runs here — an owner has a handful of locations.
      const owned = await db.collection("restaurants").where("ownerUid", "==", member.uid).select("plan").get();
      const ownedFree = owned.docs.filter((d) => planOf(d.get("plan")) === "free").length;
      if (ownedFree >= MAX_FREE_LOCATIONS_PER_OWNER) return paywall("location_limit");
      const restRef = db.collection("restaurants").doc();
      const addedAt = Date.now();
      const newMember: MemberDoc = {
        email: member.email,
        role: "owner",
        perms: OWNER_PERMS,
        addedAt,
      };
      const membership: MembershipDoc = { role: "owner", addedAt };
      const batch = db.batch();
      batch.set(restRef, {
        name: body.name.trim(),
        createdAt: Date.now(),
        ownerUid: member.uid,
        plan: "free",
        scanPeriod: null,
        scanCount: 0,
        ...newRestaurantSetupFields(),
      });
      batch.set(restRef.collection("members").doc(member.uid), newMember);
      batch.set(db.doc(`users/${member.uid}/memberships/${restRef.id}`), membership);
      await batch.commit();
      return json(res, 201, {
        rid: restRef.id,
        name: body.name.trim(),
        role: "owner",
        plan: "free",
        interval: null,
      });
    }

    // PUT/DELETE only ever act on the caller's *active* location — to
    // manage a different one, switch to it first (X-Restaurant-Id).
    if (m === "PUT" && id && seg.length === 2) {
      if (id !== rid || member.role !== "owner") return forbidden(res);
      const body = updateRestaurantSchema.parse(req.body);
      const patch: Record<string, unknown> = {};
      if (body.name !== undefined) patch.name = body.name.trim();
      if (body.laborRatePerHour !== undefined) patch.laborRatePerHour = body.laborRatePerHour;
      if (body.currency !== undefined) {
        // Base currency is the restaurant's UTC: every approved amount is
        // in it, so it cannot move once one exists (a migration, later).
        if (body.currency !== planInfo.currency) {
          const approved = await col("invoices").where("status", "==", "approved").limit(1).get();
          if (!approved.empty) return json(res, 409, { error: "currency_locked" });
        }
        // Recorded even when it equals the default: an explicit pick that
        // nothing adopts over (baseCurrency.ts).
        patch.currency = body.currency;
        patch.currencySource = "owner";
      }
      if (body.country !== undefined) {
        patch.country = body.country;
        // A restaurant that never picked a base currency adopts its
        // country's default (Spain → EUR) — see baseCurrency.ts.
        if (body.currency === undefined) {
          const raw = (await db.collection("restaurants").doc(rid).get()).data() ?? {};
          Object.assign(patch, await adoptedCurrency(rid, body.country, raw));
        }
      }
      if (body.timezone !== undefined) patch.timezone = body.timezone;
      // Who chose the region (docs/restaurant-listing.md): an owner's pick
      // is never overwritten by an imported listing; a device guess is.
      if (body.regionSource !== undefined && (body.country !== undefined || body.timezone !== undefined)) {
        patch.regionSource = body.regionSource;
      }
      if (body.fxDefaultSource !== undefined) patch.fxDefaultSource = body.fxDefaultSource;
      if (body.fxOptIns !== undefined) patch.fxOptIns = body.fxOptIns;
      // Menu-price tax override (A6): null hands the field back to the pack.
      if (body.pricesIncludeTax !== undefined) patch.pricesIncludeTax = body.pricesIncludeTax;
      if (body.salesTaxRate !== undefined) patch.salesTaxRate = body.salesTaxRate;
      if (Object.keys(patch).length === 0) return json(res, 400, { error: "nothing to update" });
      await db.collection("restaurants").doc(rid).set(patch, { merge: true });
      if (patch.name !== undefined) await renamed(rid);
      return json(res, 200, { ok: true, ...patch });
    }

    if (m === "DELETE" && id && seg.length === 2) {
      if (id !== rid || member.role !== "owner") return forbidden(res);

      // Never leave the owner with zero locations.
      const ownerMemberships = await db.collection(`users/${member.uid}/memberships`).limit(2).get();
      if (ownerMemberships.size <= 1) {
        return json(res, 400, { error: "cannot delete your only location" });
      }

      // Every member's index entry for this rid, before the recursive
      // delete removes the members subcollection out from under us.
      const membersSnap = await col("members").get();
      const cleanupBatch = db.batch();
      for (const memberDoc of membersSnap.docs) {
        cleanupBatch.delete(db.doc(`users/${memberDoc.id}/memberships/${rid}`));
      }
      await cleanupBatch.commit();

      await cancelSubscription(rid);
      // POS connections live outside the rid (one per merchant) — drop
      // this restaurant's reference, revoking the grant if it was the last.
      await detachRestaurant(rid);
      // Same for its email inboxes (tokens revoked; the docs become tombstones).
      await detachEmail(rid);
      // Its Google place is free for whoever really runs it now.
      await releaseClaim(rid, member.uid);
      // Its bank accounts may be claimed by another location now.
      await releaseBankClaims(rid);
      await db.recursiveDelete(db.collection("restaurants").doc(rid));
      try {
        await getStorage().bucket().deleteFiles({ prefix: `receipts/${rid}/` });
        await getStorage().bucket().deleteFiles({ prefix: `bankStatements/${rid}/` });
      } catch (err) {
        logger.warn("Storage cleanup failed for deleted restaurant (continuing)", { rid, err });
      }

      return json(res, 200, { ok: true });
    }
  }

  // ── vendor contacts & supplier orders ─────────────────────────
  if (head === "vendor-contacts") {
    if (m === "GET" && seg.length === 1) {
      if (!can(member, "vendors") && !can(member, "pantry")) return forbidden(res);
      const snap = await col("vendorContacts").get();
      return json(res, 200, snap.docs.map((d) => ({ vendorKey: d.id, ...d.data() })));
    }
    if (m === "PUT" && id && seg.length === 2) {
      if (!can(member, "pantry", "edit")) return forbidden(res);
      const body = vendorContactSchema.parse(req.body);
      // The vendor key is a normalized NAME ("frutas selectas"), so it
      // arrives percent-encoded in the path; req.path is not decoded. Stored
      // raw, the doc id ("frutas%20selectas") would never match the key the
      // app looks it up by.
      let key: string;
      try {
        key = decodeURIComponent(id);
      } catch {
        return json(res, 400, { error: "invalid vendor key" });
      }
      // Merge, so what approval learned (taxId, taxIdConflicts) survives an
      // edit that does not send a tax id; one that does replaces it and
      // settles the conflict notes.
      await col("vendorContacts").doc(key).set(
        {
          name: body.name.trim(),
          email: body.email?.trim() || null,
          phone: body.phone?.trim() || null,
          ...(body.taxId !== undefined ? { taxId: body.taxId || null, taxIdConflicts: FieldValue.delete() } : {}),
        },
        { merge: true },
      );
      // The owner says this id is a vendor's: it stops counting as the restaurant's own.
      if (body.taxId) await forgetBuyerTaxId(rid, body.taxId);
      const snap = await col("vendorContacts").doc(key).get();
      return json(res, 200, { vendorKey: key, ...snap.data() });
    }
  }

  // ── assistant: the shared MTM assistant (@mtmcya/assistant) ──────
  // Mounted behind the member check above; the package verifies nothing
  // itself, it reads identity, tenant and permissions from this principal.
  // Routes under /assistant/* (GET|DELETE conversation, POST turn) stream
  // straight through. The plan gate is the package's monthly quota
  // (restaurants/{rid}.aiUsage, free = 0 turns) — no cooldown, no paywall
  // code here; the modal renders the upgrade notice on quota_exceeded.
  if (head === "assistant") {
    const scansLeft = Math.max(0, planInfo.limits.scans - planInfo.scanCount);
    const principal: AssistantPrincipal = {
      uid: member.uid,
      restaurantId: rid,
      role: member.role,
      plan: planInfo.plan,
      currency: planInfo.currency,
      locale: await userLocale(),
      timezone: planInfo.timezone ?? DEFAULT_TIMEZONE,
      permissions: permissionList(member),
      // Pre-resolved facts (manifest.facts reads these by path) so plan /
      // scans-left / "do I have the assistant" are answered from context
      // with no tool call and no extra read — planInfo is already loaded.
      planLabel: planInfo.plan,
      scansLabel: `${planInfo.scanCount} used of ${planInfo.limits.scans} this month (${scansLeft} left); upgrade for more`,
      assistantLabel: `${planInfo.limits.assistantTurns} questions a month on this plan${planInfo.plan === "free" ? ` (Pro: ${PLAN_LIMITS.pro.assistantTurns})` : ""}`,
      // One line each, ≤ 80 chars (the package's fact limit).
      restaurantLabel: (planInfo.name || "not set").slice(0, 80),
      cuisineLabel: (planInfo.cuisines.join(", ") || "not set").slice(0, 80),
      priceLabel: planInfo.priceLevel ? `${["budget", "moderate", "upscale", "premium"][planInfo.priceLevel - 1]} (${planInfo.priceLevel} of 4)` : "not set",
      websiteLabel: (planInfo.website ?? "not set").slice(0, 80),
      countryLabel: planInfo.country ?? "not set",
      // Rating / open-now come live via getRestaurantListing; review text never (prompt.md).
      googleLabel: planInfo.placeLinked ? "linked (rating via getRestaurantListing; review text not available)" : "not linked",
      taxLabel: taxLabelFor(tax),
    };
    await toNodeHandler(assistant.fetch, () => principal)(req, res);
    return;
  }

  // ── POS integrations (docs/pos.md) ─────────────────────────────
  // Provider-generic: every route takes :provider and the engine never
  // branches on it. POS is on every plan; the plan only tunes the cap
  // (Free: sales once each morning + one manual sync a day, AI on the
  // first catalog import only — PLAN_LIMITS). A future pause would be a
  // per-restaurant flag, not a plan limit (docs/pos.md).
  if (head === "integrations") {
    if (m === "GET" && seg.length === 1) {
      if (!can(member, "integrations")) return forbidden(res);
      return json(res, 200, await listIntegrations(rid, planInfo.limits));
    }
    // Finish an OAuth connect. Not scoped to the active location or perms
    // here: completeOAuth checks the CALLER started this very flow, and
    // re-checks their rights and the plan on the restaurant it was for.
    if (m === "POST" && id === "oauth" && seg.length === 2) {
      return json(res, 200, await completeOAuth(member.uid, completePosOAuthSchema.parse(req.body)));
    }
    const provider = posProviderSchema.safeParse(id);
    if (!provider.success) return json(res, 404, { error: "unknown_provider" });
    const p = provider.data;
    const sub = seg[3];
    if (m === "GET") {
      if (!can(member, "integrations")) return forbidden(res);
      if (action === "locations" && seg.length === 3) return json(res, 200, await listLocations(rid, p));
      if (action === "links" && seg.length === 3) return json(res, 200, await listLinks(rid, p));
    }
    if (!can(member, "integrations", "edit")) return forbidden(res);
    if (m === "DELETE" && seg.length === 2) {
      await disconnect(rid, p);
      return json(res, 200, { ok: true });
    }
    if (m === "POST" && action === "connect" && seg.length === 3) {
      return json(res, 200, await startConnect({ rid, uid: member.uid, provider: p, origin: req.headers.origin }));
    }
    if (m === "PUT" && seg.length === 2) {
      const body = selectPosLocationSchema.parse(req.body);
      return json(res, 200, await selectLocation(rid, p, body.locationExternalId));
    }
    // "Sincronizar" on the review page: pull the POS catalog and match it,
    // in one step (also runs on bind and daily). The AI part follows the
    // plan inside (catalog.ts: every sync, or Free's first import only).
    if (m === "POST" && action === "catalog" && sub === "sync" && seg.length === 4) {
      return json(res, 200, await syncCatalog(rid, p));
    }
    // Re-run the matcher without a POS call. The AI tier only on plans that
    // use it on every sync.
    if (m === "POST" && action === "links" && sub === "match" && seg.length === 4) {
      return json(res, 200, await rematch(rid, p, { llm: planInfo.limits.posAiCatalog === "every_sync" }));
    }
    // Pull sales now (the scheduler also polls — orders.ts) and rebuild the stale days.
    // A plan with a daily allowance (Free: 1 per business day) spends one here,
    // atomically; spent → 429 with when the next one is allowed. A failed pass
    // gives it back.
    if (m === "POST" && action === "orders" && sub === "sync" && seg.length === 4) {
      const perDay = planInfo.limits.posManualSyncsPerDay;
      const retryAt = await claimManualSync(rid, p, perDay);
      if (retryAt > 0) return json(res, 429, { error: "pos_sync_throttled", retryAt });
      let synced;
      try {
        synced = await syncOrders(rid, p, { maxPages: 5, sales: planInfo.limits.posSalesSync });
      } catch (err) {
        if (Number.isFinite(perDay)) await releaseManualSync(rid, p);
        throw err;
      }
      // Nothing was pulled (no location bound, paused): it cost nothing.
      if (!synced.ran && Number.isFinite(perDay)) await releaseManualSync(rid, p);
      return json(res, 200, { ...synced, ...(await projectDirtyDays(rid, p, { limit: 30 })) });
    }
    if (m === "PUT" && action === "links" && sub && seg.length === 4) {
      const body = posLinkActionSchema.parse(req.body);
      // Every decision edits the menu — makes, archives or reprices a dish
      // (the price follows the POS) — so it is the menu's call too.
      if (!can(member, "menu", "edit")) return forbidden(res);
      // req.path is not URL-decoded; link ids may carry an escaped "/".
      const view = await updateLink(rid, p, decodeURIComponent(sub), body);
      // A mapping change re-attributes history: rebuild the first few days
      // now so Pulse reflects it; the scheduler works through the rest.
      await projectDirtyDays(rid, p, { limit: 10 }).catch((err) =>
        logger.warn("POS reprojection after mapping change failed", { rid, p, err }),
      );
      return json(res, 200, view);
    }
    // Step 1 of the review page: the owner confirms category → menu section
    // pairings (one tap for all, or one they changed). It writes dish
    // sections, so it is the menu's call too.
    if (m === "POST" && action === "categories" && sub === "confirm" && seg.length === 4) {
      if (!can(member, "menu", "edit")) return forbidden(res);
      const body = posConfirmSectionsSchema.parse(req.body);
      return json(res, 200, await confirmSections(rid, p, body.pairs));
    }
    // A POS category: the owner's drinks tag (it retags dishes, so it is
    // the menu's call too), or "ignore / restore every product in it".
    if (m === "PUT" && action === "categories" && sub && seg.length === 4) {
      if (!can(member, "menu", "edit")) return forbidden(res);
      const body = posCategoryUpdateSchema.parse(req.body);
      return json(res, 200, await setCategoryBeverage(rid, p, decodeURIComponent(sub), body.beverage));
    }
    if ((m === "POST" || m === "DELETE") && action === "categories" && sub && seg[4] === "ignore" && seg.length === 5) {
      // Ignoring archives the dishes the import made, restoring brings them
      // back: the menu's call too.
      if (!can(member, "menu", "edit")) return forbidden(res);
      return json(res, 200, await ignoreCategory(rid, p, decodeURIComponent(sub), m === "DELETE"));
    }
  }

  // ── Email ingestion (docs/email-ingestion.md) ──────────────────
  // Same permission area as POS. Every plan; the plan sets how many
  // inboxes and how often they sync, and emailed documents spend the
  // scan meter (PLAN_LIMITS).
  if (head === "email") {
    if (m === "GET" && seg.length === 1) {
      if (!can(member, "integrations")) return forbidden(res);
      return json(res, 200, await emailStatus(rid, planInfo.plan, planInfo.timezone));
    }
    // What the meter holds, by sender, date and hint — the paywall's
    // teaser in Triage, Settings and the pricing page: either area reads it.
    if (m === "GET" && id === "waiting" && seg.length === 2) {
      if (!can(member, "triage") && !can(member, "integrations")) return forbidden(res);
      return json(res, 200, await waitingItems(rid, WAITING_ITEMS, planInfo.currency));
    }
    // Finish a connect: completeOAuth checks the CALLER started this flow
    // and re-checks their rights on the restaurant it was for.
    if (m === "POST" && id === "oauth" && seg.length === 2) {
      return json(res, 200, await completeEmailOAuth(member.uid, completePosOAuthSchema.parse(req.body)));
    }
    if (!can(member, "integrations", "edit")) return forbidden(res);
    if (m === "POST" && action === "connect" && seg.length === 3) {
      const provider = mailProviderSchema.safeParse(id);
      if (!provider.success) return json(res, 404, { error: "unknown_provider" });
      return json(res, 200, await startEmailConnect({ rid, uid: member.uid, provider: provider.data, origin: req.headers.origin }));
    }
    if (m === "DELETE" && id === "inboxes" && action && seg.length === 3) {
      await disconnectInbox(rid, decodeURIComponent(action));
      return json(res, 200, { ok: true });
    }
    // Check the inbox now (the hourly scheduler also does, when due). Not
    // more often than the plan's interval — an unfinished backfill is always due.
    if (m === "POST" && id === "inboxes" && action && seg[3] === "sync" && seg.length === 4) {
      const connId = decodeURIComponent(action);
      const conn = (await db.collection("emailConnections").doc(connId).get()).data() as EmailConnectionDoc | undefined;
      if (!conn || conn.rid !== rid) return json(res, 404, { error: "not_connected" });
      if (conn.status === "needs_reauth") return json(res, 409, { error: "email_reauth" });
      if (!syncDue(conn, planInfo.limits)) {
        return json(res, 429, { error: "email_sync_throttled", retryAt: nextSyncAt(conn, planInfo.limits) });
      }
      // Smaller budgets than the scheduler's: this answers inside the API
      // timeout. A backlog keeps the inbox due, so the next "check now" (or
      // the next hour) carries on.
      return json(res, 200, await syncInbox(connId, planInfo.limits, { budget: 100, ingestDocs: 3 }));
    }
  }

  if (head === "invites" && m === "DELETE" && id && seg.length === 2) {
    if (member.role !== "owner") return forbidden(res);
    const inviteRef = db.collection("invites").doc(id);
    const invite = await inviteRef.get();
    // Location-scoped: an owner can only cancel invites for their own
    // active location, even though invite ids are no longer per-email-only.
    if (invite.exists && invite.get("restaurantId") !== rid) return forbidden(res);
    await inviteRef.delete();
    return json(res, 200, { ok: true });
  }

  // ── billing (owner only) ──────────────────────────────────────
  // Checkout + customer portal are real Stripe once STRIPE_SECRET_KEY
  // and the price IDs are configured (see billing.ts); until then they
  // return 501 and the emulator PUT /billing/plan switch is used.
  // Firestore mirrors the subscription state via the webhook, so the
  // app never trusts the client for plan changes.
  if (head === "billing") {
    if (member.role !== "owner") return forbidden(res);
    if (m === "POST" && id === "checkout") {
      if (!billingConfigured()) return json(res, 501, { error: "billing_not_configured" });
      const { plan, interval, returnCard } = checkoutSchema.parse(req.body ?? {});
      // Checkout creates a NEW subscription. A restaurant that already
      // has a live one must change plan via the portal, or Stripe would
      // happily bill two subscriptions at once.
      if (planOf((await db.collection("restaurants").doc(rid).get()).get("plan")) !== "free") {
        return json(res, 409, { error: "already_subscribed" });
      }
      const url = await createCheckoutSession({
        rid,
        email: member.email,
        plan,
        interval,
        returnCard,
        origin: req.headers.origin,
      });
      return json(res, 200, { url });
    }
    if (m === "POST" && id === "portal") {
      if (!billingConfigured()) return json(res, 501, { error: "billing_not_configured" });
      const url = await createPortalSession({ rid, origin: req.headers.origin });
      if (!url) return json(res, 400, { error: "no_subscription" });
      return json(res, 200, { url });
    }
    // Emulator-only plan switch so every tier is testable without Stripe.
    if (m === "PUT" && id === "plan") {
      if (process.env.FUNCTIONS_EMULATOR !== "true") {
        return json(res, 501, { error: "billing_not_configured" });
      }
      const { plan } = z.object({ plan: z.enum(["free", "pro", "max"]) }).parse(req.body);
      await db.collection("restaurants").doc(rid).set({ plan }, { merge: true });
      // Same reaction as the Stripe webhook (billing.ts applySubscription).
      await resumeAfterPlanChange(rid, planInfo.plan, plan);
      // The batch import's deferred queue (#14) starts reading now. Only
      // here: the Stripe webhook binds no LLM key, so in production the
      // hourly importRelease reads it (the import page says "within the hour").
      await batches.releaseAfterPlanChange(rid, planInfo.plan, plan);
      return json(res, 200, { ok: true, plan });
    }
  }

  return json(res, 404, { error: `no route for ${m} ${req.path}` });
}

/** The "Menu prices include tax" fact (≤ 80 chars): what dish margins net out. */
function taxLabelFor(tax: TaxSetting): string {
  // A TAX rate, not an fx rate: named apart so the currency-layer
  // boundary scan (test/boundaries.test.ts) keeps guarding fx math.
  const { rate: taxRate } = tax;
  return tax.pricesIncludeTax
    ? `yes, ${Number((taxRate * 100).toFixed(2))} % — dish margins are net of it`
    : "no — prices are pre-tax, margins use them as is";
}

export const api = onRequest(
  {
    region: REGION,
    // CORS is handleCors()'s job (helpers/cors.ts allow-list). Production adds
    // no CORS layer, but the functions EMULATOR turns on firebase-functions'
    // `enableCors` debug feature (allow-ANY-origin) and masks the allow-list
    // locally; `cors: false` is the opt-out (test/cors.test.ts guards it).
    cors: false,
    maxInstances: 10,
    secrets: [NVIDIA_API_KEY, STRIPE_SECRET_KEY, BANK_ACCOUNT_KEY, ...POS_SECRETS, ...EMAIL_SECRETS],
    memory: "512MiB",
    timeoutSeconds: 120,
  },
  async (req, res) => {
    setSecurityHeaders(res);
    if (handleCors(req, res)) return;
    try {
      await route(req, res);
    } catch (err) {
      // A streamed route (the assistant) may fail after its headers went
      // out; a second write would only raise ERR_HTTP_HEADERS_SENT.
      if (res.headersSent) {
        logger.error("API error after headers sent", err);
        res.end();
        return;
      }
      if (err instanceof ZodError) {
        json(res, 400, { error: z.flattenError(err) });
        return;
      }
      if (err instanceof RequestError) {
        json(res, err.status, { error: err.code });
        return;
      }
      logger.error("Unhandled API error", err);
      json(res, 500, { error: "internal" });
    }
  }
);
