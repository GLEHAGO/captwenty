import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HARD_LIMIT_BYTES,
  VERIFY_LIMIT_BYTES,
  buildCompressionPlan,
  buildRetryPlan,
  buildFfmpegArgs,
  computeScaledDimensions,
  formatBytes,
  formatDuration,
} from '../src/lib/planner.js';

test('short 30s 1080p clip keeps 1080p and uses constrained CRF for virtually lossless quality', () => {
  const plan = buildCompressionPlan({
    durationSec: 30,
    width: 1920,
    height: 1080,
    fileSizeBytes: 85_000_000,
    hasAudio: true,
    mode: 'auto',
  });

  assert.equal(plan.outWidth, 1920);
  assert.equal(plan.outHeight, 1080);
  assert.equal(plan.scaled, false);
  assert.equal(plan.rateControl, 'crf-capped');
  assert.equal(plan.audioKbps, 128);
  assert.ok(plan.estimatedBytes < HARD_LIMIT_BYTES);
});

test('portrait 4K 90s phone video auto-scales to crisp 720p portrait (even dimensions)', () => {
  const plan = buildCompressionPlan({
    durationSec: 90,
    width: 2160,
    height: 3840,
    fileSizeBytes: 180_000_000,
    hasAudio: true,
    mode: 'auto',
  });

  // 18.7 MB / 90s ≈ 1662 kbps total -> ~1566 kbps video -> 720p short-side cap
  assert.equal(plan.scaled, true);
  assert.equal(plan.outWidth, 720);
  assert.equal(plan.outHeight, 1280);
  assert.equal(plan.outWidth % 2, 0);
  assert.equal(plan.outHeight % 2, 0);
  assert.equal(plan.rateControl, 'abr');
});

test('keep original resolution mode preserves 4K dimensions and displays helpful advisory', () => {
  const plan = buildCompressionPlan({
    durationSec: 120,
    width: 3840,
    height: 2160,
    fileSizeBytes: 240_000_000,
    hasAudio: true,
    mode: 'keep',
  });

  assert.equal(plan.scaled, false);
  assert.equal(plan.outWidth, 3840);
  assert.equal(plan.outHeight, 2160);
  assert.ok(plan.advisory && plan.advisory.includes('Auto-optimize'));
});

test('odd source dimensions are rounded to even numbers for yuv420p compatibility', () => {
  const dims = computeScaledDimensions(1081, 1921, null);
  assert.equal(dims.outWidth % 2, 0);
  assert.equal(dims.outHeight % 2, 0);
});

test('silent video allocates 0 audio kbps and omits audio mapping in ffmpeg args', () => {
  const plan = buildCompressionPlan({
    durationSec: 60,
    width: 1920,
    height: 1080,
    fileSizeBytes: 50_000_000,
    hasAudio: false,
    mode: 'auto',
  });

  assert.equal(plan.audioKbps, 0);
  const args = buildFfmpegArgs({
    inputPath: '/input/clip.mov',
    outputPath: 'output.mp4',
    ...plan,
  });
  assert.ok(args.includes('-an'));
  assert.ok(args.includes('libx264'));
  assert.ok(args.includes('yuv420p'));
  assert.ok(args.includes('+faststart'));
});

test('retry plan tightens bitrate and switches to strict ABR when overshoot occurs', () => {
  const initial = buildCompressionPlan({
    durationSec: 60,
    width: 1920,
    height: 1080,
    fileSizeBytes: 90_000_000,
    hasAudio: true,
    mode: 'auto',
  });

  const retry = buildRetryPlan(initial, 21_400_000, 1);
  assert.equal(retry.rateControl, 'abr');
  assert.ok(retry.videoBitrateKbps < initial.videoBitrateKbps);
  assert.ok(retry.estimatedBytes < VERIFY_LIMIT_BYTES);
});

test('already under 20 MB files are flagged cleanly and cap WebCodecs bitrate below source', () => {
  const plan = buildCompressionPlan({
    durationSec: 20,
    width: 1280,
    height: 720,
    fileSizeBytes: 12_500_000,
    hasAudio: true,
    mode: 'auto',
  });

  assert.equal(plan.alreadyUnderLimit, true);
  assert.ok(plan.webCodecsVideoKbps <= 3500);
  assert.equal(formatBytes(12_500_000), '12.50 MB');
  assert.equal(formatDuration(125), '2:05');
});

test('short 4s 720p clip caps WebCodecs bitrate at transparent 3.5 Mbps instead of 37 Mbps ceiling', () => {
  const plan = buildCompressionPlan({
    durationSec: 4,
    width: 1280,
    height: 720,
    fileSizeBytes: 21_000_000,
    hasAudio: true,
    mode: 'auto',
  });

  assert.equal(plan.webCodecsVideoKbps, 3500);
  assert.ok(plan.estimatedBytes < 3_000_000);
});

test('high-bitrate copied audio (320 kbps) reduces WebCodecs video budget so Pass 1 stays under 20 MB', () => {
  const planDefault = buildCompressionPlan({
    durationSec: 90,
    width: 1920,
    height: 1080,
    fileSizeBytes: 120_000_000,
    hasAudio: true,
    actualAudioKbps: 128,
    mode: 'auto',
  });
  const planFatAudio = buildCompressionPlan({
    durationSec: 90,
    width: 1920,
    height: 1080,
    fileSizeBytes: 120_000_000,
    hasAudio: true,
    actualAudioKbps: 320,
    mode: 'auto',
  });

  assert.ok(planFatAudio.webCodecsVideoKbps < planDefault.webCodecsVideoKbps);
  assert.equal(planDefault.webCodecsVideoKbps - planFatAudio.webCodecsVideoKbps, 192);
});


