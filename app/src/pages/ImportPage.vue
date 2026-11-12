<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { RouterLink, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { Capacitor } from '@capacitor/core'
import type { z } from 'zod'
import BaseButton from '../components/BaseButton.vue'
import { apiFetch } from '../lib/api'
import {
  IMPORT_CONCURRENCY,
  droppedFiles,
  expandFiles,
  fileHash,
  pool,
  rowStatus,
  settled,
  type ImportSource,
  type RowStatus,
  type Skipped,
} from '../lib/batchImport'
import { renderPdfPages } from '../lib/pdf'
import { importListSchema, importPrecheckSchema, importViewSchema } from '../lib/schemas'
import { useAuthStore } from '../stores/auth'
import { useInvoicesStore } from '../stores/invoices'
import AppIcon from '../components/AppIcon.vue'
import PageNavButton from '../components/PageNavButton.vue'

/**
 * "Import your documents" (docs/client-feedback-2026-11-plan.md #14): a
 * switching restaurant brings a year of paper at once.
 *
 *   1. What to drop, and what it costs (one scan per document).
 *   2. The drop zone and the live list. One pre-check up front (POST
 *      /imports: duplicates by fingerprint, the month's meter, the
 *      deferred queue's room); then every file goes through the scanner's
 *      own upload (stores/invoices.ts uploadDocument), three at a time.
 *   3. The summary, and Triage filtered to this batch.
 *
 * The list survives a reload: the server holds the batch and its
 * documents (GET /imports/:id); only files never sent are lost, and the
 * summary says how many.
 */
type Precheck = z.infer<typeof importPrecheckSchema>
type ImportView = z.infer<typeof importViewSchema>

interface Row {
  key: number
  /** Same file picked twice = same sourceKey (lib/batchImport.ts). */
  sourceKey: string | null
  name: string
  /** The picked file or ZIP entry — null for a row rebuilt from the server after a reload. */
  source: ImportSource | null
  /** Its fingerprint, computed once at the pre-check. */
  hash: string | null
  pages: number | null
  status: RowStatus
  /** Why it failed: an `import.row.*` key. */
  detail: string | null
  invoiceId: string | null
  warnings: number
}

const { t, d } = useI18n()
const router = useRouter()
const auth = useAuthStore()
const store = useInvoicesStore()
// A folder picker means nothing in the native shells' file pickers.
const canPickFolder = !Capacitor.isNativePlatform()

const step = ref<'intro' | 'pick' | 'run'>('intro')
const rows = ref<Row[]>([])
const skipped = ref<Skipped[]>([])
const opening = ref(false)
const dragging = ref(false)
const checking = ref(false)
const error = ref<string | null>(null)
const precheck = ref<Precheck | null>(null)
const batchId = ref<string | null>(null)
const view = ref<ImportView | null>(null)
/** The previous batch, shown on step 1 (it survives a reload). */
const last = ref<ImportView | null>(null)
const running = ref(false)
const thumbs = reactive<Record<string, string | null>>({})
let nextKey = 0

const fileInput = ref<HTMLInputElement | null>(null)
const folderInput = ref<HTMLInputElement | null>(null)

const usage = computed(() => auth.profile?.usage ?? { scans: 0, scanLimit: 0 })
const remaining = computed(() => Math.max(0, usage.value.scanLimit - usage.value.scans))

const newRow = (r: Partial<Row> & Pick<Row, 'name' | 'status'>): Row => ({
  key: nextKey++,
  sourceKey: null,
  source: null,
  hash: null,
  pages: null,
  detail: null,
  invoiceId: null,
  warnings: 0,
  ...r,
})

// ── Step 2: the list ────────────────────────────────────────────────

async function addFiles(input: File[]): Promise<void> {
  if (!input.length) return
  opening.value = true
  try {
    const known = new Set(rows.value.map((r) => r.sourceKey))
    const { sources, skipped: skip } = await expandFiles(input)
    for (const s of sources) {
      if (known.has(s.key)) continue
      known.add(s.key)
      rows.value.push(newRow({ name: s.name, source: s, sourceKey: s.key, status: 'queued' }))
    }
    skipped.value = [...skipped.value, ...skip]
    precheck.value = null
  } finally {
    opening.value = false
  }
}

function onPick(event: Event): void {
  const input = event.target as HTMLInputElement
  void addFiles(Array.from(input.files ?? []))
  input.value = '' // let the same file be re-picked
}

async function onDrop(event: DragEvent): Promise<void> {
  dragging.value = false
  if (!event.dataTransfer) return
  await addFiles(await droppedFiles(event.dataTransfer))
}

function removeRow(key: number): void {
  rows.value = rows.value.filter((r) => r.key !== key)
  precheck.value = null
}

function clearList(): void {
  rows.value = []
  skipped.value = []
  precheck.value = null
}

// ── The pre-check (once, up front) ──────────────────────────────────

async function check(): Promise<void> {
  if (!rows.value.length || checking.value) return
  checking.value = true
  error.value = null
  // Each fingerprint once, three files at a time; kept on the row for the upload.
  await pool(rows.value, IMPORT_CONCURRENCY, async (r) => {
    if (r.source && !r.hash) r.hash = await fileHash(await r.source.read())
  })
  const files = rows.value.map((r) => ({ name: r.name.slice(0, 200), ...(r.hash ? { hash: r.hash } : {}) }))
  const res = await apiFetch('/imports', { method: 'POST', body: JSON.stringify({ files }) }, importPrecheckSchema)
  checking.value = false
  if (!res.ok) {
    error.value = t('import.error.generic')
    return
  }
  precheck.value = res.data
  batchId.value = res.data.id
  for (const r of rows.value) if (r.status === 'duplicate') r.status = 'queued'
  for (const dup of res.data.duplicates) {
    const row = rows.value[dup.index]
    if (row) {
      row.status = 'duplicate'
      row.invoiceId = dup.invoiceId
    }
  }
}

// ── Sending (three at a time, through the scanner's upload) ─────────

const failedLocally: { name: string; reason: 'unreadable' | 'upload' }[] = []

async function send(row: Row): Promise<void> {
  if (!row.source || !batchId.value) return
  row.status = 'uploading'
  row.detail = null
  let pages: (Blob | HTMLCanvasElement)[] = []
  try {
    const blob = await row.source.read()
    pages = row.source.type === 'application/pdf' ? (await renderPdfPages(blob)).pages : [blob]
  } catch {
    pages = []
  }
  if (!pages.length) {
    row.status = 'failed'
    row.detail = 'unreadable'
    failedLocally.push({ name: row.name, reason: 'unreadable' })
    return
  }
  row.pages = pages.length
  const res = await store.uploadDocument(pages, {
    'X-Import-Id': batchId.value,
    'X-File-Name': encodeURIComponent(row.name.slice(0, 200)),
    ...(row.hash ? { 'X-File-Hash': row.hash } : {}),
  })
  if (res.ok) {
    row.invoiceId = res.invoice.id
    row.status = res.invoice.status === 'deferred' ? 'deferred' : rowStatus(res.invoice.status)
  } else if (res.error.includes('duplicate')) {
    row.status = 'duplicate'
  } else {
    row.status = 'failed'
    // The deferred queue is full (an upgrade brings them) or the batch already holds every file.
    row.detail = res.error.includes('import_deferred_cap') ? 'overCap' : 'uploadFailed'
  }
}

async function start(): Promise<void> {
  const pre = precheck.value
  if (!batchId.value || !pre) return
  step.value = 'run'
  running.value = true
  // What the pre-check said can't fit at all (the deferred queue is full)
  // is not sent: only an upgrade brings it.
  const queued = rows.value.filter((r) => r.status === 'queued')
  for (const r of queued.slice(pre.fits + pre.later)) {
    r.status = 'failed'
    r.detail = 'overCap'
  }
  await pool(queued.slice(0, pre.fits + pre.later), IMPORT_CONCURRENCY, send)
  running.value = false
  // Files that never became documents, so the list after a reload has them.
  if (failedLocally.length) {
    await apiFetch(`/imports/${batchId.value}`, { method: 'PUT', body: JSON.stringify({ failed: failedLocally.splice(0) }) })
  }
  await poll()
}

async function retry(row: Row): Promise<void> {
  if (row.invoiceId && row.status === 'failed') {
    // Read but failed (OCR): read it again.
    row.status = 'reading'
    if (!(await store.reprocess(row.invoiceId))) row.status = 'failed'
    await poll()
    return
  }
  await send(row)
  await poll()
}

// ── Progress from the server (documents read, warnings) ─────────────

let timer: ReturnType<typeof setInterval> | null = null

function apply(v: ImportView): void {
  const byId = new Map(v.rows.map((r) => [r.id, r]))
  for (const row of rows.value) {
    const doc = row.invoiceId ? byId.get(row.invoiceId) : undefined
    if (!doc || row.status === 'duplicate') continue
    row.status = rowStatus(doc.status)
    row.pages = doc.pages
    row.warnings = doc.warnings.length
    row.detail = doc.status === 'failed' ? 'readFailed' : null
    if (row.status === 'done' && !(doc.id in thumbs)) {
      thumbs[doc.id] = null
      void store.thumbUrl(doc.id).then((url) => (thumbs[doc.id] = url))
    }
  }
}

/** The whole batch — after sending, and on resume. */
async function poll(): Promise<void> {
  if (!batchId.value) return
  const res = await apiFetch(`/imports/${batchId.value}`, undefined, importViewSchema)
  if (!res.ok) return
  view.value = res.data
  apply(res.data)
}

/** While OCR runs: only the rows still reading (at most 30 a call). */
async function pollReading(): Promise<void> {
  const ids = rows.value.filter((r) => r.status === 'reading' && r.invoiceId).map((r) => r.invoiceId!).slice(0, 30)
  if (!batchId.value || !ids.length) return
  const res = await apiFetch(`/imports/${batchId.value}?ids=${ids.join(',')}`, undefined, importViewSchema)
  if (res.ok) apply(res.data)
}

/** A batch from the server as rows — after a reload, or to resume one. */
function rowsFrom(v: ImportView): Row[] {
  return [
    ...v.rows.map((r) =>
      newRow({
        name: r.name,
        pages: r.pages,
        status: rowStatus(r.status),
        detail: r.status === 'failed' ? 'readFailed' : null,
        invoiceId: r.id,
        warnings: r.warnings.length,
      }),
    ),
    ...v.duplicateFiles.map((f) => newRow({ name: f.name, status: 'duplicate', invoiceId: f.invoiceId })),
    ...v.failedFiles.map((f) => newRow({ name: f.name, status: 'failed', detail: f.reason === 'unreadable' ? 'unreadable' : 'uploadFailed' })),
  ]
}

function resume(v: ImportView): void {
  batchId.value = v.id
  view.value = v
  rows.value = rowsFrom(v)
  step.value = 'run'
}

function another(): void {
  if (batchId.value && settledAll.value) {
    void apiFetch(`/imports/${batchId.value}`, { method: 'PUT', body: JSON.stringify({ finished: true }) })
  }
  batchId.value = null
  view.value = null
  precheck.value = null
  clearList()
  step.value = 'pick'
}

onMounted(async () => {
  // The last batch of the past two weeks, so a reload (or a later visit)
  // finds its progress.
  const list = await apiFetch('/imports', undefined, importListSchema)
  const recent = list.ok ? list.data.find((b) => Date.now() - b.createdAt < 14 * 86_400_000) : undefined
  if (recent) {
    const res = await apiFetch(`/imports/${recent.id}`, undefined, importViewSchema)
    if (res.ok && (res.data.rows.length || res.data.duplicateFiles.length)) last.value = res.data
  }
  timer = setInterval(() => {
    if (step.value === 'run' && !running.value) void pollReading()
  }, 4000)
})
onUnmounted(() => {
  if (timer) clearInterval(timer)
})

// ── Derived ─────────────────────────────────────────────────────────

const settledAll = computed(() => !running.value && settled(rows.value.map((r) => r.status)))
const sent = computed(() => rows.value.filter((r) => r.status !== 'queued' && r.status !== 'uploading').length)
const summary = computed(() => {
  const count = (st: RowStatus) => rows.value.filter((r) => r.status === st).length
  return {
    files: Math.max(view.value?.summary.files ?? 0, rows.value.length),
    read: count('done'),
    duplicates: count('duplicate'),
    review: rows.value.filter((r) => r.status === 'done' && r.warnings > 0).length,
    deferred: count('deferred'),
    failed: count('failed'),
  }
})
/** Declared at the pre-check but never sent (the screen was closed mid-way). */
const unsent = computed(() => {
  const v = view.value
  if (!v || rows.value.some((r) => r.source)) return 0
  return Math.max(0, v.files - v.rows.length - v.duplicateFiles.length - v.failedFiles.length)
})
const lastLine = computed(() => {
  const v = last.value
  if (!v) return ''
  const read = v.rows.filter((r) => rowStatus(r.status) === 'done').length
  const review = v.summary.review ?? 0
  return [
    t('import.summary.documents', { n: v.files }, v.files),
    t('import.summary.read', { n: read }, read),
    t('import.summary.duplicates', { n: v.summary.duplicates }, v.summary.duplicates),
    t('import.summary.review', { n: review }),
  ].join(' · ')
})
const upgradePlan = computed(() => precheck.value?.upgradeTo ?? null)
const toTriage = computed(() => ({ path: '/triage', query: batchId.value ? { batch: batchId.value } : {} }))

const STATUS_CLASS: Record<RowStatus, string> = {
  queued: 'bg-gray-100 text-smoke',
  uploading: 'bg-ember-50 text-ember-700',
  reading: 'bg-ember-50 text-ember-700',
  done: 'bg-herb-50 text-herb-700',
  duplicate: 'bg-gray-100 text-ink',
  failed: 'bg-coral-50 text-coral-600',
  deferred: 'bg-gray-100 text-smoke',
}
</script>

<template>
  <div class="mx-auto max-w-2xl space-y-4">
    <div class="flex items-center gap-2">
      <PageNavButton />
      <h1 class="text-xl font-bold">{{ t('import.title') }}</h1>
    </div>

    <!-- Where we are: what · choose · summary -->
    <ol class="flex gap-2 text-xs font-semibold text-smoke" :aria-label="t('import.title')">
      <li v-for="(s, i) in (['what', 'drop', 'done'] as const)" :key="s" class="flex items-center gap-1.5">
        <span
          class="flex h-5 w-5 items-center justify-center rounded-full"
          :class="(step === 'intro' ? 0 : step === 'pick' ? 1 : 2) >= i ? 'bg-ember text-white' : 'bg-gray-100'"
        >
          {{ i + 1 }}
        </span>
        {{ t(`import.steps.${s}`) }}
      </li>
    </ol>

    <!-- 1 · What to drop, and the quota it uses -->
    <template v-if="step === 'intro'">
      <div class="card space-y-3 text-sm">
        <p>{{ t('import.intro.lead') }}</p>
        <ul class="list-disc space-y-1 pl-5 text-smoke">
          <li>{{ t('import.intro.photos') }}</li>
          <li>{{ t('import.intro.pdfs') }}</li>
          <li>{{ t('import.intro.folders') }}</li>
        </ul>
        <p class="text-smoke">{{ t('import.intro.dupes') }}</p>
        <p class="font-medium" data-testid="import-quota">
          {{ t('import.intro.quota', { remaining, limit: usage.scanLimit }) }}
        </p>
        <BaseButton data-testid="import-start" @click="step = 'pick'">{{ t('import.intro.start') }}</BaseButton>
      </div>

      <div v-if="last" class="card space-y-2 text-sm" data-testid="import-last">
        <div class="font-semibold">{{ t('import.summary.last') }} · {{ d(new Date(last.createdAt), 'short') }}</div>
        <p class="text-smoke">{{ lastLine }}</p>
        <div class="flex flex-wrap gap-3">
          <BaseButton variant="ghost" @click="resume(last)">{{ t('import.summary.title') }}</BaseButton>
          <RouterLink :to="{ path: '/triage', query: { batch: last.id } }" class="btn-ghost">{{ t('import.summary.triage') }}</RouterLink>
        </div>
      </div>
    </template>

    <!-- 2 · The drop zone and the pre-check -->
    <template v-if="step === 'pick'">
      <div
        class="card flex flex-col items-center gap-3 border-2 border-dashed py-8 text-center text-sm"
        :class="dragging ? 'border-ember bg-ember-50' : 'border-gray-200'"
        data-testid="import-dropzone"
        @dragover.prevent="dragging = true"
        @dragleave="dragging = false"
        @drop.prevent="onDrop"
      >
        <p class="font-medium">{{ t('import.drop.title') }}</p>
        <p class="text-smoke">{{ t('import.drop.or') }}</p>
        <div class="flex flex-wrap justify-center gap-2">
          <BaseButton @click="fileInput?.click()">{{ t('import.drop.pickFiles') }}</BaseButton>
          <BaseButton v-if="canPickFolder" variant="ghost" @click="folderInput?.click()">{{ t('import.drop.pickFolder') }}</BaseButton>
        </div>
        <p v-if="opening" class="text-smoke">{{ t('import.drop.opening') }}</p>
      </div>
      <input
        ref="fileInput"
        type="file"
        multiple
        hidden
        accept="image/*,application/pdf,.pdf,application/zip,.zip"
        data-testid="import-files"
        @change="onPick"
      />
      <input
        v-if="canPickFolder"
        ref="folderInput"
        type="file"
        multiple
        hidden
        webkitdirectory
        data-testid="import-folder"
        @change="onPick"
      />

      <details v-if="skipped.length" class="text-xs text-smoke" data-testid="import-skipped">
        <summary class="cursor-pointer">{{ t('import.drop.skipped', { n: skipped.length }, skipped.length) }}</summary>
        <ul class="mt-1 space-y-0.5 pl-4">
          <li v-for="(s, i) in skipped" :key="i" class="[overflow-wrap:anywhere]">{{ s.name }} — {{ t(`import.skip.${s.reason}`) }}</li>
        </ul>
      </details>
    </template>

    <!-- The list (steps 2 and 3) -->
    <div v-if="rows.length && step !== 'intro'" class="card p-0">
      <div class="flex items-center justify-between px-4 pt-3 pb-2 text-sm">
        <span class="font-semibold" data-testid="import-count">{{ t('import.drop.count', { n: rows.length }, rows.length) }}</span>
        <span v-if="step === 'run'" class="text-xs text-smoke">{{ t('import.progress.sent', { done: sent, total: rows.length }) }}</span>
        <button v-else class="text-xs font-semibold text-smoke hover:text-ink" @click="clearList">{{ t('import.drop.clear') }}</button>
      </div>
      <ul class="max-h-[50vh] divide-y divide-gray-100 overflow-y-auto" data-testid="import-list">
        <li v-for="row in rows" :key="row.key" class="flex items-center gap-3 px-4 py-2" :data-status="row.status" data-testid="import-row">
          <span class="h-9 w-9 shrink-0 overflow-hidden rounded bg-gray-100">
            <img v-if="row.invoiceId && thumbs[row.invoiceId]" :src="thumbs[row.invoiceId]!" alt="" class="h-full w-full object-cover" />
          </span>
          <div class="min-w-0 flex-1">
            <div class="truncate text-sm [overflow-wrap:anywhere]">{{ row.name }}</div>
            <div class="text-xs text-smoke">
              <span v-if="row.pages">{{ t('import.row.pages', { n: row.pages }) }}</span>
              <span v-if="row.detail" class="text-coral-600"> · {{ t(`import.row.${row.detail}`) }}</span>
              <span v-else-if="row.status === 'done' && row.warnings"> · {{ t('import.row.review') }}</span>
            </div>
          </div>
          <span class="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold" :class="STATUS_CLASS[row.status]">
            {{ t(`import.status.${row.status}`) }}
          </span>
          <button
            v-if="row.status === 'failed' && (row.source || row.invoiceId) && row.detail !== 'unreadable' && row.detail !== 'overCap'"
            class="shrink-0 text-xs font-semibold text-ember-700 hover:underline"
            @click="retry(row)"
          >
            {{ t('import.row.retry') }}
          </button>
          <button
            v-else-if="step === 'pick' && !precheck"
            class="shrink-0 text-xs text-smoke hover:text-ink"
            :aria-label="t('import.drop.remove')"
            @click="removeRow(row.key)"
          >
            <AppIcon name="x" class="h-4 w-4 shrink-0" />
          </button>
        </li>
      </ul>
    </div>

    <template v-if="step === 'pick' && rows.length">
      <p v-if="error" class="text-sm text-coral-600" role="alert">{{ error }}</p>
      <BaseButton v-if="!precheck" :disabled="checking || opening" data-testid="import-check" @click="check">
        {{ checking ? t('import.check.checking') : t('import.check.button') }}
      </BaseButton>

      <!-- The quota, once, before anything is uploaded -->
      <div v-else class="card space-y-3 text-sm" data-testid="import-precheck">
        <p v-if="precheck.duplicates.length">{{ t('import.check.duplicates', { n: precheck.duplicates.length }, precheck.duplicates.length) }}</p>
        <template v-if="precheck.needed === 0">
          <p>{{ t('import.check.allDuplicates') }}</p>
          <BaseButton variant="ghost" @click="another">{{ t('import.check.back') }}</BaseButton>
        </template>
        <template v-else-if="precheck.later === 0 && precheck.over === 0">
          <p class="font-medium">{{ t('import.check.uses', { n: precheck.needed, remaining: precheck.remaining }) }}</p>
          <div class="flex flex-wrap gap-2">
            <BaseButton data-testid="import-go" @click="start">{{ t('import.check.importAll', { n: precheck.needed }, precheck.needed) }}</BaseButton>
            <BaseButton variant="ghost" @click="precheck = null">{{ t('import.check.back') }}</BaseButton>
          </div>
        </template>
        <template v-else>
          <p class="font-semibold">{{ t('import.check.partialTitle') }}</p>
          <p v-if="precheck.fits > 0">{{ t('import.check.partial', { remaining: precheck.remaining, fits: precheck.fits }) }}</p>
          <p v-else>{{ t('import.check.none') }}</p>
          <p v-if="precheck.later > 0" data-testid="import-later">
            {{ t('import.check.later', { later: precheck.later, months: precheck.months }, precheck.months) }}
          </p>
          <p v-if="precheck.over > 0" class="text-coral-600" data-testid="import-over">
            {{ t('import.check.over', { n: precheck.over }, precheck.over) }}
          </p>
          <div class="flex flex-wrap gap-2">
            <BaseButton v-if="precheck.fits + precheck.later > 0" data-testid="import-go" @click="start">
              {{ t('import.check.importPartial', { n: precheck.fits + precheck.later }, precheck.fits + precheck.later) }}
            </BaseButton>
            <BaseButton
              v-if="upgradePlan && auth.profile?.role === 'owner'"
              variant="ghost"
              data-testid="import-upgrade"
              @click="router.push({ path: '/pricing', query: { reason: 'scan_limit' } })"
            >
              {{ t('import.check.upgrade', { plan: t(`pricing.${upgradePlan}.name`) }) }}
            </BaseButton>
            <BaseButton variant="ghost" @click="precheck = null">{{ t('import.check.back') }}</BaseButton>
          </div>
        </template>
      </div>
    </template>

    <!-- 3 · Progress, then the summary -->
    <template v-if="step === 'run'">
      <p v-if="running" class="text-xs text-smoke">{{ t('import.progress.keepOpen') }}</p>
      <div v-else class="card space-y-3 text-sm" data-testid="import-summary">
        <div class="font-semibold">{{ settledAll ? t('import.summary.title') : t('import.summary.reading') }}</div>
        <p data-testid="import-summary-line">
          {{ t('import.summary.documents', { n: summary.files }, summary.files) }} ·
          {{ t('import.summary.read', { n: summary.read }, summary.read) }} ·
          {{ t('import.summary.duplicates', { n: summary.duplicates }, summary.duplicates) }} ·
          {{ t('import.summary.review', { n: summary.review }) }}
        </p>
        <p v-if="summary.deferred" class="text-smoke">{{ t('import.summary.deferred', { n: summary.deferred }, summary.deferred) }}</p>
        <p v-if="summary.failed" class="text-coral-600">{{ t('import.summary.failed', { n: summary.failed }, summary.failed) }}</p>
        <p v-if="unsent" class="text-smoke">{{ t('import.summary.unsent', { n: unsent }, unsent) }}</p>
        <div class="flex flex-wrap gap-2">
          <RouterLink :to="toTriage" class="btn-primary" data-testid="import-triage">{{ t('import.summary.triage') }}</RouterLink>
          <BaseButton variant="ghost" @click="another">{{ t('import.summary.another') }}</BaseButton>
        </div>
      </div>
    </template>
  </div>
</template>
