/**
 * Lightweight, zero-dependency ZIP archive builder (STORE mode, compression method 0).
 * Ideal for already-compressed media files (MP4, JPEG, WebP) — runs instantaneously
 * with zero CPU overhead and enables reliable 1-click batch downloads on mobile & desktop.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Build a valid ZIP archive Uint8Array from an array of `{ name: string, data: Uint8Array }`.
 */
export function buildZipBytes(entries) {
  const encoder = new TextEncoder();
  const usedNames = new Set();

  const prepared = entries.map((entry, idx) => {
    let safeName = (entry.name || `file_${idx + 1}`).replace(/^\/+/, '');
    if (usedNames.has(safeName)) {
      const dot = safeName.lastIndexOf('.');
      if (dot > 0) {
        safeName = `${safeName.slice(0, dot)}_${idx + 1}${safeName.slice(dot)}`;
      } else {
        safeName = `${safeName}_${idx + 1}`;
      }
    }
    usedNames.add(safeName);

    const nameBytes = encoder.encode(safeName);
    const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    return {
      nameBytes,
      data,
      crc: crc32(data),
      offset: 0,
    };
  });

  // Compute total byte length
  let localTotal = 0;
  let centralTotal = 0;
  for (const item of prepared) {
    item.offset = localTotal;
    localTotal += 30 + item.nameBytes.length + item.data.length;
    centralTotal += 46 + item.nameBytes.length;
  }

  const totalSize = localTotal + centralTotal + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // Write local file headers + file payloads
  let pos = 0;
  for (const item of prepared) {
    view.setUint32(pos, 0x04034b50, true); // Local file header signature
    view.setUint16(pos + 4, 20, true); // Version needed (2.0)
    view.setUint16(pos + 6, 0x0800, true); // UTF-8 filename flag
    view.setUint16(pos + 8, 0, true); // Compression method: 0 (STORE)
    view.setUint16(pos + 10, 0, true); // Mod time
    view.setUint16(pos + 12, 0, true); // Mod date
    view.setUint32(pos + 14, item.crc, true);
    view.setUint32(pos + 18, item.data.length, true); // Compressed size
    view.setUint32(pos + 22, item.data.length, true); // Uncompressed size
    view.setUint16(pos + 26, item.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true); // Extra length
    out.set(item.nameBytes, pos + 30);
    pos += 30 + item.nameBytes.length;
    out.set(item.data, pos);
    pos += item.data.length;
  }

  // Write central directory records
  const centralOffset = pos;
  for (const item of prepared) {
    view.setUint32(pos, 0x02014b50, true); // Central directory signature
    view.setUint16(pos + 4, 20, true); // Version made by
    view.setUint16(pos + 6, 20, true); // Version needed
    view.setUint16(pos + 8, 0x0800, true); // UTF-8 flag
    view.setUint16(pos + 10, 0, true); // Method: STORE
    view.setUint16(pos + 12, 0, true);
    view.setUint16(pos + 14, 0, true);
    view.setUint32(pos + 16, item.crc, true);
    view.setUint32(pos + 20, item.data.length, true);
    view.setUint32(pos + 24, item.data.length, true);
    view.setUint16(pos + 28, item.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true); // Extra
    view.setUint16(pos + 32, 0, true); // Comment
    view.setUint16(pos + 34, 0, true); // Disk number
    view.setUint16(pos + 36, 0, true); // Internal attrs
    view.setUint32(pos + 38, 0, true); // External attrs
    view.setUint32(pos + 42, item.offset, true); // Local header offset
    out.set(item.nameBytes, pos + 46);
    pos += 46 + item.nameBytes.length;
  }

  // End of central directory record
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, prepared.length, true);
  view.setUint16(pos + 10, prepared.length, true);
  view.setUint32(pos + 12, centralTotal, true);
  view.setUint32(pos + 16, centralOffset, true);
  view.setUint16(pos + 20, 0, true);

  return out;
}

/**
 * Async helper accepting `{ name: string, blob: Blob }[]` and returning a ZIP Blob.
 */
export async function createZipBlob(files) {
  const entries = await Promise.all(
    files.map(async (f) => ({
      name: f.name,
      data: new Uint8Array(await f.blob.arrayBuffer()),
    })),
  );
  const bytes = buildZipBytes(entries);
  return new Blob([bytes], { type: 'application/zip' });
}
