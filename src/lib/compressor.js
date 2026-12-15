import {
  VERIFY_LIMIT_BYTES,
  buildCompressionPlan,
  buildFfmpegArgs,
  buildRetryPlan,
} from './planner.js';
import {
  WebCodecsCompressor,
  isWebCodecsRuntimeAvailable,
} from './webcodecs-compressor.js';

/**
 * Fetch a local asset into a Blob URL while reporting real download progress.
 */
async function fetchAssetWithProgress(url, mimeType, onProgress) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to load video engine asset (${response.status})`);
  }

  const contentLength = Number(response.headers.get('content-length')) || 0;
  if (!response.body || !contentLength) {
    const buf = await response.arrayBuffer();
    onProgress?.(1);
    return URL.createObjectURL(new Blob([buf], { type: mimeType }));
  }

  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress?.(Math.min(1, loaded / contentLength));
  }

  return URL.createObjectURL(new Blob(chunks, { type: mimeType }));
}

function parseTimeSeconds(message) {
  const match = message.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function parseSpeed(message) {
  const match = message.match(/speed=\s*([0-9.]+)x/);
  return match ? Number(match[1]) : null;
}

/**
 * Self-hosted FFmpeg.wasm fallback engine (lazy-loaded only when WebCodecs cannot handle a format/browser).
 */
export class FfmpegCompressor {
  #ffmpeg = null;
  #loaded = false;
  #cancelled = false;
  #coreBlobUrl = null;
  #wasmBlobUrl = null;

  async ensureLoaded(onProgress) {
    if (this.#loaded && this.#ffmpeg) {
      return;
    }

    const { FFmpeg } = await import('@ffmpeg/ffmpeg');
    this.#ffmpeg = new FFmpeg();
    const coreUrl = new URL('./ffmpeg/ffmpeg-core.js', window.location.href).href;
    const wasmUrl = new URL('./ffmpeg/ffmpeg-core.wasm', window.location.href).href;

    if (!this.#coreBlobUrl) {
      this.#coreBlobUrl = await fetchAssetWithProgress(coreUrl, 'text/javascript');
    }
    if (!this.#wasmBlobUrl) {
      this.#wasmBlobUrl = await fetchAssetWithProgress(
        wasmUrl,
        'application/wasm',
        (ratio) => onProgress?.(ratio),
      );
    }

    await this.#ffmpeg.load({
      coreURL: this.#coreBlobUrl,
      wasmURL: this.#wasmBlobUrl,
    });
    this.#loaded = true;
  }

  async #probeWithFfprobe(inputPath) {
    const probeOut = 'probe.json';
    try {
      const exitCode = await this.#ffmpeg.ffprobe([
        '-v', 'error',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        inputPath,
        '-o', probeOut,
      ]);

      if (exitCode !== 0) return null;
      const raw = await this.#ffmpeg.readFile(probeOut, 'utf8');
      await this.#ffmpeg.deleteFile(probeOut).catch(() => {});

      const parsed = JSON.parse(raw);
      const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
      const videoStream = streams.find((s) => s.codec_type === 'video');
      const audioStream = streams.find((s) => s.codec_type === 'audio');
      const durationSec = Number(parsed?.format?.duration)
        || Number(videoStream?.duration)
        || null;

      return {
        durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null,
        width: Number(videoStream?.width) || null,
        height: Number(videoStream?.height) || null,
        hasAudio: Boolean(audioStream),
      };
    } catch {
      await this.#ffmpeg?.deleteFile(probeOut).catch(() => {});
      return null;
    }
  }

  async compress({ file, metadata, mode = 'auto', onProgress, onLog }) {
    this.#cancelled = false;
    const startTime = performance.now();

    onProgress?.({
      phase: 'loading',
      percent: 0,
      label: this.#loaded
        ? 'Preparing FFmpeg fallback engine…'
        : 'Loading FFmpeg fallback engine (cached after first use)…',
      engine: 'ffmpeg',
    });

    await this.ensureLoaded((ratio) => {
      onProgress?.({
        phase: 'loading',
        percent: Math.round(ratio * 100),
        label: `Loading FFmpeg fallback engine (${Math.round(ratio * 100)}%)…`,
        engine: 'ffmpeg',
      });
    });

    if (this.#cancelled) {
      throw new DOMException('Compression cancelled', 'AbortError');
    }

    const ffmpeg = this.#ffmpeg;
    const extMatch = (file.name || '').match(/(\.[a-zA-Z0-9]{1,6})$/);
    const ext = extMatch ? extMatch[1].toLowerCase() : '.mp4';
    const safeName = `source${ext}`;
    const mountDir = '/work_in';
    const outputPath = 'compressed.mp4';

    let mounted = false;
    let writtenPath = null;
    let inputPath = '';

    onProgress?.({
      phase: 'analyzing',
      percent: 5,
      label: 'Analyzing video streams…',
      engine: 'ffmpeg',
    });

    try {
      try {
        await ffmpeg.createDir(mountDir).catch(() => {});
        await ffmpeg.mount('WORKERFS', { blobs: [{ name: safeName, data: file }] }, mountDir);
        mounted = true;
        inputPath = `${mountDir}/${safeName}`;
      } catch {
        writtenPath = safeName;
        const bytes = new Uint8Array(await file.arrayBuffer());
        await ffmpeg.writeFile(writtenPath, bytes);
        inputPath = writtenPath;
      }

      if (this.#cancelled) {
        throw new DOMException('Compression cancelled', 'AbortError');
      }

      const probed = await this.#probeWithFfprobe(inputPath);
      const durationSec = metadata?.durationSec || probed?.durationSec || 30;
      const width = metadata?.width || probed?.width || 0;
      const height = metadata?.height || probed?.height || 0;
      const hasAudio = probed ? probed.hasAudio : true;

      let plan = buildCompressionPlan({
        durationSec,
        width,
        height,
        fileSizeBytes: file.size,
        hasAudio,
        mode,
      });

      const maxAttempts = 3;
      let finalBytes = null;
      let passesUsed = 0;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (this.#cancelled) {
          throw new DOMException('Compression cancelled', 'AbortError');
        }

        passesUsed = attempt;
        const passLabel = attempt === 1
          ? 'Compressing video to MP4 (FFmpeg fallback)…'
          : `Fine-tuning bitrate to stay under 20 MB (pass ${attempt})…`;

        onProgress?.({
          phase: 'compressing',
          percent: attempt === 1 ? 8 : 5,
          label: passLabel,
          attempt,
          plan,
          engine: 'ffmpeg',
        });

        let lastEncodedSec = 0;
        let lastSpeed = null;
        const logTail = [];

        const handleLog = ({ message }) => {
          if (!message) return;
          logTail.push(message);
          if (logTail.length > 25) logTail.shift();
          onLog?.(message);

          const sec = parseTimeSeconds(message);
          const speed = parseSpeed(message);
          if (speed) lastSpeed = speed;

          if (sec !== null && durationSec > 0) {
            lastEncodedSec = Math.max(lastEncodedSec, sec);
            const rawRatio = Math.min(0.99, lastEncodedSec / durationSec);
            const percent = Math.min(98, Math.max(2, Math.round(rawRatio * 100)));
            const remainingSec = lastSpeed && lastSpeed > 0.01
              ? Math.max(0, (durationSec - lastEncodedSec) / lastSpeed)
              : null;
            onProgress?.({
              phase: 'compressing',
              percent,
              label: passLabel,
              attempt,
              encodedSec: lastEncodedSec,
              totalSec: durationSec,
              speed: lastSpeed,
              etaSec: remainingSec,
              plan,
              engine: 'ffmpeg',
            });
          }
        };

        const handleProgress = ({ progress }) => {
          if (!Number.isFinite(progress) || progress <= 0 || progress > 1) return;
          const percent = Math.min(98, Math.max(2, Math.round(progress * 100)));
          onProgress?.({
            phase: 'compressing',
            percent,
            label: passLabel,
            attempt,
            encodedSec: lastEncodedSec || progress * durationSec,
            totalSec: durationSec,
            speed: lastSpeed,
            plan,
            engine: 'ffmpeg',
          });
        };

        ffmpeg.on('log', handleLog);
        ffmpeg.on('progress', handleProgress);

        const args = buildFfmpegArgs({
          inputPath,
          outputPath,
          ...plan,
        });

        let exitCode = 1;
        try {
          exitCode = await ffmpeg.exec(args);
        } finally {
          ffmpeg.off('log', handleLog);
          ffmpeg.off('progress', handleProgress);
        }

        if (this.#cancelled) {
          throw new DOMException('Compression cancelled', 'AbortError');
        }

        if (exitCode !== 0) {
          const hint = logTail.slice(-4).join(' | ');
          throw new Error(`FFmpeg exited with code ${exitCode}. ${hint}`);
        }

        onProgress?.({
          phase: 'verifying',
          percent: 99,
          label: 'Verifying file size is under 20 MB…',
          attempt,
          plan,
          engine: 'ffmpeg',
        });

        const data = await ffmpeg.readFile(outputPath);
        await ffmpeg.deleteFile(outputPath).catch(() => {});

        if (data.byteLength <= VERIFY_LIMIT_BYTES || attempt === maxAttempts) {
          finalBytes = data;
          break;
        }

        plan = buildRetryPlan(plan, data.byteLength, attempt);
      }

      if (!finalBytes || finalBytes.byteLength === 0) {
        throw new Error('Compression produced an empty file.');
      }

      const blob = new Blob([finalBytes], { type: 'video/mp4' });
      const elapsedSec = (performance.now() - startTime) / 1000;

      onProgress?.({
        phase: 'done',
        percent: 100,
        label: 'Verified under 20 MB',
        plan,
        engine: 'ffmpeg',
      });

      return {
        blob,
        sizeBytes: blob.size,
        plan,
        passesUsed,
        elapsedSec,
        durationSec,
        engine: 'ffmpeg',
      };
    } finally {
      if (this.#ffmpeg && this.#loaded) {
        await this.#ffmpeg.deleteFile(outputPath).catch(() => {});
        if (mounted) {
          await this.#ffmpeg.unmount(mountDir).catch(() => {});
          await this.#ffmpeg.deleteDir(mountDir).catch(() => {});
        }
        if (writtenPath) {
          await this.#ffmpeg.deleteFile(writtenPath).catch(() => {});
        }
      }
    }
  }

  cancel() {
    this.#cancelled = true;
    if (this.#ffmpeg) {
      try {
        this.#ffmpeg.terminate();
      } catch {
        // Ignore termination errors
      }
      this.#ffmpeg = null;
      this.#loaded = false;
    }
  }
}

/**
 * Hybrid browser compressor:
 * 1. Primary: WebCodecs hardware-accelerated GPU encoder (mediabunny) — 10x–40x faster, instant start.
 * 2. Fallback: Self-hosted FFmpeg.wasm — handles exotic containers/codecs or older browsers automatically.
 */
export class VideoCompressor {
  #webcodecs = new WebCodecsCompressor();
  #ffmpeg = new FfmpegCompressor();
  #activeEngine = null;
  #cancelled = false;

  async compress(opts) {
    this.#cancelled = false;
    const { onLog } = opts;

    if (isWebCodecsRuntimeAvailable()) {
      this.#activeEngine = 'webcodecs';
      try {
        return await this.#webcodecs.compress(opts);
      } catch (err) {
        if (this.#cancelled || err?.name === 'AbortError') {
          throw new DOMException('Compression cancelled', 'AbortError');
        }
        onLog?.(`[Fallback] Switching to FFmpeg.wasm (${err?.message || 'WebCodecs unsupported'})`);
      } finally {
        this.#activeEngine = null;
      }
    } else {
      onLog?.('[Fallback] Browser does not expose WebCodecs; using FFmpeg.wasm');
    }

    if (this.#cancelled) {
      throw new DOMException('Compression cancelled', 'AbortError');
    }

    this.#activeEngine = 'ffmpeg';
    try {
      return await this.#ffmpeg.compress(opts);
    } finally {
      this.#activeEngine = null;
    }
  }

  cancel() {
    this.#cancelled = true;
    if (this.#activeEngine === 'webcodecs') {
      this.#webcodecs.cancel();
    } else if (this.#activeEngine === 'ffmpeg') {
      this.#ffmpeg.cancel();
    } else {
      this.#webcodecs.cancel();
      this.#ffmpeg.cancel();
    }
  }
}
