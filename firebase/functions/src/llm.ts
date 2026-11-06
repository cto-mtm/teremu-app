/**
 * The single LLM client for every AI call in the API (invoice OCR,
 * menu scan, recipe drafts, assistant). Every supported provider
 * speaks the OpenAI chat/completions dialect, so switching provider
 * is pure config — no code changes:
 *
 *   functions/.env (or shell / .secret.local in the emulator):
 *     LLM_PROVIDER=gemini      ← one line; presets URL + default model
 *     LLM_PROVIDER=vertex      ← every call on Gemini on Vertex (no key;
 *                                GOOGLE_VERTEX_PROJECT, VERTEX_LLM_MODEL)
 *     LLM_MODEL=...            ← optional, override the preset default
 *     LLM_URL=...              ← optional, any other OpenAI-compatible
 *                                chat/completions endpoint
 *
 * The bearer token lives in the NVIDIA_API_KEY secret (historical
 * name — it holds whichever provider's key). LLM_API_KEY also works
 * and wins when both are set.
 *
 * Calls on email data go to Vertex whatever the provider says
 * (`backend: "vertex"` — Gmail data never reaches a third-party model;
 * see LlmBackend and docs/llm.md §Two backends).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GoogleAuth } from "google-auth-library";
import { logger } from "firebase-functions/v2";
import { z } from "zod";

const PROVIDERS = {
  nvidia: {
    url: "https://integrate.api.nvidia.com/v1/chat/completions",
    // Vision-capable, honors response_format, AND actually invocable on
    // a free build.nvidia.com key — verify all three before swapping.
    // The catalog (`GET /v1/models`) lists models not deployed to every
    // account; those 404 on every call, text-only ones included.
    // The 90b sibling reads better but times out (>300s) on the free
    // tier with a full-size OCR payload — 11b answers in ~9s.
    model: "meta/llama-3.2-11b-vision-instruct",
  },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    // Cheapest current-gen multimodal tier; see docs/llm.md for the
    // pricing comparison and step-up options.
    model: "gemini-3.1-flash-lite",
  },
} as const;

function provider() {
  const name = (process.env.LLM_PROVIDER || "nvidia") as keyof typeof PROVIDERS;
  return PROVIDERS[name] ?? PROVIDERS.nvidia;
}

/** Present = real model calls; absent = callers use their offline mocks.
 * TEREMU_TEST_MOCKS (set by the firebase test script) hides the key so
 * the suite stays hermetic even when .secret.local holds real keys. */
export function llmApiKey(): string | undefined {
  if (process.env.TEREMU_TEST_MOCKS) return undefined;
  return process.env.LLM_API_KEY || process.env.NVIDIA_API_KEY;
}

/** LLM_PROVIDER=vertex: the default backend is Vertex too, so every call
 * goes there (production since 2026-10-28, set in .env.teremu-app). */
function defaultOnVertex(): boolean {
  return process.env.LLM_PROVIDER === "vertex";
}

/** The model every call uses (env override, else the provider preset;
 * on the vertex provider, Vertex's model — LLM_MODEL names a model of
 * the key-based providers). */
export function llmModel(): string {
  if (defaultOnVertex()) return vertexModel();
  return process.env.LLM_MODEL || process.env.NVIDIA_MODEL || provider().model;
}

/**
 * Which backend a call goes to. `default` is the configured provider
 * above (scans, menu scan, recipe drafts) — itself Vertex when
 * LLM_PROVIDER=vertex. `vertex` is Gemini on Vertex AI in this project,
 * authenticated as the function's own service account (no key; the
 * assistant uses the same project and model), and is where every call on
 * email data goes whatever the provider (docs/email-ingestion.md), so
 * Gmail data stays inside Google Cloud.
 */
export type LlmBackend = "default" | "vertex";

/** Where a call really goes once the provider setting is applied. */
function resolveBackend(backend: LlmBackend = "default"): LlmBackend {
  return backend === "vertex" || defaultOnVertex() ? "vertex" : "default";
}

/** Vertex is usable: a project is configured (GOOGLE_VERTEX_PROJECT, the
 * assistant's setting) and the hermetic test flag is off. */
export function vertexConfigured(): boolean {
  return !process.env.TEREMU_TEST_MOCKS && Boolean(process.env.GOOGLE_VERTEX_PROJECT);
}

/** Real answers are available for that backend — live credentials, or
 * recorded replies being replayed. Callers branch on this (not
 * llmApiKey) to pick their mock. */
export function llmEnabled(backend: LlmBackend = "default"): boolean {
  if (cassetteMode() === "replay") return true;
  return resolveBackend(backend) === "vertex" ? vertexConfigured() : llmApiKey() !== undefined;
}

/** The model Vertex calls use (VERTEX_LLM_MODEL overrides). */
export function vertexModel(): string {
  return process.env.VERTEX_LLM_MODEL || "google/gemini-3.5-flash-lite";
}

/** Vertex's OpenAI-compatible chat endpoint (Google's "OpenAI
 * compatibility" docs): `aiplatform.googleapis.com` for `global`, the
 * regional host otherwise; model ids carry a `google/` prefix. */
function vertexTarget(): { url: string; model: string } {
  const project = process.env.GOOGLE_VERTEX_PROJECT;
  const location = process.env.GOOGLE_VERTEX_LOCATION || "global";
  const host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
  return {
    url: `https://${host}/v1/projects/${project}/locations/${location}/endpoints/openapi/chat/completions`,
    model: vertexModel(),
  };
}

const vertexAuth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });

/** A short-lived access token for the function's service account. */
async function vertexToken(): Promise<string> {
  const token = await vertexAuth.getAccessToken();
  if (!token) throw new Error("no Vertex access token (Application Default Credentials)");
  return token;
}

// ── Cassettes (record / replay) ─────────────────────────────────────
// Makes model-dependent flows deterministic: a live run with
// LLM_CASSETTE_MODE=record stores each raw reply (reusing any already
// recorded, so an interrupted run resumes for free); replay serves it back
// with no key and no network, so everything downstream (sanitize,
// validation, approval, reports) runs bit-for-bit reproducibly on real
// documents. See docs/real-samples.md.
//
// The key is label + the exact image bytes — NOT the prompt text: the
// OCR prompt embeds the restaurant's growing ingredient catalog, which
// would make every key order-dependent. So replay tests the PIPELINE on
// real model output; measuring a prompt change is the live eval's job.
// A text-only call has nothing else to key on, so it keys on its text
// (every message, in order): the text IS its input, and a prompt change
// is a cache miss by design (docs/restaurant-listing.md — website menus).
// Never active in a deployed function (K_SERVICE without the emulator).

function cassetteMode(): "record" | "replay" | null {
  const mode = process.env.LLM_CASSETTE_MODE;
  if (!process.env.LLM_CASSETTE_DIR || (mode !== "record" && mode !== "replay")) return null;
  if (process.env.K_SERVICE && process.env.FUNCTIONS_EMULATOR !== "true") return null;
  return mode;
}

function cassetteKey(messages: ChatMessage[], label: string): string | null {
  const images = messages.flatMap((m) =>
    Array.isArray(m.content)
      ? m.content.flatMap((p) => {
          const url = (p as { image_url?: { url?: string } }).image_url?.url;
          return url ? [url] : [];
        })
      : [],
  );
  if (images.length > 0) return cassetteKeyForImages(label, images);
  return cassetteKeyForText(
    label,
    messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`),
  );
}

/** Text-only calls: label + every message's role and text, in order.
 * `text-` keeps them apart from image cassettes under the same label. */
function cassetteKeyForText(label: string, texts: string[]): string {
  const hash = createHash("sha256");
  for (const text of texts) hash.update(text).update("\n");
  return `${label}-text-${hash.digest("hex").slice(0, 40)}`;
}

/** The cassette a call with these image parts (in order) records to —
 * exported so the real-corpus suite can tell which documents are covered. */
export function cassetteKeyForImages(label: string, imageUrls: string[]): string {
  const hash = createHash("sha256");
  for (const url of imageUrls) hash.update(url).update("\n");
  return `${label}-${hash.digest("hex").slice(0, 40)}`;
}

interface Cassette {
  key: string;
  model: string;
  recordedAt: string;
  content: string;
  /** Set when the provider refused the request — replays as a throw. */
  error?: string;
}

/** OpenAI-style message; content is a string or a multimodal part array. */
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | unknown[];
}

export interface ChatOptions {
  maxTokens: number;
  temperature?: number;
  label?: string;
  /**
   * Ask the provider to constrain decoding to this shape. Pass the same
   * zod schema the reply is parsed with — the JSON Schema sent to the
   * model is derived from it, so there is no second source of truth.
   */
  json?: { name: string; schema: z.ZodType };
  /** Where the call goes (see LlmBackend). Default: the configured provider. */
  backend?: LlmBackend;
  /** How long one HTTP attempt may take before it is aborted (ms; default
   * LLM_TIMEOUT_MS). A timed-out attempt is not retried — a generation that
   * did not finish in time will not finish faster the second time — so a
   * caller inside a request-bound function knows its worst case. */
  timeoutMs?: number;
}

/** Default per-attempt timeout: long enough for a multi-page OCR read,
 * short enough that a hung provider never eats a whole function timeout. */
export const LLM_TIMEOUT_MS = 90_000;

/** Returns the assistant message text; throws on HTTP or missing-key errors. */
export async function chatCompletion(
  messages: ChatMessage[],
  opts: ChatOptions,
): Promise<string> {
  const mode = cassetteMode();
  const key = mode ? cassetteKey(messages, opts.label ?? "unlabeled") : null;
  const file = key ? join(process.env.LLM_CASSETTE_DIR!, `${key}.json`) : null;
  const play = (c: Cassette): string => {
    if (c.error !== undefined) throw new Error(c.error);
    return c.content;
  };
  if (file && existsSync(file)) return play(JSON.parse(readFileSync(file, "utf8")) as Cassette);
  // A replay miss is a hard failure, never a fallback: silently answering
  // with the random mock is exactly the nondeterminism replay removes.
  if (mode === "replay") throw new Error(`llm cassette miss: ${key}`);
  const vertex = resolveBackend(opts.backend) === "vertex";
  if (vertex ? !vertexConfigured() : !llmApiKey()) {
    throw new Error(vertex ? "Vertex not configured" : "no LLM API key"); // callers mock before reaching here
  }
  const target = vertex ? vertexTarget() : { url: process.env.LLM_URL || provider().url, model: llmModel() };
  const credential = vertex ? await vertexToken() : llmApiKey()!;
  const record = (outcome: { content: string } | { error: string }) => {
    if (mode !== "record" || !file || !key) return;
    const cassette: Cassette = {
      key,
      model: target.model,
      recordedAt: new Date().toISOString(),
      content: "",
      ...outcome,
    };
    mkdirSync(process.env.LLM_CASSETTE_DIR!, { recursive: true });
    writeFileSync(file, JSON.stringify(cassette, null, 1));
  };
  let content: string;
  try {
    content = await callProvider(credential, target, messages, opts);
  } catch (err) {
    // A request the provider refuses FOR ITS CONTENT (400/422 — e.g. "at
    // most 1 image" on a multi-page scan) is the real outcome for this
    // input, so it is recorded and replays as the same error. Everything
    // else says nothing about the document — auth (401/403), a retired or
    // unknown model (404/410), rate limits (429), 5xx, network — and is
    // never recorded.
    const message = err instanceof Error ? err.message : String(err);
    if (/^LLM API (400|422)\b/.test(message)) record({ error: message });
    throw err;
  }
  record({ content });
  return content;
}

async function callProvider(
  apiKey: string,
  { url, model }: { url: string; model: string },
  messages: ChatMessage[],
  opts: ChatOptions,
): Promise<string> {
  const body: Record<string, unknown> = {
    model,
    max_tokens: opts.maxTokens,
    temperature: opts.temperature ?? 0.2,
    messages,
  };
  // Nemotron-omni reasoning models emit chain-of-thought by default which
  // would break JSON extraction. Disable thinking for structured output.
  if (model.includes("nemotron") && model.includes("reasoning")) {
    body.chat_template_kwargs = { enable_thinking: false };
  }
  const constrained = opts.json !== undefined && !noStructuredOutput.has(model);
  if (opts.json && constrained) {
    body.response_format = {
      type: "json_schema",
      json_schema: { name: opts.json.name, strict: true, schema: modelJsonSchema(opts.json.schema) },
    };
  }

  const post = () =>
    fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? LLM_TIMEOUT_MS),
    });
  // Transient provider trouble — rate limits (free tiers throttle bursts:
  // a stack of scans uploaded at once), overloaded workers, dropped
  // connections — is retried twice with backoff, honoring Retry-After
  // (capped so a scan stays well inside the function timeout). Anything
  // else fails at once: a 400/401/404/410 will not fix itself.
  const send = async (): Promise<Response> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await post();
        if (!RETRYABLE.has(res.status) || attempt >= RETRY_DELAYS_MS.length) return res;
        const after = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 5000) : RETRY_DELAYS_MS[attempt]);
      } catch (err) {
        // Timed out (AbortSignal.timeout): fail now, never retry.
        if (err instanceof Error && err.name === "TimeoutError") throw new Error(`LLM API timeout after ${opts.timeoutMs ?? LLM_TIMEOUT_MS} ms`);
        if (attempt >= RETRY_DELAYS_MS.length) throw err;
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
      logger.warn("llm_retry", { model, label: opts.label ?? "unlabeled", attempt: attempt + 1 });
    }
  };

  let res = await send();
  // A model that does not implement response_format rejects the whole
  // request. Retry unconstrained — prompt + lenient parsing still
  // produce a usable answer. Only a malformed-request status qualifies:
  // 401/403/429 mean the key or the rate limit, not the schema.
  if (!res.ok && constrained && (res.status === 400 || res.status === 422)) {
    const rejection = { status: res.status, body: (await res.text()).slice(0, 300) };
    delete body.response_format;
    res = await send();
    // Only a retry that succeeds proves response_format was the problem.
    // A 400 the request earned on its own (oversized image, bad content)
    // fails both ways and must not cost structured output process-wide.
    if (res.ok) {
      noStructuredOutput.add(model);
      logger.warn("llm_structured_output_unsupported", { model, ...rejection });
    }
  }
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`LLM API ${res.status}: ${errBody.slice(0, 300)}`);
  }
  const json = (await res.json()) as {
    choices: { message: { content: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  // TokenOps: one structured log line per call so real per-feature cost
  // distributions (P50/P95/P99) can be queried from Cloud Logging
  // instead of estimated — see docs/business-model.md §4.
  logger.info("llm_usage", {
    label: opts.label ?? "unlabeled",
    model,
    structured: body.response_format !== undefined,
    promptTokens: json.usage?.prompt_tokens ?? null,
    completionTokens: json.usage?.completion_tokens ?? null,
  });
  return json.choices?.[0]?.message?.content ?? "";
}

// ── Structured output ───────────────────────────────────────────────
// Primary defense for the JSON-shaped calls (OCR, menu scan, recipe
// drafts): the provider constrains decoding to the schema, so invalid
// JSON and off-vocabulary units/categories are unrepresentable rather
// than merely discouraged by the prompt.

/** Provider statuses worth retrying (rate limit / overloaded / gateway). */
const RETRYABLE = new Set([429, 502, 503, 504]);
const RETRY_DELAYS_MS = [1000, 3000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Models proven not to support response_format — skipped for the rest of this process. */
const noStructuredOutput = new Set<string>();

/**
 * Keywords every provider's structured-output implementation accepts.
 * The rest (`pattern`, `minimum`, `default`, `$schema`, …) is dropped:
 * OpenAI's strict mode rejects them outright, others ignore them, and
 * we re-validate with the zod schema anyway. What survives is pure
 * shape — which is exactly the part the decoder should enforce.
 */
const PORTABLE_KEYWORDS = new Set([
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "items",
  "anyOf",
  "additionalProperties",
  "description",
]);

function prune(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(prune);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (!PORTABLE_KEYWORDS.has(key)) continue;
    if (key === "properties") {
      // Keys here are property names, not keywords — never filtered.
      const props: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(value as Record<string, unknown>)) {
        props[name] = prune(sub);
      }
      out[key] = props;
    } else if (key === "enum" || key === "required" || key === "const") {
      out[key] = value; // plain values, not sub-schemas
    } else {
      out[key] = prune(value);
    }
  }
  return out;
}

const schemaCache = new WeakMap<z.ZodType, Record<string, unknown>>();

/** The zod schema a reply is parsed with → the JSON Schema sent to the model. */
export function modelJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const cached = schemaCache.get(schema);
  if (cached) return cached;
  // io: "output" is what the model must produce — it unwraps .catch()
  // and coercions to the concrete type instead of their input unions.
  const built = prune(
    z.toJSONSchema(schema, { io: "output", unrepresentable: "any" }),
  ) as Record<string, unknown>;
  schemaCache.set(schema, built);
  return built;
}

// ── JSON extraction ─────────────────────────────────────────────────
// Backstop for when constrained decoding is not in play: the free
// NVIDIA endpoints, a custom LLM_URL, or Gemini's compat layer, which
// *silently ignores* params it does not support (docs/llm.md) — so a
// reply can arrive unconstrained with no error to detect it by. Models
// are best-effort about "JSON only", and one stray character used to
// fail an entire invoice scan.

/** Next non-whitespace character after `i`, or "" at end of text. */
function peek(text: string, i: number): string {
  for (let k = i; k < text.length; k += 1) {
    if (!/\s/.test(text[k])) return text[k];
  }
  return "";
}

/**
 * Repair the three ways model JSON actually breaks:
 *  1. an unescaped quote inside a value — `"name": "Jamón 1/2" pieza"`.
 *     Invoices are full of inch marks and quoted brand names, and this
 *     is what strict parsing died on in practice.
 *  2. trailing commas before `}` / `]`.
 *  3. a reply cut off by max_tokens, leaving brackets unclosed.
 * Everything the model got right is copied through byte for byte, and
 * this only ever runs after a strict parse has already failed.
 */
function repairJson(text: string): string {
  let out = "";
  const open: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        out += ch;
      } else if (ch === "\\") {
        escaped = true;
        out += ch;
      } else if (ch === '"') {
        // A genuine closing quote is followed by structure. Anything
        // else means the model left a quote inside the value.
        const next = peek(text, i + 1);
        if (next === "" || ":,}]".includes(next)) {
          inString = false;
          out += ch;
        } else {
          out += '\\"';
        }
      } else if (ch === "\n") {
        out += "\\n"; // raw newlines are illegal inside a JSON string
      } else if (ch !== "\r") {
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "{" || ch === "[") {
      open.push(ch);
      out += ch;
    } else if (ch === "}" || ch === "]") {
      open.pop();
      out += ch;
    } else if (ch === "," && (peek(text, i + 1) === "" || "}]".includes(peek(text, i + 1)))) {
      continue; // trailing comma
    } else {
      out += ch;
    }
  }

  // Truncated reply: close what is still open, dropping any half-written
  // token so the complete line items survive instead of the whole scan.
  if (inString) out += '"';
  out = out.replace(/[\s,]+$/, "").replace(/(\d)\.$/, "$1");
  if (/:\s*$/.test(out)) out += "null";
  while (open.length) out += open.pop() === "{" ? "}" : "]";
  return out;
}

/**
 * The JSON object/array inside a model reply: strips markdown fences and
 * commentary, parses strictly, and only on failure retries the repaired
 * text (see repairJson). Throws when nothing parseable is left — with
 * the payload logged, since otherwise the next occurrence is a stack
 * trace with no evidence.
 */
export function parseModelJson(raw: string, label?: string): unknown {
  const match = raw.match(/[[{][\s\S]*[\]}]/);
  if (!match) throw new Error("Model returned no JSON");
  // A document reply (labels "ocr" / "ocr-text") can name people — a
  // payslip lists every employee (#16) — so its text never reaches the
  // logs: its length and a short hash identify it instead.
  const evidence = (n: number) =>
    label && SENSITIVE_LABELS.has(label)
      ? { label, length: match[0].length, sha256: createHash("sha256").update(match[0]).digest("hex").slice(0, 16) }
      : { snippet: match[0].slice(0, n) };
  try {
    return JSON.parse(match[0]);
  } catch {
    try {
      const value = JSON.parse(repairJson(match[0]));
      logger.warn("llm_json_repaired", evidence(400));
      return value;
    } catch (err) {
      logger.error("llm_json_unparseable", evidence(1500));
      throw err;
    }
  }
}

/** Labels whose replies are documents' contents (never logged verbatim):
 * invoices and payslips, and bank statements (docs/bank-feeds.md §Privacy). */
const SENSITIVE_LABELS = new Set(["ocr", "ocr-text", "bank-statement", "bank-statement-text"]);
