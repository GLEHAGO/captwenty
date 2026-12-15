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

const compressor = new VideoCompressor();

const state = {
  view: 'upload', // 'upload' | 'configure' | 'compressing' | 'result'
  file: null,
  metadata: null, // { objectUrl, canPlayPreview, durationSec, width, height }
  mode: 'auto', // 'auto' | 'keep'
  error: null,
  progress: {
    phase: 'loading',
    percent: 0,
    label: 'Preparing…',
    attempt: 1,
    speed: null,
    etaSec: null,
    elapsedSec: 0,
  },
  logs: [],
  result: null, // { blob, url, filename, sizeBytes, plan, passesUsed, elapsedSec, durationSec }
  compareView: 'compressed', // 'compressed' | 'original' | 'split'
};

let elapsedTimer = null;
let compressionStartMs = 0;

const app = document.getElementById('app');

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function cleanupResultUrl() {
  if (state.result?.url) {
    URL.revokeObjectURL(state.result.url);
    state.result = null;
  }
}

function cleanupSourceUrl() {
  if (state.metadata?.objectUrl) {
    URL.revokeObjectURL(state.metadata.objectUrl);
    state.metadata = null;
  }
}

function stopElapsedTimer() {
  if (elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function resetAll() {
  stopElapsedTimer();
  compressor.cancel();
  cleanupResultUrl();
  cleanupSourceUrl();
  state.view = 'upload';
  state.file = null;
  state.error = null;
  state.logs = [];
  state.compareView = 'compressed';
  render();
}

function isVideoLikeFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('video/')) return true;
  return /\.(mp4|mov|m4v|webm|mkv|avi|wmv|flv|mpeg|mpg|3gp)$/i.test(file.name || '');
}

async function handleFileSelected(file) {
  if (!file) return;
  if (!isVideoLikeFile(file)) {
    state.error = 'Please choose a video file (MP4, MOV, WebM, MKV, or AVI).';
    render();
    return;
  }

  cleanupResultUrl();
  cleanupSourceUrl();
  state.error = null;
  state.file = file;
  state.logs = [];
  state.compareView = 'compressed';

  const metadata = await probeVideoFile(file);
  state.metadata = metadata;
  state.view = 'configure';
  render();
}

function getPreviewPlan() {
  if (!state.file) return null;
  return buildCompressionPlan({
    durationSec: state.metadata?.durationSec || 60,
    width: state.metadata?.width || 0,
    height: state.metadata?.height || 0,
    fileSizeBytes: state.file.size,
    hasAudio: true,
    mode: state.mode,
  });
}

function formatResolution(w, h) {
  if (!w || !h) return 'Auto';
  return `${w}×${h}`;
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
    if (p.etaSec !== null && p.etaSec > 0 && p.phase === 'compressing') {
      parts.push(`~${formatDuration(p.etaSec)} left`);
    }
    telemetryLeftEl.textContent = parts.join(' · ');
  }

  if (telemetryRightEl) {
    const parts = [];
    if (p.engine === 'webcodecs') parts.push('GPU WebCodecs');
    else if (p.engine === 'ffmpeg') parts.push('FFmpeg fallback');
    if (p.speed) parts.push(`${p.speed.toFixed(1)}× speed`);
    if (p.attempt > 1) parts.push(`Pass ${p.attempt}`);
    parts.push('Target < 20 MB');
    telemetryRightEl.textContent = parts.join(' · ');
  }

  if (logBoxEl) {
    logBoxEl.textContent = state.logs.slice(-30).join('\n');
    logBoxEl.scrollTop = logBoxEl.scrollHeight;
  }
}

async function startCompression() {
  if (!state.file) return;
  cleanupResultUrl();
  state.error = null;
  state.logs = [];
  state.view = 'compressing';
  state.progress = {
    phase: 'loading',
    percent: 0,
    label: 'Initializing video engine…',
    attempt: 1,
    speed: null,
    etaSec: null,
    elapsedSec: 0,
  };
  render();

  compressionStartMs = performance.now();
  stopElapsedTimer();
  elapsedTimer = setInterval(() => {
    state.progress.elapsedSec = (performance.now() - compressionStartMs) / 1000;
    updateProgressDom();
  }, 500);

  try {
    const output = await compressor.compress({
      file: state.file,
      metadata: state.metadata,
      mode: state.mode,
      onProgress: (update) => {
        state.progress = {
          ...state.progress,
          ...update,
          elapsedSec: (performance.now() - compressionStartMs) / 1000,
        };
        updateProgressDom();
      },
      onLog: (line) => {
        state.logs.push(line);
        if (state.logs.length > 80) state.logs.shift();
      },
    });

    stopElapsedTimer();
    const url = URL.createObjectURL(output.blob);
    state.result = {
      ...output,
      url,
      filename: buildOutputFilename(state.file.name),
    };
    state.compareView = 'compressed';
    state.view = 'result';
    render();
  } catch (err) {
    stopElapsedTimer();
    if (err?.name === 'AbortError' || String(err?.message || '').includes('terminate')) {
      state.view = 'configure';
      state.error = null;
      render();
      return;
    }

    state.view = 'configure';
    state.error = err?.message || 'Compression failed. Please try another video file.';
    render();
  }
}

function triggerDownload() {
  if (!state.result?.url) return;
  const a = document.createElement('a');
  a.href = state.result.url;
  a.download = state.result.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function renderTopbar() {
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
      <div class="topbar-meta" aria-label="Guarantees">
        <span class="meta-item">Runs 100% locally</span>
        <span class="meta-dot" aria-hidden="true"></span>
        <span class="meta-item">MP4 H.264</span>
        <span class="meta-dot" aria-hidden="true"></span>
        <span class="meta-item">Guaranteed &lt; 20 MB</span>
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

function renderUploadView() {
  return `
    <section class="hero">
      <h1>Compress any video under 20 MB.</h1>
      <p>
        Keeps your footage crisp in universal MP4 format. Everything runs right in your browser—zero uploads, zero server cost.
      </p>
    </section>

    <main class="stage">
      ${renderErrorNotice()}
      <div class="dropzone" id="dropzone" role="button" tabindex="0" aria-label="Drop a video file here or choose from your device">
        <input
          type="file"
          id="file-input"
          class="visually-hidden"
          accept="video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi"
        />
        <div class="dropzone-icon" aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="17 8 12 3 7 8"/>
            <line x1="12" y1="3" x2="12" y2="15"/>
          </svg>
        </div>
        <h2 class="dropzone-title">Drop your video here</h2>
        <p class="dropzone-sub">or pick a clip from your device to preview the compression plan</p>
        <button type="button" class="btn btn-dark" id="choose-file-btn">Choose video</button>
        <p class="dropzone-formats">MP4 · MOV · WebM · MKV · AVI &nbsp;|&nbsp; Ideal for clips under 2 minutes</p>
      </div>
    </main>
  `;
}

function renderConfigureView() {
  const file = state.file;
  const meta = state.metadata || {};
  const plan = getPreviewPlan();
  const resText = meta.width && meta.height ? formatResolution(meta.width, meta.height) : 'Detected on encode';
  const durText = meta.durationSec ? formatDuration(meta.durationSec) : 'Detected on encode';

  const outputResText = plan.outWidth && plan.outHeight
    ? (plan.scaled ? `${formatResolution(meta.width, meta.height)} → ${formatResolution(plan.outWidth, plan.outHeight)}` : formatResolution(plan.outWidth, plan.outHeight))
    : (state.mode === 'auto' ? 'Auto-tuned' : 'Original');

  const alreadyUnder = file.size < HARD_LIMIT_BYTES;
  const ctaLabel = alreadyUnder
    ? 'Convert & optimize to MP4 (< 20 MB)'
    : 'Compress to under 20 MB';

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
            <span class="spec-sep">·</span>
            <span>${durText}</span>
          </div>
        </div>
        <button type="button" class="btn btn-ghost" id="change-file-btn">Change file</button>
      </div>

      ${alreadyUnder ? `
        <div class="notice notice-success">
          <svg class="notice-icon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <polyline points="20 6 9 17 4 12"/>
          </svg>
          <span>
            <strong>Already under 20 MB</strong> (${formatBytes(file.size)}). You can still run compression below to convert to universal H.264 MP4 or trim file size further.
          </span>
        </div>
      ` : ''}

      <div class="video-frame">
        ${meta.canPlayPreview ? `
          <video src="${meta.objectUrl}" controls playsinline preload="metadata"></video>
        ` : `
          <div class="video-fallback">
            <strong>Preview unavailable for this container</strong>
            <span>FFmpeg will read and convert this file to a universally playable MP4.</span>
          </div>
        `}
      </div>

      <div class="control-group">
        <div class="control-label">
          <span>Resolution handling</span>
          <span class="control-hint">Universal MP4 (H.264 + AAC)</span>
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
              Keeps original sharpness when bitrate allows; smoothly steps down resolution only if needed for clarity.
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
              Locks source pixel dimensions and adjusts bitrate to guarantee the file finishes under 20 MB.
            </span>
          </button>
        </div>
      </div>

      <div class="blueprint" aria-label="Compression blueprint">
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
  const file = state.file;
  const p = state.progress;

  return `
    <main class="stage">
      <div class="file-header">
        <div class="file-identity">
          <h1 class="file-name">${escapeHtml(file.name)}</h1>
          <div class="file-specs">
            <span>${formatBytes(file.size)}</span>
            <span class="spec-sep">·</span>
            <span>${state.mode === 'auto' ? 'Auto-optimize' : 'Keep original resolution'}</span>
          </div>
        </div>
        <button type="button" class="btn btn-secondary" id="cancel-btn">Cancel</button>
      </div>

      <div class="progress-panel" aria-live="polite">
        <div class="phase-steps">
          <div class="phase-step" id="phase-loading">1. Engine</div>
          <div class="phase-step" id="phase-analyzing">2. Analyze</div>
          <div class="phase-step" id="phase-compressing">3. Compress</div>
          <div class="phase-step" id="phase-verifying">4. Verify &lt;20MB</div>
        </div>

        <div class="progress-head">
          <span class="progress-label" id="progress-label">${escapeHtml(p.label)}</span>
          <span class="progress-pct" id="progress-pct">${p.percent}%</span>
        </div>

        <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p.percent}">
          <div class="progress-fill" id="progress-fill" style="width: ${p.percent}%"></div>
        </div>

        <div class="progress-telemetry">
          <span id="progress-telemetry-left">Elapsed ${formatDuration(p.elapsedSec)}</span>
          <span id="progress-telemetry-right">Target &lt; 20 MB</span>
        </div>

        <details class="log-details">
          <summary>Show technical engine log</summary>
          <pre class="log-box" id="log-box">${escapeHtml(state.logs.slice(-30).join('\n'))}</pre>
        </details>
      </div>
    </main>
  `;
}

function renderResultView() {
  const file = state.file;
  const meta = state.metadata || {};
  const res = state.result;
  const isStrictlyUnder = res.sizeBytes < HARD_LIMIT_BYTES;
  const savedBytes = file.size - res.sizeBytes;
  const savedPct = file.size > 0 ? Math.round((savedBytes / file.size) * 100) : 0;
  const savingsLabel = savedBytes > 0
    ? `−${savedPct}% (${formatBytes(savedBytes)} saved)`
    : 'Converted to MP4';

  const otherMode = state.mode === 'auto' ? 'keep' : 'auto';
  const otherModeLabel = otherMode === 'auto' ? 'Try Auto-optimize' : 'Try Keep original resolution';

  const canCompareOriginal = Boolean(meta.canPlayPreview && meta.objectUrl);
  const engineLabel = res.engine === 'webcodecs' ? 'GPU WebCodecs' : 'FFmpeg.wasm';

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
              ${isStrictlyUnder ? 'Verified under 20 MB' : 'Compression complete'}
            </h1>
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
              <span>Compressed MP4</span>
              <span>${formatBytes(res.sizeBytes)}</span>
            </div>
            <div class="video-frame">
              <video src="${res.url}" controls playsinline></video>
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
              <video src="${meta.objectUrl}" controls playsinline></video>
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
          <span class="blueprint-key">Codec</span>
          <span class="blueprint-val">MP4 · H.264</span>
        </div>
        <div class="blueprint-cell">
          <span class="blueprint-key">Engine</span>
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
          Download MP4 (${formatBytes(res.sizeBytes)})
        </a>
        <button type="button" class="btn btn-secondary" id="try-other-mode-btn">${otherModeLabel}</button>
        <button type="button" class="btn btn-ghost" id="compress-another-btn">Compress another</button>
      </div>
    </main>
  `;
}

function attachEventHandlers() {
  document.getElementById('brand-reset-btn')?.addEventListener('click', resetAll);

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
      const picked = e.target.files?.[0];
      if (picked) handleFileSelected(picked);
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
      const dropped = e.dataTransfer?.files?.[0];
      if (dropped) handleFileSelected(dropped);
    });
  }

  // Configure view bindings
  document.getElementById('change-file-btn')?.addEventListener('click', resetAll);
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
  document.getElementById('compress-btn')?.addEventListener('click', startCompression);

  // Compressing view bindings
  document.getElementById('cancel-btn')?.addEventListener('click', () => {
    compressor.cancel();
    stopElapsedTimer();
    state.view = 'configure';
    render();
  });

  // Result view bindings
  document.getElementById('compress-another-btn')?.addEventListener('click', resetAll);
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
}

function render() {
  let body = '';
  if (state.view === 'upload') body = renderUploadView();
  else if (state.view === 'configure') body = renderConfigureView();
  else if (state.view === 'compressing') body = renderCompressingView();
  else if (state.view === 'result') body = renderResultView();

  app.innerHTML = `
    <div class="shell">
      ${renderTopbar()}
      ${body}
      <footer class="footer">
        <span>GPU WebCodecs (+ FFmpeg fallback) · Zero server uploads</span>
        <span>Output strictly verified &lt; 20.00 MB</span>
      </footer>
    </div>
  `;

  attachEventHandlers();
  if (state.view === 'compressing') {
    updateProgressDom();
  }
}

render();


