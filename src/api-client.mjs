import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { deterministicUuid } from './state.mjs';

const MAX_UPLOAD_BASELINE_BYTES = 8 * 1024 * 1024;
const MIN_UPLOAD_BASELINE_DIMENSION = 256;
const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function inferHttpStatusFromCode(code) {
  switch (String(code ?? '')) {
    case 'EXPORT_FORMAT_PAID':
    case 'EXPORT_LIMIT':
    case 'INSUFFICIENT_CREDITS':
      return 402;
    case 'RATE_LIMITED':
    case 'API_KEY_CONCURRENCY_LIMIT':
    case 'API_KEY_DAILY_CREDIT_CAP':
    case 'API_KEY_TOTAL_CREDIT_CAP':
      return 429;
    case 'INVALID_API_KEY':
    case 'UNAUTHENTICATED':
      return 401;
    case 'API_KEY_READ_ONLY':
    case 'API_KEY_SCOPE_MISMATCH':
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'INVALID_ARGUMENTS':
    case 'INVALID_REQUEST':
    case 'PRICE_EXCEEDS_MAX_CREDITS':
      return 400;
    default:
      return 409;
  }
}

function parseRetryAfterSeconds(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('retry-after');
  if (!raw) return null;
  const secs = Number(String(raw).trim());
  if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const diff = Math.ceil((dateMs - Date.now()) / 1000);
    return diff > 0 ? diff : null;
  }
  return null;
}

/**
 * Zero-dependency image dimension reader for PNG (IHDR) and WebP (VP8X / VP8L / VP8 ).
 * Used to catch <256px baselines locally BEFORE POST /uploads or POST /characters (B8).
 */
export function readImageDimensions(bytes, mimeType) {
  if (!(bytes instanceof Uint8Array)) return null;
  if (mimeType === 'image/png') {
    if (
      bytes.byteLength >= 24
      && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
    ) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width > 0 && height > 0) return { width, height };
    }
    return null;
  }
  if (mimeType === 'image/webp' && bytes.byteLength >= 30) {
    const fourCC = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (fourCC === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (fourCC === 'VP8L' && bytes[20] === 0x2f) {
      const bits = (bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)) >>> 0;
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    } else if (fourCC === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
      const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
  }
  return null;
}

export class ApiClientError extends Error {
  constructor(code, message, status = 0, details = null) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function detectImageMime(bytes, filename = '') {
  if (bytes.byteLength >= 8 && PNG_SIG.every((b, i) => bytes[i] === b)) {
    return 'image/png';
  }
  if (
    bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  const ext = extname(filename).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg' || (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) {
    throw new ApiClientError(
      'UNSUPPORTED_IMAGE_FORMAT',
      `JPEG file "${basename(filename)}" is not accepted by /uploads (server accepts PNG or WebP). Convert it to PNG first so transparency and crisp edges are preserved.`,
      400,
    );
  }
  throw new ApiClientError('UNSUPPORTED_IMAGE_FORMAT', `Unsupported image file "${basename(filename)}". Provide a valid PNG or WebP image.`, 400);
}

export function deriveCharacterName(filePath, explicitName) {
  if (explicitName && String(explicitName).trim()) return String(explicitName).trim().slice(0, 160);
  const base = basename(filePath, extname(filePath)).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (base || 'Character').slice(0, 160);
}

export function createSpriteCanvasClient({ origin, apiKey, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS }) {
  const baseOrigin = new URL(origin).origin;
  let rpcId = 0;

  async function fetchWithTimeout(url, init) {
    const effectiveInit = (timeoutMs > 0 && typeof AbortSignal?.timeout === 'function' && !init.signal)
      ? { ...init, signal: AbortSignal.timeout(timeoutMs) }
      : init;
    try {
      return await fetchImpl(url, effectiveInit);
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new ApiClientError('REQUEST_TIMEOUT', `Request to ${url} timed out after ${timeoutMs}ms.`, 408);
      }
      throw err;
    }
  }

  async function requestJson(method, path, { body, headers = {}, rawBody } = {}) {
    const url = `${baseOrigin}${path}`;
    const reqHeaders = {
      Authorization: `Bearer ${apiKey}`,
      ...headers,
    };
    const init = { method, headers: reqHeaders };
    if (rawBody !== undefined) {
      init.body = rawBody;
    } else if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetchWithTimeout(url, init);
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    if (!res.ok) {
      const code = parsed?.error?.code ?? `HTTP_${res.status}`;
      const message = parsed?.error?.message ?? (text || `Request ${method} ${path} failed with HTTP ${res.status}.`);
      const retryAfter = parseRetryAfterSeconds(res.headers);
      const details = retryAfter !== null
        ? { ...(parsed && typeof parsed === 'object' ? parsed : {}), retry_after_seconds: retryAfter }
        : parsed;
      throw new ApiClientError(code, message, res.status, details);
    }
    return parsed;
  }

  /** Calls a remote SpriteCanvas MCP tool over Streamable HTTP (opt-in ?tools=core supported). */
  async function callMcpTool(name, args = {}, { coreOnly = true } = {}) {
    rpcId += 1;
    const path = coreOnly ? '/api/mcp?tools=core' : '/api/mcp';
    const res = await fetchWithTimeout(`${baseOrigin}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    if (!res.ok) {
      const code = parsed?.error?.code ?? `HTTP_${res.status}`;
      const message = parsed?.error?.message ?? (text || `MCP call ${name} failed with HTTP ${res.status}.`);
      const retryAfter = parseRetryAfterSeconds(res.headers);
      const details = retryAfter !== null
        ? { ...(parsed && typeof parsed === 'object' ? parsed : {}), retry_after_seconds: retryAfter }
        : parsed;
      throw new ApiClientError(code, message, res.status, details);
    }
    if (parsed?.error) {
      throw new ApiClientError(String(parsed.error.code ?? 'MCP_RPC_ERROR'), String(parsed.error.message ?? 'MCP RPC error.'), res.status, parsed.error);
    }
    const result = parsed?.result;
    if (result?.isError) {
      const msg = result?.content?.[0]?.text ?? `MCP tool "${name}" failed.`;
      const match = String(msg).match(/^([A-Z0-9_]+):\s*(.*)$/s);
      const scErr = result?.structuredContent?.error;
      const code = typeof scErr?.code === 'string' && scErr.code ? scErr.code : (match ? match[1] : 'MCP_TOOL_ERROR');
      const message = typeof scErr?.message === 'string' && scErr.message ? scErr.message : (match ? match[2] : msg);
      const status = Number.isInteger(scErr?.status) ? scErr.status : inferHttpStatusFromCode(code);
      const retryAfter = Number.isFinite(scErr?.retry_after_seconds)
        ? Number(scErr.retry_after_seconds)
        : parseRetryAfterSeconds(res.headers);
      const details = retryAfter !== null
        ? { ...(result && typeof result === 'object' ? result : {}), retry_after_seconds: retryAfter }
        : result;
      throw new ApiClientError(code, message, status, details);
    }
    if (result?.structuredContent && typeof result.structuredContent === 'object') {
      return result.structuredContent;
    }
    const rawText = result?.content?.[0]?.text;
    if (typeof rawText === 'string') {
      try { return JSON.parse(rawText); } catch { return { text: rawText }; }
    }
    return result ?? {};
  }

  async function getAccount() {
    return callMcpTool('get_account', {});
  }

  async function readExportAllowance(workspaceId) {
    return requestJson('GET', `/api/data/workspaces/${encodeURIComponent(workspaceId)}/export-allowance`);
  }

  async function listCharacters(characterId) {
    return callMcpTool('list_characters', characterId ? { character_id: characterId } : {});
  }

  /**
   * Resolves a character's design baseline version using the exact same priority as server `animate_character` (B2):
   * 1) `baseline` pointer in GET /assets/:id/pointers (survives `idle/east` adoption being updated by export),
   * 2) fallback to `idle/east` adoption (or first adoption) when no baseline pointer exists yet.
   */
  async function readBaselineVersionId(scope, characterId) {
    const projBase = `/api/data/workspaces/${encodeURIComponent(scope.workspaceId)}/projects/${encodeURIComponent(scope.projectId)}`;
    const pointersRes = await requestJson('GET', `${projBase}/assets/${encodeURIComponent(characterId)}/pointers`);
    const pointers = Array.isArray(pointersRes?.pointers) ? pointersRes.pointers : [];
    const baseline = pointers.find((p) => p?.pointer_type === 'baseline' && typeof p?.version_id === 'string');
    if (baseline) return baseline.version_id;
    const adoptionsRes = await requestJson('GET', `${projBase}/assets/${encodeURIComponent(characterId)}/adoptions`);
    const adoptions = Array.isArray(adoptionsRes?.adoptions) ? adoptionsRes.adoptions : [];
    const idleEast = adoptions.find((a) => a.action_id === 'idle' && a.direction === 'east') ?? adoptions[0];
    return typeof idleEast?.version_id === 'string' ? idleEast.version_id : null;
  }

  /**
   * Uploads a local PNG/WebP reference image via the full 3-step upload protocol,
   * creates a deterministic character, attaches it as uploaded baseline, and adopts idle/east.
   */
  async function uploadBaselineCharacter(scope, { filePath, name, description, style }) {
    const bytes = new Uint8Array(readFileSync(filePath));
    if (bytes.byteLength === 0) {
      throw new ApiClientError('EMPTY_FILE', `File "${basename(filePath)}" is empty.`, 400);
    }
    if (bytes.byteLength > MAX_UPLOAD_BASELINE_BYTES) {
      throw new ApiClientError('UPLOADED_BASELINE_TOO_LARGE', `File "${basename(filePath)}" exceeds the 8 MB uploaded baseline limit (${bytes.byteLength} bytes).`, 400);
    }
    const filename = basename(filePath);
    const mimeType = detectImageMime(bytes, filename);
    // B8: Reject images below the 256px server minimum locally BEFORE creating an upload session or orphan empty character!
    const dims = readImageDimensions(bytes, mimeType);
    if (dims && (dims.width < MIN_UPLOAD_BASELINE_DIMENSION || dims.height < MIN_UPLOAD_BASELINE_DIMENSION)) {
      throw new ApiClientError(
        'UPLOADED_BASELINE_TOO_SMALL',
        `Image "${filename}" is ${dims.width}x${dims.height}px, below SpriteCanvas's ${MIN_UPLOAD_BASELINE_DIMENSION}px minimum side length. Upscale it (nearest-neighbor for pixel art) to at least ${MIN_UPLOAD_BASELINE_DIMENSION}x${MIN_UPLOAD_BASELINE_DIMENSION} before uploading.`,
        400,
        { width: dims.width, height: dims.height, min_dimension: MIN_UPLOAD_BASELINE_DIMENSION },
      );
    }
    const fileSha256 = createHash('sha256').update(bytes).digest('hex');
    const charName = deriveCharacterName(filePath, name);
    const charDescription = (description && String(description).trim())
      ? String(description).trim()
      : `2D game character "${charName}" uploaded from local baseline ${filename}.`;

    const projBase = `/api/data/workspaces/${encodeURIComponent(scope.workspaceId)}/projects/${encodeURIComponent(scope.projectId)}`;
    const uploadKey = deterministicUuid(`sc:upload:${scope.workspaceId}:${scope.projectId}:${fileSha256}:${filename}`);
    const charKey = deterministicUuid(`sc:char:${scope.workspaceId}:${scope.projectId}:${fileSha256}:${charName.toLowerCase()}`);

    // Step 1: Create or replay upload session
    const createdUpload = await requestJson('POST', `${projBase}/uploads`, {
      body: {
        mode: 'single',
        idempotency_key: uploadKey,
        byte_length: bytes.byteLength,
        sha256: fileSha256,
        mime_type: mimeType,
        filename,
      },
    });
    const upload = createdUpload.upload;
    if (!upload?.upload_id) {
      throw new ApiClientError('UPLOAD_SESSION_INVALID', 'Server did not return a valid upload_id.');
    }

    // Step 2 & 3: PUT bytes with x-upload-token + POST /complete (skip if already uploaded on replay)
    if (upload.state !== 'uploaded') {
      if (!upload.upload_token) {
        throw new ApiClientError('UPLOAD_TOKEN_MISSING', 'Server did not return an upload_token for a pending upload session.');
      }
      const uploadPath = upload.upload_url.startsWith('/') ? upload.upload_url : new URL(upload.upload_url).pathname;
      await requestJson('PUT', uploadPath, {
        headers: {
          'x-upload-token': upload.upload_token,
          'Content-Type': mimeType,
          'Content-Length': String(bytes.byteLength),
        },
        rawBody: bytes,
      });
      await requestJson('POST', `${projBase}/uploads/${encodeURIComponent(upload.upload_id)}/complete`, {
        headers: { 'x-upload-token': upload.upload_token },
      });
    }

    // Step 4: Create character with deterministic idempotency_key
    const charBody = {
      name: charName,
      description: charDescription,
      ...(style ? { style: String(style).trim() } : {}),
      viewpoint: 'side',
      direction: 'east',
      constraints: { preserve_parts: [], text: '' },
      idempotency_key: charKey,
    };
    const createdChar = await requestJson('POST', `${projBase}/characters`, { body: charBody });
    const characterId = createdChar?.character?.id;
    if (!characterId) {
      throw new ApiClientError('CHARACTER_CREATE_INVALID', 'Server did not return character.id.');
    }

    // Step 5: Attach uploaded baseline image (captures backdrop_status + flatten_task_id)
    const baseline = await requestJson('POST', `${projBase}/characters/${encodeURIComponent(characterId)}/uploaded-baselines`, {
      body: { file_id: upload.upload_id },
    });
    const baselineVersionId = baseline?.version?.id;
    if (!baselineVersionId) {
      throw new ApiClientError('BASELINE_ATTACH_INVALID', 'Server did not return baseline version.id.');
    }

    // Step 6: Adopt baseline at idle/east. On REVISION_CONFLICT, only treat matching version_id as idempotent;
    // NEVER force-overwrite a different user-adopted design (B5).
    const adoptPayload = {
      character_id: characterId,
      action_id: 'idle',
      direction: 'east',
      version_id: baselineVersionId,
      expected_revision: 0,
    };
    try {
      await requestJson('PUT', `${projBase}/assets/${encodeURIComponent(characterId)}/adoptions`, { body: adoptPayload });
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'REVISION_CONFLICT') {
        const existing = await requestJson('GET', `${projBase}/assets/${encodeURIComponent(characterId)}/adoptions`);
        const current = (existing?.adoptions ?? []).find((a) => a.action_id === 'idle' && a.direction === 'east');
        if (!current || current.version_id !== baselineVersionId) {
          throw new ApiClientError(
            'ADOPTION_CONFLICT',
            `Character "${charName}" already has a different adopted design at idle/east (revision ${current?.revision ?? 'unknown'}). Refusing to overwrite the existing user selection.`,
            409,
            { character_id: characterId, current_version_id: current?.version_id ?? null, uploaded_version_id: baselineVersionId },
          );
        }
      } else {
        throw err;
      }
    }

    return {
      character_id: characterId,
      name: charName,
      baseline_version_id: baselineVersionId,
      file_id: upload.upload_id,
      file_sha256: fileSha256,
      width: baseline.version.width ?? null,
      height: baseline.version.height ?? null,
      backdrop_status: baseline.backdrop_status ?? 'not_required',
      flatten_task_id: baseline.flatten_task_id ?? null,
    };
  }

  return {
    origin: baseOrigin,
    requestJson,
    callMcpTool,
    getAccount,
    readExportAllowance,
    listCharacters,
    readBaselineVersionId,
    uploadBaselineCharacter,
  };
}
