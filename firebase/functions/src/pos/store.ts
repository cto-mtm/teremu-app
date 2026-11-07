import { getFirestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import type { PosPending } from "@teremu/shared";
import type { PosProvider } from "../models.js";
import { RequestError } from "../pipeline.js";
import { decrypt, encrypt, encryptionConfigured } from "./crypto.js";
import { adapterFor } from "./index.js";
import { PosAuthError, PosProviderError, type PosAdapter, type PosCredentials } from "./types.js";

/**
 * POS persistence shared by the engine modules (connections, catalog;
 * orders later). Provider-blind: every path is keyed by `provider`.
 *
 *   posConnections/{provider}_{merchantId}      sealed credentials, status,
 *                                               restaurantIds, locations
 *   restaurants/{rid}/integrations/{provider}   pointer, chosen location,
 *                                               epoch, settings, status
 *   restaurants/{rid}/posLinks/{provider}_{id}  catalog item ↔ dish
 *   posOauthStates/{nonce}                      single-use CSRF state
 */

/** Refresh ahead of expiry, never on the request that finds it dead. */
const REFRESH_AHEAD_MS = 60 * 60_000;

/** Stored per restaurant. "needs_reauth" is not stored here: it is the
 * merchant connection's state, so one reconnect heals every restaurant. */
export type IntegrationStatus = "pending_location" | "active" | "disconnected";

export interface IntegrationDoc {
  provider: PosProvider;
  status: IntegrationStatus;
  connectionId: string | null;
  merchantId: string;
  /** Bumped when a different merchant connects: catalog ids are per
   * merchant, so links/cursors only count under the epoch they were made in. */
  epoch: number;
  locationExternalId: string | null;
  locationName: string | null;
  /** The POS location's own zone (set at bind) — the fallback when the
   * restaurant has none (orders.ts `posTimeZone`). */
  locationTimezone?: string | null;
  settings: { businessDayCutoff: string };
  connectedAt: number;
  connectedBy: string;
  catalogSyncedAt: number | null;
  /** When the last order pass ran to the end (backfill or reconcile). */
  lastSyncAt: number | null;
  /** Order-sync checkpoint (orders.ts). Absent = never synced. */
  orderSync?: OrderSyncState | null;
  /** The AI catalog setup ran under this epoch (catalog.ts): Free gets it
   * once per connection (`PLAN_LIMITS.posAiCatalog`). Absent = never. */
  aiSetup?: { epoch: number; at: number } | null;
  /** The stored sales were scanned once for which products ever sold
   * (`posLinks.soldAt`, catalog.ts) under this epoch; new sales mark their
   * products as they arrive (orders.ts). Absent = never scanned. */
  soldScanEpoch?: number | null;
  /** Links the old matcher's AI tier asked about (aiAskedAt, no
   * confidence) were opened to the new analysis under this epoch. */
  analysisEpoch?: number | null;
  /** Manual "sync now" runs on one business day (the plan's daily allowance). */
  manualSync?: { day: string; count: number } | null;
  /** What waits for the owner (catalog.ts `writePending`). Absent = not counted yet. */
  pending?: PendingDoc | null;
}

/** `integrations/{provider}.pending`: the review page's open questions and
 * asked section pairings under `epoch` (docs/pos.md §The notice), written
 * by every reconcile — every sync, re-match and owner decision walks one —
 * and by a section confirm, so `GET /me` and the Settings card read one
 * field instead of the link table. */
export interface PendingDoc extends PosPending {
  epoch: number;
  at: number;
}

/**
 * Where order ingestion stands. One query is in flight at a time: `since`
 * and `cursor` belong together and only advance together, checkpointed
 * after every page so a timed-out invocation resumes instead of
 * restarting (docs/pos.md §Order ingestion — backfill).
 */
export interface OrderSyncState {
  /** The query's lower bound on the provider's updatedAt. */
  since: number;
  /** Next page of the in-flight query; null = start a pass at `since`. */
  cursor: string | null;
  /** When the in-flight pass began — the next pass's `since` is this,
   * minus an overlap, so nothing changed mid-pass slips through. */
  passStartedAt: number;
  /** True until the first pass has reached the end (the initial import). */
  backfilling: boolean;
  /** When the scheduler should poll next (epoch ms; 0/absent = now).
   * Adaptive: see `nextPollDelay` in orders.ts. */
  nextPollAt?: number;
  /** Finished passes in a row that brought nothing new — the backoff. */
  idleStreak?: number;
  /** When the last deep pass (re-reading DEEP_LOOKBACK) started. */
  deepPassAt?: number;
}

export interface ConnectionDoc {
  provider: PosProvider;
  merchantId: string;
  /** Sealed JSON of the adapter-owned `PosCredentials.secret`. */
  credentials: string;
  /** Kept in clear for the refresh query; null = never expires. */
  expiresAt: number | null;
  status: "active" | "needs_reauth";
  restaurantIds: string[];
  /** locationExternalId → rid: one location feeds one restaurant, or its
   * sales would be imported twice. */
  locations: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

export const db = () => getFirestore();
export const connectionRef = (id: string) => db().collection("posConnections").doc(id);
export const connectionIdFor = (provider: PosProvider, merchantId: string): string => `${provider}_${merchantId}`;
export const integrationRef = (rid: string, provider: PosProvider) =>
  db().doc(`restaurants/${rid}/integrations/${provider}`);

export function requireAdapter(provider: PosProvider): PosAdapter {
  const adapter = adapterFor(provider);
  if (!adapter || !encryptionConfigured()) throw new RequestError("pos_not_configured", 501);
  return adapter;
}

export const seal = (c: PosCredentials): string => encrypt(JSON.stringify(c.secret));
export const unseal = (conn: ConnectionDoc): PosCredentials => ({
  secret: JSON.parse(decrypt(conn.credentials)) as Record<string, string>,
  expiresAt: conn.expiresAt,
});

/** The restaurant's integration, which must point at a connection. */
export async function connectedIntegration(
  rid: string,
  provider: PosProvider,
): Promise<IntegrationDoc & { connectionId: string }> {
  const integ = (await integrationRef(rid, provider).get()).data() as IntegrationDoc | undefined;
  if (!integ?.connectionId) throw new RequestError("not_connected", 409);
  return integ as IntegrationDoc & { connectionId: string };
}

export async function refreshConnection(connId: string, conn: ConnectionDoc, adapter: PosAdapter): Promise<PosCredentials> {
  if (!adapter.refresh) return unseal(conn);
  const next = await adapter.refresh(unseal(conn));
  await connectionRef(connId).update({ credentials: seal(next), expiresAt: next.expiresAt, updatedAt: Date.now() });
  return next;
}

/** The provider no longer honours the grant: every restaurant on it
 * reads as needs_reauth (see listIntegrations) until someone reconnects.
 * Nothing retries in the background. */
export async function markNeedsReauth(connId: string): Promise<void> {
  await connectionRef(connId).update({ status: "needs_reauth", updatedAt: Date.now() });
  logger.warn("POS connection needs reauthorization", { connId });
}

/** Run `fn` with live credentials, refreshing first when they are about
 * to expire. A provider auth rejection flips the connection to
 * needs_reauth and surfaces as 409 pos_reauth; a provider that is rate
 * limiting or down surfaces as 429 pos_rate_limited / 503 pos_unavailable. */
export async function withCredentials<T>(
  connId: string,
  fn: (credentials: PosCredentials, adapter: PosAdapter) => Promise<T>,
): Promise<T> {
  const snap = await connectionRef(connId).get();
  if (!snap.exists) throw new RequestError("not_connected", 409);
  const conn = snap.data() as ConnectionDoc;
  if (conn.status === "needs_reauth") throw new RequestError("pos_reauth", 409);
  const adapter = requireAdapter(conn.provider);
  try {
    let credentials = unseal(conn);
    if (conn.expiresAt !== null && conn.expiresAt - Date.now() < REFRESH_AHEAD_MS) {
      try {
        credentials = await refreshConnection(connId, conn, adapter);
      } catch (err) {
        // A provider hiccup must not fail a request the current token can
        // still serve; an auth rejection (or a dead token) still surfaces.
        if (err instanceof PosAuthError || conn.expiresAt <= Date.now()) throw err;
        logger.warn("POS refresh failed; using the still-valid credentials", { connId, err });
      }
    }
    return await fn(credentials, adapter);
  } catch (err) {
    if (err instanceof PosProviderError) throw providerFailure(connId, err);
    if (!(err instanceof PosAuthError)) throw err;
    await markNeedsReauth(connId);
    throw new RequestError("pos_reauth", 409);
  }
}

/** A provider failure the owner can act on, as a code the app explains:
 * rate limited (wait a minute) or down (try later). Anything else — a
 * 4xx that means our request was wrong — stays an internal error. */
function providerFailure(connId: string, err: PosProviderError): Error {
  if (err.status !== 429 && err.status < 500) return err;
  logger.warn("POS provider call failed", { connId, status: err.status, err: err.message });
  return err.status === 429 ? new RequestError("pos_rate_limited", 429) : new RequestError("pos_unavailable", 503);
}
