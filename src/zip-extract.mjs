import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import { ALLOWED_EXTENSIONS, SafeWriteError, assertSafePathSegment } from './safe-write.mjs';

export const DEFAULT_ZIP_LIMITS = {
  // Server character packs allow up to 64 slots x (32 frames + atlas + normal + manifests) ≈ 2,600 entries (B10).
  maxEntries: 4096,
  maxFileBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxTailBytes: 65536 + 22,
};

/** Extensions permitted inside SpriteCanvas export archives (never .import, .meta, scripts, or executables). */
export const DEFAULT_ZIP_ALLOWED_EXTENSIONS = new Set(['.png', '.json', '.tres', '.tscn', '.tsx', '.tmx', '.txt', '.md']);

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let bit = 0; bit < 8; bit += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32Update(crc, chunk) {
  let c = crc >>> 0;
  for (let i = 0; i < chunk.length; i += 1) {
    c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

export function crc32Finish(crc) {
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32Bytes(bytes) {
  return crc32Finish(crc32Update(0xffffffff, bytes));
}

function validateZipEntryPath(rawName, allowedExtensions) {
  if (!rawName || rawName.length > 240) {
    throw new SafeWriteError('ZIP_UNSAFE_PATH', 'Archive entry path is empty or too long.');
  }
  if (rawName.includes('\\') || rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName)) {
    throw new SafeWriteError('ZIP_UNSAFE_PATH', `Unsafe archive path "${rawName}".`);
  }
  const isDir = rawName.endsWith('/');
  const clean = isDir ? rawName.slice(0, -1) : rawName;
  if (!clean) {
    throw new SafeWriteError('ZIP_UNSAFE_PATH', 'Archive contains an empty root entry.');
  }
  const segments = clean.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new SafeWriteError('ZIP_UNSAFE_PATH', `Archive path traversal detected in "${rawName}".`);
    }
    assertSafePathSegment(seg, 'Archive entry');
  }
  if (!isDir) {
    const ext = extname(segments[segments.length - 1]).toLowerCase();
    if (!allowedExtensions.has(ext) || !ALLOWED_EXTENSIONS.has(ext)) {
      throw new SafeWriteError('DISALLOWED_EXTENSION', `Archive entry "${rawName}" has disallowed extension "${ext}".`);
    }
  }
  return { path: clean, isDir };
}

function assertNoZip64Extra(buf, start, length) {
  const stop = start + length;
  let pos = start;
  while (pos < stop) {
    if (pos + 4 > stop) throw new SafeWriteError('ZIP_INVALID', 'Truncated ZIP extra field.');
    const tag = buf.readUInt16LE(pos);
    const size = buf.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + size > stop) throw new SafeWriteError('ZIP_INVALID', 'Out-of-bounds ZIP extra field.');
    if (tag === 0x0001) {
      throw new SafeWriteError('ZIP_UNSUPPORTED', 'ZIP64 archives are not supported.');
    }
    pos += size;
  }
}

async function readExact(fh, position, length) {
  const buf = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, position + done);
    if (bytesRead === 0) throw new SafeWriteError('ZIP_INVALID', 'Unexpected end of ZIP file.');
    done += bytesRead;
  }
  return buf;
}

/**
 * Parses and validates a local SpriteCanvas UTF-8 STORED ZIP file directly from disk
 * (zero whole-archive RAM buffering). Rejects ZIP64, Deflate64, compressed/encrypted entries,
 * multi-disk archives, duplicate/case-colliding names, symlinks, path traversal, and CRC mismatches.
 */
export async function inspectStoredZipFile(zipPath, options = {}) {
  const limits = { ...DEFAULT_ZIP_LIMITS, ...(options.limits ?? {}) };
  const allowedExtensions = options.allowedExtensions ?? DEFAULT_ZIP_ALLOWED_EXTENSIONS;
  const fh = await open(zipPath, 'r');
  try {
    const stat = await fh.stat();
    const fileSize = stat.size;
    if (fileSize < 22) throw new SafeWriteError('ZIP_INVALID', 'Archive is too small to be a valid ZIP.');
    if (fileSize > limits.maxTotalBytes + 16 * 1024 * 1024) {
      throw new SafeWriteError('ZIP_RESOURCE_LIMIT', 'Archive exceeds maximum allowed size.');
    }

    // Locate End of Central Directory (EOCD) in file tail
    const tailLen = Math.min(fileSize, limits.maxTailBytes);
    const tailStart = fileSize - tailLen;
    const tail = await readExact(fh, tailStart, tailLen);
    let eocdRel = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdRel = i;
          break;
        }
      }
    }
    if (eocdRel < 0) throw new SafeWriteError('ZIP_INVALID', 'Missing ZIP End of Central Directory record.');

    const eocdOffset = tailStart + eocdRel;
    const diskNo = tail.readUInt16LE(eocdRel + 4);
    const cdDiskNo = tail.readUInt16LE(eocdRel + 6);
    const diskEntries = tail.readUInt16LE(eocdRel + 8);
    const totalEntries = tail.readUInt16LE(eocdRel + 10);
    const cdSize = tail.readUInt32LE(eocdRel + 12);
    const cdOffset = tail.readUInt32LE(eocdRel + 16);

    // Reject multi-disk or ZIP64 sentinels
    if (diskNo !== 0 || cdDiskNo !== 0) {
      throw new SafeWriteError('ZIP_UNSUPPORTED', 'Multi-disk ZIP archives are not supported.');
    }
    if (diskEntries === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new SafeWriteError('ZIP_UNSUPPORTED', 'ZIP64 archives are not supported.');
    }
    // Check ZIP64 EOCD locator right before EOCD
    if (eocdRel >= 20 && tail.readUInt32LE(eocdRel - 20) === 0x07064b50) {
      throw new SafeWriteError('ZIP_UNSUPPORTED', 'ZIP64 archives are not supported.');
    }
    if (diskEntries !== totalEntries || totalEntries === 0 || cdOffset + cdSize !== eocdOffset) {
      throw new SafeWriteError('ZIP_INVALID', 'ZIP Central Directory bounds are invalid.');
    }
    if (totalEntries > limits.maxEntries) {
      throw new SafeWriteError('ZIP_RESOURCE_LIMIT', `Archive exceeds maximum allowed entry count (${limits.maxEntries}).`);
    }

    const cdBuf = await readExact(fh, cdOffset, cdSize);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
    const records = [];
    const seenExact = new Set();
    const seenLower = new Set();
    let pos = 0;
    let totalBytes = 0;

    for (let idx = 0; idx < totalEntries; idx += 1) {
      if (pos + 46 > cdSize || cdBuf.readUInt32LE(pos) !== 0x02014b50) {
        throw new SafeWriteError('ZIP_INVALID', 'Corrupt ZIP Central Directory entry.');
      }
      const flags = cdBuf.readUInt16LE(pos + 8);
      const method = cdBuf.readUInt16LE(pos + 10);
      const crc = cdBuf.readUInt32LE(pos + 16);
      const compressedSize = cdBuf.readUInt32LE(pos + 20);
      const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const entryDisk = cdBuf.readUInt16LE(pos + 34);
      const extAttr = cdBuf.readUInt32LE(pos + 38);
      const localOffset = cdBuf.readUInt32LE(pos + 42);

      if (pos + 46 + nameLen + extraLen + commentLen > cdSize) {
        throw new SafeWriteError('ZIP_INVALID', 'Truncated ZIP Central Directory entry.');
      }
      if (entryDisk !== 0 || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
        throw new SafeWriteError('ZIP_UNSUPPORTED', 'ZIP64 or multi-disk entry is not supported.');
      }
      // Reject encryption (bit 0), data descriptor (bit 3) or unsupported flags; allow only UTF-8 flag (0x800)
      if ((flags & ~0x0800) !== 0) {
        throw new SafeWriteError('ZIP_UNSUPPORTED', `Unsupported ZIP general purpose flags (0x${flags.toString(16)}).`);
      }
      // Strict STORED (method 0) only — matches services/media/src/project-zip.ts and eliminates compression bombs / Deflate64
      if (method !== 0) {
        throw new SafeWriteError('ZIP_UNSUPPORTED', `Unsupported ZIP compression method ${method}; only STORED (0) SpriteCanvas archives are accepted.`);
      }
      if (compressedSize !== uncompressedSize) {
        throw new SafeWriteError('ZIP_INVALID', 'STORED ZIP entry compressed and uncompressed sizes differ.');
      }
      assertNoZip64Extra(cdBuf, pos + 46 + nameLen, extraLen);

      const rawNameBytes = cdBuf.subarray(pos + 46, pos + 46 + nameLen);
      let decodedName;
      try {
        if (!(flags & 0x0800) && rawNameBytes.some((b) => b > 127)) {
          throw new Error('Non-ASCII filename without UTF-8 flag');
        }
        decodedName = decoder.decode(rawNameBytes);
      } catch {
        throw new SafeWriteError('ZIP_UNSUPPORTED', 'Archive contains non-UTF-8 entry filename.');
      }

      const { path: cleanPath, isDir } = validateZipEntryPath(decodedName, allowedExtensions);
      const unixType = (extAttr >>> 16) & 0xf000;
      if (unixType !== 0 && unixType !== (isDir ? 0x4000 : 0x8000)) {
        throw new SafeWriteError('ZIP_UNSAFE_PATH', `Archive entry "${cleanPath}" has forbidden Unix file type (0x${unixType.toString(16)}).`);
      }
      if (!isDir && (extAttr & 0x10)) {
        throw new SafeWriteError('ZIP_UNSAFE_PATH', `Archive file entry "${cleanPath}" carries DOS directory attribute.`);
      }
      if (isDir && uncompressedSize !== 0) {
        throw new SafeWriteError('ZIP_INVALID', `Directory entry "${cleanPath}" cannot contain data.`);
      }
      if (uncompressedSize > limits.maxFileBytes) {
        throw new SafeWriteError('ZIP_RESOURCE_LIMIT', `Archive entry "${cleanPath}" exceeds per-file byte limit.`);
      }
      totalBytes += uncompressedSize;
      if (totalBytes > limits.maxTotalBytes) {
        throw new SafeWriteError('ZIP_RESOURCE_LIMIT', 'Archive total extracted size exceeds limit.');
      }

      const lower = cleanPath.toLowerCase();
      if (seenExact.has(cleanPath) || seenLower.has(lower)) {
        throw new SafeWriteError('ZIP_DUPLICATE_ENTRY', `Duplicate or case-colliding archive entry "${cleanPath}".`);
      }
      seenExact.add(cleanPath);
      seenLower.add(lower);

      records.push({
        path: cleanPath,
        isDir,
        rawNameBytes: Buffer.from(rawNameBytes),
        flags,
        method,
        crc,
        size: uncompressedSize,
        localOffset,
        dataOffset: 0,
      });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    if (pos !== cdSize) throw new SafeWriteError('ZIP_INVALID', 'Trailing bytes inside ZIP Central Directory.');

    // Verify contiguous non-overlapping local headers matching Central Directory
    records.sort((a, b) => a.localOffset - b.localOffset);
    let expectedOffset = 0;
    for (const rec of records) {
      if (rec.localOffset !== expectedOffset || rec.localOffset + 30 > cdOffset) {
        throw new SafeWriteError('ZIP_INVALID', `Local header layout mismatch at "${rec.path}".`);
      }
      const lfh = await readExact(fh, rec.localOffset, 30);
      if (lfh.readUInt32LE(0) !== 0x04034b50) {
        throw new SafeWriteError('ZIP_INVALID', `Invalid local header signature at "${rec.path}".`);
      }
      const lFlags = lfh.readUInt16LE(6);
      const lMethod = lfh.readUInt16LE(8);
      const lCrc = lfh.readUInt32LE(14);
      const lComp = lfh.readUInt32LE(18);
      const lUncomp = lfh.readUInt32LE(22);
      const lNameLen = lfh.readUInt16LE(26);
      const lExtraLen = lfh.readUInt16LE(28);
      const dataStart = rec.localOffset + 30 + lNameLen + lExtraLen;
      const dataEnd = dataStart + rec.size;
      if (dataEnd > cdOffset) {
        throw new SafeWriteError('ZIP_INVALID', `Entry data overflows Central Directory at "${rec.path}".`);
      }
      if (lFlags !== rec.flags || lMethod !== rec.method || lCrc !== rec.crc || lComp !== rec.size || lUncomp !== rec.size || lNameLen !== rec.rawNameBytes.length) {
        throw new SafeWriteError('ZIP_INVALID', `Local header metadata disagrees with Central Directory at "${rec.path}".`);
      }
      const lNameAndExtra = await readExact(fh, rec.localOffset + 30, lNameLen + lExtraLen);
      if (!lNameAndExtra.subarray(0, lNameLen).equals(rec.rawNameBytes)) {
        throw new SafeWriteError('ZIP_INVALID', `Local header filename disagrees with Central Directory at "${rec.path}".`);
      }
      assertNoZip64Extra(lNameAndExtra, lNameLen, lExtraLen);
      rec.dataOffset = dataStart;
      expectedOffset = dataEnd;
    }
    if (expectedOffset !== cdOffset) {
      throw new SafeWriteError('ZIP_INVALID', 'Unexpected gap between ZIP entries and Central Directory.');
    }

    // Verify file/directory path prefix conflicts (e.g. "a" file + "a/b" file)
    const dirPrefixes = new Set();
    for (const rec of records) {
      const parts = rec.path.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        dirPrefixes.add(parts.slice(0, i).join('/').toLowerCase());
      }
    }
    for (const rec of records) {
      if (!rec.isDir && dirPrefixes.has(rec.path.toLowerCase())) {
        throw new SafeWriteError('ZIP_UNSAFE_PATH', `File "${rec.path}" collides with a directory prefix.`);
      }
    }

    return {
      totalBytes,
      entries: records.filter((r) => !r.isDir).map(({ path, crc, size, dataOffset }) => ({ path, crc, size, dataOffset })),
    };
  } finally {
    await fh.close();
  }
}

/**
 * Streams a single validated STORED entry out of `zipPath`, verifies its exact CRC-32,
 * and delivers chunks to `onChunk` (or returns a Buffer if `collect: true`).
 */
export async function readVerifiedZipEntry(zipPath, entry, { onChunk, collect = false, chunkBytes = 64 * 1024 } = {}) {
  const fh = await open(zipPath, 'r');
  try {
    let remaining = entry.size;
    let position = entry.dataOffset;
    let crc = 0xffffffff;
    const chunks = collect ? [] : null;
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, entry.size)));
    while (remaining > 0) {
      const toRead = Math.min(remaining, buf.length);
      const { bytesRead } = await fh.read(buf, 0, toRead, position);
      if (bytesRead === 0) throw new SafeWriteError('ZIP_INVALID', `Unexpected EOF reading "${entry.path}".`);
      const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      crc = crc32Update(crc, slice);
      if (onChunk) await onChunk(slice);
      if (chunks) chunks.push(Buffer.from(slice));
      position += bytesRead;
      remaining -= bytesRead;
    }
    const actualCrc = crc32Finish(crc);
    if (actualCrc !== entry.crc) {
      throw new SafeWriteError('ZIP_CRC_MISMATCH', `CRC-32 mismatch for "${entry.path}" (expected ${entry.crc.toString(16)}, got ${actualCrc.toString(16)}).`);
    }
    return chunks ? Buffer.concat(chunks) : null;
  } finally {
    await fh.close();
  }
}
