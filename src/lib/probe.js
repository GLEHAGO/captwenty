/**
 * Fast client-side video metadata probe using the browser's native media decoder.
 * Gracefully degrades for formats browsers cannot preview directly (e.g. MKV/AVI),
 * allowing FFmpeg.wasm ffprobe to fill in exact stream metadata during compression.
 */

export function probeVideoFile(file) {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        objectUrl,
        canPlayPreview: false,
        durationSec: null,
        width: null,
        height: null,
      });
    }, 6000);

    video.onloadedmetadata = () => {
      const durationSec = Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : null;
      const width = video.videoWidth || null;
      const height = video.videoHeight || null;
      finish({
        objectUrl,
        canPlayPreview: Boolean(width && height),
        durationSec,
        width,
        height,
      });
    };

    video.onerror = () => {
      finish({
        objectUrl,
        canPlayPreview: false,
        durationSec: null,
        width: null,
        height: null,
      });
    };

    video.src = objectUrl;
  });
}

/**
 * Derive a clean output filename ending in `.mp4`.
 */
export function buildOutputFilename(originalName) {
  const base = (originalName || 'video')
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'video';
  return `${base}_under20mb.mp4`;
}
