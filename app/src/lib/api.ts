import type { ZodType } from 'zod'
import { idToken } from './firebase'
import { getActiveRid } from './activeLocation'

/**
 * The only place the API base URL is read. All HTTP goes through
 * apiFetch — JSON in/out, throws nothing, failures surface in the
 * return value. Pass a schema (from lib/schemas.ts) and the response
 * is validated at runtime; a shape mismatch is an error, not a crash
 * three components later.
 */

/**
 * Identity (`Authorization`) + active location (`X-Restaurant-Id`) —
 * the two headers every authenticated request needs. One helper shared
 * by apiFetch, apiUpload, and fetchBlobUrl so a new request path can
 * never forget one (see docs/multi-location-plan.md, pattern #1).
 */
async function authHeaders(): Promise<Record<string, string>> {
  const token = await idToken()
  const rid = getActiveRid()
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(rid ? { 'X-Restaurant-Id': rid } : {}),
  }
}

// Both URLs embed the functions region — it must match REGION in
// firebase/functions/src/region.ts (us-east1, where the Storage bucket
// is). The emulator serves each function under its declared region, so
// a mismatch here is a 404 in local dev, not just in prod.
//
// Single-origin rule: in dev this is a SAME-ORIGIN path, not a
// 127.0.0.1 port — the Vite dev server proxies `/demo-app/*` to the
// functions emulator (see app/vite.config.ts), so the browser (which on
// a phone over Tailscale cannot reach the host's 127.0.0.1) talks only
// to its own origin. The port is never named here; it lives in ports.json.
const EMULATOR_URL = '/demo-app/us-east1/api'

const BASE_URL =
  import.meta.env.VITE_API_URL ??
  (import.meta.env.DEV
    ? EMULATOR_URL
    : 'https://us-east1-teremu-app.cloudfunctions.net/api')

/** For the one client that does not go through apiFetch: the assistant's streaming transport. */
export const API_BASE_URL = BASE_URL

/** `status` = the HTTP status of an error response; absent for a network failure. */
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; status?: number }

// ── Internal shared request handler ─────────────────────────────────
// Deduplicated from apiFetch/apiUpload: auth headers, fetch, JSON parse,
// error extraction, schema validation, and catch — all in one place.

function extractError(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'error' in body) {
    return JSON.stringify((body as { error: unknown }).error)
  }
  return `HTTP ${status}`
}

// ── Write epoch: guards list loads against lost updates ─────────────
// Bumped when any write (non-GET) STARTS and when it COMPLETES. A list
// load that saw the epoch move while in flight holds a snapshot that may
// predate that write — e.g. the boot GET /ingredients answering after the
// user already created one — and must not overwrite the store with it.
let writes = 0
/** Current write epoch — compare before/after a list load (see stores). */
export const writeEpoch = (): number => writes

async function _request<T>(
  path: string,
  init: RequestInit,
  schema?: ZodType<T>,
): Promise<ApiResult<T>> {
  const isWrite = (init.method ?? 'GET').toUpperCase() !== 'GET'
  if (isWrite) writes += 1
  try {
    const res = await fetch(BASE_URL + path, {
      ...init,
      headers: {
        ...(await authHeaders()),
        ...init.headers,
      },
    })
    const body: unknown = await res.json().catch(() => null)
    if (!res.ok) {
      return { ok: false, error: extractError(body, res.status), status: res.status }
    }
    if (schema) {
      const parsed = schema.safeParse(body)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        return {
          ok: false,
          error: `invalid response for ${path}: ${issue ? `${issue.path.join('.')} ${issue.message}` : 'shape mismatch'}`,
        }
      }
      return { ok: true, data: parsed.data }
    }
    return { ok: true, data: body as T }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'network error' }
  } finally {
    if (isWrite) writes += 1
  }
}

export async function apiFetch<T>(
  path: string,
  init?: RequestInit,
  schema?: ZodType<T>,
): Promise<ApiResult<T>> {
  return _request(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  }, schema)
}

/**
 * Upload a binary body (receipt JPEGs) — raw bytes, no base64 (25%
 * smaller on the wire). Response is validated like apiFetch.
 */
export async function apiUpload<T>(
  path: string,
  blob: Blob,
  schema?: ZodType<T>,
  headers?: Record<string, string>,
): Promise<ApiResult<T>> {
  return _request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      ...headers,
    },
    body: blob,
  }, schema)
}

/**
 * Fetch a binary endpoint (receipt images) with the auth header — <img>
 * tags can't send Authorization, so we load a blob and hand back an
 * object URL. Callers should URL.revokeObjectURL when done.
 */
export async function fetchBlobUrl(path: string): Promise<string | null> {
  try {
    const res = await fetch(BASE_URL + path, {
      headers: await authHeaders(),
    })
    if (!res.ok) return null
    return URL.createObjectURL(await res.blob())
  } catch {
    return null
  }
}

/**
 * Download a file endpoint (the CSV exports): the auth header, the blob and
 * the filename the server chose. `truncated` = the server cut the file at
 * its row limit. A refusal (402 paywall, 403) arrives as JSON and comes
 * back like any apiFetch error, with its status.
 */
export async function apiDownload(
  path: string,
): Promise<ApiResult<{ blob: Blob; filename: string; truncated: boolean }>> {
  try {
    const res = await fetch(BASE_URL + path, { headers: await authHeaders() })
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null)
      return { ok: false, error: extractError(body, res.status), status: res.status }
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1]
    return {
      ok: true,
      data: { blob: await res.blob(), filename: name ?? 'teremu.csv', truncated: res.headers.get('X-Export-Truncated') === '1' },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'network error' }
  }
}

/** Hand a blob to the browser as a file download. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}