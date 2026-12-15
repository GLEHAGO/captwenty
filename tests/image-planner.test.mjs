import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IMAGE_AUTO_MAX_EDGE,
  buildImageCompressionPlan,
  buildImageOutputFilename,
  isImageLikeFile,
} from '../src/lib/image-compressor.js';

test('auto-optimize scales 12MP iPhone photo (4032x3024) down to 2048px long edge', () => {
  const plan = buildImageCompressionPlan({
    width: 4032,
    height: 3024,
    fileSizeBytes: 6_500_000,
    mode: 'auto',
    format: 'jpeg',
  });

  assert.equal(plan.scaled, true);
  assert.equal(plan.outWidth, IMAGE_AUTO_MAX_EDGE);
  assert.equal(plan.outHeight, 1536);
  assert.equal(plan.mimeType, 'image/jpeg');
  assert.ok(plan.estimatedBytes <= plan.targetBytes);
});

test('auto-optimize scales portrait phone photo (3024x4032) by height without distorting aspect ratio', () => {
  const plan = buildImageCompressionPlan({
    width: 3024,
    height: 4032,
    fileSizeBytes: 5_200_000,
    mode: 'auto',
    format: 'webp',
  });

  assert.equal(plan.scaled, true);
  assert.equal(plan.outHeight, IMAGE_AUTO_MAX_EDGE);
  assert.equal(plan.outWidth, 1536);
  assert.equal(plan.mimeType, 'image/webp');
  assert.equal(plan.ext, 'webp');
});

test('keep original resolution preserves full 4032x3024 dimensions and provides helpful advisory', () => {
  const plan = buildImageCompressionPlan({
    width: 4032,
    height: 3024,
    fileSizeBytes: 7_000_000,
    mode: 'keep',
    format: 'jpeg',
  });

  assert.equal(plan.scaled, false);
  assert.equal(plan.outWidth, 4032);
  assert.equal(plan.outHeight, 3024);
  assert.ok(plan.advisory && plan.advisory.includes('Auto-optimize'));
});

test('image helper filenames and file type detection work cleanly', () => {
  assert.equal(buildImageOutputFilename('IMG_1234.HEIC', 'jpg'), 'IMG_1234_compressed.jpg');
  assert.equal(buildImageOutputFilename('vacation photo.png', 'webp'), 'vacation_photo_compressed.webp');
  assert.equal(isImageLikeFile({ name: 'shot.jpg', type: 'image/jpeg' }), true);
  assert.equal(isImageLikeFile({ name: 'clip.mp4', type: 'video/mp4' }), false);
});
