import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { SafeWriteError, atomicWriteFile, resolveSafeWorkspaceTarget } from './safe-write.mjs';

export const STATE_RELATIVE_DIR = '.spritecanvas';
export const STATE_FILENAME = 'state.json';

/** Tracks lock tokens currently held by this live process so same-process waiters never steal an active lock. */
const ACTIVE_LOCK_TOKENS = new Set();

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function inspectLockState(lockPath, staleMs) {
  const st = statSync(lockPath);
  const ageMs = Date.now() - st.mtimeMs;
  let info = null;
  let parseError = false;
  try {
    info = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch {
    parseError = true;
  }

  if (info && typeof info === 'object') {
    const token = typeof info.token === 'string' ? info.token : null;
    if (token && ACTIVE_LOCK_TOKENS.has(token)) {
      return { stale: false, token };
    }
    if (typeof info.pid === 'number') {
      if (info.pid !== process.pid) {
        // Live external owner keeps exclusivity even beyond staleMs; only reclaim once owner exits (R2-B3)
        return { stale: !isProcessAlive(info.pid), token };
      }
      // Same PID but token not in ACTIVE_LOCK_TOKENS -> leftover from a recycled PID / prior test fixture
      return { stale: ageMs > staleMs, token };
    }
  }
  // Corrupt or unreadable lock file is reclaimed only after staleMs (allows brief write window)
  return { stale: parseError ? ageMs > staleMs : ageMs > staleMs, token: null };
}

/**
 * Serialized stale-lock reclamation using a short-lived `.reclaim` mutex so two waiters racing
 * can NEVER unlink a fresh lock acquired by a third process between check and unlink (R2-B3).
 */
function tryReclaimStaleLock(lockPath, expectedToken, staleMs) {
  const reclaimPath = `${lockPath}.reclaim`;
  let fd = -1;
  try {
    fd = openSync(reclaimPath, 'wx');
  } catch (err) {
    if (err?.code === 'EEXIST') {
      try {
        if (Date.now() - statSync(reclaimPath).mtimeMs > 5_000) unlinkSync(reclaimPath);
      } catch { /* ignored */ }
    }
    return false;
  }
  try {
    closeSync(fd);
    fd = -1;
    const current = inspectLockState(lockPath, staleMs);
    if (!current.stale) return false;
    if (expectedToken && current.token && current.token !== expectedToken) return false;
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignored */ }
    }
    try { unlinkSync(reclaimPath); } catch { /* ignored */ }
  }
}

/**
 * Cross-process advisory lock using exclusive `O_CREAT | O_EXCL` (`wx`) lock files (B4 / R2-B3).
 * - Renews lock mtime via background heartbeat while held so long exports (>10 min) never expire.
 * - Never steals a lock held by a live owner PID (or live same-process token).
 * - Reclaims locks whose external owner exited, or corrupt locks older than `staleMs`, under `.reclaim` serialization.
 */
export async function withFileLock(
  lockPath,
  fn,
  { timeoutMs = 15_000, staleMs = 120_000, pollMs = 25, heartbeatMs } = {},
) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${Date.now()}:${randomBytes(6).toString('hex')}`;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, created_at: Date.now(), token }));
      } finally {
        closeSync(fd);
      }
      ACTIVE_LOCK_TOKENS.add(token);
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const state = inspectLockState(lockPath, staleMs);
        if (state.stale && tryReclaimStaleLock(lockPath, state.token, staleMs)) {
          continue;
        }
      } catch { /* lock disappeared between EEXIST and stat */ }
      if (Date.now() >= deadline) {
        throw new SafeWriteError('LOCK_TIMEOUT', `Timed out waiting for lock "${lockPath}". Another spritecanvas command may still be running.`);
      }
      await sleepMs(pollMs);
    }
  }

  const renewEvery = heartbeatMs ?? Math.max(50, Math.min(30_000, Math.floor(staleMs / 3)));
  const heartbeat = setInterval(() => {
    try {
      const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (cur?.token === token) {
        const now = new Date();
        utimesSync(lockPath, now, now);
      }
    } catch { /* ignored */ }
  }, renewEvery);
  heartbeat.unref?.();

  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    ACTIVE_LOCK_TOKENS.delete(token);
    try {
      const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (cur?.token === token) unlinkSync(lockPath);
    } catch { /* never blindly unlink another process's lock */ }
  }
}

/** Canonical JSON with sorted object keys for cross-run deterministic hashing. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** Derives a valid RFC-compatible deterministic UUID v8 from an arbitrary string seed. */
export function deterministicUuid(seed) {
  const hex = createHash('sha256').update(String(seed)).digest('hex').slice(0, 32).split('');
  hex[12] = '8';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/**
 * Computes a deterministic request_id incorporating EVERY semantic animation input (Plan M2):
 * project_id, character_id, baseline_version_id, action, direction, duration_seconds, quality, loop, description.
 * Transport retries reuse the exact same request_id; changing any parameter generates a distinct key.
 */
export function buildAnimationRequestId({
  projectId,
  characterId,
  baselineVersionId,
  action,
  direction = 'east',
  durationSeconds = 5,
  quality = 'standard',
  loop,
  description = '',
  attempt = 0,
}) {
  const attemptNum = Number.isInteger(attempt) && attempt > 0 ? attempt : 0;
  const payload = canonicalJson({
    v: 1,
    kind: 'animate_character',
    project_id: String(projectId),
    character_id: String(characterId),
    baseline_version_id: String(baselineVersionId ?? ''),
    action: String(action).trim().toLowerCase(),
    direction: String(direction).trim().toLowerCase(),
    duration_seconds: Number(durationSeconds),
    quality: String(quality),
    loop: Boolean(loop),
    description: String(description ?? '').trim(),
    ...(attemptNum > 0 ? { attempt: attemptNum } : {}),
  });
  return `sc-anim-${createHash('sha256').update(payload).digest('hex').slice(0, 32)}`;
}

export function createEmptyState(scope = {}) {
  return {
    schema_version: 1,
    origin: scope.origin ?? null,
    workspace_id: scope.workspaceId ?? null,
    project_id: scope.projectId ?? null,
    updated_at: new Date().toISOString(),
    next_job_seq: 0,
    characters: {},
    jobs: {},
    export_dirs: {},
    pack_deliveries: {},
    unity_importer_path: null,
  };
}

export function stateFilePath(projectRoot) {
  return join(resolve(projectRoot), STATE_RELATIVE_DIR, STATE_FILENAME);
}

export function stateLockPath(projectRoot) {
  return join(resolve(projectRoot), STATE_RELATIVE_DIR, 'state.lock');
}

export function readProjectState(projectRoot) {
  const file = stateFilePath(projectRoot);
  if (!existsSync(file)) return createEmptyState();
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object') return createEmptyState();
  return {
    schema_version: 1,
    origin: parsed.origin ?? null,
    workspace_id: parsed.workspace_id ?? null,
    project_id: parsed.project_id ?? null,
    updated_at: parsed.updated_at ?? new Date().toISOString(),
    next_job_seq: Number.isInteger(parsed.next_job_seq) && parsed.next_job_seq >= 0 ? parsed.next_job_seq : 0,
    characters: parsed.characters && typeof parsed.characters === 'object' ? parsed.characters : {},
    jobs: parsed.jobs && typeof parsed.jobs === 'object' ? parsed.jobs : {},
    export_dirs: parsed.export_dirs && typeof parsed.export_dirs === 'object' ? parsed.export_dirs : {},
    pack_deliveries: parsed.pack_deliveries && typeof parsed.pack_deliveries === 'object' ? parsed.pack_deliveries : {},
    unity_importer_path: typeof parsed.unity_importer_path === 'string' && parsed.unity_importer_path.trim() ? parsed.unity_importer_path.trim() : null,
  };
}

/** Verifies saved state scope matches current credentials (N3: prevents cross-project mixing). */
export function assertStateScopeMatches(state, { origin, workspaceId, projectId }) {
  if (state.origin && origin && state.origin !== origin) {
    throw new SafeWriteError('STATE_SCOPE_MISMATCH', `Local .spritecanvas/state.json belongs to origin "${state.origin}", not "${origin}".`);
  }
  if (state.workspace_id && workspaceId && state.workspace_id !== workspaceId) {
    throw new SafeWriteError('STATE_SCOPE_MISMATCH', `Local .spritecanvas/state.json belongs to workspace "${state.workspace_id}", not "${workspaceId}".`);
  }
  if (state.project_id && projectId && state.project_id !== projectId) {
    throw new SafeWriteError('STATE_SCOPE_MISMATCH', `Local .spritecanvas/state.json belongs to project "${state.project_id}", not "${projectId}".`);
  }
}

export async function writeProjectState(projectRoot, state) {
  const { targetFile } = resolveSafeWorkspaceTarget(projectRoot, STATE_RELATIVE_DIR, STATE_FILENAME, { overwrite: true });
  const next = {
    ...state,
    schema_version: 1,
    updated_at: new Date().toISOString(),
  };
  await atomicWriteFile(targetFile, `${JSON.stringify(next, null, 2)}\n`, { overwrite: true });
  return targetFile;
}

/**
 * Serialized read-modify-write update on `.spritecanvas/state.json` (B4).
 * Re-reads fresh state inside the cross-process file lock so concurrent `sync` and `run` never clobber each other's updates.
 */
export async function mutateProjectState(projectRoot, mutator, lockOptions = {}) {
  resolveSafeWorkspaceTarget(projectRoot, STATE_RELATIVE_DIR, STATE_FILENAME, { overwrite: true });
  return withFileLock(stateLockPath(projectRoot), async () => {
    const fresh = readProjectState(projectRoot);
    const result = await mutator(fresh);
    await writeProjectState(projectRoot, fresh);
    return { state: fresh, result };
  }, lockOptions);
}

export function findCharacterInState(state, selector) {
  const needle = String(selector ?? '').trim();
  if (!needle) return null;
  const entries = Object.values(state.characters ?? {});
  return entries.find((c) => c.character_id === needle)
    ?? entries.find((c) => c.file_sha256 === needle)
    ?? entries.find((c) => c.name?.toLowerCase() === needle.toLowerCase())
    ?? entries.find((c) => c.source_file === needle)
    ?? null;
}
