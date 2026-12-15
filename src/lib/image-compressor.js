/**
 * Fast, mobile-friendly client-side Photo Compressor.
 * Shrinks high-resolution phone photos (5–15 MB) by 70–90% in milliseconds
 * using native browser image decoding + canvas encoding, strictly on-device.
 */

export const IMAGE_AUTO_MAX_EDGE = 2048; // Crisp for mobile, web, sharing & printing
export const IMAGE_AUTO_TARGET_BYTES = 1_000_000; // Target < 1.00 MB in Auto-optimize mode
export const IMAGE_KEEP_TARGET_BYTES = 2_000_000; // Target < 2.00 MB when keeping huge 12MP–48MP dimensions

/**
 * Pure planner for image compression (unit-testable without DOM).
 */
export function buildImageCompressionPlan({
  width = 0,
  height = 0,
  fileSizeBytes = 0,
  mode = 'auto', // 'auto' | 'keep'
  format = 'jpeg', // 'jpeg' | 'webp'
}) {
  const safeW = Math.max(1, Math.round(width || 0));
  const safeH = Math.max(1, Math.round(height || 0));
  const longEdge = Math.max(safeW, safeH);

  let outWidth = safeW;
  let outHeight = safeH;
  let scaled = false;

  if (mode === 'auto' && width && height && longEdge > IMAGE_AUTO_MAX_EDGE) {
    const ratio = IMAGE_AUTO_MAX_EDGE / longEdge;
    outWidth = Math.max(1, Math.round(safeW * ratio));
    outHeight = Math.max(1, Math.round(safeH * ratio));
    scaled = outWidth < safeW || outHeight < safeH;
  }

  const targetBytes = mode === 'auto' ? IMAGE_AUTO_TARGET_BYTES : IMAGE_KEEP_TARGET_BYTES;
  const mimeType = format === 'webp' ? 'image/webp' : 'image/jpeg';
  const ext = format === 'webp' ? 'webp' : 'jpg';

  // Rough pre-compression estimate for UI blueprint
  const pixelScaleFactor = (width && height)
    ? (outWidth * outHeight) / (safeW * safeH)
    : 1;
  const formatFactor = format === 'webp' ? 0.18 : 0.24;
  const estimatedBytes = fileSizeBytes > 0
    ? Math.min(
      targetBytes,
      Math.max(35_000, Math.round(fileSizeBytes * pixelScaleFactor * formatFactor)),
    )
    : Math.round(targetBytes * 0.45);

  let advisory = null;
  if (scaled) {
    advisory = `Resized ${safeW}×${safeH} → ${outWidth}×${outHeight} (2048px max edge) to free up maximum phone storage while staying razor-sharp.`;
  } else if (mode === 'keep' && longEdge > 3000) {
    advisory = `Keeping full ${safeW}×${safeH} pixels. Switch to Auto-optimize (2048px max edge) for even bigger storage savings.`;
  }

  return {
    mode,
    format,
    mimeType,
    ext,
    origWidth: width || null,
    origHeight: height || null,
    outWidth: width ? outWidth : null,
    outHeight: height ? outHeight : null,
    scaled,
    targetBytes,
    estimatedBytes,
    advisory,
  };
}

export function buildImageOutputFilename(originalName, ext = 'jpg') {
  const base = (originalName || 'photo')
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'photo';
  return `${base}_compressed.${ext}`;
}

export function isImageLikeFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('image/')) return true;
  return /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)$/i.test(file.name || '');
}

/**
 * Probe natural dimensions and create a preview object URL for an image file.
 */
export function probeImageFile(file) {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';

    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ objectUrl, canPlayPreview: false, width: null, height: null });
    }, 5000);

    img.onload = () => {
      finish({
        objectUrl,
        canPlayPreview: true,
        width: img.naturalWidth || null,
        height: img.naturalHeight || null,
      });
    };

    img.onerror = () => {
      finish({ objectUrl, canPlayPreview: false, width: null, height: null });
    };

    img.src = objectUrl;
  });
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error(`Browser failed to encode ${mimeType}`));
      },
      mimeType,
      quality,
    );
  });
}

async function decodeImageSource(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      // imageOrientation: 'from-image' preserves EXIF portrait rotation on phone photos
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch {
      // Fallback to HTMLImageElement below
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        close: () => URL.revokeObjectURL(url),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('This image format could not be decoded in your browser.'));
    };
    img.src = url;
  });
}

/**
 * Compress a single photo file in-browser using high-quality canvas scaling and
 * adaptive quality tuning to maximize clarity while freeing maximum storage space.
 */
export async function compressImageFile({
  file,
  mode = 'auto',
  format = 'jpeg',
  onProgress,
}) {
  const startMs = performance.now();
  onProgress?.(10);

  const decoded = await decodeImageSource(file);
  try {
    const plan = buildImageCompressionPlan({
      width: decoded.width,
      height: decoded.height,
      fileSizeBytes: file.size,
      mode,
      format,
    });

    const outW = plan.outWidth || decoded.width;
    const outH = plan.outHeight || decoded.height;

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable.');
    }

    // Fill white background before drawing when converting transparent PNGs to JPEG
    if (plan.mimeType === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outW, outH);
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, 0, 0, outW, outH);

    onProgress?.(50);

    // Start at high visual quality (0.85 for JPEG, 0.84 for WebP) and step down only if
    // the output exceeds the target size or fails to beat the original file size.
    const qualityLadder = plan.format === 'webp'
      ? [0.84, 0.76, 0.68, 0.58]
      : [0.85, 0.78, 0.70, 0.60];

    let bestBlob = null;
    let usedQuality = qualityLadder[0];
    const sizeCeiling = Math.min(
      plan.targetBytes,
      file.size > 120_000 ? Math.round(file.size * 0.92) : file.size,
    );

    for (let i = 0; i < qualityLadder.length; i += 1) {
      const q = qualityLadder[i];
      const candidate = await canvasToBlob(canvas, plan.mimeType, q);
      bestBlob = candidate;
      usedQuality = q;
      onProgress?.(55 + Math.round(((i + 1) / qualityLadder.length) * 40));

      if (candidate.size <= sizeCeiling) {
        break;
      }
    }

    // Never output a file larger than the original if the original was already tiny & same format
    let finalBlob = bestBlob;
    let keptOriginal = false;
    if (bestBlob.size >= file.size && file.type === plan.mimeType && !plan.scaled) {
      finalBlob = file;
      keptOriginal = true;
    }

    const elapsedSec = (performance.now() - startMs) / 1000;
    onProgress?.(100);

    return {
      blob: finalBlob,
      sizeBytes: finalBlob.size,
      filename: buildImageOutputFilename(file.name, plan.ext),
      plan: {
        ...plan,
        outWidth: outW,
        outHeight: outH,
        quality: usedQuality,
        keptOriginal,
      },
      elapsedSec,
    };
  } finally {
    decoded.close();
  }
}
