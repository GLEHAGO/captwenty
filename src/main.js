import './styles.css';
import {
  HARD_LIMIT_BYTES,
  buildCompressionPlan,
  formatBitrate,
  formatBytes,
  formatDuration,
} from './lib/planner.js';
import { buildOutputFilename, probeVideoFile } from './lib/probe.js';
import { VideoCompressor } from './lib/compressor.js';
import {
  buildImageCompressionPlan,
  compressImageFile,
  isImageLikeFile,
  probeImageFile,
} from './lib/image-compressor.js';
import {
  FREE_DAILY_LIMIT,
  MAX_BATCH_FILES,
  checkEntitlement,
  clearUnlockState,
  getEntitlementSummary,
  recordCompressionUsage,
  resetDailyUsage,
  submitEmailUnlock,
} from './lib/entitlements.js';
import { createZipBlob } from './lib/zip.js';

const videoCompressor = new VideoCompressor();

/**
 * Each queued item has shape:
 * {
 *   id: string,
 *   file: File,
 *   mediaType: 'video' | 'image',
 *   metadata: { objectUrl, canPlayPreview, durationSec?, width, height },
 *   status: 'ready' | 'compressing' | 'done' | 'error',
 *   percent: number,
 *   error?: string,
 *   result?: { blob, url, filename, sizeBytes, plan, elapsedSec, engine? }
 * }
 */
const state = {
  mediaType: 'video', // 'video' | 'image'
  view: 'upload', // 'upload' | 'configure' | 'compressing' | 'result'
  items: [],
  mode: 'auto', // 'auto' | 'keep'
  imageFormat: 'jpeg', // 'jpeg' | 'webp'
  error: null,
  compareView: 'compressed', // 'compressed' | 'original' | 'split'
  zipUrl: null,
  zipFilename: null,
  zipSizeBytes: 0,
  batchCancelled: false,
  progress: {
    phase: 'loading',
    percent: 0,
    label: 'Preparing…',
    attempt: 1,
    speed: null,
    etaSec: null,
    elapsedSec: 0,
    engine: null,
    currentIndex: 0,
    totalCount: 1,
  },
  logs: [],
  // Modal state: null | { type: 'unlock', reason: 'batch'|'daily_limit'|'manual', pendingFiles?: File[], pendingMediaType?: 'video'|'image', autoStart?: boolean, error?: string, submitting?: boolean } | { type: 'account' }
  modal: null,
};

let elapsedTimer = null;
let compressionStartMs = 0;
let idCounter = 0;

const app = document.getElementById('app');

function nextId() {
  idCounter += 1;
  return `item_${idCounter}`;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isVideoLikeFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('video/')) return true;
  return /\.(mp4|mov|m4v|webm|mkv|avi|wmv|flv|mpeg|mpg|3gp)$/i.test(file.name || '');
}

function formatResolution(w, h) {
  if (!w || !h) return 'Auto';
  return `${w}×${h}`;
}

function stopElapsedTimer() {
  if (elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function revokeZipUrl() {
  if (state.zipUrl) {
    URL.revokeObjectURL(state.zipUrl);
    state.zipUrl = null;
    state.zipFilename = null;
    state.zipSizeBytes = 0;
  }
}

function revokeResultsOnly() {
  revokeZipUrl();
  for (const item of state.items) {
    if (item.result?.url) {
      URL.revokeObjectURL(item.result.url);
      item.result = null;
    }
    item.status = 'ready';
    item.percent = 0;
    item.error = null;
  }
}

function revokeAllItems() {
  revokeZipUrl();
  for (const item of state.items) {
    if (item.result?.url) URL.revokeObjectURL(item.result.url);
    if (item.metadata?.objectUrl) URL.revokeObjectURL(item.metadata.objectUrl);
  }
  state.items = [];
}

function resetToUpload(targetMediaType = state.mediaType) {
  stopElapsedTimer();
  state.batchCancelled = true;
  videoCompressor.cancel();
  revokeAllItems();
  state.mediaType = targetMediaType;
  state.view = 'upload';
  state.error = null;
  state.logs = [];
  state.compareView = 'compressed';
  render();
}

async function probeItem(file, mediaType) {
  const metadata = mediaType === 'image'
    ? await probeImageFile(file)
    : await probeVideoFile(file);
  return {
    id: nextId(),
    file,
    mediaType,
    metadata,
    status: 'ready',
    percent: 0,
    error: null,
    result: null,
  };
}

/**
 * Load validated files into Configure view (assumes entitlement already checked).
 */
async function loadFilesIntoQueue(files, mediaType, append = false) {
  const capped = files.slice(0, MAX_BATCH_FILES);
  const wasCapped = files.length > MAX_BATCH_FILES;

  if (!append) {
    revokeAllItems();
    state.mediaType = mediaType;
  } else {
    revokeResultsOnly();
  }

  state.error = wasCapped
    ? `Loaded the first ${MAX_BATCH_FILES} files (maximum ${MAX_BATCH_FILES} per batch).`
    : null;
  state.logs = [];
  state.compareView = 'compressed';

  const slotsLeft = append ? Math.max(0, MAX_BATCH_FILES - state.items.length) : MAX_BATCH_FILES;
  const toProbe = capped.slice(0, slotsLeft);
  const probed = await Promise.all(toProbe.map((f) => probeItem(f, mediaType)));

  state.items = append ? [...state.items, ...probed] : probed;
  state.view = state.items.length > 0 ? 'configure' : 'upload';
  render();
}

async function handleFilesSelected(fileList, { append = false } = {}) {
  const rawFiles = Array.from(fileList || []).filter(Boolean);
  if (rawFiles.length === 0) return;

  // Smart media detection: auto-switch tab if user drops photos on Video tab (or vice versa)
  const videoFiles = rawFiles.filter(isVideoLikeFile);
  const imageFiles = rawFiles.filter(isImageLikeFile);

  let targetType = state.mediaType;
  let matching = targetType === 'video' ? videoFiles : imageFiles;

  if (!append && matching.length === 0) {
    if (videoFiles.length > 0) {
      targetType = 'video';
      matching = videoFiles;
    } else if (imageFiles.length > 0) {
      targetType = 'image';
      matching = imageFiles;
    }
  }

  if (matching.length === 0) {
    state.error = targetType === 'video'
      ? 'Please choose a video file (MP4, MOV, WebM, MKV, or AVI) or switch to the Photos tab.'
      : 'Please choose a photo file (JPG, PNG, WebP, or HEIC) or switch to the Video tab.';
    render();
    return;
  }

  const totalCount = append ? state.items.length + matching.length : matching.length;
  const entitlement = checkEntitlement(totalCount);

  if (!entitlement.allowed && entitlement.reason === 'batch') {
    state.mediaType = targetType;
    // Open Email Unlock modal holding all picked files so unlock loads them immediately
    state.modal = {
      type: 'unlock',
      reason: 'batch',
      pendingFiles: matching,
      pendingMediaType: targetType,
      append,
      autoStart: false,
      error: null,
      submitting: false,
    };
    render();
    return;
  }

  await loadFilesIntoQueue(matching, targetType, append);
}

function removeQueueItem(id) {
  const idx = state.items.findIndex((i) => i.id === id);
  if (idx === -1) return;
  const [removed] = state.items.splice(idx, 1);
  if (removed.result?.url) URL.revokeObjectURL(removed.result.url);
  if (removed.metadata?.objectUrl) URL.revokeObjectURL(removed.metadata.objectUrl);
  if (state.items.length === 0) {
    state.view = 'upload';
  }
  render();
}

function getSinglePreviewPlan() {
  const item = state.items[0];
  if (!item) return null;
  if (item.mediaType === 'image') {
    return buildImageCompressionPlan({
      width: item.metadata?.width || 0,
      height: item.metadata?.height || 0,
      fileSizeBytes: item.file.size,
      mode: state.mode,
      format: state.imageFormat,
    });
  }
  return buildCompressionPlan({
    durationSec: item.metadata?.durationSec || 60,
    width: item.metadata?.width || 0,
    height: item.metadata?.height || 0,
    fileSizeBytes: item.file.size,
    hasAudio: true,
    mode: state.mode,
  });
}

function updateProgressDom() {
  const pctEl = document.getElementById('progress-pct');
  const fillEl = document.getElementById('progress-fill');
  const labelEl = document.getElementById('progress-label');
  const telemetryLeftEl = document.getElementById('progress-telemetry-left');
  const telemetryRightEl = document.getElementById('progress-telemetry-right');
  const logBoxEl = document.getElementById('log-box');

  if (!pctEl || !fillEl || !labelEl) return;

  const p = state.progress;
  pctEl.textContent = `${p.percent}%`;
  fillEl.style.width = `${p.percent}%`;
  labelEl.textContent = p.label;

  const phases = ['loading', 'analyzing', 'compressing', 'verifying'];
  const currentIdx = phases.indexOf(p.phase);
  phases.forEach((ph, idx) => {
    const stepEl = document.getElementById(`phase-${ph}`);
    if (!stepEl) return;
    stepEl.classList.toggle('is-done', idx < currentIdx || p.phase === 'done');
    stepEl.classList.toggle('is-active', idx === currentIdx && p.phase !== 'done');
  });

  if (telemetryLeftEl) {
    const parts = [`Elapsed ${formatDuration(p.elapsedSec)}`];
    if (p.totalCount > 1) {
      parts.push(`File ${Math.min(p.currentIndex + 1, p.totalCount)} of ${p.totalCount}`);
    }
    if (p.etaSec !== null && p.etaSec > 0 && p.phase === 'compressing') {
      parts.push(`~${formatDuration(p.etaSec)} left`);
    }
    telemetryLeftEl.textContent = parts.join(' · ');
  }

  if (telemetryRightEl) {
    const parts = [];
    if (p.engine === 'webcodecs') parts.push('GPU WebCodecs');
    else if (p.engine === 'ffmpeg') parts.push('FFmpeg fallback');
    else if (p.engine === 'canvas') parts.push('Native Photo Engine');
    if (p.speed) parts.push(`${p.speed.toFixed(1)}× speed`);
    if (p.attempt > 1) parts.push(`Pass ${p.attempt}`);
    parts.push(state.mediaType === 'video' ? 'Target < 20 MB' : 'Space Saver');
    telemetryRightEl.textContent = parts.join(' · ');
  }

  if (logBoxEl) {
    logBoxEl.textContent = state.logs.slice(-30).join('\n');
    logBoxEl.scrollTop = logBoxEl.scrollHeight;
  }

  // Update per-item batch status pills smoothly without re-rendering whole DOM
  for (const item of state.items) {
    const badge = document.getElementById(`batch-status-${item.id}`);
    if (!badge) continue;
    badge.className = 'batch-status';
    if (item.status === 'done' && item.result) {
      const saved = item.file.size > 0
        ? Math.max(0, Math.round(((item.file.size - item.result.sizeBytes) / item.file.size) * 100))
        : 0;
      badge.classList.add('is-done');
      badge.textContent = `−${saved}% · ${formatBytes(item.result.sizeBytes)}`;
    } else if (item.status === 'compressing') {
      badge.classList.add('is-active');
      badge.textContent = `${item.percent}%`;
    } else if (item.status === 'error') {
      badge.classList.add('is-error');
      badge.textContent = 'Failed';
    } else {
      badge.textContent = 'Queued';
    }
  }
}

async function startCompression() {
  if (state.items.length === 0 || state.view === 'compressing') return;

  // Enforce Free daily limit / batch gate before compressing
  const entitlement = checkEntitlement(state.items.length);
  if (!entitlement.allowed) {
    state.modal = {
      type: 'unlock',
      reason: entitlement.reason,
      autoStart: true,
      error: null,
      submitting: false,
    };
    render();
    return;
  }

  revokeResultsOnly();
  state.error = null;
  state.logs = [];
  state.batchCancelled = false;
  state.view = 'compressing';

  const totalCount = state.items.length;
  state.progress = {
    phase: state.mediaType === 'image' ? 'compressing' : 'analyzing',
    percent: 2,
    label: totalCount > 1
      ? `Compressing 1 of ${totalCount} ${state.mediaType === 'video' ? 'videos' : 'photos'}…`
      : (state.mediaType === 'video' ? 'Initializing GPU video engine…' : 'Optimizing photo…'),
    attempt: 1,
    speed: null,
    etaSec: null,
    elapsedSec: 0,
    engine: state.mediaType === 'image' ? 'canvas' : 'webcodecs',
    currentIndex: 0,
    totalCount,
  };
  render();

  compressionStartMs = performance.now();
  stopElapsedTimer();
  elapsedTimer = setInterval(() => {
    state.progress.elapsedSec = (performance.now() - compressionStartMs) / 1000;
    updateProgressDom();
  }, 400);

  let completedCount = 0;

  try {
    for (let i = 0; i < state.items.length; i += 1) {
      if (state.batchCancelled) {
        throw new DOMException('Compression cancelled', 'AbortError');
      }

      const item = state.items[i];
      item.status = 'compressing';
      item.percent = 2;
      state.progress.currentIndex = i;
      updateProgressDom();

      if (item.mediaType === 'image') {
        const output = await compressImageFile({
          file: item.file,
          mode: state.mode,
          format: state.imageFormat,
          onProgress: (itemPct) => {
            item.percent = itemPct;
            const overall = Math.min(99, Math.round(((i + itemPct / 100) / totalCount) * 100));
            state.progress = {
              ...state.progress,
              phase: 'compressing',
              percent: overall,
              label: totalCount > 1
                ? `Compressing photo ${i + 1} of ${totalCount}: ${item.file.name}`
                : 'Compressing photo…',
              engine: 'canvas',
              elapsedSec: (performance.now() - compressionStartMs) / 1000,
            };
            updateProgressDom();
          },
        });

        item.result = {
          ...output,
          url: URL.createObjectURL(output.blob),
          engine: 'canvas',
        };
        item.status = 'done';
        item.percent = 100;
        completedCount += 1;
        updateProgressDom();
      } else {
        const output = await videoCompressor.compress({
          file: item.file,
          metadata: item.metadata,
          mode: state.mode,
          onProgress: (update) => {
            const itemPct = Number.isFinite(update.percent) ? update.percent : item.percent;
            item.percent = itemPct;
            const overall = totalCount > 1
              ? Math.min(99, Math.round(((i + itemPct / 100) / totalCount) * 100))
              : itemPct;

            state.progress = {
              ...state.progress,
              ...update,
              percent: overall,
              label: totalCount > 1
                ? `Video ${i + 1} of ${totalCount}: ${update.label || 'Compressing…'}`
                : (update.label || state.progress.label),
              elapsedSec: (performance.now() - compressionStartMs) / 1000,
            };
            updateProgressDom();
          },
          onLog: (line) => {
            state.logs.push(line);
            if (state.logs.length > 80) state.logs.shift();
          },
        });

        item.result = {
          ...output,
          url: URL.createObjectURL(output.blob),
          filename: buildOutputFilename(item.file.name),
        };
        item.status = 'done';
        item.percent = 100;
        completedCount += 1;
        updateProgressDom();
      }
    }

    stopElapsedTimer();

    // Build instant pure-JS ZIP archive for multi-file batch downloads
    const doneItems = state.items.filter((it) => it.status === 'done' && it.result);
    if (doneItems.length > 1) {
      const zipBlob = await createZipBlob(
        doneItems.map((it) => ({ name: it.result.filename, blob: it.result.blob })),
      );
      state.zipUrl = URL.createObjectURL(zipBlob);
      state.zipSizeBytes = zipBlob.size;
      state.zipFilename = state.mediaType === 'video'
        ? `captwenty_${doneItems.length}_videos.zip`
        : `captwenty_${doneItems.length}_photos.zip`;
    }

    // Record usage only after compression succeeds
    recordCompressionUsage(completedCount || 1);

    state.compareView = 'compressed';
    state.view = 'result';
    render();
  } catch (err) {
    stopElapsedTimer();
    if (state.batchCancelled || err?.name === 'AbortError' || String(err?.message || '').includes('terminate')) {
      revokeResultsOnly();
      state.view = 'configure';
      state.error = null;
      render();
      return;
    }

    state.view = 'configure';
    state.error = err?.message || 'Compression failed. Please try another file.';
    render();
  }
}

function renderTopbar() {
  const ent = getEntitlementSummary();

  const tierPill = ent.unlocked
    ? `
      <button type="button" class="tier-pill is-unlocked" id="tier-pill-btn">
        <span>Unlimited &amp; Batch ✓</span>
      </button>
    `
    : `
      <button type="button" class="tier-pill" id="tier-pill-btn">
        <span>${ent.remainingFree}/${ent.dailyLimit} free today</span>
        <span class="tier-pill-accent">· Unlock batch</span>
      </button>
    `;

  return `
    <header class="topbar">
      <button type="button" class="brand" id="brand-reset-btn" aria-label="CapTwenty Home">
        <span class="brand-mark" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <rect x="2.5" y="5" width="19" height="14" rx="2.5" stroke="#F4F2EC" stroke-width="2"/>
            <path d="M10 9.4L15.4 12L10 14.6V9.4Z" fill="#D4451F"/>
          </svg>
        </span>
        <span class="brand-name">CapTwenty</span>
      </button>
      <div class="topbar-right">
        ${tierPill}
      </div>
    </header>
  `;
}

function renderErrorNotice() {
  if (!state.error) return '';
  return `
    <div class="notice notice-danger" role="alert">
      <svg class="notice-icon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="10"/>
        <line x1="12" y1="8" x2="12" y2="12"/>
        <line x1="12" y1="16" x2="12.01" y2="16"/>
      </svg>
      <span>${escapeHtml(state.error)}</span>
    </div>
  `;
}

function renderMediaTabs() {
  return `
    <div class="media-tabs" role="tablist" aria-label="Compressor type">
      <button
        type="button"
        id="tab-media-video"
        class="media-tab ${state.mediaType === 'video' ? 'is-active' : ''}"
        role="tab"
        aria-selected="${state.mediaType === 'video'}"
      >
        <span>Videos</span>
        <span class="media-tab-sub">&lt; 20 MB MP4</span>
      </button>
      <button
        type="button"
        id="tab-media-image"
        class="media-tab ${state.mediaType === 'image' ? 'is-active' : ''}"
        role="tab"
        aria-selected="${state.mediaType === 'image'}"
      >
        <span>Photos</span>
        <span class="media-tab-sub">Save up to 90%</span>
      </button>
    </div>
  `;
}

function renderUploadView() {
  const isVideo = state.mediaType === 'video';
  const ent = getEntitlementSummary();
  const acceptAttr = isVideo
    ? 'video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi'
    : 'image/*,.jpg,.jpeg,.png,.webp,.heic,.heif';

  const heroTitle = isVideo
    ? 'Compress videos under 20 MB — in seconds.'
    : 'Shrink phone photos without losing sharpness.';

  const heroSub = isVideo
    ? 'Hardware-accelerated MP4 compression straight on your phone or computer. Zero uploads, zero server cost.'
    : 'Free up gigabytes on your phone by cutting 6–12 MB photos down to crisp, share-ready files right in your browser.';

  return `
    <section class="hero">
      <h1>${heroTitle}</h1>
      <p>${heroSub}</p>
    </section>

    <main class="stage">
      ${renderMediaTabs()}
      ${renderErrorNotice()}

      <div class="dropzone" id="dropzone" role="button" tabindex="0" aria-label="Drop files here or choose from your device">
        <input
          type="file"
          id="file-input"
          class="visually-hidden"
          accept="${acceptAttr}"
          multiple
        />
        <div class="dropzone-icon" aria-hidden="true">
          ${isVideo ? `
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <polyline points="17 8 12 3 7 8"/>
              <line x1="12" y1="3" x2="12" y2="15"/>
            </svg>
          ` : `
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="3"/>
              <circle cx="8.5" cy="8.5" r="1.5"/>
              <polyline points="21 15 16 10 5 21"/>
            </svg>
          `}
        </div>
        <h2 class="dropzone-title">
          ${isVideo ? 'Drop videos here' : 'Drop photos here'}
        </h2>
        <p class="dropzone-sub">
          ${ent.unlocked
            ? `Pick 1 or up to ${MAX_BATCH_FILES} ${isVideo ? 'videos' : 'photos'} at once from your device`
            : `1 ${isVideo ? 'video' : 'photo'} at a time free · Select multiple to unlock batch (up to ${MAX_BATCH_FILES})`}
        </p>
        <button type="button" class="btn btn-dark" id="choose-file-btn">
          ${isVideo ? 'Choose video' : 'Choose photo'}
        </button>
        <p class="dropzone-formats">
          ${isVideo
            ? 'MP4 · MOV · WebM · MKV · AVI &nbsp;|&nbsp; GPU-accelerated · Runs 100% locally'
            : 'JPG · PNG · WebP · iPhone HEIC &nbsp;|&nbsp; Instant on-device compression'}
        </p>
      </div>

      <div class="tier-strip">
        ${ent.unlocked ? `
          <span><strong>Batch &amp; Unlimited unlocked</strong> (${escapeHtml(ent.email)}) — compress up to ${MAX_BATCH_FILES} files in one go.</span>
        ` : `
          <span><strong>Free:</strong> 1 file at a time (${ent.remainingFree}/${ent.dailyLimit} left today). Want to compress <strong>5–10 files at once</strong>?</span>
          <button type="button" class="link-btn" id="inline-unlock-btn">Unlock free with email</button>
        `}
      </div>
    </main>
  `;
}

function renderResolutionAndFormatControls() {
  const isImage = state.mediaType === 'image';
  return `
    <div class="control-group">
      <div class="control-label">
        <span>Resolution handling</span>
        ${isImage ? `
          <div class="format-pills" role="radiogroup" aria-label="Output image format">
            <button
              type="button"
              id="fmt-jpeg-btn"
              class="format-pill ${state.imageFormat === 'jpeg' ? 'is-active' : ''}"
              role="radio"
              aria-checked="${state.imageFormat === 'jpeg'}"
            >JPEG · Universal</button>
            <button
              type="button"
              id="fmt-webp-btn"
              class="format-pill ${state.imageFormat === 'webp' ? 'is-active' : ''}"
              role="radio"
              aria-checked="${state.imageFormat === 'webp'}"
            >WebP · Smallest</button>
          </div>
        ` : `
          <span class="control-hint">Universal MP4 (H.264 + AAC)</span>
        `}
      </div>

      <div class="segmented" role="radiogroup" aria-label="Resolution handling">
        <button
          type="button"
          id="mode-auto-btn"
          class="seg-option ${state.mode === 'auto' ? 'is-active' : ''}"
          role="radio"
          aria-checked="${state.mode === 'auto'}"
        >
          <span class="seg-title">
            Auto-optimize
            <span class="seg-tag">Recommended</span>
          </span>
          <span class="seg-desc">
            ${isImage
              ? 'Caps huge camera photos at 2048px and tunes quality to save 75–90% space while staying sharp.'
              : 'Keeps original sharpness when bitrate allows; smoothly steps down resolution only if needed under 20 MB.'}
          </span>
        </button>

        <button
          type="button"
          id="mode-keep-btn"
          class="seg-option ${state.mode === 'keep' ? 'is-active' : ''}"
          role="radio"
          aria-checked="${state.mode === 'keep'}"
        >
          <span class="seg-title">Keep original resolution</span>
          <span class="seg-desc">
            ${isImage
              ? 'Preserves exact original pixel dimensions and optimizes encoding quality to shrink file size.'
              : 'Locks source pixel dimensions and adjusts bitrate to guarantee the file finishes under 20 MB.'}
          </span>
        </button>
      </div>
    </div>
  `;
}

function renderConfigureView() {
  const isBatch = state.items.length > 1;
  const isImage = state.mediaType === 'image';
  const totalBytes = state.items.reduce((acc, it) => acc + it.file.size, 0);

  if (isBatch) {
    const acceptAttr = isImage
      ? 'image/*,.jpg,.jpeg,.png,.webp,.heic,.heif'
      : 'video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi';

    return `
      <main class="stage">
        ${renderErrorNotice()}

        <div class="file-header">
          <div class="file-identity">
            <h1 class="file-name">${state.items.length} ${isImage ? 'photos' : 'videos'} ready to compress</h1>
            <div class="file-specs">
              <span>Total ${formatBytes(totalBytes)}</span>
              <span class="spec-sep">·</span>
              <span>Batch mode (max ${MAX_BATCH_FILES})</span>
            </div>
          </div>
          <div class="batch-row-right">
            ${state.items.length < MAX_BATCH_FILES ? `
              <input type="file" id="add-more-input" class="visually-hidden" accept="${acceptAttr}" multiple />
              <button type="button" class="btn btn-secondary btn-sm" id="add-more-btn">+ Add more</button>
            ` : ''}
            <button type="button" class="btn btn-ghost" id="change-file-btn">Clear</button>
          </div>
        </div>

        <div class="batch-list">
          ${state.items.map((item) => {
            const dims = item.metadata?.width && item.metadata?.height
              ? formatResolution(item.metadata.width, item.metadata.height)
              : 'Auto';
            const dur = item.mediaType === 'video' && item.metadata?.durationSec
              ? ` · ${formatDuration(item.metadata.durationSec)}`
              : '';
            return `
              <div class="batch-row">
                <div class="batch-row-left">
                  ${item.mediaType === 'image' && item.metadata?.objectUrl ? `
                    <img class="batch-thumb" src="${item.metadata.objectUrl}" alt="" />
                  ` : `
                    <div class="batch-thumb" aria-hidden="true">MP4</div>
                  `}
                  <div class="batch-info">
                    <div class="batch-name" title="${escapeHtml(item.file.name)}">${escapeHtml(item.file.name)}</div>
                    <div class="batch-meta">${formatBytes(item.file.size)} · ${dims}${dur}</div>
                  </div>
                </div>
                <div class="batch-row-right">
                  <button
                    type="button"
                    class="icon-remove-btn"
                    data-remove-id="${item.id}"
                    aria-label="Remove ${escapeHtml(item.file.name)}"
                  >✕</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        ${renderResolutionAndFormatControls()}

        <button type="button" class="btn btn-primary btn-block" id="compress-btn">
          Compress all ${state.items.length} ${isImage ? 'photos' : 'videos'}
        </button>
      </main>
    `;
  }

  // Single-file configure view
  const item = state.items[0];
  const file = item.file;
  const meta = item.metadata || {};
  const plan = getSinglePreviewPlan();

  const resText = meta.width && meta.height ? formatResolution(meta.width, meta.height) : 'Detected on encode';
  const outputResText = plan.outWidth && plan.outHeight
    ? (plan.scaled ? `${formatResolution(meta.width, meta.height)} → ${formatResolution(plan.outWidth, plan.outHeight)}` : formatResolution(plan.outWidth, plan.outHeight))
    : (state.mode === 'auto' ? 'Auto-tuned' : 'Original');

  const alreadyUnderVideo = !isImage && file.size < HARD_LIMIT_BYTES;
  const ctaLabel = isImage
    ? `Compress photo (${state.imageFormat.toUpperCase()})`
    : (alreadyUnderVideo ? 'Convert & optimize to MP4 (< 20 MB)' : 'Compress to under 20 MB');

  return `
    <main class="stage">
      ${renderErrorNotice()}

      <div class="file-header">
        <div class="file-identity">
          <h1 class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</h1>
          <div class="file-specs">
            <span>${formatBytes(file.size)}</span>
            <span class="spec-sep">·</span>
            <span>${resText}</span>
            ${!isImage ? `
              <span class="spec-sep">·</span>
              <span>${meta.durationSec ? formatDuration(meta.durationSec) : 'Detected on encode'}</span>
            ` : ''}
          </div>
        </div>
        <button type="button" class="btn btn-ghost" id="change-file-btn">Change file</button>
      </div>

      ${alreadyUnderVideo ? `
        <div class="notice notice-success">
          <svg class="notice-icon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <polyline points="20 6 9 17 4 12"/>
          </svg>
          <span>
            <strong>Already under 20 MB</strong> (${formatBytes(file.size)}). You can still compress below to convert to universal H.264 MP4 or shrink it further.
          </span>
        </div>
      ` : ''}

      <div class="video-frame">
        ${meta.canPlayPreview ? (
          isImage
            ? `<img src="${meta.objectUrl}" alt="Selected photo preview" />`
            : `<video src="${meta.objectUrl}" controls playsinline preload="metadata"></video>`
        ) : `
          <div class="video-fallback">
            <strong>Preview unavailable for this format</strong>
            <span>CapTwenty will still read and convert this file into a universal format.</span>
          </div>
        `}
      </div>

      ${renderResolutionAndFormatControls()}

      <div class="blueprint" aria-label="Compression blueprint">
        ${isImage ? `
          <div class="blueprint-cell">
            <span class="blueprint-key">Target</span>
            <span class="blueprint-val is-accent">&lt; ${formatBytes(plan.targetBytes)}</span>
          </div>
          <div class="blueprint-cell">
            <span class="blueprint-key">Est. Output</span>
            <span class="blueprint-val">~${formatBytes(plan.estimatedBytes)}</span>
          </div>
          <div class="blueprint-cell">
            <span class="blueprint-key">Resolution</span>
            <span class="blueprint-val">${outputResText}</span>
          </div>
          <div class="blueprint-cell">
            <span class="blueprint-key">Format</span>
            <span class="blueprint-val">${plan.format.toUpperCase()}</span>
          </div>
        ` : `
          <div class="blueprint-cell">
            <span class="blueprint-key">Ceiling</span>
            <span class="blueprint-val is-accent">&lt; 20.00 MB</span>
          </div>
          <div class="blueprint-cell">
            <span class="blueprint-key">Output Size</span>
            <span class="blueprint-val">${meta.durationSec ? `~${formatBytes(plan.estimatedBytes)}` : '< 19.5 MB'}</span>
          </div>
          <div class="blueprint-cell">
            <span class="blueprint-key">Resolution</span>
            <span class="blueprint-val">${outputResText}</span>
          </div>
          <div class="blueprint-cell">
            <span class="blueprint-key">${plan.rateControl === 'crf-capped' ? 'Quality Mode' : 'Video Bitrate'}</span>
            <span class="blueprint-val">${meta.durationSec ? (plan.rateControl === 'crf-capped' ? 'CRF 19 · Auto' : formatBitrate(plan.videoBitrateKbps)) : 'Auto'}</span>
          </div>
        `}
      </div>

      ${plan.advisory ? `
        <div class="notice ${state.mode === 'keep' ? 'notice-warning' : 'notice-info'}">
          <svg class="notice-icon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10"/>
            <line x1="12" y1="16" x2="12" y2="12"/>
            <line x1="12" y1="8" x2="12.01" y2="8"/>
          </svg>
          <span>${escapeHtml(plan.advisory)}</span>
        </div>
      ` : ''}

      <button type="button" class="btn btn-primary btn-block" id="compress-btn">
        ${ctaLabel}
      </button>
    </main>
  `;
}

function renderCompressingView() {
  const isBatch = state.items.length > 1;
  const isImage = state.mediaType === 'image';
  const p = state.progress;
  const titleText = isBatch
    ? `Compressing ${state.items.length} ${isImage ? 'photos' : 'videos'}`
    : state.items[0]?.file.name || 'Compressing…';

  return `
    <main class="stage">
      <div class="file-header">
        <div class="file-identity">
          <h1 class="file-name">${escapeHtml(titleText)}</h1>
          <div class="file-specs">
            <span>${state.mode === 'auto' ? 'Auto-optimize' : 'Keep original resolution'}</span>
            ${isImage ? `<span class="spec-sep">·</span><span>${state.imageFormat.toUpperCase()}</span>` : ''}
          </div>
        </div>
        <button type="button" class="btn btn-secondary" id="cancel-btn">Cancel</button>
      </div>

      <div class="progress-panel" aria-live="polite">
        ${!isImage ? `
          <div class="phase-steps">
            <div class="phase-step" id="phase-loading">1. Engine</div>
            <div class="phase-step" id="phase-analyzing">2. Analyze</div>
            <div class="phase-step" id="phase-compressing">3. Compress</div>
            <div class="phase-step" id="phase-verifying">4. Verify &lt;20MB</div>
          </div>
        ` : ''}

        <div class="progress-head">
          <span class="progress-label" id="progress-label">${escapeHtml(p.label)}</span>
          <span class="progress-pct" id="progress-pct">${p.percent}%</span>
        </div>

        <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p.percent}">
          <div class="progress-fill" id="progress-fill" style="width: ${p.percent}%"></div>
        </div>

        <div class="progress-telemetry">
          <span id="progress-telemetry-left">Elapsed ${formatDuration(p.elapsedSec)}</span>
          <span id="progress-telemetry-right">${isImage ? 'Native Photo Engine' : 'Target < 20 MB'}</span>
        </div>

        ${isBatch ? `
          <div class="batch-list">
            ${state.items.map((item) => `
              <div class="batch-row">
                <div class="batch-row-left">
                  <div class="batch-info">
                    <div class="batch-name">${escapeHtml(item.file.name)}</div>
                    <div class="batch-meta">${formatBytes(item.file.size)}</div>
                  </div>
                </div>
                <span class="batch-status" id="batch-status-${item.id}">Queued</span>
              </div>
            `).join('')}
          </div>
        ` : ''}

        ${!isImage ? `
          <details class="log-details">
            <summary>Show technical engine log</summary>
            <pre class="log-box" id="log-box">${escapeHtml(state.logs.slice(-30).join('\n'))}</pre>
          </details>
        ` : ''}
      </div>
    </main>
  `;
}

function renderBatchResultView() {
  const isImage = state.mediaType === 'image';
  const doneItems = state.items.filter((it) => it.status === 'done' && it.result);
  const origTotal = doneItems.reduce((acc, it) => acc + it.file.size, 0);
  const finalTotal = doneItems.reduce((acc, it) => acc + it.result.sizeBytes, 0);
  const savedBytes = Math.max(0, origTotal - finalTotal);
  const savedPct = origTotal > 0 ? Math.round((savedBytes / origTotal) * 100) : 0;

  return `
    <main class="stage">
      <div class="result-banner">
        <div class="result-banner-left">
          <div class="result-check" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12"/>
            </svg>
          </div>
          <div>
            <h1 class="result-title">
              ${doneItems.length} ${isImage ? 'photos' : 'videos'} compressed
            </h1>
            <p class="result-sub">
              ${formatBytes(origTotal)} → ${formatBytes(finalTotal)} · ${formatBytes(savedBytes)} freed
            </p>
          </div>
        </div>
        <span class="savings-pill">−${savedPct}% total</span>
      </div>

      <div class="batch-list">
        ${doneItems.map((item) => {
          const res = item.result;
          const saved = item.file.size > 0
            ? Math.max(0, Math.round(((item.file.size - res.sizeBytes) / item.file.size) * 100))
            : 0;
          return `
            <div class="batch-row">
              <div class="batch-row-left">
                ${isImage ? `
                  <img class="batch-thumb" src="${res.url}" alt="" />
                ` : `
                  <div class="batch-thumb" aria-hidden="true">MP4</div>
                `}
                <div class="batch-info">
                  <div class="batch-name" title="${escapeHtml(res.filename)}">${escapeHtml(res.filename)}</div>
                  <div class="batch-meta">
                    ${formatBytes(item.file.size)} → <strong>${formatBytes(res.sizeBytes)}</strong> (−${saved}%) · ${formatResolution(res.plan.outWidth, res.plan.outHeight)}
                  </div>
                </div>
              </div>
              <div class="batch-row-right">
                <a
                  class="btn btn-secondary btn-sm"
                  href="${res.url}"
                  download="${escapeHtml(res.filename)}"
                >Save</a>
              </div>
            </div>
          `;
        }).join('')}
      </div>

      <div class="action-row">
        ${state.zipUrl ? `
          <a
            class="btn btn-primary"
            id="download-zip-btn"
            href="${state.zipUrl}"
            download="${escapeHtml(state.zipFilename)}"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <polyline points="7 10 12 15 17 10"/>
              <line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
            Download all (.zip · ${formatBytes(state.zipSizeBytes)})
          </a>
        ` : ''}
        <button type="button" class="btn btn-ghost" id="compress-another-btn">Compress more</button>
      </div>
    </main>
  `;
}

function renderSingleResultView() {
  const item = state.items[0];
  const file = item.file;
  const meta = item.metadata || {};
  const res = item.result;
  const isImage = item.mediaType === 'image';

  const savedBytes = file.size - res.sizeBytes;
  const savedPct = file.size > 0 ? Math.round((savedBytes / file.size) * 100) : 0;
  const savingsLabel = savedBytes > 0
    ? `−${savedPct}% (${formatBytes(savedBytes)} saved)`
    : (isImage ? 'Already optimal' : 'Converted to MP4');

  const otherMode = state.mode === 'auto' ? 'keep' : 'auto';
  const otherModeLabel = otherMode === 'auto' ? 'Try Auto-optimize' : 'Try Keep original resolution';
  const canCompareOriginal = Boolean(meta.canPlayPreview && meta.objectUrl);

  const bannerHeading = isImage
    ? (savedBytes > 0 ? `Saved ${formatBytes(savedBytes)} of storage` : 'Photo optimized')
    : (res.sizeBytes < HARD_LIMIT_BYTES ? 'Verified under 20 MB' : 'Compression complete');

  const engineLabel = isImage
    ? `${res.plan.format.toUpperCase()} · Q${Math.round((res.plan.quality || 0.85) * 100)}`
    : (res.engine === 'webcodecs' ? 'GPU WebCodecs' : 'FFmpeg.wasm');

  const ent = getEntitlementSummary();

  return `
    <main class="stage">
      <div class="result-banner">
        <div class="result-banner-left">
          <div class="result-check" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12"/>
            </svg>
          </div>
          <div>
            <h1 class="result-title">${bannerHeading}</h1>
            <p class="result-sub">
              ${formatBytes(file.size)} → ${formatBytes(res.sizeBytes)} · Finished in ${res.elapsedSec.toFixed(1)}s
            </p>
          </div>
        </div>
        <span class="savings-pill">${savingsLabel}</span>
      </div>

      <div class="compare-header">
        <span class="control-label">Visual quality preview</span>
        ${canCompareOriginal ? `
          <div class="compare-tabs" role="tablist" aria-label="Preview mode">
            <button
              type="button"
              id="compare-tab-compressed"
              class="compare-tab ${state.compareView === 'compressed' ? 'is-active' : ''}"
              role="tab"
              aria-selected="${state.compareView === 'compressed'}"
            >Compressed</button>
            <button
              type="button"
              id="compare-tab-original"
              class="compare-tab ${state.compareView === 'original' ? 'is-active' : ''}"
              role="tab"
              aria-selected="${state.compareView === 'original'}"
            >Original</button>
            <button
              type="button"
              id="compare-tab-split"
              class="compare-tab ${state.compareView === 'split' ? 'is-active' : ''}"
              role="tab"
              aria-selected="${state.compareView === 'split'}"
            >Side-by-side</button>
          </div>
        ` : ''}
      </div>

      <div class="compare-grid ${state.compareView === 'split' && canCompareOriginal ? 'is-split' : ''}">
        ${state.compareView !== 'original' ? `
          <div class="compare-pane">
            <div class="compare-caption">
              <span>Compressed ${isImage ? res.plan.format.toUpperCase() : 'MP4'}</span>
              <span>${formatBytes(res.sizeBytes)}</span>
            </div>
            <div class="video-frame">
              ${isImage
                ? `<img src="${res.url}" alt="Compressed photo preview" />`
                : `<video src="${res.url}" controls playsinline></video>`}
            </div>
          </div>
        ` : ''}

        ${canCompareOriginal && (state.compareView === 'original' || state.compareView === 'split') ? `
          <div class="compare-pane">
            <div class="compare-caption">
              <span>Original</span>
              <span>${formatBytes(file.size)}</span>
            </div>
            <div class="video-frame">
              ${isImage
                ? `<img src="${meta.objectUrl}" alt="Original photo preview" />`
                : `<video src="${meta.objectUrl}" controls playsinline></video>`}
            </div>
          </div>
        ` : ''}
      </div>

      <div class="blueprint" aria-label="Output details">
        <div class="blueprint-cell">
          <span class="blueprint-key">Final Size</span>
          <span class="blueprint-val is-accent">${formatBytes(res.sizeBytes)}</span>
        </div>
        <div class="blueprint-cell">
          <span class="blueprint-key">Resolution</span>
          <span class="blueprint-val">${formatResolution(res.plan.outWidth, res.plan.outHeight)}</span>
        </div>
        <div class="blueprint-cell">
          <span class="blueprint-key">${isImage ? 'Format' : 'Codec'}</span>
          <span class="blueprint-val">${isImage ? res.plan.format.toUpperCase() : 'MP4 · H.264'}</span>
        </div>
        <div class="blueprint-cell">
          <span class="blueprint-key">${isImage ? 'Profile' : 'Engine'}</span>
          <span class="blueprint-val">${engineLabel}</span>
        </div>
      </div>

      <div class="action-row">
        <a
          class="btn btn-primary"
          id="download-btn"
          href="${res.url}"
          download="${escapeHtml(res.filename)}"
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="7 10 12 15 17 10"/>
            <line x1="12" y1="15" x2="12" y2="3"/>
          </svg>
          Download ${isImage ? res.plan.format.toUpperCase() : 'MP4'} (${formatBytes(res.sizeBytes)})
        </a>
        <button type="button" class="btn btn-secondary" id="try-other-mode-btn">${otherModeLabel}</button>
        <button type="button" class="btn btn-ghost" id="compress-another-btn">Compress another</button>
      </div>

      ${!ent.unlocked ? `
        <div class="tier-strip">
          <span>Need to shrink <strong>5–10 ${isImage ? 'photos' : 'videos'} at once</strong>? (${ent.remainingFree}/${ent.dailyLimit} free left today)</span>
          <button type="button" class="link-btn" id="result-unlock-btn">Unlock batch free</button>
        </div>
      ` : ''}
    </main>
  `;
}

function renderModal() {
  if (!state.modal) return '';

  if (state.modal.type === 'account') {
    const ent = getEntitlementSummary();
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-top">
            <div>
              <h2 class="modal-title" id="modal-title">Unlimited &amp; Batch Active</h2>
              <p class="modal-sub">Unlocked for <strong>${escapeHtml(ent.email)}</strong></p>
            </div>
            <button type="button" class="icon-remove-btn" id="modal-close-btn" aria-label="Close">✕</button>
          </div>

          <ul class="modal-perks">
            <li><span class="modal-perk-check">✓</span> Up to ${MAX_BATCH_FILES} videos or photos in one batch</li>
            <li><span class="modal-perk-check">✓</span> Unlimited daily compressions</li>
            <li><span class="modal-perk-check">✓</span> 1-click ZIP download for batch results</li>
          </ul>

          <div class="modal-footer-actions">
            <button type="button" class="btn btn-dark" id="modal-done-btn">Done</button>
            <button type="button" class="btn btn-ghost" id="modal-reset-free-btn">
              Switch back to Free mode (test limits)
            </button>
          </div>
        </div>
      </div>
    `;
  }

  // Email unlock modal
  const m = state.modal;
  const count = m.pendingFiles?.length || 0;
  const noun = m.pendingMediaType === 'image' ? 'photos' : 'videos';

  let title = 'Unlock batch & unlimited — free';
  let subtitle = `Compress up to ${MAX_BATCH_FILES} videos or photos in one go with no daily limit — 100% free.`;

  if (m.reason === 'batch') {
    title = `Compress all ${Math.min(count, MAX_BATCH_FILES)} ${noun} at once — free`;
    subtitle = `Free mode processes 1 file at a time. Enter your email to instantly unlock batch mode (up to ${MAX_BATCH_FILES} files) and unlimited daily compressions.`;
  } else if (m.reason === 'daily_limit') {
    title = `You've used your ${FREE_DAILY_LIMIT} free compressions today`;
    subtitle = `Enter your email to keep going right now — unlocks unlimited daily compressions plus batch mode for up to ${MAX_BATCH_FILES} files at once.`;
  }

  const canFallbackSingle = m.reason === 'batch' && count > 0 && checkEntitlement(1).allowed;

  return `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="modal-top">
          <div>
            <h2 class="modal-title" id="modal-title">${title}</h2>
            <p class="modal-sub">${subtitle}</p>
          </div>
          <button type="button" class="icon-remove-btn" id="modal-close-btn" aria-label="Close">✕</button>
        </div>

        <ul class="modal-perks">
          <li><span class="modal-perk-check">✓</span> Batch compress 5–10 videos or photos in one go</li>
          <li><span class="modal-perk-check">✓</span> Unlimited daily compressions on phone &amp; desktop</li>
          <li><span class="modal-perk-check">✓</span> Instant 1-click ZIP download for batches</li>
        </ul>

        ${m.error ? `
          <div class="notice notice-danger" role="alert">
            <span>${escapeHtml(m.error)}</span>
          </div>
        ` : ''}

        <form class="modal-form" id="unlock-form" novalidate>
          <label class="visually-hidden" for="unlock-email-input">Email address</label>
          <input
            type="email"
            id="unlock-email-input"
            class="text-input"
            placeholder="you@example.com"
            autocomplete="email"
            required
          />
          <label class="checkbox-row">
            <input type="checkbox" id="unlock-optin-checkbox" checked />
            <span>Send me practical phone storage &amp; space-saving tips (unsubscribe anytime).</span>
          </label>
          <div class="modal-footer-actions">
            <button type="submit" class="btn btn-primary btn-block" id="unlock-submit-btn" ${m.submitting ? 'disabled' : ''}>
              ${m.submitting ? 'Unlocking…' : 'Unlock free unlimited access'}
            </button>
            ${canFallbackSingle ? `
              <button type="button" class="btn btn-ghost" id="modal-continue-single-btn">
                Continue with just the 1st file free
              </button>
            ` : ''}
          </div>
        </form>
      </div>
    </div>
  `;
}

function attachEventHandlers() {
  document.getElementById('brand-reset-btn')?.addEventListener('click', () => resetToUpload(state.mediaType));

  document.getElementById('tier-pill-btn')?.addEventListener('click', () => {
    const ent = getEntitlementSummary();
    state.modal = ent.unlocked
      ? { type: 'account' }
      : { type: 'unlock', reason: 'manual', error: null, submitting: false };
    render();
  });

  document.getElementById('inline-unlock-btn')?.addEventListener('click', () => {
    state.modal = { type: 'unlock', reason: 'manual', error: null, submitting: false };
    render();
  });

  document.getElementById('result-unlock-btn')?.addEventListener('click', () => {
    state.modal = { type: 'unlock', reason: 'manual', error: null, submitting: false };
    render();
  });

  // Media tabs
  document.getElementById('tab-media-video')?.addEventListener('click', () => {
    if (state.mediaType !== 'video') resetToUpload('video');
  });
  document.getElementById('tab-media-image')?.addEventListener('click', () => {
    if (state.mediaType !== 'image') resetToUpload('image');
  });

  // Upload view bindings
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('file-input');
  const chooseBtn = document.getElementById('choose-file-btn');

  if (dropzone && fileInput) {
    const openPicker = () => fileInput.click();
    dropzone.addEventListener('click', (e) => {
      if (e.target !== fileInput) openPicker();
    });
    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openPicker();
      }
    });
    chooseBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      openPicker();
    });

    fileInput.addEventListener('change', (e) => {
      if (e.target.files?.length) {
        handleFilesSelected(e.target.files);
      }
      e.target.value = '';
    });

    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('is-dragover');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      if (e.dataTransfer?.files?.length) {
        handleFilesSelected(e.dataTransfer.files);
      }
    });
  }

  // Configure view bindings
  document.getElementById('change-file-btn')?.addEventListener('click', () => resetToUpload(state.mediaType));

  const addMoreInput = document.getElementById('add-more-input');
  document.getElementById('add-more-btn')?.addEventListener('click', () => addMoreInput?.click());
  addMoreInput?.addEventListener('change', (e) => {
    if (e.target.files?.length) {
      handleFilesSelected(e.target.files, { append: true });
    }
    e.target.value = '';
  });

  document.querySelectorAll('[data-remove-id]').forEach((btn) => {
    btn.addEventListener('click', () => removeQueueItem(btn.getAttribute('data-remove-id')));
  });

  document.getElementById('mode-auto-btn')?.addEventListener('click', () => {
    if (state.mode !== 'auto') {
      state.mode = 'auto';
      render();
    }
  });
  document.getElementById('mode-keep-btn')?.addEventListener('click', () => {
    if (state.mode !== 'keep') {
      state.mode = 'keep';
      render();
    }
  });
  document.getElementById('fmt-jpeg-btn')?.addEventListener('click', () => {
    if (state.imageFormat !== 'jpeg') {
      state.imageFormat = 'jpeg';
      render();
    }
  });
  document.getElementById('fmt-webp-btn')?.addEventListener('click', () => {
    if (state.imageFormat !== 'webp') {
      state.imageFormat = 'webp';
      render();
    }
  });

  document.getElementById('compress-btn')?.addEventListener('click', startCompression);

  // Compressing view bindings
  document.getElementById('cancel-btn')?.addEventListener('click', () => {
    state.batchCancelled = true;
    videoCompressor.cancel();
    stopElapsedTimer();
    revokeResultsOnly();
    state.view = 'configure';
    render();
  });

  // Result view bindings
  document.getElementById('compress-another-btn')?.addEventListener('click', () => resetToUpload(state.mediaType));
  document.getElementById('try-other-mode-btn')?.addEventListener('click', () => {
    state.mode = state.mode === 'auto' ? 'keep' : 'auto';
    startCompression();
  });

  document.getElementById('compare-tab-compressed')?.addEventListener('click', () => {
    state.compareView = 'compressed';
    render();
  });
  document.getElementById('compare-tab-original')?.addEventListener('click', () => {
    state.compareView = 'original';
    render();
  });
  document.getElementById('compare-tab-split')?.addEventListener('click', () => {
    state.compareView = 'split';
    render();
  });

  // Modal bindings
  const closeModal = () => {
    state.modal = null;
    render();
  };

  document.getElementById('modal-close-btn')?.addEventListener('click', closeModal);
  document.getElementById('modal-done-btn')?.addEventListener('click', closeModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });

  document.getElementById('modal-reset-free-btn')?.addEventListener('click', () => {
    clearUnlockState();
    resetDailyUsage();
    state.modal = null;
    render();
  });

  document.getElementById('modal-continue-single-btn')?.addEventListener('click', async () => {
    const m = state.modal;
    if (!m?.pendingFiles?.length) {
      closeModal();
      return;
    }
    const firstFile = m.pendingFiles[0];
    const targetType = m.pendingMediaType || state.mediaType;
    state.modal = null;
    await loadFilesIntoQueue([firstFile], targetType, false);
  });

  document.getElementById('unlock-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const emailInput = document.getElementById('unlock-email-input');
    const optInCheckbox = document.getElementById('unlock-optin-checkbox');
    const email = emailInput?.value || '';
    const marketingOptIn = Boolean(optInCheckbox?.checked);

    const m = state.modal;
    if (!m) return;

    m.submitting = true;
    m.error = null;
    render();

    try {
      await submitEmailUnlock({ email, marketingOptIn, reason: m.reason });
      const pendingFiles = m.pendingFiles;
      const pendingMediaType = m.pendingMediaType;
      const append = Boolean(m.append);
      const autoStart = Boolean(m.autoStart);
      state.modal = null;

      if (pendingFiles?.length) {
        await loadFilesIntoQueue(pendingFiles, pendingMediaType || state.mediaType, append);
      } else if (autoStart) {
        await startCompression();
      } else {
        render();
      }
    } catch (err) {
      m.submitting = false;
      m.error = err?.message || 'Please enter a valid email address.';
      render();
      document.getElementById('unlock-email-input')?.focus();
    }
  });
}

function render() {
  let body = '';
  if (state.view === 'upload') body = renderUploadView();
  else if (state.view === 'configure') body = renderConfigureView();
  else if (state.view === 'compressing') body = renderCompressingView();
  else if (state.view === 'result') {
    body = state.items.length > 1 ? renderBatchResultView() : renderSingleResultView();
  }

  app.innerHTML = `
    <div class="shell">
      ${renderTopbar()}
      ${body}
      <footer class="footer">
        <span>GPU WebCodecs &amp; Native Photo Engine · Zero server uploads</span>
        <span>100% private · Runs on your device</span>
      </footer>
    </div>
    ${renderModal()}
  `;

  attachEventHandlers();
  if (state.view === 'compressing') {
    updateProgressDom();
  }
}

render();

