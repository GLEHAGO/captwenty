/**
 * Pure compression planning and bitrate budgeting engine.
 * Guarantees universal MP4 (H.264 + AAC) outputs strictly under 20 MB (decimal).
 */

export const HARD_LIMIT_BYTES = 20_000_000; // 20.00 MB decimal (19.07 MiB)
export const VERIFY_LIMIT_BYTES = 19_900_000; // 19.90 MB strict pass threshold
export const INITIAL_TARGET_BYTES = 17_800_000; // Safe FFmpeg ABR target (~11% headroom)
export const WEBCODECS_TARGET_BYTES = 16_500_000; // Hardware GPU VBR target (~17.5% headroom for reliable 1-pass)

/**
 * Round a dimension down to the nearest even integer >= 2 (required for yuv420p H.264).
 */
export function toEven(value) {
  const rounded = Math.round(value);
  const even = rounded - (rounded % 2);
  return Math.max(2, even);
}

/**
 * Compute target even dimensions when clamping the short side (handles both landscape & portrait).
 * Never upscales.
 */
export function computeScaledDimensions(width, height, maxShortSide) {
  if (!width || !height) {
    return { outWidth: null, outHeight: null, scaled: false };
  }

  const origW = toEven(width);
  const origH = toEven(height);
  const shortSide = Math.min(origW, origH);

  if (!maxShortSide || shortSide <= maxShortSide) {
    return { outWidth: origW, outHeight: origH, scaled: false };
  }

  const ratio = maxShortSide / shortSide;
  const outWidth = toEven(origW * ratio);
  const outHeight = toEven(origH * ratio);
  const scaled = outWidth < origW || outHeight < origH;

  return { outWidth, outHeight, scaled };
}

/**
 * Choose transparent yet budget-appropriate AAC audio bitrate.
 */
export function chooseAudioConfig(totalBitrateKbps, hasAudio = true) {
  if (!hasAudio) {
    return { audioKbps: 0, channels: 0 };
  }
  if (totalBitrateKbps >= 2200) {
    return { audioKbps: 128, channels: 2 };
  }
  if (totalBitrateKbps >= 950) {
    return { audioKbps: 96, channels: 2 };
  }
  if (totalBitrateKbps >= 450) {
    return { audioKbps: 64, channels: 2 };
  }
  return { audioKbps: 48, channels: 1 };
}

/**
 * Recommended max short-side resolution for H.264 clarity at a given video bitrate.
 */
export function recommendedMaxShortSide(videoBitrateKbps) {
  if (videoBitrateKbps >= 6500) return 2160;
  if (videoBitrateKbps >= 2100) return 1080;
  if (videoBitrateKbps >= 950) return 720;
  if (videoBitrateKbps >= 420) return 480;
  return 360;
}

/**
 * Visually lossless (Constrained CRF) threshold by short-side resolution.
 */
function generousBitrateThreshold(shortSide) {
  if (shortSide >= 1800) return 12000;
  if (shortSide >= 1000) return 4500;
  if (shortSide >= 680) return 2400;
  if (shortSide >= 440) return 1100;
  return 650;
}

/**
 * Practical transparent H.264 bitrate ceiling for WebCodecs hardware encoders
 * so very short clips don't waste bits beyond visually lossless quality.
 */
export function transparentWebCodecsBitrateKbps(shortSide) {
  if (shortSide >= 1800) return 16000;
  if (shortSide >= 1000) return 6500;
  if (shortSide >= 680) return 3500;
  if (shortSide >= 440) return 1800;
  return 1000;
}

/**
 * Build FFmpeg command-line arguments from a computed plan (used for fallback engine).
 */
export function buildFfmpegArgs({
  inputPath,
  outputPath,
  outWidth,
  outHeight,
  scaled,
  fpsCap,
  videoBitrateKbps,
  audioKbps,
  audioChannels,
  rateControl,
  crf = 20,
  preset = 'ultrafast',
}) {
  const args = ['-i', inputPath];

  // Video filter chain: ensure even dimensions and optional high-quality Lanczos downscale
  const filters = [];
  if (outWidth && outHeight) {
    if (scaled) {
      filters.push(`scale=${outWidth}:${outHeight}:flags=lanczos`);
    } else {
      filters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    }
  } else {
    filters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  }

  if (fpsCap) {
    filters.push(`fps=${fpsCap}`);
  }

  if (filters.length > 0) {
    args.push('-vf', filters.join(','));
  }

  // Universal H.264 video stream settings
  args.push(
    '-c:v', 'libx264',
    '-preset', preset,
    '-profile:v', 'high',
    '-level:v', '4.1',
    '-pix_fmt', 'yuv420p',
  );

  if (rateControl === 'crf-capped') {
    const maxrate = Math.max(150, Math.round(videoBitrateKbps));
    const bufsize = Math.round(maxrate * 1.5);
    args.push(
      '-crf', String(crf),
      '-maxrate', `${maxrate}k`,
      '-bufsize', `${bufsize}k`,
    );
  } else {
    const target = Math.max(100, Math.round(videoBitrateKbps));
    const maxrate = Math.round(target * 1.15);
    const bufsize = Math.round(target * 1.8);
    args.push(
      '-b:v', `${target}k`,
      '-maxrate', `${maxrate}k`,
      '-bufsize', `${bufsize}k`,
    );
  }

  // Universal AAC audio or clean strip if video is silent
  if (audioKbps > 0) {
    args.push('-c:a', 'aac', '-b:a', `${audioKbps}k`, '-ar', '48000');
    if (audioChannels === 1) {
      args.push('-ac', '1');
    }
  } else {
    args.push('-an');
  }

  // Map primary video + optional primary audio so exotic metadata/data tracks don't break muxing
  args.push('-map', '0:v:0');
  if (audioKbps > 0) {
    args.push('-map', '0:a:0?');
  }

  // Move moov atom to front for instant playback/previews everywhere
  args.push('-movflags', '+faststart', outputPath);
  return args;
}

/**
 * Create a complete compression blueprint for a given video and user mode.
 *
 * @param {object} params
 * @param {number} params.durationSec - Video duration in seconds
 * @param {number} [params.width] - Source video width in pixels
 * @param {number} [params.height] - Source video height in pixels
 * @param {number} params.fileSizeBytes - Source file size in bytes
 * @param {boolean} [params.hasAudio=true] - Whether source has an audio track
 * @param {number|null} [params.actualAudioKbps=null] - Measured copied audio bitrate if stream-copying
 * @param {'auto'|'keep'} [params.mode='auto'] - Resolution handling mode
 * @param {number} [params.targetBytes=INITIAL_TARGET_BYTES] - Target budget in bytes
 */
export function buildCompressionPlan({
  durationSec,
  width = 0,
  height = 0,
  fileSizeBytes = 0,
  hasAudio = true,
  actualAudioKbps = null,
  mode = 'auto',
  targetBytes = INITIAL_TARGET_BYTES,
}) {
  const safeDuration = Math.max(0.5, Number(durationSec) || 1);
  const totalBitrateKbps = (targetBytes * 8) / (safeDuration * 1000);
  const { audioKbps: plannedAudioKbps, channels: audioChannels } = chooseAudioConfig(totalBitrateKbps, hasAudio);
  const effectiveAudioKbps = hasAudio && Number.isFinite(actualAudioKbps) && actualAudioKbps > 0
    ? Math.round(actualAudioKbps)
    : plannedAudioKbps;

  const rawVideoKbps = Math.floor(totalBitrateKbps - effectiveAudioKbps);
  const videoBitrateKbps = Math.max(100, rawVideoKbps);

  // Conservative WebCodecs GPU VBR budget (16.5 MB target) to finish in 1 pass instead of retrying
  const wcTotalKbps = (Math.min(targetBytes, WEBCODECS_TARGET_BYTES) * 8) / (safeDuration * 1000);
  const wcRawVideoKbps = Math.max(100, Math.floor(wcTotalKbps - effectiveAudioKbps));

  const origShortSide = width && height ? Math.min(width, height) : 0;
  const maxShortSide = mode === 'auto' ? recommendedMaxShortSide(wcRawVideoKbps) : null;
  const { outWidth, outHeight, scaled } = computeScaledDimensions(width, height, maxShortSide);
  const finalShortSide = outWidth && outHeight ? Math.min(outWidth, outHeight) : origShortSide || 720;

  // Gently cap framerate to 24fps only on very long clips in auto mode where bits are extremely tight
  const fpsCap = mode === 'auto' && wcRawVideoKbps < 350 ? 24 : null;

  // Choose visually-lossless constrained CRF when budget is abundant, else VBV-capped ABR
  const isGenerous = videoBitrateKbps >= generousBitrateThreshold(finalShortSide);
  const rateControl = isGenerous ? 'crf-capped' : 'abr';
  const crf = 20;

  // Compute crisp, non-wasteful target bitrate for WebCodecs hardware encoder
  let webCodecsVideoKbps = Math.min(
    wcRawVideoKbps,
    transparentWebCodecsBitrateKbps(finalShortSide),
  );
  if (fileSizeBytes > 0 && fileSizeBytes < HARD_LIMIT_BYTES) {
    const sourceTotalKbps = (fileSizeBytes * 8) / (safeDuration * 1000);
    const reducedCap = Math.max(300, Math.floor((sourceTotalKbps - effectiveAudioKbps) * 0.72));
    webCodecsVideoKbps = Math.min(webCodecsVideoKbps, reducedCap);
  }
  webCodecsVideoKbps = Math.max(100, Math.round(webCodecsVideoKbps));

  // Estimate output size: short clips with generous budget land well below 18 MB
  let estimatedBytes = Math.min(targetBytes, WEBCODECS_TARGET_BYTES);
  if (rateControl === 'crf-capped') {
    const estTotalKbps = webCodecsVideoKbps + effectiveAudioKbps;
    estimatedBytes = Math.min(targetBytes, Math.round((estTotalKbps * 1000 * safeDuration) / 8));
  }
  if (fileSizeBytes > 0 && fileSizeBytes < HARD_LIMIT_BYTES) {
    estimatedBytes = Math.min(estimatedBytes, Math.round(fileSizeBytes * 0.8));
  }

  // Quality & advisory assessment for user transparency
  const recCap = recommendedMaxShortSide(wcRawVideoKbps);
  let qualityRating = 'Virtually lossless';
  let advisory = null;

  if (mode === 'keep' && origShortSide > recCap) {
    qualityRating = 'Bitrate-constrained';
    advisory = `Keeping ${origShortSide}p at ${formatBitrate(webCodecsVideoKbps)} may soften fine detail. Switch to Auto-optimize (${recCap}p) for a sharper picture.`;
  } else if (scaled) {
    qualityRating = 'High clarity (auto-scaled)';
    advisory = `Scaled ${origShortSide}p → ${finalShortSide}p so every frame keeps crisp detail under 20 MB.`;
  } else if (isGenerous) {
    qualityRating = 'Virtually lossless';
  } else {
    qualityRating = 'High quality';
  }

  return {
    mode,
    alreadyUnderLimit: fileSizeBytes > 0 && fileSizeBytes < HARD_LIMIT_BYTES,
    durationSec: safeDuration,
    origWidth: width || null,
    origHeight: height || null,
    outWidth,
    outHeight,
    scaled,
    fpsCap,
    totalBitrateKbps: Math.round(totalBitrateKbps),
    videoBitrateKbps,
    webCodecsVideoKbps,
    audioKbps: plannedAudioKbps,
    effectiveAudioKbps,
    audioChannels,
    rateControl,
    crf,
    estimatedBytes,
    qualityRating,
    advisory,
  };
}

/**
 * Calibrate a decisive retry plan if an encode ever exceeds the strict 19.9 MB verification threshold.
 * Accounts for audio bytes explicitly so Pass 2 lands comfortably under 20 MB without needing a Pass 3.
 */
export function buildRetryPlan(prevPlan, actualBytes, attempt = 1) {
  const retryTargetBytes = Math.max(13_000_000, 15_200_000 - (attempt - 1) * 1_200_000);
  const audioBytesEst = ((prevPlan.effectiveAudioKbps || prevPlan.audioKbps || 0) * 1000 * prevPlan.durationSec) / 8;
  const actualVideoBytes = Math.max(1_000_000, actualBytes - audioBytesEst);
  const targetVideoBytes = Math.max(1_000_000, retryTargetBytes - audioBytesEst);
  const ratio = Math.min(0.82, targetVideoBytes / actualVideoBytes);

  const tightenedVideoKbps = Math.max(
    90,
    Math.floor(prevPlan.videoBitrateKbps * ratio * 0.90),
  );
  const tightenedWebCodecsKbps = Math.max(
    90,
    Math.floor((prevPlan.webCodecsVideoKbps || prevPlan.videoBitrateKbps) * ratio * 0.85),
  );

  let outWidth = prevPlan.outWidth;
  let outHeight = prevPlan.outHeight;
  let scaled = prevPlan.scaled;

  if (prevPlan.mode === 'auto' && prevPlan.origWidth && prevPlan.origHeight) {
    const newCap = recommendedMaxShortSide(Math.min(tightenedVideoKbps, tightenedWebCodecsKbps));
    const dims = computeScaledDimensions(prevPlan.origWidth, prevPlan.origHeight, newCap);
    outWidth = dims.outWidth;
    outHeight = dims.outHeight;
    scaled = dims.scaled;
  }

  return {
    ...prevPlan,
    outWidth,
    outHeight,
    scaled,
    videoBitrateKbps: tightenedVideoKbps,
    webCodecsVideoKbps: tightenedWebCodecsKbps,
    rateControl: 'abr', // Strict VBV-capped ABR on retry to guarantee hitting budget
    estimatedBytes: retryTargetBytes,
  };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 MB';
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

export function formatBitrate(kbps) {
  if (!Number.isFinite(kbps) || kbps <= 0) return '—';
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(2)} Mbps`;
  return `${Math.round(kbps)} kbps`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}
