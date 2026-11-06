/**
 * Re-read the documents waiting in Triage that were read before the
 * purchase-tax pipeline, so they get the totals block, the per-line tax
 * rates and the vendor tax id (docs/deploy-runbook.md "After deploy:
 * re-read pending documents"). Run it once, AFTER the deploy that ships
 * that pipeline: the re-read runs the code on this machine, and the
 * documents should only be upgraded once the deployed app can show them.
 *
 *   npm run reread:pending -- --project <id>                        dry run: per restaurant, count, dates, cost
 *   npm run reread:pending -- --project <id> --apply                re-read them
 *   npm run reread:pending -- --project <id> --restaurant <rid> --limit 5 --apply
 *   npm run reread:pending -- --project demo-app [--apply]          the emulators (offline OCR mock)
 *
 * Options: --concurrency N (default 2, max 4) model calls in flight,
 * --delay-ms N (default 1500) between call starts, --bucket <name>
 * (default <project>.firebasestorage.app; demo-app.appspot.com on the
 * emulators), --verbose (one line per document).
 *
 * What it touches (firebase/functions/src/reread.ts): only documents in
 * `needs_review` with no totals block that the previous pipeline read (no
 * `vendorTaxId` field: the current one always writes it, so a re-run
 * skips what a previous run re-read). Never approved, discarded,
 * deferred, processing or failed ones (a routed bank statement is failed),
 * and never one a person already acted on (reconciled, marked handled or
 * paid). Each goes through the pipeline's own readAgain, as
 * POST /invoices/:id/reprocess does, in re-read mode: no scan is charged,
 * a read that is not reviewable (unreadable, not a document, a bank
 * statement, a model error) leaves the old draft exactly as it was, and
 * the new read is written in a transaction only if the document is still
 * eligible at that moment. One model call per document.
 *
 * Safety: --project has no default. A demo- project only exists in the
 * emulators: the emulator hosts come from ports.json and the offline mock
 * is forced (no real model call). A real project refuses to run with
 * emulator hosts set, needs Application Default Credentials (gcloud auth
 * application-default login) with Firestore, Storage and Vertex AI
 * access, and reads the model config the deploy uses
 * (firebase/functions/.env.<project> over .env). Dry run unless --apply.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { emulatorHost } from "./lib/ports.mjs";

const { values: args } = parseArgs({
  options: {
    project: { type: "string" },
    restaurant: { type: "string" },
    limit: { type: "string" },
    concurrency: { type: "string", default: "2" },
    "delay-ms": { type: "string", default: "1500" },
    bucket: { type: "string" },
    apply: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
  },
  strict: true,
});

const fail = (msg: string): never => {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
};
const int = (name: string, raw: string | undefined, min: number, max: number): number | undefined => {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) fail(`--${name} must be an integer from ${min} to ${max}`);
  return n;
};

const project = args.project;
if (!project || !/^[a-z0-9-]+$/.test(project)) fail("--project <id> is required (no default, so a real project is never hit by accident).");
const limit = int("limit", args.limit, 1, 100_000);
const concurrency = int("concurrency", args.concurrency, 1, 4)!;
const delayMs = int("delay-ms", args["delay-ms"], 0, 60_000)!;
if (args.restaurant !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(args.restaurant)) fail("--restaurant must be a restaurant id");

/** Average model cost of one document read (docs/llm.md: Gemini 3.5
 * Flash-Lite on Vertex, measured on the real corpus 2026-10-28), and its P95. */
const COST_AVG_USD = 0.0024;
const COST_P95_USD = 0.0035;

const EMULATOR_VARS = ["FIRESTORE_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST"];
const emulator = project!.startsWith("demo-");
if (emulator) {
  process.env.FIRESTORE_EMULATOR_HOST ??= emulatorHost("firestore");
  process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= emulatorHost("storage");
  // Never a real model from the emulators, whatever keys this machine holds.
  process.env.TEREMU_TEST_MOCKS = "1";
} else {
  for (const v of EMULATOR_VARS) if (process.env[v]) fail(`${v} is set but --project is not a demo- project: writes would go to the emulator.`);
  if (process.env.TEREMU_TEST_MOCKS) fail("TEREMU_TEST_MOCKS is set: a real project would get mock reads.");
  // The deploy's own model config: .env.<project> wins over .env (Firebase's
  // order). loadEnvFile never overrides a variable already set.
  const dir = join(import.meta.dirname, "..", "firebase", "functions");
  for (const file of [`.env.${project}`, ".env"]) if (existsSync(join(dir, file))) process.loadEnvFile(join(dir, file));
}
process.env.GCLOUD_PROJECT = project;
process.env.GOOGLE_CLOUD_PROJECT = project;

const { initializeApp } = await import("firebase-admin/app");
initializeApp({ projectId: project, storageBucket: args.bucket ?? (emulator ? `${project}.appspot.com` : `${project}.firebasestorage.app`) });
const { planRereads, runRereads } = await import("../firebase/functions/src/reread.js");
const { llmEnabled, llmModel } = await import("../firebase/functions/src/llm.js");

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const usd = (x: number) => `$${x.toFixed(x < 1 ? 3 : 2)}`;

console.log(`Project: ${project}${emulator ? ` (emulators, offline OCR mock)` : ""}`);
console.log(args.apply ? "Mode: APPLY (one model call per document)" : "Mode: dry run (no model calls, no writes; pass --apply to re-read)");

const plan = await planRereads({ restaurant: args.restaurant, limit });
const candidates = plan.restaurants.flatMap((r) => r.candidates);
for (const r of plan.restaurants) {
  const scanned = r.candidates.map((c) => c.createdAt);
  const dated = r.candidates.map((c) => c.invoiceDate).filter((d): d is string => Boolean(d)).sort();
  console.log(
    `  ${r.rid}${r.name ? ` (${r.name})` : ""}: ${r.candidates.length} to re-read, ` +
      `scanned ${day(Math.min(...scanned))} – ${day(Math.max(...scanned))}` +
      (dated.length ? `, dated ${dated[0]} – ${dated[dated.length - 1]}` : ""),
  );
  if (args.verbose) for (const c of r.candidates) console.log(`      ${c.id}  scanned ${day(c.createdAt)}  ${c.pages} page(s)`);
}
const pages = candidates.reduce((s, c) => s + c.pages, 0);
console.log(`Documents to re-read: ${candidates.length} in ${plan.restaurants.length} restaurant(s), ${pages} page(s)${limit ? ` (--limit ${limit})` : ""}`);
console.log(
  `Model calls: ${candidates.length}, estimated ${usd(candidates.length * COST_AVG_USD)} ` +
    `(${usd(candidates.length * COST_P95_USD)} at P95; Gemini 3.5 Flash-Lite, docs/llm.md). No scan is charged.`,
);
const skipped = Object.entries(plan.skipped);
console.log(`Pending documents left alone: ${skipped.length ? skipped.map(([k, n]) => `${k} ${n}`).join(", ") : "none"}`);

if (!args.apply || candidates.length === 0) {
  if (!args.apply) console.log("Dry run: nothing changed.");
  process.exit(0);
}
if (!emulator) {
  if (!llmEnabled("default")) fail("no model configured for this project (LLM_PROVIDER / key): refusing to write mock reads.");
  if (!llmEnabled("vertex")) fail("Vertex is not configured (GOOGLE_VERTEX_PROJECT): emailed documents could not be re-read.");
  console.log(`Model: ${llmModel()}`);
}

console.log(`Re-reading ${candidates.length} document(s), ${concurrency} at a time, ${delayMs} ms apart…`);
let done = 0;
const counts = await runRereads(candidates, {
  concurrency,
  delayMs,
  onResult: (c, r) => {
    done += 1;
    if (args.verbose || r !== "read") console.log(`  [${done}/${candidates.length}] ${c.rid}/${c.id}: ${r}`);
    else if (done % 10 === 0) console.log(`  ${done}/${candidates.length}`);
  },
});

const n = (k: string) => counts.get(k as never) ?? 0;
const kept = ["statement", "unreadable", "not_a_document"].map((k) => [k, n(k)] as const).filter(([, v]) => v);
const skippedNow = [...counts].filter(([k]) => k.startsWith("skipped:") || k === "changed");
console.log("Summary:");
console.log(`  re-read: ${n("read")}`);
console.log(`  kept as they were (the new read was not reviewable): ${kept.length ? kept.map(([k, v]) => `${k} ${v}`).join(", ") : "0"}`);
console.log(`  skipped (changed or no longer eligible): ${skippedNow.length ? skippedNow.map(([k, v]) => `${k} ${v}`).join(", ") : "0"}`);
console.log(`  failed (model or storage error, old draft kept): ${n("error")}`);
if (n("read") < candidates.length) console.log("A re-run skips the re-read ones and tries the kept and failed ones again (one model call each).");
process.exit(n("error") ? 2 : 0);
