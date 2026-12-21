import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFile } from './safe-write.mjs';

export const DEFAULT_ORIGIN = 'https://spritecanvas.com';
const API_KEY_PATTERN = /^sc_[A-Za-z0-9_-]{43}$/;

export function resolveConfigDir(env = process.env) {
  if (env.SPRITECANVAS_CONFIG_DIR && env.SPRITECANVAS_CONFIG_DIR.trim()) {
    return env.SPRITECANVAS_CONFIG_DIR.trim();
  }
  return join(homedir(), '.config', 'spritecanvas');
}

export function credentialsPath(env = process.env) {
  return join(resolveConfigDir(env), 'credentials.json');
}

export function validateApiKeyFormat(raw) {
  return API_KEY_PATTERN.test(String(raw ?? '').trim());
}

export function normalizeOrigin(raw) {
  const input = String(raw ?? DEFAULT_ORIGIN).trim() || DEFAULT_ORIGIN;
  const parsed = new URL(input);
  if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(`Refusing insecure SpriteCanvas origin "${parsed.origin}". Use https://.`);
  }
  return parsed.origin;
}

/** Reads saved credentials file without printing secrets. Returns null if absent. */
export function readStoredCredentials(env = process.env) {
  const file = credentialsPath(env);
  if (!existsSync(file)) return null;
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || typeof raw.api_key !== 'string') return null;
  return {
    origin: typeof raw.origin === 'string' ? normalizeOrigin(raw.origin) : DEFAULT_ORIGIN,
    api_key: raw.api_key.trim(),
    workspace_id: typeof raw.workspace_id === 'string' ? raw.workspace_id : null,
    project_id: typeof raw.project_id === 'string' ? raw.project_id : null,
    saved_at: typeof raw.saved_at === 'string' ? raw.saved_at : null,
  };
}

/**
 * Resolves active API key & origin from CLI flag -> env var (when allowed) -> credentials.json.
 * B7:
 * - Binds stored credentials strictly to their saved origin BEFORE any network request is made.
 * - When `allowEnvKey === false` (local stdio MCP), ignores plaintext `SPRITECANVAS_API_KEY` env var
 *   so MCP config files never store or transmit plaintext secrets.
 */
export function resolveCredentials(options = {}, env = process.env) {
  const allowEnvKey = options.allowEnvKey !== false;
  const stored = readStoredCredentials(env);
  const explicitOriginRaw = options.origin ?? env.SPRITECANVAS_ORIGIN ?? null;
  const explicitOrigin = explicitOriginRaw ? normalizeOrigin(explicitOriginRaw) : null;

  const flagKey = options.apiKey ? String(options.apiKey).trim() : '';
  const envKey = allowEnvKey && env.SPRITECANVAS_API_KEY ? String(env.SPRITECANVAS_API_KEY).trim() : '';
  const fileKey = stored?.api_key ? String(stored.api_key).trim() : '';

  const apiKey = flagKey || envKey || fileKey;
  const source = flagKey ? 'flag' : envKey ? 'env' : 'file';

  if (!apiKey) {
    const hint = allowEnvKey
      ? 'No SpriteCanvas API key configured. Run `spritecanvas login` in your terminal or set SPRITECANVAS_API_KEY.'
      : 'No saved SpriteCanvas credentials found at ~/.config/spritecanvas/credentials.json. Run `spritecanvas login` in a terminal first (local MCP does not read plaintext SPRITECANVAS_API_KEY env vars).';
    const err = new Error(hint);
    err.code = 'CREDENTIALS_MISSING';
    throw err;
  }

  // B7: Never send a credentials.json API key to a different origin than the one it was logged into!
  if (source === 'file' && explicitOrigin && stored?.origin && explicitOrigin !== stored.origin) {
    const err = new Error(
      `Requested origin "${explicitOrigin}" does not match saved credentials origin "${stored.origin}". Run \`spritecanvas login --origin ${explicitOrigin}\` first.`,
    );
    err.code = 'CREDENTIALS_ORIGIN_MISMATCH';
    throw err;
  }

  // B4: Never leak an env/flag API key to a stale credentials.json origin!
  // Stored origin applies ONLY when the key itself came from credentials.json.
  const origin = explicitOrigin ?? (source === 'file' ? stored?.origin : null) ?? DEFAULT_ORIGIN;
  return {
    origin,
    apiKey,
    source,
    workspaceId: source === 'file' ? (stored?.workspace_id ?? null) : null,
    projectId: source === 'file' ? (stored?.project_id ?? null) : null,
  };
}

/** Saves credentials to ~/.config/spritecanvas/credentials.json with owner-only permissions (0600). */
export async function saveCredentials({ origin, apiKey, workspaceId, projectId }, env = process.env) {
  const dir = resolveConfigDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = credentialsPath(env);
  const payload = {
    schema_version: 1,
    origin: normalizeOrigin(origin),
    api_key: String(apiKey).trim(),
    workspace_id: workspaceId ?? null,
    project_id: projectId ?? null,
    saved_at: new Date().toISOString(),
  };
  await atomicWriteFile(file, `${JSON.stringify(payload, null, 2)}\n`, { overwrite: true, mode: 0o600 });
  let permissionMode = '0600';
  let aclWarning = null;
  if (process.platform === 'win32') {
    permissionMode = 'user-profile';
    try {
      const user = userInfo().username;
      if (user) {
        execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:(R,W)`], { stdio: 'ignore', windowsHide: true });
        permissionMode = 'windows-user-acl';
      } else {
        aclWarning = 'Could not resolve current Windows username; skipped icacls owner-only ACL restriction.';
      }
    } catch (err) {
      aclWarning = `Windows icacls failed (${err?.code ?? err?.message ?? 'unknown'}); credentials rely on user-profile directory permissions.`;
    }
  } else {
    try {
      chmodSync(dir, 0o700);
      chmodSync(file, 0o600);
      permissionMode = (statSync(file).mode & 0o777).toString(8);
    } catch (err) {
      aclWarning = `chmod 0600 failed (${err?.code ?? err?.message ?? 'unknown'}).`;
    }
  }
  return {
    path: file,
    origin: payload.origin,
    workspace_id: payload.workspace_id,
    project_id: payload.project_id,
    mode: permissionMode,
    ...(aclWarning ? { acl_warning: aclWarning } : {}),
  };
}

export function maskApiKey(key) {
  const trimmed = String(key ?? '').trim();
  if (trimmed.length <= 10) return 'sc_***';
  return `${trimmed.slice(0, 7)}...${trimmed.slice(-4)}`;
}
