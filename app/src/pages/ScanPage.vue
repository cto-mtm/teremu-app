<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useInvoicesStore } from '../stores/invoices'
import { useAuthStore } from '../stores/auth'
import { PDF_MAX_PAGES, isPdf, pdfFirstPageText, renderPdfPages, type RenderedPdf } from '../lib/pdf'
import { BANK_FILE_ACCEPT, looksLikeBankStatementText, readBankFile } from '@teremu/shared'
import { READ_AS_DOCUMENT, useBankStore } from '../stores/bank'
import { pendingShare, releaseShared } from '../lib/shareTarget'
import { fileHash } from '../lib/batchImport'
import logoWhite from '../assets/logo-white.svg'
import UpgradeNotice from '../components/UpgradeNotice.vue'
import AppIcon from '../components/AppIcon.vue'
import BankStatementSheet from '../components/BankStatementSheet.vue'

/**
 * Continuous Invoice Capture. Snap → brief flash confirmation → the
 * camera stays live for the next receipt. Upload + OCR run in the
 * background; nothing blocks the operator.
 * Target: 15 crinkled invoices in 60 seconds.
 */
const { t } = useI18n()
const router = useRouter()
const store = useInvoicesStore()
const auth = useAuthStore()
const bank = useBankStore()
// A max-tier user has no higher plan to upsell — the limit message drops
// the upgrade CTA and just tells them they've maxed the month.
const atMaxTier = computed(() => auth.profile?.plan === 'max')

const video = ref<HTMLVideoElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const pdfInput = ref<HTMLInputElement | null>(null)
const cameraOk = ref<boolean | null>(null)
const count = ref(0)
const flash = ref(0)
const uploading = ref(0)
// Non-blocking upload-failure notice — an alert() would freeze the
// camera mid-batch, the one thing this screen must never do. Holds the
// specific message (network vs monthly scan limit).
const uploadError = ref<string | null>(null)
let errorTimer: ReturnType<typeof setTimeout> | null = null
// Hitting the monthly scan cap is not a transient error — it's the moment
// to upsell. It gets a persistent, actionable card (not the auto-dismiss
// chip) so the operator can act on it instead of watching it vanish.
const limitHit = ref(false)
const lastThumb = ref<string | null>(null)
// Multi-page mode: every capture becomes another PAGE of the same
// invoice (long vendor invoices) instead of a new invoice per shot.
// "Finish" closes the document and runs one OCR over all its pages.
const multiPage = ref(false)
// Quality gate: when a capture looks blurry/dark we hold it here and
// ask, instead of silently feeding the OCR a photo it will misread.
const qualityIssue = ref<'blur' | 'dark' | null>(null)
let pendingCanvas: HTMLCanvasElement | null = null
let stream: MediaStream | null = null
let thumbIsObjectUrl = false

onMounted(async () => {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1920 } },
      audio: false,
    })
    // Flip the flag first so the <video v-if> renders, THEN attach the
    // stream on the next tick — the element doesn't exist before that,
    // and assigning early leaves a silent black screen.
    cameraOk.value = true
    await nextTick()
    if (video.value) video.value.srcObject = stream
  } catch {
    cameraOk.value = false
  }
})

onUnmounted(() => {
  stream?.getTracks().forEach((track) => track.stop())
  releaseThumb()
  // Never leave a half-uploaded multi-page invoice behind — closing the
  // scanner finishes it with whatever pages it has.
  void store.finishMultipage()
})

function toggleMultiPage(): void {
  multiPage.value = !multiPage.value
  if (!multiPage.value) void store.finishMultipage()
}

async function finishInvoice(): Promise<void> {
  if (uploading.value > 0) return // a page is still in flight
  await store.finishMultipage()
}

function releaseThumb(): void {
  if (thumbIsObjectUrl && lastThumb.value) URL.revokeObjectURL(lastThumb.value)
  thumbIsObjectUrl = false
}

function setThumbFromCanvas(canvas: HTMLCanvasElement): void {
  releaseThumb()
  const scale = 160 / Math.max(canvas.width, canvas.height)
  const small = document.createElement('canvas')
  small.width = Math.round(canvas.width * scale)
  small.height = Math.round(canvas.height * scale)
  small.getContext('2d')!.drawImage(canvas, 0, 0, small.width, small.height)
  lastThumb.value = small.toDataURL('image/jpeg', 0.6)
}

/**
 * Cheap on-device quality check (~5ms on a 240px copy):
 * - brightness = mean luminance; receipts are paper, they should be bright
 * - sharpness = variance of a 4-neighbor Laplacian; blur flattens it
 * Deliberately conservative thresholds — a false "looks fine" is better
 * than nagging on every capture.
 */
function checkQuality(source: HTMLCanvasElement): 'blur' | 'dark' | null {
  const w = 240
  const h = Math.round((source.height / source.width) * w)
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')!
  ctx.drawImage(source, 0, 0, w, h)
  const { data } = ctx.getImageData(0, 0, w, h)

  const luma = new Float32Array(w * h)
  let sum = 0
  for (let i = 0; i < w * h; i++) {
    const l = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]
    luma[i] = l
    sum += l
  }
  const brightness = sum / (w * h)
  if (brightness < 45) return 'dark'

  let lapSum = 0
  let lapSqSum = 0
  const count = (w - 2) * (h - 2)
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x
      const lap = 4 * luma[i] - luma[i - 1] - luma[i + 1] - luma[i - w] - luma[i + w]
      lapSum += lap
      lapSqSum += lap * lap
    }
  }
  const mean = lapSum / count
  const variance = lapSqSum / count - mean * mean
  if (variance < 40) return 'blur'

  return null
}

function commitCanvas(canvas: HTMLCanvasElement): void {
  setThumbFromCanvas(canvas)
  // The canvas goes straight to the compressor — one JPEG encode total.
  void send(canvas)
}

function useAnyway(): void {
  if (pendingCanvas) commitCanvas(pendingCanvas)
  pendingCanvas = null
  qualityIssue.value = null
}

function retake(): void {
  pendingCanvas = null
  qualityIssue.value = null
}

function showError(message: string): void {
  uploadError.value = message
  if (errorTimer) clearTimeout(errorTimer)
  errorTimer = setTimeout(() => (uploadError.value = null), 4000)
}

async function send(source: Blob | HTMLCanvasElement, headers: Record<string, string> = {}): Promise<void> {
  // In multi-page mode only a NEW invoice bumps the invoice counter —
  // additional pages count in the page badge instead.
  const newInvoice = !multiPage.value || !store.multipageId
  await track(newInvoice, () => (multiPage.value ? store.capturePage(source) : store.capture(source, headers)))
}

/** A picked file's fingerprint (lib/batchImport.ts fileHash) as the upload
 * header: the server then knows it if the same file comes again — by
 * email, or in a batch import (firebase/functions/src/dedupe.ts). */
async function fileHeaders(file: Blob): Promise<Record<string, string>> {
  const hash = await fileHash(file)
  return hash ? { 'X-File-Hash': hash } : {}
}

/**
 * Wrap one upload with the scanner's feedback: counter, flash, haptics,
 * spinner and the failure notice. `upload` resolves to the server's
 * verdict — the same contract as the store's capture methods.
 */
async function track(newInvoice: boolean, upload: () => Promise<boolean>): Promise<void> {
  if (newInvoice) count.value += 1
  flash.value += 1 // retriggers the confirmation flash overlay
  navigator.vibrate?.(30)
  uploading.value += 1
  const ok = await upload()
  uploading.value -= 1
  if (!ok) {
    if (newInvoice) count.value -= 1
    navigator.vibrate?.([60, 40, 60])
    if (store.error?.includes('scan_limit')) {
      // Persistent upgrade CTA — no auto-dismiss timer.
      limitHit.value = true
      return
    }
    // duplicate_image / duplicate_page — the server refused a re-upload
    // of bytes it already holds (double-tap, retry, same library photo).
    showError(store.error?.includes('duplicate') ? t('scan.duplicate') : t('scan.uploadFailed'))
  }
}

/**
 * A PDF from the picker: rasterized on device (lib/pdf.ts), then its
 * pages go up as ONE invoice. In multi-page mode they append to the open
 * invoice like any other shot; otherwise a multi-page PDF opens and
 * closes its own session so the server runs one OCR over every page.
 * The scanner holds a single multi-page session, so PDFs are serialized
 * through `pdfQueue` even when several are picked at once.
 */
let pdfQueue: Promise<void> = Promise.resolve()

function enqueuePdf(file: File): void {
  pdfQueue = pdfQueue.then(() => sendPdf(file)).catch(() => undefined)
}

async function sendPdf(file: File): Promise<void> {
  // A digital bank statement goes to the statement reader, not the invoice
  // OCR: it spends the statements' AI allowance, never a scan
  // (docs/bank-feeds.md §Plan gating). Only for who may file one. When it
  // can't be read as a statement (no movements, too long or large, the
  // allowance spent), it is read as a document instead, and they're told.
  if (auth.can('finance', 'edit') && !multiPage.value && looksLikeBankStatementText(await pdfFirstPageText(file))) {
    uploading.value += 1
    const err = await bank.uploadPdf(file)
    uploading.value -= 1
    if (!err) return
    if (!READ_AS_DOCUMENT.has(err)) {
      showError(t(`bank.error.${err}`))
      return
    }
    showError(t('bank.readAsDocument'))
  }
  uploading.value += 1 // rendering counts as "in flight" — the spinner shows
  let rendered: RenderedPdf
  try {
    rendered = await renderPdfPages(file)
  } catch {
    // Encrypted, corrupt, or not really a PDF — tell them, keep the camera live.
    uploading.value -= 1
    navigator.vibrate?.([60, 40, 60])
    showError(t('scan.pdfUnreadable'))
    return
  }
  uploading.value -= 1
  const { pages, total } = rendered
  if (pages.length === 0) {
    showError(t('scan.pdfUnreadable'))
    return
  }
  if (total > pages.length) showError(t('scan.pdfTruncated', { n: PDF_MAX_PAGES, total }))
  setThumbFromCanvas(pages[0])

  if (multiPage.value) {
    // Sequential so page order holds inside the open invoice.
    for (const page of pages) await send(page)
    return
  }
  // The PDF is one document of its own (the same upload the batch import
  // uses), carrying the PDF file's fingerprint.
  const headers = await fileHeaders(file)
  await track(true, async () => (await store.uploadDocument(pages, headers)).ok)
}

function snap(): void {
  const el = video.value
  if (!el || !el.videoWidth || qualityIssue.value) return
  const canvas = document.createElement('canvas')
  canvas.width = el.videoWidth
  canvas.height = el.videoHeight
  canvas.getContext('2d')!.drawImage(el, 0, 0)

  const issue = checkQuality(canvas)
  if (issue) {
    pendingCanvas = canvas
    qualityIssue.value = issue
    navigator.vibrate?.([20, 40, 20])
    return
  }
  commitCanvas(canvas)
}

function onFiles(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = input.files
  if (!files || files.length === 0) return
  void ingest(Array.from(files))
  input.value = '' // let the same file be re-picked
}

/**
 * Picked or shared files → the same uploads as the shutter. Resolves
 * once every image and PDF has been sent (or failed).
 */
async function ingest(picked: File[]): Promise<void> {
  const pdfs = picked.filter(isPdf)
  // Bank statement files (Norma 43, CSV, Excel, OFX) are read on the device:
  // their preview opens here, and nothing is uploaded until it is confirmed
  // (docs/bank-feeds.md §The monthly loop, step 2). Everything else that is
  // not a PDF stays on the photo path.
  const kinds = await Promise.all(picked.filter((f) => !isPdf(f)).map(async (f) => ({ f, bank: await isBankFile(f) })))
  const images = kinds.filter((k) => !k.bank).map((k) => k.f)
  const statements = Promise.all(kinds.filter((k) => k.bank).map((k) => stageStatement(k.f)))
  if (images.length > 0) {
    // A PDF can't be an <img>; its thumbnail comes from the rendered page.
    releaseThumb()
    lastThumb.value = URL.createObjectURL(images[images.length - 1])
    thumbIsObjectUrl = true
  }
  const sent = multiPage.value
    ? // Pages of ONE invoice — upload sequentially so page order holds.
      (async () => {
        for (const f of images) await send(f)
      })()
    : Promise.all(images.map(async (f) => send(f, await fileHeaders(f))))
  pdfs.forEach(enqueuePdf)
  await Promise.all([sent, pdfQueue, statements])
}

/** A photo by type, or by extension when the picker gave none (HEIC on some Androids). */
const isImage = (f: File): boolean => f.type.startsWith('image/') || /\.(jpe?g|png|gif|webp|heic|heif)$/i.test(f.name)

const BANK_EXT = new RegExp(`(${BANK_FILE_ACCEPT.split(',').map((e) => e.replace('.', '\\.')).join('|')})$`, 'i')
const BANK_MIME = /^(text\/(csv|plain|tab-separated-values|html)|application\/(vnd\.ms-excel|vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|x-ofx|ofx))/

/**
 * A statement file: by its extension or type; with neither (some share
 * sheets and pickers give none), only when the content positively reads
 * as Norma 43 or OFX — anything unclear stays a photo.
 */
async function isBankFile(f: File): Promise<boolean> {
  if (isImage(f)) return false
  if (BANK_EXT.test(f.name) || BANK_MIME.test(f.type)) return true
  if (f.type) return false
  return (await readBankFile(f.name, f)).kind === 'statements'
}

async function stageStatement(file: File): Promise<void> {
  // Bank statements are finance's: anyone else is told only that the file can't be scanned.
  if (!auth.can('finance', 'edit')) {
    showError(t('scan.unsupportedFile'))
    return
  }
  const err = await bank.stageFile(file)
  if (err) showError(t(`bank.error.${err}`))
}

/**
 * Files shared into Teremu from another app (lib/shareTarget.ts) wait
 * for one tap — a share sheet is easy to hit by mistake. Several photos
 * can be the pages of one long invoice; the operator says which.
 */
const shareAsPages = ref(false)
const sharedImages = computed(() => pendingShare.value?.files.filter((f) => !isPdf(f)).length ?? 0)

async function scanShared(): Promise<void> {
  const batch = pendingShare.value
  if (!batch) return
  const asPages = shareAsPages.value && sharedImages.value > 1 && !multiPage.value
  shareAsPages.value = false
  releaseShared()
  if (!asPages) return ingest(batch.files)
  multiPage.value = true
  await ingest(batch.files)
  multiPage.value = false
  await store.finishMultipage()
}

function discardShared(): void {
  shareAsPages.value = false
  releaseShared()
}
</script>

<template>
  <div class="fixed inset-0 z-30 flex flex-col bg-black">
    <!-- Camera -->
    <div class="relative flex-1 overflow-hidden">
      <video
        v-if="cameraOk"
        ref="video"
        autoplay
        playsinline
        muted
        class="absolute inset-0 h-full w-full object-cover"
      />

      <!-- Soft vignette so the white chrome always has contrast -->
      <div
        class="pointer-events-none absolute inset-0"
        style="background: radial-gradient(140% 100% at 50% 45%, transparent 55%, rgba(0, 0, 0, 0.45) 100%)"
      />

      <!-- Receipt framing guide: four corner brackets spanning the viewfinder
           between the top chrome and the bottom hint — long invoices need
           the whole screen, not a centred box. -->
      <div
        v-if="cameraOk"
        class="pointer-events-none absolute inset-x-4 top-[calc(env(safe-area-inset-top)+4.5rem)] bottom-20"
        aria-hidden="true"
      >
        <span class="absolute top-0 left-0 h-9 w-9 rounded-tl-xl border-t-[3px] border-l-[3px] border-white/90" />
        <span class="absolute top-0 right-0 h-9 w-9 rounded-tr-xl border-t-[3px] border-r-[3px] border-white/90" />
        <span class="absolute bottom-0 left-0 h-9 w-9 rounded-bl-xl border-b-[3px] border-l-[3px] border-white/90" />
        <span class="absolute right-0 bottom-0 h-9 w-9 rounded-br-xl border-r-[3px] border-b-[3px] border-white/90" />
      </div>

      <!-- Camera unavailable fallback -->
      <div
        v-if="cameraOk === false"
        class="absolute inset-0 flex flex-col items-center justify-center gap-4 p-8 text-center text-sm text-white/80"
      >
        <img :src="logoWhite" alt="" aria-hidden="true" class="h-14 w-14 opacity-80" />
        <p>{{ t('scan.cameraUnavailable') }}</p>
        <div class="flex flex-wrap justify-center gap-2">
          <button class="btn-primary" @click="fileInput?.click()">{{ t('scan.choosePhotos') }}</button>
          <button class="btn-primary" @click="pdfInput?.click()">{{ t('scan.choosePdf') }}</button>
        </div>
      </div>

      <!-- Top chrome: glass pills over the viewfinder -->
      <div class="pt-safe absolute inset-x-0 top-0 flex items-center justify-between p-4">
        <button
          class="flex h-10 w-10 items-center justify-center rounded-full bg-black/40 text-white backdrop-blur-md"
          :aria-label="t('scan.close')"
          @click="router.back()"
        >
          <AppIcon name="x" class="h-5 w-5 shrink-0" />
        </button>
        <!-- Status pill: only once there is something to report — an empty
             scanner is just the camera. -->
        <div
          v-if="count > 0 || uploading > 0 || (multiPage && store.multipageCount > 0)"
          class="flex items-center gap-2 rounded-full bg-black/40 px-4 py-2 text-sm font-semibold text-white backdrop-blur-md"
        >
          {{
            multiPage && store.multipageCount > 0
              ? t('scan.pageCount', { n: store.multipageCount })
              : t('scan.captured', { n: count })
          }}
          <span
            v-if="uploading > 0"
            class="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white"
            role="status"
            :aria-label="t('scan.uploading')"
          />
        </div>
        <div class="h-10 w-10" aria-hidden="true" />
      </div>

      <!-- Capture confirmation flash: keyed so each snap re-runs it -->
      <div :key="flash" :class="flash ? 'flash-confirm absolute inset-0 bg-white' : 'hidden'" />

      <!-- Upload failure: transient coral chip, camera stays live -->
      <Transition name="pop">
        <div
          v-if="uploadError"
          class="absolute top-20 right-8 left-8 mx-auto max-w-sm rounded-2xl bg-coral px-4 py-2 text-center text-xs font-bold text-white shadow-lg"
          role="alert"
        >
          {{ uploadError }}
        </div>
      </Transition>

      <!-- Scan limit reached: persistent, actionable upgrade CTA -->
      <Transition name="pop">
        <UpgradeNotice
          v-if="limitHit"
          class="absolute top-20 right-8 left-8 mx-auto max-w-sm"
          reason="scan_limit"
          :title="atMaxTier ? t('scan.limitReachedMax') : t('scan.limitReached')"
          dismissible
          @dismiss="limitHit = false"
        />
      </Transition>

      <!-- Shared from another app: confirm before it's scanned -->
      <Transition name="pop">
        <div
          v-if="pendingShare"
          class="absolute inset-x-6 top-1/3 mx-auto max-w-sm space-y-3 rounded-2xl bg-black/70 p-4 text-center backdrop-blur-md"
          role="dialog"
          :aria-label="t('scan.sharedTitle')"
        >
          <p class="text-sm font-semibold text-white">{{ t('scan.sharedReady', pendingShare.files.length) }}</p>
          <label v-if="sharedImages > 1" class="flex items-center justify-center gap-2 text-xs text-white/85">
            <input v-model="shareAsPages" type="checkbox" class="accent-ember" />
            {{ t('scan.sharedAsPages') }}
          </label>
          <div class="flex justify-center gap-2">
            <button class="rounded-full bg-white px-4 py-2 text-xs font-bold text-ink" @click="scanShared">
              {{ t('scan.sharedScan') }}
            </button>
            <button class="rounded-full bg-white/20 px-4 py-2 text-xs font-semibold text-white" @click="discardShared">
              {{ t('scan.sharedDiscard') }}
            </button>
          </div>
        </div>
      </Transition>

      <!-- Quality gate: capture held, operator decides -->
      <Transition name="pop">
        <div
          v-if="qualityIssue"
          class="absolute inset-x-6 bottom-16 mx-auto max-w-sm space-y-3 rounded-2xl bg-black/70 p-4 text-center backdrop-blur-md"
        >
          <p class="text-sm font-semibold text-white">
            {{ qualityIssue === 'dark' ? t('scan.qualityDark') : t('scan.qualityBlur') }}
          </p>
          <div class="flex justify-center gap-2">
            <button class="rounded-full bg-white px-4 py-2 text-xs font-bold text-ink" @click="retake">
              {{ t('scan.retake') }}
            </button>
            <button class="rounded-full bg-white/20 px-4 py-2 text-xs font-semibold text-white" @click="useAnyway">
              {{ t('scan.useAnyway') }}
            </button>
          </div>
        </div>
      </Transition>

      <!-- Finish button (multi-page) / encouragement / first-time hint -->
      <div class="absolute inset-x-0 bottom-4 flex justify-center px-8">
        <Transition name="pop" mode="out-in">
          <button
            v-if="multiPage && store.multipageCount > 0"
            key="finish"
            class="rounded-full bg-white px-5 py-2 text-xs font-bold text-ink shadow-lg disabled:opacity-50"
            :disabled="uploading > 0"
            @click="finishInvoice"
          >
            {{ t('scan.finishInvoice', { n: store.multipageCount }) }}
          </button>
          <p
            v-else-if="multiPage"
            key="multiHint"
            class="max-w-xs text-center text-xs leading-relaxed text-white/75"
          >
            {{ t('scan.multiPageHint') }}
          </p>
          <div
            v-else-if="count > 0"
            key="going"
            class="flex items-center gap-1.5 rounded-full bg-ember px-4 py-1.5 text-xs font-bold text-white shadow-lg"
          >
            <AppIcon name="zap" class="h-3.5 w-3.5 shrink-0" /> {{ t('scan.keepGoing') }}
          </div>
          <p
            v-else-if="cameraOk"
            key="hint"
            class="max-w-xs text-center text-xs leading-relaxed text-white/75"
          >
            {{ t('scan.hint') }}
          </p>
        </Transition>
      </div>
    </div>

    <!-- Source buttons: bottom row, within thumb reach and with room to
         hit them — the top chrome only keeps the close button. -->
    <div class="flex items-start justify-center gap-1 bg-black px-3 pt-4 sm:gap-6 sm:px-8">
      <button
        class="flex w-20 flex-col items-center gap-1.5 text-[11px] font-semibold"
        :class="multiPage ? 'text-white' : 'text-white/75'"
        :aria-label="t('scan.multiPage')"
        :aria-pressed="multiPage"
        @click="toggleMultiPage"
      >
        <span
          class="flex h-12 w-12 items-center justify-center rounded-full"
          :class="multiPage ? 'bg-white text-ink' : 'bg-white/15 text-white'"
        >
          <svg viewBox="0 0 24 24" class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M8 3h8a2 2 0 0 1 2 2v12" />
            <rect x="5" y="7" width="11" height="14" rx="2" />
          </svg>
        </span>
        {{ t('scan.toolPages') }}
      </button>
      <button
        class="flex w-20 flex-col items-center gap-1.5 text-[11px] font-semibold text-white/75"
        :aria-label="t('scan.addFromLibrary')"
        @click="fileInput?.click()"
      >
        <span class="flex h-12 w-12 items-center justify-center rounded-full bg-white/15 text-white">
          <svg viewBox="0 0 24 24" class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="3" width="18" height="18" rx="3" />
            <circle cx="9" cy="9" r="1.8" />
            <path d="M21 15l-5-5-8 8" />
          </svg>
        </span>
        {{ t('scan.toolGallery') }}
      </button>
      <button
        class="flex w-20 flex-col items-center gap-1.5 text-[11px] font-semibold text-white/75"
        :aria-label="t('scan.addPdf')"
        @click="pdfInput?.click()"
      >
        <span class="flex h-12 w-12 items-center justify-center rounded-full bg-white/15 text-white">
          <svg viewBox="0 0 24 24" class="h-7 w-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <path d="M14 2v6h6" />
            <text x="12" y="17.5" text-anchor="middle" font-size="6.5" font-weight="800" fill="currentColor" stroke="none">PDF</text>
          </svg>
        </span>
        {{ t('scan.toolPdf') }}
      </button>
      <!-- A pile of documents at once (#14): the guided import, not the camera -->
      <button
        class="flex w-20 flex-col items-center gap-1.5 text-[11px] font-semibold text-white/75"
        data-testid="scan-import"
        :aria-label="t('import.open')"
        @click="router.push('/import')"
      >
        <span class="flex h-12 w-12 items-center justify-center rounded-full bg-white/15 text-white">
          <svg viewBox="0 0 24 24" class="h-6 w-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            <path d="M12 10v6M9 13l3 3 3-3" />
          </svg>
        </span>
        {{ t('import.tool') }}
      </button>
    </div>

    <!-- Bottom controls: last-capture thumbnail · shutter · review pill -->
    <div class="pb-safe flex items-center justify-between gap-4 bg-black px-8 pt-4 pb-5">
      <div class="flex w-20 justify-start">
        <Transition name="pop">
          <button
            v-if="lastThumb"
            class="relative h-14 w-14 overflow-hidden rounded-xl border-2 border-white/60"
            :aria-label="t('scan.review', { n: count })"
            @click="router.push('/triage')"
          >
            <img :src="lastThumb" :alt="t('scan.lastCaptureAlt')" class="h-full w-full object-cover" />
            <span
              v-if="count > 0"
              class="absolute right-0.5 bottom-0.5 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-ember px-1 text-[10px] font-bold text-white"
            >
              {{ count }}
            </span>
          </button>
        </Transition>
      </div>

      <button
        class="rounded-full border-4 border-white/90 p-1.5 transition active:scale-90 disabled:opacity-30"
        style="width: 76px; height: 76px"
        :disabled="!cameraOk"
        :aria-label="t('scan.capture')"
        @click="snap"
      >
        <div class="h-full w-full rounded-full bg-white transition hover:bg-ember-50" />
      </button>

      <div class="flex w-20 justify-end">
        <button
          class="rounded-full px-4 py-2 text-xs font-semibold whitespace-nowrap"
          :class="count > 0 ? 'bg-white text-ink' : 'text-white/80'"
          @click="router.push('/triage')"
        >
          {{ count > 0 ? t('scan.review', { n: count }) : t('scan.done') }}
        </button>
      </div>
    </div>

    <!-- No `capture` attribute on purpose: with it, iOS and Android skip
         the picker and open the camera, which the shutter already covers. -->
    <input ref="fileInput" type="file" accept="image/*" multiple hidden @change="onFiles" />
    <!-- Separate PDF picker: Android labels the picker intent with the FIRST
         accept type, and an `image/*` intent is routed to the Photo Picker,
         which hides PDFs. A PDF-only input lands in the Files picker. -->
    <!-- PDFs and bank statement files (Norma 43, CSV, Excel, OFX). -->
    <input ref="pdfInput" type="file" :accept="`application/pdf,.pdf,${BANK_FILE_ACCEPT}`" multiple hidden data-testid="scan-file-input" @change="onFiles" />

    <!-- A bank statement read from a picked file: its preview, then /bank -->
    <BankStatementSheet />
  </div>
</template>

<style scoped>
@keyframes flash-confirm {
  0% {
    opacity: 0.9;
  }
  100% {
    opacity: 0;
  }
}
.flash-confirm {
  animation: flash-confirm 0.45s ease-out forwards;
}

/* Thumbnail / chip entrance — transform & opacity only (house rules) */
.pop-enter-active {
  transition:
    transform 250ms cubic-bezier(0.4, 0, 0.2, 1),
    opacity 250ms cubic-bezier(0.4, 0, 0.2, 1);
}
.pop-leave-active {
  transition:
    transform 200ms cubic-bezier(0.4, 0, 0.2, 1),
    opacity 200ms cubic-bezier(0.4, 0, 0.2, 1);
}
.pop-enter-from,
.pop-leave-to {
  transform: scale(0.6);
  opacity: 0;
}
</style>
