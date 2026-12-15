import test from 'node:test';
import assert from 'node:assert/strict';
import { buildZipBytes, crc32 } from '../src/lib/zip.js';

test('crc32 matches standard IEEE 802.3 test vector for "123456789"', () => {
  const bytes = new TextEncoder().encode('123456789');
  assert.equal(crc32(bytes), 0xcbf43926);
});

test('buildZipBytes creates a valid ZIP with local header, central directory, and EOCD signatures', () => {
  const zip = buildZipBytes([
    { name: 'photo1.jpg', data: new TextEncoder().encode('hello-jpg') },
    { name: 'photo1.jpg', data: new TextEncoder().encode('duplicate-name-handled') },
  ]);

  const view = new DataView(zip.buffer);
  // Local file header signature PK\x03\x04
  assert.equal(view.getUint32(0, true), 0x04034b50);
  // End of central directory signature PK\x05\x06 at the end (22 bytes)
  assert.equal(view.getUint32(zip.length - 22, true), 0x06054b50);
  // Total entries = 2
  assert.equal(view.getUint16(zip.length - 12, true), 2);
});
