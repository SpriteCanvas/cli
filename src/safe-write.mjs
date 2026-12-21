import { createHash, randomBytes } from 'node:crypto';
import { closeSync, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const ALLOWED_EXTENSIONS = new Set(['.png', '.json', '.tres', '.tscn', '.tsx', '.tmx', '.zip', '.txt', '.md', '.cs', '.gd']);
export const DEFAULT_ALLOWED_ORIGINS = ['https://spritecanvas.com'];
/** Supports full character packs up to 256 MiB (server MAX_DELIVERY_ARTIFACT_BYTES) via streaming I/O. */
export const MAX_DOWNLOAD_BYTES = 260 * 1024 * 1024;
/** Windows antivirus / editor / cloud-sync lock retry delays (~10s cumulative) for atomic rename. */
export const DEFAULT_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1500, 2500, 4500];
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WINDOWS_RESERVED_BASENAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

export class SafeWriteError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SafeWriteError';
    this.code = code;
  }
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Validates download URL against strict origin allowlist to prevent SSRF. */
export function assertAllowedDownloadUrl(rawUrl, allowedOrigins = DEFAULT_ALLOWED_ORIGINS) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SafeWriteError('INVALID_URL', 'Download URL is malformed.');
  }
  if (!allowedOrigins.includes(parsed.origin)) {
    throw new SafeWriteError('DISALLOWED_ORIGIN', `Download origin ${parsed.origin} is not allowed.`);
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new SafeWriteError('INSECURE_PROTOCOL', 'Only HTTPS download URLs are allowed.');
  }
  return parsed;
}

/** Rejects Windows reserved names, control characters, and trailing spaces/dots. */
export function assertSafePathSegment(segment, label = 'Path segment') {
  if (!segment || segment === '.' || segment === '..') {
    throw new SafeWriteError('PATH_TRAVERSAL', `${label} "${segment}" is forbidden.`);
  }
  if (/[\x00-\x1f<>:"|?*]/.test(segment)) {
    throw new SafeWriteError('INVALID_FILENAME', `${label} "${segment}" contains invalid characters.`);
  }
  if (segment.endsWith(' ') || segment.endsWith('.')) {
    throw new SafeWriteError('INVALID_FILENAME', `${label} "${segment}" cannot end with a space or dot.`);
  }
  const stem = segment.split('.')[0].toLowerCase();
  if (WINDOWS_RESERVED_BASENAMES.has(stem)) {
    throw new SafeWriteError('INVALID_FILENAME', `${label} "${segment}" uses a reserved system name.`);
  }
}

/**
 * Resolves a safe target path strictly inside `workspaceRoot`.
 * Rejects absolute paths, `..` traversal, symlinks / Windows junctions anywhere in the path,
 * disallowed extensions, reserved names, and existing target files unless `overwrite` is explicitly true.
 */
export function resolveSafeWorkspaceTarget(workspaceRoot, relativeDir, filename, options = {}) {
  if (!workspaceRoot || !existsSync(workspaceRoot)) {
    throw new SafeWriteError('INVALID_ROOT', 'Workspace root does not exist.');
  }
  const realRoot = realpathSync(workspaceRoot);
  const cleanName = basename(String(filename ?? '').trim());
  if (!cleanName || cleanName !== filename || cleanName.includes('..') || cleanName.includes('/') || cleanName.includes('\\')) {
    throw new SafeWriteError('INVALID_FILENAME', 'Filename must be a plain base name without path separators.');
  }
  assertSafePathSegment(cleanName, 'Filename');
  const allowedExts = options.allowedExtensions ?? ALLOWED_EXTENSIONS;
  const ext = extname(cleanName).toLowerCase();
  if (!allowedExts.has(ext)) {
    throw new SafeWriteError('DISALLOWED_EXTENSION', `Extension "${ext}" is not permitted.`);
  }

  const relDirStr = String(relativeDir ?? '.').trim() || '.';
  if (isAbsolute(relDirStr) || /^[a-zA-Z]:/.test(relDirStr)) {
    throw new SafeWriteError('PATH_TRAVERSAL', 'Target directory must be relative to the workspace root.');
  }
  const normalizedSegments = relDirStr.replace(/\\/g, '/').split('/').filter((s) => s.length > 0 && s !== '.');
  for (const seg of normalizedSegments) {
    if (seg === '..') {
      throw new SafeWriteError('PATH_TRAVERSAL', 'Parent directory traversal ("..") is forbidden.');
    }
    assertSafePathSegment(seg, 'Directory segment');
  }

  // Walk existing directory prefixes to reject symlinks / Windows junctions before creating anything
  let cursor = realRoot;
  for (const seg of normalizedSegments) {
    cursor = join(cursor, seg);
    if (existsSync(cursor)) {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new SafeWriteError('SYMLINK_FORBIDDEN', `Symbolic link or junction detected at "${seg}".`);
      }
      if (!st.isDirectory()) {
        throw new SafeWriteError('INVALID_TARGET_DIR', `Expected directory at "${seg}" but found a file.`);
      }
      const realCursor = realpathSync(cursor);
      const relCheck = relative(realRoot, realCursor);
      if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
        throw new SafeWriteError('SYMLINK_ESCAPE', 'Resolved path escapes the workspace root.');
      }
    }
  }

  const targetDir = resolve(realRoot, ...normalizedSegments);
  const relDirCheck = relative(realRoot, targetDir);
  if (relDirCheck.startsWith('..') || isAbsolute(relDirCheck)) {
    throw new SafeWriteError('PATH_TRAVERSAL', 'Target directory escapes the workspace root.');
  }

  const targetFile = join(targetDir, cleanName);
  if (existsSync(targetFile)) {
    const st = lstatSync(targetFile);
    if (st.isSymbolicLink()) {
      throw new SafeWriteError('SYMLINK_FORBIDDEN', 'Target file is a symbolic link.');
    }
    if (st.isDirectory()) {
      throw new SafeWriteError('INVALID_FILENAME', 'Target path is an existing directory.');
    }
    if (!options.overwrite) {
      throw new SafeWriteError('FILE_EXISTS', `Refusing to overwrite existing file: ${relative(realRoot, targetFile).split(sep).join('/')}`);
    }
  }

  return { realRoot, targetDir, targetFile };
}

/**
 * Resolves and validates an existing file or directory strictly inside `workspaceRoot` for READ access (B6).
 * Rejects absolute paths, `..` traversal, Windows reserved names, symlinks / junctions on any prefix or target,
 * and escapes verified via `realpathSync`.
 */
export function resolveSafeWorkspaceReadPath(
  workspaceRoot,
  relativePath,
  { allowDirectory = false, allowedExtensions = null } = {},
) {
  if (!workspaceRoot || !existsSync(workspaceRoot)) {
    throw new SafeWriteError('INVALID_ROOT', 'Workspace root does not exist.');
  }
  const realRoot = realpathSync(workspaceRoot);
  const raw = String(relativePath ?? '').trim();
  if (!raw) {
    throw new SafeWriteError('INVALID_PATH', 'Path must be a non-empty relative path inside the workspace.');
  }
  if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    throw new SafeWriteError('PATH_TRAVERSAL', `Path "${raw}" must be relative to the workspace root.`);
  }
  const segments = raw.replace(/\\/g, '/').split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.length === 0) {
    if (!allowDirectory) {
      throw new SafeWriteError('INVALID_PATH', 'Expected a file path inside the workspace.');
    }
    return { realRoot, targetPath: realRoot, isDirectory: true };
  }
  for (const seg of segments) {
    if (seg === '..') {
      throw new SafeWriteError('PATH_TRAVERSAL', 'Parent directory traversal ("..") is forbidden.');
    }
    assertSafePathSegment(seg, 'Path segment');
  }

  let cursor = realRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    if (!existsSync(cursor)) {
      throw new SafeWriteError('FILE_NOT_FOUND', `Path does not exist: ${relativePath}`);
    }
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new SafeWriteError('SYMLINK_FORBIDDEN', `Symbolic link or junction detected at "${seg}".`);
    }
    const realCursor = realpathSync(cursor);
    const relCheck = relative(realRoot, realCursor);
    if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
      throw new SafeWriteError('SYMLINK_ESCAPE', 'Resolved path escapes the workspace root.');
    }
  }

  const finalStat = lstatSync(cursor);
  if (finalStat.isDirectory()) {
    if (!allowDirectory) {
      throw new SafeWriteError('INVALID_PATH', `Expected a file at "${relativePath}" but found a directory.`);
    }
    return { realRoot, targetPath: cursor, isDirectory: true };
  }
  if (!finalStat.isFile()) {
    throw new SafeWriteError('INVALID_PATH', `Expected a regular file at "${relativePath}".`);
  }
  if (allowedExtensions) {
    const ext = extname(cursor).toLowerCase();
    if (!allowedExtensions.has(ext)) {
      throw new SafeWriteError('DISALLOWED_EXTENSION', `Extension "${ext}" is not permitted for "${relativePath}".`);
    }
  }
  return { realRoot, targetPath: cursor, isDirectory: false };
}

/**
 * Validates and ensures an internal workspace directory (such as `.spritecanvas/tmp`) without traversing symlinks (B6).
 */
export function resolveSafeInternalDir(workspaceRoot, ...subSegments) {
  if (!workspaceRoot || !existsSync(workspaceRoot)) {
    throw new SafeWriteError('INVALID_ROOT', 'Workspace root does not exist.');
  }
  const realRoot = realpathSync(workspaceRoot);
  let cursor = realRoot;
  for (const rawSeg of subSegments) {
    const parts = String(rawSeg ?? '').replace(/\\/g, '/').split('/').filter((s) => s.length > 0 && s !== '.');
    for (const seg of parts) {
      if (seg === '..') {
        throw new SafeWriteError('PATH_TRAVERSAL', 'Parent directory traversal ("..") is forbidden.');
      }
      assertSafePathSegment(seg, 'Internal directory segment');
      cursor = join(cursor, seg);
      if (existsSync(cursor)) {
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) {
          throw new SafeWriteError('SYMLINK_FORBIDDEN', `Symbolic link or junction detected at "${seg}".`);
        }
        if (!st.isDirectory()) {
          throw new SafeWriteError('INVALID_TARGET_DIR', `Expected directory at "${seg}" but found a file.`);
        }
        const realCursor = realpathSync(cursor);
        const relCheck = relative(realRoot, realCursor);
        if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
          throw new SafeWriteError('SYMLINK_ESCAPE', 'Resolved internal directory escapes the workspace root.');
        }
      } else {
        mkdirSync(cursor);
      }
    }
  }
  return { realRoot, dirPath: cursor };
}

/**
 * Atomically moves a prepared temporary file onto `targetFile` with Windows lock backoff retry.
 * NEVER uses unlink-then-rename fallback (protects Unity .meta GUIDs and Godot .import bindings).
 */
export async function atomicRenameWithRetry(tempFile, targetFile, options = {}) {
  const delays = options.retryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
  const doRename = options.renameImpl ?? renameSync;
  for (let attempt = 0; ; attempt += 1) {
    try {
      doRename(tempFile, targetFile);
      return;
    } catch (err) {
      const code = err?.code;
      if (code && RETRYABLE_RENAME_CODES.has(code) && attempt < delays.length) {
        await sleepMs(delays[attempt]);
        continue;
      }
      throw new SafeWriteError(
        code && RETRYABLE_RENAME_CODES.has(code) ? 'TARGET_LOCKED' : 'ATOMIC_RENAME_FAILED',
        `Could not atomically replace ${basename(targetFile)} (${code ?? 'UNKNOWN'}): ${err?.message ?? String(err)}`,
      );
    }
  }
}

/** Writes bytes atomically to a validated target file using a sibling temporary file + retry rename. */
export async function atomicWriteFile(targetFile, content, options = {}) {
  const absDir = dirname(targetFile);
  mkdirSync(absDir, { recursive: true });
  const tempFile = join(absDir, `.spritecanvas-tmp-${randomBytes(8).toString('hex')}`);
  try {
    writeFileSync(tempFile, content, { flag: 'wx', ...(options.mode !== undefined ? { mode: options.mode } : {}) });
    if (options.overwrite === false && existsSync(targetFile)) {
      throw new SafeWriteError('FILE_EXISTS', 'Target file appeared concurrently; refusing to overwrite.');
    }
    await atomicRenameWithRetry(tempFile, targetFile, options);
  } catch (err) {
    if (existsSync(tempFile)) {
      try { unlinkSync(tempFile); } catch { /* ignored */ }
    }
    throw err;
  }
}

async function fetchAllowlistedWithRedirects(initialUrl, allowedOrigins, fetchImpl, maxRedirects = 3) {
  let current = assertAllowedDownloadUrl(initialUrl, allowedOrigins).toString();
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetchImpl(current, { method: 'GET', redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) {
        throw new SafeWriteError('HTTP_ERROR', `Download redirect (${res.status}) missing Location header.`);
      }
      const nextUrl = new URL(location, current).toString();
      current = assertAllowedDownloadUrl(nextUrl, allowedOrigins).toString();
      continue;
    }
    return res;
  }
  throw new SafeWriteError('TOO_MANY_REDIRECTS', 'Download exceeded maximum allowed redirects.');
}

async function writeChunk(stream, chunk) {
  if (stream.write(chunk)) return;
  await new Promise((resolveWrite, rejectWrite) => {
    const onDrain = () => { cleanup(); resolveWrite(); };
    const onError = (err) => { cleanup(); rejectWrite(err); };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

async function closeStream(stream) {
  await new Promise((resolveClose, rejectClose) => {
    const onFinish = () => { cleanup(); resolveClose(); };
    const onError = (err) => { cleanup(); rejectClose(err); };
    const cleanup = () => {
      stream.off('finish', onFinish);
      stream.off('error', onError);
    };
    stream.once('finish', onFinish);
    stream.once('error', onError);
    stream.end();
  });
}

/**
 * Streams a download from an allowlisted URL directly to a local file while computing SHA-256
 * and enforcing a hard byte limit. Never buffers a 200 MiB archive in RAM.
 */
export async function streamDownloadToFile({
  url,
  destinationPath,
  expectedSha256,
  allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
  maxBytes = MAX_DOWNLOAD_BYTES,
  fetchImpl = globalThis.fetch,
  overwrite = true,
  retryDelaysMs,
  createWriteStreamImpl = createWriteStream,
}) {
  assertAllowedDownloadUrl(url, allowedOrigins);
  if (expectedSha256 !== undefined && expectedSha256 !== null && !/^[a-f0-9]{64}$/i.test(String(expectedSha256))) {
    throw new SafeWriteError('INVALID_SHA256', 'Expected SHA-256 must be a 64-character hex digest.');
  }

  const res = await fetchAllowlistedWithRedirects(url, allowedOrigins, fetchImpl);
  if (!res.ok) {
    throw new SafeWriteError('HTTP_ERROR', `Download failed with HTTP ${res.status}.`);
  }
  const contentLength = Number(res.headers?.get?.('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try { await res.body?.cancel?.(); } catch { /* ignored */ }
    throw new SafeWriteError('FILE_TOO_LARGE', `Download exceeds maximum allowed size (${maxBytes} bytes).`);
  }

  const absDir = dirname(destinationPath);
  mkdirSync(absDir, { recursive: true });
  const tempFile = join(absDir, `.spritecanvas-dl-${randomBytes(8).toString('hex')}`);
  const hash = createHash('sha256');
  let totalBytes = 0;

  // Open FD synchronously with 'wx' so async stream open can NEVER race ahead of cleanup unlink (B9)
  let fd = openSync(tempFile, 'wx');
  const out = createWriteStreamImpl(tempFile, { fd, autoClose: true });
  fd = -1;
  const outClosed = new Promise((resolveClosed) => out.once('close', resolveClosed));
  const outError = new Promise((_, reject) => out.once('error', reject));
  outError.catch(() => undefined);
  try {
    try {
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        let readerDone = false;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              readerDone = true;
              break;
            }
            if (!value || value.byteLength === 0) continue;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              await reader.cancel().catch(() => undefined);
              readerDone = true;
              throw new SafeWriteError('FILE_TOO_LARGE', `Download exceeded maximum allowed size (${maxBytes} bytes).`);
            }
            hash.update(value);
            await Promise.race([writeChunk(out, value), outError]);
          }
        } catch (readOrWriteErr) {
          if (!readerDone) {
            await reader.cancel().catch(() => undefined);
          }
          throw readOrWriteErr;
        } finally {
          reader.releaseLock();
        }
      } else {
        const bytes = new Uint8Array(await res.arrayBuffer());
        totalBytes = bytes.byteLength;
        if (totalBytes > maxBytes) {
          throw new SafeWriteError('FILE_TOO_LARGE', `Download exceeded maximum allowed size (${maxBytes} bytes).`);
        }
        hash.update(bytes);
        await Promise.race([writeChunk(out, bytes), outError]);
      }
      await Promise.race([closeStream(out), outError]);
      await outClosed;
    } catch (streamErr) {
      out.destroy();
      await outClosed.catch(() => undefined);
      throw streamErr;
    }

    const actualSha256 = hash.digest('hex');
    if (expectedSha256 && actualSha256 !== String(expectedSha256).toLowerCase()) {
      throw new SafeWriteError('SHA256_MISMATCH', `SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}.`);
    }
    if (!overwrite && existsSync(destinationPath)) {
      throw new SafeWriteError('FILE_EXISTS', 'Target file appeared concurrently; refusing to overwrite.');
    }
    await atomicRenameWithRetry(tempFile, destinationPath, { retryDelaysMs });
    return { byte_size: totalBytes, sha256: actualSha256 };
  } catch (err) {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignored */ }
    }
    if (!out.closed) {
      out.destroy();
      await outClosed.catch(() => undefined);
    }
    if (existsSync(tempFile)) {
      try { unlinkSync(tempFile); } catch { /* ignored */ }
    }
    throw err;
  }
}

/**
 * Downloads an asset from an allowed SpriteCanvas signed URL and writes it atomically inside `workspaceRoot`.
 * Streams to disk so large archives up to 220 MiB never blow Node heap memory.
 */
export async function downloadAndSaveAsset({
  workspaceRoot,
  url,
  targetDir,
  filename,
  expectedSha256,
  overwrite = false,
  allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
  maxBytes = MAX_DOWNLOAD_BYTES,
  fetchImpl = globalThis.fetch,
  retryDelaysMs,
}) {
  assertAllowedDownloadUrl(url, allowedOrigins);
  const { realRoot, targetFile } = resolveSafeWorkspaceTarget(workspaceRoot, targetDir, filename, { overwrite });
  const result = await streamDownloadToFile({
    url,
    destinationPath: targetFile,
    expectedSha256,
    allowedOrigins,
    maxBytes,
    fetchImpl,
    overwrite,
    retryDelaysMs,
  });

  return {
    saved_path: relative(realRoot, targetFile).split(sep).join('/'),
    byte_size: result.byte_size,
    sha256: result.sha256,
  };
}
