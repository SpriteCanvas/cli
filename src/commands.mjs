import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { ApiClientError, createSpriteCanvasClient, deriveCharacterName } from './api-client.mjs';
import {
  DEFAULT_ORIGIN,
  maskApiKey,
  normalizeOrigin,
  resolveConfigDir,
  resolveCredentials,
  saveCredentials,
  validateApiKeyFormat,
} from './credentials.mjs';
import { inspectCharacterDirectoryOwner, slugifyCharacterFolder, syncGodotCharacterPack } from './godot-sync.mjs';
import { installUnityImporter, runUnityBatchImport, syncConvertedCharacterPack } from './engine-sync.mjs';
import {
  SafeWriteError,
  resolveSafeInternalDir,
  resolveSafeWorkspaceReadPath,
  resolveSafeWorkspaceTarget,
  streamDownloadToFile,
} from './safe-write.mjs';
import {
  assertStateScopeMatches,
  buildAnimationRequestId,
  findCharacterInState,
  mutateProjectState,
  readProjectState,
  withFileLock,
} from './state.mjs';

// Matches packages/domain/src/animation-actions.ts EXACTLY (hurt, NOT hit — B12)
const BUILTIN_LOOP_DEFAULTS = new Map([
  ['idle', true],
  ['walk', true],
  ['run', true],
  ['jump', false],
  ['attack', false],
  ['hurt', false],
  ['death', false],
]);

const VALID_DIRECTIONS = new Set(['east', 'west', 'north', 'south', 'northeast', 'northwest', 'southeast', 'southwest']);
const VALID_DURATIONS = new Set([3, 5, 10]);
const VALID_QUALITIES = new Set(['standard', 'high']);
const UPLOAD_EXTENSIONS = new Set(['.png', '.webp']);
const SUPPORTED_ENGINES = new Set(['godot4', 'unity', 'phaser', 'pixi']);
const DEFAULT_OUT_DIR_BY_ENGINE = {
  godot4: 'assets/sprites',
  unity: 'Assets/Sprites',
  phaser: 'public/assets/phaser',
  pixi: 'public/assets/pixi',
};
const MAX_DISAMBIGUATION_ATTEMPTS = 64;
const MAX_ACTION_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 2000;
const DEFINITIVE_PRECOMMIT_REJECTIONS = new Set([
  'PRICE_EXCEEDS_MAX_CREDITS',
  'API_KEY_CONCURRENCY_LIMIT',
  'API_KEY_DAILY_CREDIT_CAP',
  'API_KEY_TOTAL_CREDIT_CAP',
  'INSUFFICIENT_CREDITS',
  'INVALID_ARGUMENTS',
  'DESCRIPTION_REQUIRED',
  'NO_DESIGN_ADOPTED',
  'NOT_FOUND',
  'API_KEY_READ_ONLY',
  'INVALID_API_KEY',
  'SCOPE_MISMATCH',
]);

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function resolveExportAllowance(client, account) {
  if (account?.export_allowance && typeof account.export_allowance.character_pack_eligible === 'boolean') {
    return account.export_allowance;
  }
  if (!account?.workspace_id || typeof client.readExportAllowance !== 'function') return null;
  try {
    const raw = await client.readExportAllowance(account.workspace_id);
    if (raw && typeof raw.unlimited === 'boolean') {
      return {
        character_pack_eligible: Boolean(raw.unlimited),
        unlimited: Boolean(raw.unlimited),
        free_monthly_limit: typeof raw.limit === 'number' ? raw.limit : null,
        free_monthly_used: typeof raw.used === 'number' ? raw.used : null,
        free_monthly_remaining: typeof raw.remaining === 'number' ? raw.remaining : null,
        resets_at: typeof raw.resets_at === 'string' ? raw.resets_at : null,
      };
    }
  } catch { /* older server or unit mock without REST /export-allowance */ }
  return null;
}

function formatExportEligibility(allowance) {
  if (!allowance) return null;
  return {
    character_pack_eligible: Boolean(allowance.character_pack_eligible),
    unlimited: Boolean(allowance.unlimited),
    free_monthly_limit: allowance.free_monthly_limit ?? null,
    free_monthly_used: allowance.free_monthly_used ?? null,
    free_monthly_remaining: allowance.free_monthly_remaining ?? null,
    resets_at: allowance.resets_at ?? null,
    note: allowance.character_pack_eligible
      ? 'Paid workspace: unlimited whole-character ZIP pack exports enabled for CLI engine sync.'
      : 'Free workspace: single-animation PNG+JSON export is available in the web app or remote MCP, while CLI `spritecanvas export` (whole-character ZIP pack) requires any credit pack or paid plan.',
  };
}

function resolveLoop(action, explicitLoop) {
  const normalized = String(action).trim().toLowerCase();
  const isBuiltin = BUILTIN_LOOP_DEFAULTS.has(normalized);
  if (typeof explicitLoop === 'boolean') return { loop: explicitLoop, isBuiltin, warning: null };
  if (isBuiltin) {
    return { loop: BUILTIN_LOOP_DEFAULTS.get(normalized), isBuiltin: true, warning: null };
  }
  return {
    loop: false,
    isBuiltin: false,
    warning: `Custom action "${action}" omitted explicit "loop"; defaulted to false. Set "loop": true or false explicitly in your manifest.`,
  };
}

function animationCreditCost(quality, durationSeconds, prices) {
  const unit5s = prices?.animation_per_5_seconds?.[quality];
  if (typeof unit5s !== 'number' || !Number.isFinite(unit5s)) {
    throw new ApiClientError('PRICE_UNAVAILABLE', `Animation quality "${quality}" is not available on this account.`, 400);
  }
  if (quality === 'high' && durationSeconds < 5) {
    throw new ApiClientError('INVALID_MANIFEST', `High quality supports 5s or 10s animations (got ${durationSeconds}s). Use standard quality for 3s short loops.`, 400);
  }
  if (durationSeconds === 3) return Math.round(unit5s / 2);
  if (durationSeconds === 5) return unit5s;
  if (durationSeconds === 10) return unit5s * 2;
  throw new ApiClientError('INVALID_MANIFEST', `Unsupported duration_seconds "${durationSeconds}". Allowed: 3, 5, 10.`, 400);
}

function collectUploadFiles(projectRoot, targetPath) {
  // B6: Confine all local upload reads strictly inside projectRoot (rejects absolute paths, `..`, symlinks/junctions)
  // Allow detectImageMime() to emit friendly PNG/WebP guidance for single files like .jpg while still sandboxing path!
  const resolved = resolveSafeWorkspaceReadPath(projectRoot, targetPath, {
    allowDirectory: true,
    allowedExtensions: null,
  });
  if (!resolved.isDirectory) return [resolved.targetPath];
  const entries = readdirSync(resolved.targetPath, { withFileTypes: true })
    .filter((d) => !d.isDirectory() && UPLOAD_EXTENSIONS.has(extname(d.name).toLowerCase()))
    .map((d) => {
      const childRel = relative(resolved.realRoot, join(resolved.targetPath, d.name)).split(sep).join('/');
      return resolveSafeWorkspaceReadPath(projectRoot, childRel, {
        allowDirectory: false,
        allowedExtensions: UPLOAD_EXTENSIONS,
      }).targetPath;
    })
    .sort((a, b) => a.localeCompare(b));
  if (!entries.length) {
    throw new SafeWriteError('NO_IMAGES_FOUND', `No PNG or WebP images found in "${targetPath}".`);
  }
  return entries;
}

export function loadManifest(manifestPath, projectRoot) {
  let abs;
  try {
    abs = resolveSafeWorkspaceReadPath(projectRoot, manifestPath, {
      allowDirectory: false,
      allowedExtensions: new Set(['.json']),
    }).targetPath;
  } catch (err) {
    if (err instanceof SafeWriteError && err.code === 'FILE_NOT_FOUND') {
      throw new ApiClientError('MANIFEST_NOT_FOUND', `Manifest file not found: ${manifestPath}`, 400);
    }
    throw err;
  }
  const parsed = JSON.parse(readFileSync(abs, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.characters) || parsed.characters.length === 0) {
    throw new ApiClientError('INVALID_MANIFEST', 'Manifest must be a JSON object with a non-empty "characters" array.', 400);
  }
  const defaults = parsed.defaults && typeof parsed.defaults === 'object' ? parsed.defaults : {};
  const normalizedCharacters = parsed.characters.map((ch, idx) => {
    if (!ch || typeof ch !== 'object') {
      throw new ApiClientError('INVALID_MANIFEST', `characters[${idx}] must be an object.`, 400);
    }
    if (!Array.isArray(ch.animations) || ch.animations.length === 0) {
      throw new ApiClientError('INVALID_MANIFEST', `characters[${idx}] must define a non-empty "animations" array.`, 400);
    }
    const animations = ch.animations.map((a, aIdx) => {
      if (!a || typeof a !== 'object' || typeof a.action !== 'string' || !a.action.trim()) {
        throw new ApiClientError('INVALID_MANIFEST', `characters[${idx}].animations[${aIdx}] requires a non-empty "action".`, 400);
      }
      const action = a.action.trim().toLowerCase();
      if (action.length > MAX_ACTION_LENGTH) {
        throw new ApiClientError('INVALID_MANIFEST', `Action "${action.slice(0, 32)}..." exceeds ${MAX_ACTION_LENGTH} characters.`, 400);
      }
      const direction = String(a.direction ?? ch.direction ?? defaults.direction ?? 'east').trim().toLowerCase();
      if (!VALID_DIRECTIONS.has(direction)) {
        throw new ApiClientError('INVALID_MANIFEST', `Invalid direction "${direction}" on action "${action}".`, 400);
      }
      const durationSeconds = Number(a.duration_seconds ?? ch.duration_seconds ?? defaults.duration_seconds ?? 5);
      if (!VALID_DURATIONS.has(durationSeconds)) {
        throw new ApiClientError('INVALID_MANIFEST', `Invalid duration_seconds "${durationSeconds}" on action "${action}". Allowed: 3, 5, 10.`, 400);
      }
      const quality = String(a.quality ?? ch.quality ?? defaults.quality ?? 'standard').trim().toLowerCase();
      if (!VALID_QUALITIES.has(quality)) {
        throw new ApiClientError('INVALID_MANIFEST', `Invalid quality "${quality}" on action "${action}". Allowed: standard, high.`, 400);
      }
      const description = typeof a.description === 'string' ? a.description.trim() : '';
      if (description.length > MAX_DESCRIPTION_LENGTH) {
        throw new ApiClientError('INVALID_MANIFEST', `Description for action "${action}" exceeds ${MAX_DESCRIPTION_LENGTH} characters (got ${description.length}).`, 400);
      }
      const { loop, isBuiltin, warning } = resolveLoop(action, a.loop);
      return {
        action,
        is_builtin: isBuiltin,
        direction,
        duration_seconds: durationSeconds,
        quality,
        loop,
        loop_warning: warning,
        description,
      };
    });
    return {
      source: typeof ch.source === 'string' ? ch.source : null,
      name: typeof ch.name === 'string' ? ch.name.trim() : null,
      character_id: typeof ch.character_id === 'string' ? ch.character_id.trim() : null,
      baseline_version_id: typeof ch.baseline_version_id === 'string' ? ch.baseline_version_id.trim() : null,
      animations,
    };
  });
  return { characters: normalizedCharacters };
}

/** 1. `spritecanvas login` — verifies key via MCP `get_account` (never hits /api/data/workspaces) and saves 0600 / user-ACL credentials. */
export async function commandLogin({
  apiKey,
  origin = DEFAULT_ORIGIN,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  const cleanKey = String(apiKey ?? '').trim();
  if (!cleanKey) {
    throw new ApiClientError('API_KEY_REQUIRED', 'An API key is required for login.', 400);
  }
  const cleanOrigin = normalizeOrigin(origin);
  if (!validateApiKeyFormat(cleanKey) && cleanOrigin === DEFAULT_ORIGIN) {
    throw new ApiClientError('INVALID_API_KEY_FORMAT', 'API key must start with "sc_" and be 46 characters long.', 400);
  }
  const client = createSpriteCanvasClient({ origin: cleanOrigin, apiKey: cleanKey, fetchImpl });
  const account = await client.getAccount();
  if (!account?.workspace_id || !account?.project_id) {
    throw new ApiClientError('ACCOUNT_SCOPE_MISSING', 'Server did not return workspace_id and project_id from get_account.');
  }
  const saved = await saveCredentials({
    origin: cleanOrigin,
    apiKey: cleanKey,
    workspaceId: account.workspace_id,
    projectId: account.project_id,
  }, env);
  return {
    ok: true,
    origin: cleanOrigin,
    credentials_path: saved.path,
    credentials_mode: saved.mode,
    ...(saved.acl_warning ? { credentials_acl_warning: saved.acl_warning } : {}),
    key_preview: maskApiKey(cleanKey),
    workspace_id: account.workspace_id,
    project_id: account.project_id,
    credits: account.credits ?? null,
    api_key_limits: account.api_key_limits ?? null,
    prices: account.prices ?? null,
  };
}

/** 2. `spritecanvas upload <path-or-dir>` — deduplicates by SHA-256, runs 3-step upload + create + baseline + adopt, updates state under lock. */
export async function commandUpload({
  targetPath,
  projectRoot = process.cwd(),
  name,
  description,
  style,
  origin,
  apiKey,
  allowEnvKey = true,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  // B6: Validate read path boundaries BEFORE any network calls or credential usage
  const files = collectUploadFiles(projectRoot, targetPath);
  if (files.length > 1 && name) {
    throw new ApiClientError('INVALID_OPTION', '--name can only be used when uploading a single image file.', 400);
  }

  const creds = resolveCredentials({ origin, apiKey, allowEnvKey }, env);
  const client = createSpriteCanvasClient({ origin: creds.origin, apiKey: creds.apiKey, fetchImpl });
  const account = await client.getAccount();
  const scope = { workspaceId: account.workspace_id, projectId: account.project_id };

  const initial = readProjectState(projectRoot);
  assertStateScopeMatches(initial, { origin: creds.origin, workspaceId: scope.workspaceId, projectId: scope.projectId });

  const uploaded = [];
  for (const absFile of files) {
    const raw = readFileSync(absFile);
    const sha = createHash('sha256').update(raw).digest('hex');
    const relSource = relative(resolve(projectRoot), absFile).split(sep).join('/');
    const current = readProjectState(projectRoot);
    const existing = current.characters[sha];
    if (existing && existing.workspace_id === scope.workspaceId && existing.project_id === scope.projectId && existing.character_id) {
      uploaded.push({ ...existing, source_file: relSource, deduplicated: true });
      continue;
    }
    const res = await client.uploadBaselineCharacter(scope, {
      filePath: absFile,
      name: files.length === 1 ? name : undefined,
      description,
      style,
    });
    const record = {
      ...res,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      source_file: relSource,
      uploaded_at: new Date().toISOString(),
    };
    await mutateProjectState(projectRoot, (fresh) => {
      assertStateScopeMatches(fresh, { origin: creds.origin, workspaceId: scope.workspaceId, projectId: scope.projectId });
      fresh.origin = creds.origin;
      fresh.workspace_id = scope.workspaceId;
      fresh.project_id = scope.projectId;
      fresh.characters[sha] = record;
    });
    uploaded.push({ ...record, deduplicated: false });
  }

  return {
    workspace_id: scope.workspaceId,
    project_id: scope.projectId,
    uploaded_count: uploaded.filter((u) => !u.deduplicated).length,
    deduplicated_count: uploaded.filter((u) => u.deduplicated).length,
    characters: uploaded,
  };
}

/** 3. `spritecanvas estimate <manifest.json>` — zero-cost dry-run quoting exact credits, duration, skips, warnings, and cap checks. */
export async function commandEstimate({
  manifestPath,
  projectRoot = process.cwd(),
  origin,
  apiKey,
  allowEnvKey = true,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  const manifest = loadManifest(manifestPath, projectRoot);
  const creds = resolveCredentials({ origin, apiKey, allowEnvKey }, env);
  const client = createSpriteCanvasClient({ origin: creds.origin, apiKey: creds.apiKey, fetchImpl });
  const state = readProjectState(projectRoot);
  const account = await client.getAccount();
  const scope = { workspaceId: account.workspace_id, projectId: account.project_id };
  assertStateScopeMatches(state, { origin: creds.origin, workspaceId: scope.workspaceId, projectId: scope.projectId });

  const listRes = await client.listCharacters();
  const remoteChars = Array.isArray(listRes?.characters) ? listRes.characters : [];
  const adoptionsCache = new Map();
  const baselineCache = new Map();

  const items = [];
  const warnings = [];
  const blockers = [];
  const seenReqIds = new Set();
  let plannedCredits = 0;
  let plannedStandardCredits = 0;
  let plannedHighCredits = 0;
  let skippedExisting = 0;
  let unresolvedCharacters = 0;

  for (const ch of manifest.characters) {
    let charId = ch.character_id;
    let baselineVersionId = ch.baseline_version_id;
    let charName = ch.name;
    let sourceChangedError = false;

    // R2-B7 + B6: Validate ch.source strictly inside projectRoot whenever provided — EVEN if ch.character_id is also specified!
    if (ch.source) {
      let absSource = null;
      try {
        absSource = resolveSafeWorkspaceReadPath(projectRoot, ch.source, {
          allowDirectory: false,
          allowedExtensions: UPLOAD_EXTENSIONS,
        }).targetPath;
      } catch (readErr) {
        if (readErr instanceof SafeWriteError && readErr.code === 'FILE_NOT_FOUND') {
          sourceChangedError = true;
          blockers.push(`Source image "${ch.source}" does not exist on disk.`);
        } else {
          throw readErr; // PATH_TRAVERSAL / SYMLINK_FORBIDDEN / DISALLOWED_EXTENSION fail immediately
        }
      }
      if (absSource) {
        const sha = createHash('sha256').update(readFileSync(absSource)).digest('hex');
        const fromState = state.characters[sha];
        if (charId) {
          if (!fromState || fromState.character_id !== charId) {
            sourceChangedError = true;
            blockers.push(`File "${ch.source}" does not match uploaded baseline for character "${charId}" (SHA-256 mismatch or not uploaded). Run \`spritecanvas upload ${ch.source}\` first.`);
          } else {
            charName = charName ?? fromState.name;
          }
        } else if (fromState) {
          charId = fromState.character_id;
          charName = charName ?? fromState.name;
        } else {
          // B12: NEVER fall back to an older character record at the same path when file content changed!
          const staleByPath = Object.values(state.characters).find((c) => c.source_file === ch.source.replace(/\\/g, '/'));
          if (staleByPath) {
            sourceChangedError = true;
            blockers.push(`File "${ch.source}" changed since last upload (SHA-256 mismatch). Run \`spritecanvas upload ${ch.source}\` first.`);
          }
        }
      }
    }
    if (!charId && !sourceChangedError && !ch.source && charName) {
      const lower = charName.toLowerCase();
      const localMatches = [];
      const seenLocalIds = new Set();
      for (const rec of Object.values(state.characters ?? {})) {
        if (rec?.character_id && String(rec.name ?? '').toLowerCase() === lower && !seenLocalIds.has(rec.character_id)) {
          seenLocalIds.add(rec.character_id);
          localMatches.push(rec);
        }
      }
      if (localMatches.length > 1) {
        sourceChangedError = true;
        blockers.push(`Multiple local characters match name "${charName}" (${localMatches.map((r) => r.character_id).join(', ')}). Specify "character_id" explicitly in the manifest.`);
      } else if (localMatches.length === 1) {
        charId = localMatches[0].character_id;
      } else {
        const remoteMatches = remoteChars.filter((r) => String(r.name ?? '').toLowerCase() === lower);
        if (remoteMatches.length > 1) {
          sourceChangedError = true;
          blockers.push(`Multiple remote characters are named "${charName}" (${remoteMatches.map((r) => r.character_id).join(', ')}). Specify "character_id" explicitly in the manifest.`);
        } else if (remoteMatches.length === 1) {
          charId = remoteMatches[0].character_id;
        }
      }
    }
    if (!charName && ch.source) charName = deriveCharacterName(ch.source);
    if (!charId && !sourceChangedError) {
      unresolvedCharacters += 1;
      warnings.push(`Character "${charName ?? ch.source ?? 'unnamed'}" is not uploaded yet. Run \`spritecanvas upload\` first.`);
    }

    let adoptedSlots = new Set();
    if (charId) {
      // R2-B2 + R2-B7: ALWAYS query server-authoritative baseline so web design edits (A -> B) never drift from local cache,
      // block explicit mismatched baseline_version_id, and block characters that have NO adopted design yet!
      if (!baselineCache.has(charId)) {
        baselineCache.set(charId, await client.readBaselineVersionId(scope, charId));
      }
      const serverBaseline = baselineCache.get(charId) ?? null;
      if (!serverBaseline) {
        blockers.push(`Character "${charName ?? charId}" has no adopted design baseline on the server. Upload a baseline or run choose_design first.`);
      } else if (ch.baseline_version_id && ch.baseline_version_id !== serverBaseline) {
        blockers.push(`Explicit baseline_version_id "${ch.baseline_version_id}" does not match server baseline "${serverBaseline}" for character "${charName ?? charId}".`);
      }
      baselineVersionId = serverBaseline;

      if (!adoptionsCache.has(charId)) {
        const detail = await client.listCharacters(charId);
        const adopted = Array.isArray(detail?.adopted) ? detail.adopted : [];
        adoptionsCache.set(charId, adopted);
      }
      const adopted = adoptionsCache.get(charId);
      adoptedSlots = new Set(adopted.map((a) => `${a.action}:${a.direction}`));
    }

    for (const anim of ch.animations) {
      if (anim.loop_warning) warnings.push(anim.loop_warning);
      // B12: Enforce custom action description upfront (matches mcp-studio.ts:904)
      if (!anim.is_builtin && !anim.description) {
        blockers.push(`Custom action "${anim.action}" is not a built-in action (idle, walk, run, jump, attack, hurt, death) and requires a non-empty "description".`);
      }
      const unitCredits = animationCreditCost(anim.quality, anim.duration_seconds, account.prices);
      const baseReqId = charId
        ? buildAnimationRequestId({
            projectId: account.project_id,
            characterId: charId,
            baselineVersionId: baselineVersionId ?? '',
            action: anim.action,
            direction: anim.direction,
            durationSeconds: anim.duration_seconds,
            quality: anim.quality,
            loop: anim.loop,
            description: anim.description,
            attempt: 0,
          })
        : null;

      // N1: Detect duplicate animation entries inside the same manifest
      if (baseReqId) {
        if (seenReqIds.has(baseReqId)) {
          blockers.push(`Duplicate animation entry in manifest for "${charName ?? charId}" (${anim.action}/${anim.direction}). Remove duplicate entries.`);
          continue;
        }
        seenReqIds.add(baseReqId);
      }

      // B2 + R2-B2: Collect ALL semantic matches for this authoritative baseline (including retries across attempts)
      const semanticMatches = [];
      const seenMatchReqIds = new Set();
      if (baseReqId && state.jobs[baseReqId]) {
        semanticMatches.push(state.jobs[baseReqId]);
        seenMatchReqIds.add(baseReqId);
      }
      if (charId && baselineVersionId) {
        for (const j of Object.values(state.jobs)) {
          if (seenMatchReqIds.has(j.request_id)) continue;
          if (
            j.character_id === charId
            && j.baseline_version_id === baselineVersionId
            && j.action === anim.action
            && j.direction === anim.direction
            && j.duration_seconds === anim.duration_seconds
            && j.quality === anim.quality
            && Boolean(j.loop) === Boolean(anim.loop)
            && String(j.description ?? '') === anim.description
          ) {
            semanticMatches.push(j);
            seenMatchReqIds.add(j.request_id);
          }
        }
      }

      const succeededJob = semanticMatches.find((j) => j.status === 'succeeded' || j.status === 'partially_succeeded') ?? null;
      const submittingJob = semanticMatches.find((j) => j.status === 'submitting' && !j.job_id) ?? null;
      const inFlightJob = semanticMatches.find((j) => j.job_id && !j.terminal) ?? null;
      const failedJobs = semanticMatches.filter((j) => j.status === 'failed' || j.status === 'canceled');

      const slotKey = `${anim.action}:${anim.direction}`;

      // B2 + B3 + B12 + R2-B1:
      // - Skip when a matching attempt succeeded.
      // - Probe unknown `submitting` with max_credits=0 (NEVER bump attempt on submitting or in-flight!).
      // - When all previous attempts ended terminal `failed` or `canceled`, auto-bump `attempt` to mint a fresh deterministic request_id (`retry_failed`)!
      let status = 'will_submit';
      let credits = unitCredits;
      let attempt = 0;
      let reqId = baseReqId;
      let previousFailedJobId = null;

      if (succeededJob) {
        status = 'skip_existing';
        credits = 0;
        reqId = succeededJob.request_id;
        attempt = Number.isInteger(succeededJob.attempt) ? succeededJob.attempt : 0;
        skippedExisting += 1;
      } else if (submittingJob) {
        status = 'recover_pending';
        credits = 0;
        reqId = submittingJob.request_id;
        attempt = Number.isInteger(submittingJob.attempt) ? submittingJob.attempt : 0;
        warnings.push(`Pending submission for "${charName ?? charId}" (${anim.action}/${anim.direction}) will first be probed with max_credits=0; if never received by the server, submitting fresh requires ${unitCredits} credits within --max-credits.`);
      } else if (inFlightJob) {
        status = 'resume_in_flight';
        credits = 0;
        reqId = inFlightJob.request_id;
        attempt = Number.isInteger(inFlightJob.attempt) ? inFlightJob.attempt : 0;
      } else if (failedJobs.length > 0 && charId) {
        const sortedFailed = [...failedJobs].sort((a, b) => {
          const aAtt = Number.isInteger(a.attempt) ? a.attempt : 0;
          const bAtt = Number.isInteger(b.attempt) ? b.attempt : 0;
          if (bAtt !== aAtt) return bAtt - aAtt;
          return submissionOrderCompare(b, a);
        });
        const latestFailed = sortedFailed[0];
        const maxAttempt = Math.max(0, ...failedJobs.map((j) => (Number.isInteger(j.attempt) ? j.attempt : 0)));
        attempt = maxAttempt + 1;
        reqId = buildAnimationRequestId({
          projectId: account.project_id,
          characterId: charId,
          baselineVersionId: baselineVersionId ?? '',
          action: anim.action,
          direction: anim.direction,
          durationSeconds: anim.duration_seconds,
          quality: anim.quality,
          loop: anim.loop,
          description: anim.description,
          attempt,
        });
        status = 'retry_failed';
        previousFailedJobId = latestFailed?.job_id ?? null;
        warnings.push(`Previous attempt for "${charName ?? charId}" (${anim.action}/${anim.direction}) ended as "${latestFailed?.status ?? 'failed'}"; running will submit a fresh attempt (#${attempt + 1}) with a new request_id costing ${unitCredits} credits.`);
        plannedCredits += unitCredits;
        if (anim.quality === 'high') plannedHighCredits += unitCredits;
        else plannedStandardCredits += unitCredits;
      } else {
        if (anim.action !== 'idle' && adoptedSlots.has(slotKey)) {
          warnings.push(`Slot ${anim.action}/${anim.direction} on "${charName ?? charId}" already has an adopted animation; submitting with new parameters will generate a new version.`);
        }
        plannedCredits += unitCredits;
        if (anim.quality === 'high') plannedHighCredits += unitCredits;
        else plannedStandardCredits += unitCredits;
      }

      items.push({
        character_id: charId,
        character_name: charName ?? ch.source ?? charId,
        baseline_version_id: baselineVersionId,
        action: anim.action,
        direction: anim.direction,
        duration_seconds: anim.duration_seconds,
        quality: anim.quality,
        loop: anim.loop,
        description: anim.description,
        request_id: reqId,
        attempt,
        ...(previousFailedJobId ? { previous_failed_job_id: previousFailedJobId } : {}),
        status,
        unit_credits: unitCredits,
        credits,
      });
    }
  }

  const exportAllowance = await resolveExportAllowance(client, account);
  const exportEligibility = formatExportEligibility(exportAllowance);
  if (exportEligibility && !exportEligibility.character_pack_eligible) {
    warnings.push(exportEligibility.note);
  }

  const creditsInfo = account.credits ?? null;
  const limits = account.api_key_limits ?? null;
  if (unresolvedCharacters > 0) {
    blockers.push(`${unresolvedCharacters} character(s) have no character_id yet; upload them before running.`);
  }
  if (creditsInfo) {
    if (plannedHighCredits > creditsInfo.paid) {
      blockers.push(`High-quality items need ${plannedHighCredits} paid credits, but only ${creditsInfo.paid} paid credits are available.`);
    }
    if (plannedCredits > creditsInfo.total) {
      blockers.push(`Total planned cost (${plannedCredits} credits) exceeds available balance (${creditsInfo.total} credits).`);
    }
  }
  if (limits) {
    const dailyRem = typeof limits.daily_credits_remaining === 'number' ? limits.daily_credits_remaining : null;
    const totalRem = typeof limits.key_total_credit_limit === 'number'
      ? Math.max(0, limits.key_total_credit_limit - Number(limits.key_total_credits_used ?? 0))
      : null;
    if (dailyRem !== null && plannedCredits > dailyRem) {
      blockers.push(`Planned cost (${plannedCredits}) exceeds remaining 24h API credit cap (${dailyRem}).`);
    }
    if (totalRem !== null && plannedCredits > totalRem) {
      blockers.push(`Planned cost (${plannedCredits}) exceeds remaining key lifetime cap (${totalRem}).`);
    }
    const maxConc = typeof limits.max_concurrent_jobs === 'number' ? limits.max_concurrent_jobs : null;
    const submitCount = items.filter((i) => i.status === 'will_submit' || i.status === 'retry_failed').length;
    if (maxConc !== null && submitCount > maxConc) {
      warnings.push(`Batch has ${submitCount} new jobs but API concurrency cap is ${maxConc}; run will submit up to capacity and you can resume after \`spritecanvas sync --wait\`.`);
    }
  }

  // N10: Estimated wall-clock duration based on clip lengths and effective concurrency
  const toSubmit = items.filter((i) => i.status === 'will_submit' || i.status === 'retry_failed');
  const effectiveConc = Math.max(1, Number(limits?.execution_concurrency_cap ?? limits?.max_concurrent_jobs ?? 2));
  const rawSeconds = toSubmit.reduce((sum, i) => sum + (i.duration_seconds >= 10 ? 210 : 120), 0);
  const estimatedDurationSeconds = toSubmit.length ? Math.ceil(rawSeconds / Math.min(effectiveConc, toSubmit.length)) : 0;

  return {
    workspace_id: account.workspace_id,
    project_id: account.project_id,
    planned_credits: plannedCredits,
    planned_standard_credits: plannedStandardCredits,
    planned_high_credits: plannedHighCredits,
    jobs_to_submit: toSubmit.length,
    jobs_to_retry: items.filter((i) => i.status === 'retry_failed').length,
    jobs_to_recover: items.filter((i) => i.status === 'recover_pending').length,
    jobs_in_flight: items.filter((i) => i.status === 'resume_in_flight').length,
    skipped_existing: skippedExisting,
    estimated_duration_seconds: estimatedDurationSeconds,
    credits: creditsInfo,
    api_key_limits: limits,
    ...(exportEligibility ? { export_eligibility: exportEligibility } : {}),
    warnings,
    blockers,
    can_run: blockers.length === 0,
    items,
  };
}

/** 4. `spritecanvas run <manifest.json> --max-credits <N>` — server-enforced max_credits cap + pre-submit intent persistence + locked state updates. */
export async function commandRun({
  manifestPath,
  maxCredits,
  projectRoot = process.cwd(),
  origin,
  apiKey,
  allowEnvKey = true,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  if (typeof maxCredits !== 'number' || !Number.isSafeInteger(maxCredits) || maxCredits < 0) {
    throw new ApiClientError('MAX_CREDITS_REQUIRED', 'Provide an explicit non-negative integer --max-credits <N> budget cap before running.', 400);
  }
  const budgetCap = maxCredits;
  const estimate = await commandEstimate({ manifestPath, projectRoot, origin, apiKey, allowEnvKey, env, fetchImpl });
  if (estimate.blockers.length > 0) {
    throw new ApiClientError('ESTIMATE_BLOCKED', estimate.blockers.join(' '), 409, estimate);
  }
  if (estimate.planned_credits > budgetCap) {
    throw new ApiClientError(
      'MAX_CREDITS_EXCEEDED',
      `Planned cost (${estimate.planned_credits} credits) exceeds --max-credits ${budgetCap}. Zero jobs were submitted.`,
      400,
      estimate,
    );
  }

  const creds = resolveCredentials({ origin, apiKey, allowEnvKey }, env);
  const client = createSpriteCanvasClient({ origin: creds.origin, apiKey: creds.apiKey, fetchImpl });

  // N2: Submit `high` quality jobs before `standard` so standard jobs never consume expiring paid credit lots needed by high
  const orderedItems = [
    ...estimate.items.filter((i) => i.quality === 'high'),
    ...estimate.items.filter((i) => i.quality !== 'high'),
  ];

  const submitted = [];
  const skipped = [];
  let creditsReserved = 0;
  let partialStopReason = null;
  let remainingCount = 0;

  for (let idx = 0; idx < orderedItems.length; idx += 1) {
    const item = orderedItems[idx];
    if (item.status === 'skip_existing') {
      skipped.push({ request_id: item.request_id, character_id: item.character_id, action: item.action, reason: 'already_completed' });
      continue;
    }
    if (item.status === 'resume_in_flight') {
      const latest = readProjectState(projectRoot);
      skipped.push({ request_id: item.request_id, character_id: item.character_id, action: item.action, job_id: latest.jobs[item.request_id]?.job_id, reason: 'already_in_flight' });
      continue;
    }

    const isRecovery = item.status === 'recover_pending';
    let recoveredExisting = false;
    const baseAnimateArgs = {
      character_id: item.character_id,
      action: item.action,
      direction: item.direction,
      duration_seconds: item.duration_seconds,
      quality: item.quality,
      loop: item.loop,
      ...(item.description ? { description: item.description } : {}),
      request_id: item.request_id,
    };

    const persistSubmittingIntent = async () => {
      await mutateProjectState(projectRoot, (fresh) => {
        assertStateScopeMatches(fresh, { origin: creds.origin, workspaceId: estimate.workspace_id, projectId: estimate.project_id });
        fresh.origin = creds.origin;
        fresh.workspace_id = estimate.workspace_id;
        fresh.project_id = estimate.project_id;
        if (!fresh.jobs[item.request_id]) {
          fresh.next_job_seq = (Number(fresh.next_job_seq) || 0) + 1;
          const nowIso = new Date().toISOString();
          fresh.jobs[item.request_id] = {
            request_id: item.request_id,
            attempt: Number.isInteger(item.attempt) ? item.attempt : 0,
            created_seq: fresh.next_job_seq,
            created_at: nowIso,
            character_id: item.character_id,
            character_name: item.character_name,
            baseline_version_id: item.baseline_version_id,
            action: item.action,
            direction: item.direction,
            duration_seconds: item.duration_seconds,
            quality: item.quality,
            loop: item.loop,
            description: item.description,
            job_id: null,
            status: 'submitting',
            terminal: false,
            outputs_synced: false,
            credits_reserved: 0,
            replayed: false,
            video_version_id: null,
            export_status: 'pending',
            export_signature: null,
            export_delivery_id: null,
            exported_version_id: null,
            resume_token: null,
            quality_findings: [],
            last_error: null,
            updated_at: nowIso,
          };
        }
      });
    };

    const clearUncommittedSubmitting = async () => {
      await mutateProjectState(projectRoot, (fresh) => {
        if (fresh.jobs[item.request_id]?.status === 'submitting' && !fresh.jobs[item.request_id]?.job_id) {
          delete fresh.jobs[item.request_id];
        }
      });
    };

    let res = null;
    if (isRecovery) {
      // R2-B1: Probe unknown `submitting` state with max_credits=0 FIRST!
      // Already-committed jobs replay BEFORE price checks; unreceived requests fail with PRICE_EXCEEDS_MAX_CREDITS with 0 jobs created!
      try {
        res = await client.callMcpTool('animate_character', { ...baseAnimateArgs, max_credits: 0 });
        recoveredExisting = true;
      } catch (probeErr) {
        if (probeErr instanceof ApiClientError && probeErr.code === 'PRICE_EXCEEDS_MAX_CREDITS') {
          await clearUncommittedSubmitting();
          res = null; // Request never reached server — require fresh budget approval below!
        } else {
          if (probeErr instanceof ApiClientError && DEFINITIVE_PRECOMMIT_REJECTIONS.has(probeErr.code)) {
            await clearUncommittedSubmitting();
          }
          throw probeErr;
        }
      }
    }

    if (!res) {
      const remainingBudget = Math.max(0, budgetCap - creditsReserved);
      if (item.unit_credits > remainingBudget) {
        throw new ApiClientError(
          'MAX_CREDITS_EXCEEDED',
          `Stopping before "${item.action}" because cost (${item.unit_credits} credits) exceeds remaining --max-credits budget (${remainingBudget}).`,
          400,
        );
      }

      // B3 + B4: Persist intent BEFORE network call under lock so a crash mid-request can ALWAYS recover even if credits hit 0!
      await persistSubmittingIntent();

      // B1: Pass server-enforced `max_credits` so mid-flight price changes are rejected BEFORE reservation!
      const itemMaxCredits = Math.min(item.unit_credits, remainingBudget);
      try {
        res = await client.callMcpTool('animate_character', { ...baseAnimateArgs, max_credits: itemMaxCredits });
      } catch (err) {
        // R2-B7: Clean up uncommitted `submitting` marker for ALL definitive pre-commit server rejections
        if (err instanceof ApiClientError && DEFINITIVE_PRECOMMIT_REJECTIONS.has(err.code)) {
          await clearUncommittedSubmitting();
        }
        // P2: Graceful partial stop when concurrency cap is reached AFTER submitting >=1 jobs (matches estimate warning!)
        if (err instanceof ApiClientError && err.code === 'API_KEY_CONCURRENCY_LIMIT' && submitted.length > 0) {
          partialStopReason = 'API_KEY_CONCURRENCY_LIMIT';
          remainingCount = orderedItems.slice(idx).filter((rem) => rem.status === 'will_submit' || rem.status === 'retry_failed' || rem.status === 'recover_pending').length;
          break;
        }
        throw err;
      }
    }

    const designVersionId = typeof res.design_version_id === 'string' ? res.design_version_id : item.baseline_version_id;
    let savedRecord = null;
    await mutateProjectState(projectRoot, (fresh) => {
      fresh.origin = creds.origin;
      fresh.workspace_id = estimate.workspace_id;
      fresh.project_id = estimate.project_id;
      const prev = fresh.jobs[item.request_id];
      const terminal = Boolean(res.terminal ?? false);
      const nowIso = new Date().toISOString();
      const createdSeq = Number.isInteger(prev?.created_seq)
        ? prev.created_seq
        : ((fresh.next_job_seq = (Number(fresh.next_job_seq) || 0) + 1));
      // B3: Even if a replayed job is already terminal, outputs/errors are NOT included in animate_character replay -> force sync to read wait_for_job!
      const alreadySynced = Boolean(prev?.outputs_synced && (prev?.video_version_id || prev?.last_error));
      savedRecord = {
        request_id: item.request_id,
        attempt: Number.isInteger(prev?.attempt) ? prev.attempt : (Number.isInteger(item.attempt) ? item.attempt : 0),
        created_seq: createdSeq,
        created_at: prev?.created_at ?? nowIso,
        character_id: item.character_id,
        character_name: item.character_name,
        baseline_version_id: designVersionId,
        action: item.action,
        direction: item.direction,
        duration_seconds: item.duration_seconds,
        quality: item.quality,
        loop: item.loop,
        description: item.description,
        job_id: res.job_id,
        status: res.status ?? 'queued',
        terminal,
        outputs_synced: alreadySynced,
        credits_reserved: Number(res.credits_reserved ?? item.unit_credits),
        replayed: Boolean(res.replayed ?? recoveredExisting),
        video_version_id: prev?.video_version_id ?? null,
        export_status: prev?.export_status ?? 'pending',
        export_signature: prev?.export_signature ?? null,
        export_delivery_id: prev?.export_delivery_id ?? null,
        exported_version_id: prev?.exported_version_id ?? null,
        resume_token: prev?.resume_token ?? null,
        quality_findings: prev?.quality_findings ?? [],
        last_error: prev?.last_error ?? null,
        updated_at: nowIso,
      };
      fresh.jobs[item.request_id] = savedRecord;
      // R2-B2: Unconditionally sync server-authoritative design_version_id onto matching character records
      if (designVersionId) {
        for (const chRec of Object.values(fresh.characters)) {
          if (chRec.character_id === item.character_id) {
            chRec.baseline_version_id = designVersionId;
          }
        }
      }
    });

    if (!savedRecord.replayed && !recoveredExisting) creditsReserved += savedRecord.credits_reserved;
    submitted.push(savedRecord);
  }

  return {
    workspace_id: estimate.workspace_id,
    project_id: estimate.project_id,
    max_credits: budgetCap,
    credits_reserved: creditsReserved,
    submitted_count: submitted.length,
    skipped_count: skipped.length,
    ...(partialStopReason ? {
      partial: true,
      stopped_reason: partialStopReason,
      remaining_count: remainingCount,
      next_step: 'Concurrency limit reached for this batch. Run `spritecanvas sync --wait`, then re-run `spritecanvas run` to submit the remaining animations.',
    } : {}),
    submitted,
    skipped,
  };
}

/** 5. `spritecanvas sync [--wait]` — polls non-terminal OR un-synced terminal jobs under locked per-job merge; never invents new request_ids. */
export async function commandSync({
  projectRoot = process.cwd(),
  wait = false,
  pollMs = 1000,
  maxWaitSeconds = 900,
  origin,
  apiKey,
  allowEnvKey = true,
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
}) {
  const creds = resolveCredentials({ origin, apiKey, allowEnvKey }, env);
  const client = createSpriteCanvasClient({ origin: creds.origin, apiKey: creds.apiKey, fetchImpl });
  const initial = readProjectState(projectRoot);
  if (initial.workspace_id || initial.project_id || initial.origin) {
    const account = await client.getAccount();
    assertStateScopeMatches(initial, { origin: creds.origin, workspaceId: account.workspace_id, projectId: account.project_id });
  }

  const deadline = Date.now() + maxWaitSeconds * 1000;
  let backoff = Math.max(10, Number(pollMs) || 1000);
  let unsubmittedCleared = 0;

  while (true) {
    const snapshot = readProjectState(projectRoot);
    // B3: Poll non-terminal jobs AND terminal jobs whose outputs/errors haven't been fetched via wait_for_job yet!
    const pending = Object.values(snapshot.jobs).filter(
      (j) => (j.status === 'submitting' && !j.job_id) || (j.job_id && (!j.terminal || !j.outputs_synced)),
    );
    if (!pending.length) break;

    let serverPollHintMs = 0;
    for (const job of pending) {
      let currentJobId = job.job_id;
      if (job.status === 'submitting' && !currentJobId) {
        // R2-B1: Probe with max_credits=0 so `sync` NEVER creates a new paid job when the original request never reached the server!
        let recovered = null;
        try {
          recovered = await client.callMcpTool('animate_character', {
            character_id: job.character_id,
            action: job.action,
            direction: job.direction,
            duration_seconds: job.duration_seconds,
            quality: job.quality,
            loop: job.loop,
            ...(job.description ? { description: job.description } : {}),
            max_credits: 0,
            request_id: job.request_id,
          });
        } catch (err) {
          if (err instanceof ApiClientError && DEFINITIVE_PRECOMMIT_REJECTIONS.has(err.code)) {
            await mutateProjectState(projectRoot, (fresh) => {
              if (fresh.jobs[job.request_id]?.status === 'submitting' && !fresh.jobs[job.request_id]?.job_id) {
                delete fresh.jobs[job.request_id];
              }
            });
            unsubmittedCleared += 1;
            continue;
          }
          throw err;
        }
        currentJobId = recovered.job_id;
        await mutateProjectState(projectRoot, (fresh) => {
          const rec = fresh.jobs[job.request_id];
          if (!rec || rec.terminal) return;
          rec.job_id = currentJobId;
          rec.status = String(recovered.status ?? 'queued');
          rec.terminal = Boolean(recovered.terminal ?? false);
          rec.credits_reserved = Number(recovered.credits_reserved ?? rec.credits_reserved ?? 0);
          rec.replayed = Boolean(recovered.replayed ?? true);
          if (typeof recovered.design_version_id === 'string') {
            rec.baseline_version_id = recovered.design_version_id;
          }
          rec.updated_at = new Date().toISOString();
        });
      }
      if (!currentJobId) continue;

      let res;
      try {
        res = await client.callMcpTool('wait_for_job', {
          job_id: currentJobId,
          wait_seconds: 0,
        });
      } catch (err) {
        if (wait && err instanceof ApiClientError && err.code === 'RATE_LIMITED' && Date.now() < deadline) {
          const retrySecs = Number(err.details?.retry_after_seconds ?? 15);
          serverPollHintMs = Math.max(serverPollHintMs, Math.min(60_000, Math.max(1000, retrySecs * 1000)));
          break;
        }
        throw err;
      }
      if (Number.isFinite(res?.poll_after_seconds) && Number(res.poll_after_seconds) > 0 && pollMs >= 100) {
        serverPollHintMs = Math.max(serverPollHintMs, Math.min(30_000, Number(res.poll_after_seconds) * 1000));
      }

      // B4 + R2-B3 (B4-N): Merge ONLY this job under lock with monotonic terminal state (stale non-terminal responses NEVER regress terminal jobs!)
      await mutateProjectState(projectRoot, (fresh) => {
        const rec = fresh.jobs[job.request_id];
        if (!rec) return;
        const incomingTerminal = Boolean(res.terminal);
        if (rec.terminal && !incomingTerminal) return;
        if (rec.terminal && rec.outputs_synced) return;
        rec.job_id = currentJobId;
        rec.status = String(res.status ?? rec.status);
        rec.terminal = rec.terminal || incomingTerminal;
        if (Array.isArray(res.outputs) && res.outputs.length > 0) {
          const videoOut = res.outputs.find((o) => o.kind === 'video') ?? res.outputs[0];
          if (videoOut?.version_id) rec.video_version_id = String(videoOut.version_id);
        }
        if (res.error) {
          rec.last_error = `${res.error.code ?? 'JOB_FAILED'}: ${res.error.message ?? 'Generation failed.'}`;
        }
        if (rec.terminal && incomingTerminal) {
          rec.outputs_synced = true;
        }
        rec.updated_at = new Date().toISOString();
      });
    }

    const after = readProjectState(projectRoot);
    const stillPending = Object.values(after.jobs).filter(
      (j) => (j.status === 'submitting' && !j.job_id) || (j.job_id && (!j.terminal || !j.outputs_synced)),
    );
    if (!wait || !stillPending.length || Date.now() >= deadline) break;
    const sleepDuration = Math.min(Math.max(backoff, serverPollHintMs), Math.max(10, deadline - Date.now()));
    await sleepImpl(sleepDuration);
    backoff = Math.min(10_000, Math.round(backoff * 2));
  }

  const finalState = readProjectState(projectRoot);
  const all = Object.values(finalState.jobs);
  return {
    total: all.length,
    succeeded: all.filter((j) => j.status === 'succeeded' || j.status === 'partially_succeeded').length,
    failed: all.filter((j) => j.status === 'failed' || j.status === 'canceled').length,
    in_progress: all.filter((j) => !j.terminal || !j.outputs_synced).length,
    unsubmitted_cleared: unsubmittedCleared,
    jobs: all,
  };
}

function isDirAvailableForCharacter(projectRoot, state, candidate, characterId, engine) {
  const ownedByConflictInState = Object.entries(state.export_dirs ?? {}).some(([key, dir]) => {
    if (dir.toLowerCase() !== candidate.toLowerCase()) return false;
    const hasEnginePrefix = key.includes(':');
    const otherEngine = hasEnginePrefix ? key.slice(0, key.indexOf(':')) : 'godot4';
    const otherId = hasEnginePrefix ? key.slice(key.indexOf(':') + 1) : key;
    return otherId !== characterId || otherEngine !== engine;
  });
  if (ownedByConflictInState) return false;
  // B5: NEVER swallow SafeWriteError (invalid path / traversal / symlink) — rethrow immediately!
  const absDir = resolveSafeWorkspaceTarget(projectRoot, candidate, 'import_report.json', { overwrite: true }).targetDir;
  const owner = inspectCharacterDirectoryOwner(absDir);
  if (owner.status === 'empty') return true;
  if (owner.status === 'owned' && owner.characterId === characterId && (!owner.engine || owner.engine === engine)) {
    return true;
  }
  // Fail closed on owned-by-other, engine mismatch, OR unknown_existing (B4 / B9 / R2-B5)
  return false;
}

async function resolveCharacterExportDir({ projectRoot, outDir, engine = 'godot4', characterId, characterName, origin, scope }) {
  const cleanOut = outDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const subDirName = engine === 'unity' ? 'Generated' : 'generated';
  const state = readProjectState(projectRoot);
  const engineKey = `${engine}:${characterId}`;
  const existingMapped = state.export_dirs?.[engineKey] ?? (engine === 'godot4' ? state.export_dirs?.[characterId] : undefined);
  if (existingMapped && existingMapped.startsWith(`${cleanOut}/`) && isDirAvailableForCharacter(projectRoot, state, existingMapped, characterId, engine)) {
    return existingMapped;
  }

  const baseSlug = slugifyCharacterFolder(characterName, characterId);
  let candidate = `${cleanOut}/${baseSlug}/${subDirName}`;

  if (!isDirAvailableForCharacter(projectRoot, state, candidate, characterId, engine)) {
    const suffix = String(characterId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || '2';
    candidate = `${cleanOut}/${baseSlug}_${suffix}/${subDirName}`;
    let bump = 2;
    let attempts = 0;
    while (!isDirAvailableForCharacter(projectRoot, state, candidate, characterId, engine)) {
      attempts += 1;
      if (attempts > MAX_DISAMBIGUATION_ATTEMPTS) {
        throw new SafeWriteError(
          'EXPORT_DIR_EXHAUSTED',
          `Could not find an available export directory under "${cleanOut}" after ${MAX_DISAMBIGUATION_ATTEMPTS} disambiguation attempts.`,
        );
      }
      candidate = `${cleanOut}/${baseSlug}_${suffix}_${bump}/${subDirName}`;
      bump += 1;
    }
  }

  await mutateProjectState(projectRoot, (fresh) => {
    assertStateScopeMatches(fresh, { origin, workspaceId: scope.workspaceId, projectId: scope.projectId });
    fresh.origin = origin;
    fresh.workspace_id = scope.workspaceId;
    fresh.project_id = scope.projectId;
    fresh.export_dirs = fresh.export_dirs ?? {};
    fresh.export_dirs[engineKey] = candidate;
    if (engine === 'godot4') fresh.export_dirs[characterId] = candidate;
  });
  return candidate;
}

function submissionOrderCompare(a, b) {
  const aHasSeq = Number.isInteger(a.created_seq);
  const bHasSeq = Number.isInteger(b.created_seq);
  if (aHasSeq && bHasSeq && a.created_seq !== b.created_seq) {
    return a.created_seq - b.created_seq;
  }
  const aCreated = typeof a.created_at === 'string' ? Date.parse(a.created_at) : Number.NaN;
  const bCreated = typeof b.created_at === 'string' ? Date.parse(b.created_at) : Number.NaN;
  if (Number.isFinite(aCreated) && Number.isFinite(bCreated) && aCreated !== bCreated) {
    return aCreated - bCreated;
  }
  return 0;
}

/**
 * Selects a SINGLE target job per `(character, action, direction)` slot (R2-B4).
 * Prevents a late-finishing older job from overwriting a newer already-exported adoption,
 * while still allowing a genuinely newer submitted job (`created_seq` / `created_at` newer) to take over.
 */
function selectSlotTargetJob(slotJobs, remoteAdoptionVersionId) {
  if (slotJobs.length <= 1) return slotJobs[0] ?? null;
  const adoptedJob = remoteAdoptionVersionId
    ? slotJobs.find((j) => j.exported_version_id && j.exported_version_id === remoteAdoptionVersionId)
    : null;
  const readyJob = adoptedJob ?? slotJobs.find((j) => j.export_status === 'ready') ?? null;

  if (readyJob) {
    const strictlyNewer = slotJobs.filter((j) => j !== readyJob && submissionOrderCompare(j, readyJob) > 0);
    if (strictlyNewer.length > 0) {
      return strictlyNewer.sort((a, b) => submissionOrderCompare(b, a))[0];
    }
    return readyJob;
  }

  const withOrder = slotJobs.filter((j) => Number.isInteger(j.created_seq) || typeof j.created_at === 'string');
  if (withOrder.length > 0) {
    return [...withOrder].sort((a, b) => submissionOrderCompare(b, a))[0];
  }
  return [...slotJobs].sort((a, b) => {
    const aTime = Date.parse(a.updated_at ?? '') || 0;
    const bTime = Date.parse(b.updated_at ?? '') || 0;
    return bTime - aTime;
  })[0];
}

function mergeFindings(existing, incoming, action, direction) {
  const base = Array.isArray(existing) ? [...existing] : [];
  if (!Array.isArray(incoming) || incoming.length === 0) return base;
  const seen = new Set(base.map((item) => JSON.stringify(item)));
  for (const f of incoming) {
    const wrapped = { action, direction, finding: f };
    const key = JSON.stringify(wrapped);
    if (!seen.has(key)) {
      seen.add(key);
      base.push(wrapped);
    }
  }
  return base;
}

/**
 * 6. `spritecanvas export --engine godot4|unity|phaser|pixi --out <rel-dir>`
 * Enforces workspace-level serialization via cross-process lock (B4),
 * transitions delivery stage to `check_export` & tracks export parameter signature (B6),
 * requires authoritative server SHA-256 before importing (B9),
 * disambiguates colliding character folders (B7), and stages + rolls back atomically (B8).
 */
export async function commandExport({
  engine = 'godot4',
  outDir,
  character,
  frames = 8,
  columns = 4,
  padding = 2,
  filterMode,
  unityBatchmode = false,
  unityBin,
  pixelsPerUnit = 100,
  unityForce = false,
  force = false,
  projectRoot = process.cwd(),
  origin,
  apiKey,
  allowEnvKey = true,
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
  execFileImpl,
  pollMs = 1500,
  maxPollRounds = 120,
}) {
  const normalizedEngine = String(engine ?? 'godot4').trim().toLowerCase();
  if (!SUPPORTED_ENGINES.has(normalizedEngine)) {
    throw new ApiClientError('UNSUPPORTED_ENGINE', `Unsupported engine "${engine}". Allowed: godot4, unity, phaser, pixi.`, 400);
  }
  if (!Number.isSafeInteger(frames) || frames < 2 || frames > 32) {
    throw new ApiClientError('INVALID_OPTION', `Invalid --frames (${frames}). Must be an integer between 2 and 32.`, 400);
  }
  if (!Number.isSafeInteger(columns) || columns < 1 || columns > 8) {
    throw new ApiClientError('INVALID_OPTION', `Invalid --columns (${columns}). Must be an integer between 1 and 8.`, 400);
  }
  const minPadding = (normalizedEngine === 'phaser' || normalizedEngine === 'pixi') ? 2 : 0;
  if (!Number.isSafeInteger(padding) || padding < minPadding || padding > 16) {
    throw new ApiClientError('INVALID_OPTION', `Invalid --padding (${padding}). Must be an integer between ${minPadding} and 16 for ${normalizedEngine}.`, 400);
  }
  if (typeof pixelsPerUnit !== 'number' || !Number.isFinite(pixelsPerUnit) || pixelsPerUnit <= 0) {
    throw new ApiClientError('INVALID_OPTION', `Invalid --ppu (${pixelsPerUnit}). Must be a positive number.`, 400);
  }
  const effectiveOutDir = (typeof outDir === 'string' && outDir.trim())
    ? outDir.trim()
    : DEFAULT_OUT_DIR_BY_ENGINE[normalizedEngine];
  // B5: Validate output root strictly BEFORE acquiring lock or making any remote calls!
  resolveSafeWorkspaceTarget(projectRoot, effectiveOutDir, 'import_report.json', { overwrite: true });
  if (filterMode !== undefined && filterMode !== null && !['nearest', 'linear'].includes(String(filterMode).toLowerCase())) {
    throw new ApiClientError('INVALID_OPTION', `Unsupported --filter "${filterMode}". Allowed: nearest, linear.`, 400);
  }
  const normalizedFilter = filterMode ? String(filterMode).toLowerCase() : null;
  const effectiveForce = Boolean(unityForce || force);
  const creds = resolveCredentials({ origin, apiKey, allowEnvKey }, env);
  const client = createSpriteCanvasClient({ origin: creds.origin, apiKey: creds.apiKey, fetchImpl });
  const account = await client.getAccount();
  const scope = { workspaceId: account.workspace_id, projectId: account.project_id };

  // B3: Zero-side-effect pre-check! Whole-character ZIP pack export requires any credit pack or paid plan.
  // Checking BEFORE Step 1 (`export_animation`) ensures free accounts never burn their monthly PNG export allowance only to fail with 402 at Step 2!
  const exportAllowance = await resolveExportAllowance(client, account);
  if (exportAllowance && exportAllowance.character_pack_eligible === false) {
    throw new ApiClientError(
      'EXPORT_FORMAT_PAID',
      `Whole-character ZIP pack export (\`spritecanvas export\`) requires any credit pack or paid plan. No animations were processed and your free monthly export allowance was not consumed. Export single animations as PNG+JSON in the web app or upgrade at ${creds.origin}/pricing.`,
      402,
      { export_allowance: exportAllowance, upgrade_url: `${creds.origin}/pricing` },
    );
  }

  const initialState = readProjectState(projectRoot);
  assertStateScopeMatches(initialState, { origin: creds.origin, workspaceId: scope.workspaceId, projectId: scope.projectId });

  // B4: True workspace-level mutual exclusion across concurrent CLI invocations (protects 2GB media executor from OOM)
  const workspaceLockPath = join(resolveConfigDir(env), 'locks', `export-${scope.workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_')}.lock`);
  return withFileLock(workspaceLockPath, async () => {
    const state = readProjectState(projectRoot);

    const targetChars = new Map();
    if (character) {
      const fromState = findCharacterInState(state, character);
      const charId = fromState?.character_id ?? character;
      const charName = fromState?.name ?? character;
      targetChars.set(charId, { character_id: charId, name: charName });
    } else {
      for (const job of Object.values(state.jobs)) {
        if (job.character_id && (job.status === 'succeeded' || job.status === 'partially_succeeded')) {
          if (!targetChars.has(job.character_id)) {
            targetChars.set(job.character_id, { character_id: job.character_id, name: job.character_name ?? job.character_id });
          }
        }
      }
      if (targetChars.size === 0) {
        for (const ch of Object.values(state.characters)) {
          if (ch.character_id) targetChars.set(ch.character_id, { character_id: ch.character_id, name: ch.name ?? ch.character_id });
        }
      }
    }
    if (targetChars.size === 0) {
      throw new ApiClientError('NO_CHARACTERS_TO_EXPORT', 'No characters found to export. Pass --character <id-or-name> or run `spritecanvas sync` first.', 400);
    }

    const exportedCharacters = [];
    const stageDir = resolveSafeInternalDir(projectRoot, '.spritecanvas', 'tmp').dirPath;

    for (const target of targetChars.values()) {
      const freshNow = readProjectState(projectRoot);
      const allCharJobs = Object.values(freshNow.jobs).filter(
        (j) => j.character_id === target.character_id && (j.status === 'succeeded' || j.status === 'partially_succeeded') && j.video_version_id,
      );

      // R2-B4: Read current remote adoptions so slot target selection & export cache verify live server adoption
      const remoteAdoptionMap = new Map();
      try {
        const projBase = `/api/data/workspaces/${encodeURIComponent(scope.workspaceId)}/projects/${encodeURIComponent(scope.projectId)}`;
        const adoptionsRes = await client.requestJson('GET', `${projBase}/assets/${encodeURIComponent(target.character_id)}/adoptions`);
        for (const a of (adoptionsRes?.adoptions ?? [])) {
          if (a?.action_id && a?.direction && typeof a?.version_id === 'string') {
            remoteAdoptionMap.set(`${a.action_id}:${a.direction}`, a.version_id);
          }
        }
      } catch {
        try {
          const detail = await client.listCharacters(target.character_id);
          for (const a of (detail?.adopted ?? [])) {
            if (a?.action && a?.direction && typeof a?.version_id === 'string') {
              remoteAdoptionMap.set(`${a.action}:${a.direction}`, a.version_id);
            }
          }
        } catch { /* best-effort adoption check */ }
      }

      // Group succeeded jobs by `(action, direction)` slot and pick ONLY ONE target job per slot (R2-B4)
      const jobsBySlot = new Map();
      for (const job of allCharJobs) {
        const slotKey = `${job.action}:${job.direction}`;
        const list = jobsBySlot.get(slotKey) ?? [];
        list.push(job);
        jobsBySlot.set(slotKey, list);
      }
      const selectedJobs = [];
      for (const [slotKey, slotJobs] of jobsBySlot.entries()) {
        const chosen = selectSlotTargetJob(slotJobs, remoteAdoptionMap.get(slotKey) ?? null);
        if (chosen) selectedJobs.push(chosen);
      }

      const qualityFindings = [];
      const exportWarnings = [];
      let creditsSpent = 0;

      // Step 1: Export ONLY the selected target job per slot, respecting export signature, web-adopted versions (B5), & delivery_id -> check_export transition (B6 / R2-B4 / R2-N6)
      for (const job of selectedJobs) {
        creditsSpent += Number(job.credits_reserved ?? 0);
        const slotKey = `${job.action}:${job.direction}`;
        const remoteAdoptedVer = remoteAdoptionMap.get(slotKey) ?? null;
        const exportSig = `${job.video_version_id}:f${frames}:c${columns}:p${padding}:l${job.loop}`;
        const webAdoptedDifferentVersion = Boolean(
          job.export_status === 'ready'
          && job.exported_version_id
          && remoteAdoptedVer
          && remoteAdoptedVer !== job.exported_version_id,
        );

        // B5: If the user manually adopted a newer/edited version on the web after this CLI job was already exported,
        // NEVER silently re-export the old CLI video and overwrite the web adoption unless --force is explicitly passed!
        if (webAdoptedDifferentVersion && !effectiveForce) {
          exportWarnings.push(
            `Slot ${job.action}/${job.direction} currently adopts version ${remoteAdoptedVer} on the server (changed since CLI exported ${job.exported_version_id}). Keeping the current server adoption for character pack export; pass --force to overwrite with this CLI video.`,
          );
          if (Array.isArray(job.quality_findings)) qualityFindings.push(...job.quality_findings);
          continue;
        }

        const adoptionStillMatches = !job.exported_version_id || !remoteAdoptedVer || remoteAdoptedVer === job.exported_version_id;
        if (job.export_status === 'ready' && job.export_signature === exportSig && adoptionStillMatches) {
          if (Array.isArray(job.quality_findings)) qualityFindings.push(...job.quality_findings);
          continue;
        }
        let resumeToken = job.export_signature === exportSig ? (job.resume_token ?? undefined) : undefined;
        let exportDeliveryId = job.export_signature === exportSig ? (job.export_delivery_id ?? undefined) : undefined;
        let jobFindings = job.export_signature === exportSig && Array.isArray(job.quality_findings) ? [...job.quality_findings] : [];
        let exportedVersionId = job.export_signature === exportSig ? (job.exported_version_id ?? null) : null;
        if (job.export_signature !== exportSig || !adoptionStillMatches) {
          resumeToken = undefined;
          exportDeliveryId = undefined;
          jobFindings = [];
          exportedVersionId = null;
          await mutateProjectState(projectRoot, (fresh) => {
            const rec = fresh.jobs[job.request_id];
            if (!rec) return;
            rec.export_status = 'pending';
            rec.export_signature = exportSig;
            rec.resume_token = null;
            rec.export_delivery_id = null;
            rec.exported_version_id = null;
            rec.quality_findings = [];
            rec.updated_at = new Date().toISOString();
          });
        }

        let rounds = 0;
        let animReady = false;
        while (rounds < maxPollRounds) {
          rounds += 1;
          const exp = exportDeliveryId
            ? await client.callMcpTool('check_export', { delivery_id: exportDeliveryId, wait_seconds: 0 })
            : await client.callMcpTool('export_animation', {
                character_id: target.character_id,
                version_id: job.video_version_id,
                frames,
                columns,
                padding,
                loop: job.loop,
                wait_seconds: 0,
                ...(resumeToken ? { resume_token: resumeToken } : {}),
              });

          if (Array.isArray(exp.findings) && exp.findings.length) {
            jobFindings = mergeFindings(jobFindings, exp.findings, job.action, job.direction);
          }
          if (typeof exp.animation?.version_id === 'string' && exp.animation.version_id) {
            exportedVersionId = exp.animation.version_id;
          }

          if (exp.status === 'ready') {
            animReady = true;
            qualityFindings.push(...jobFindings);
            await mutateProjectState(projectRoot, (fresh) => {
              const rec = fresh.jobs[job.request_id];
              if (!rec) return;
              rec.export_status = 'ready';
              rec.export_signature = exportSig;
              rec.resume_token = null;
              rec.export_delivery_id = exp.delivery_id ?? exportDeliveryId ?? null;
              rec.exported_version_id = exportedVersionId;
              rec.quality_findings = jobFindings;
              rec.updated_at = new Date().toISOString();
            });
            break;
          }

          // B6 + R2-N6: Once export_animation enters delivery build stage, persist findings + exported_version_id + delivery_id immediately and switch to check_export!
          if (typeof exp.delivery_id === 'string' && exp.delivery_id) {
            exportDeliveryId = exp.delivery_id;
            resumeToken = undefined;
            await mutateProjectState(projectRoot, (fresh) => {
              const rec = fresh.jobs[job.request_id];
              if (!rec) return;
              rec.export_signature = exportSig;
              rec.export_delivery_id = exportDeliveryId;
              rec.exported_version_id = exportedVersionId;
              rec.quality_findings = jobFindings;
              rec.resume_token = null;
              rec.updated_at = new Date().toISOString();
            });
          } else if (typeof exp.resume_token === 'string' && exp.resume_token) {
            resumeToken = exp.resume_token;
            await mutateProjectState(projectRoot, (fresh) => {
              const rec = fresh.jobs[job.request_id];
              if (!rec) return;
              rec.export_signature = exportSig;
              rec.resume_token = resumeToken;
              rec.quality_findings = jobFindings;
              rec.updated_at = new Date().toISOString();
            });
          }
          const stepDelay = (Number.isFinite(exp?.poll_after_seconds) && Number(exp.poll_after_seconds) > 0 && pollMs >= 100)
            ? Math.max(pollMs, Math.min(30_000, Number(exp.poll_after_seconds) * 1000))
            : pollMs;
          await sleepImpl(stepDelay);
        }
        if (!animReady) {
          throw new ApiClientError('EXPORT_TIMEOUT', `Timed out exporting ${job.action}/${job.direction} for character ${target.name}. Run export again to resume.`);
        }
      }

      // Step 2: Build whole-character pack (R2-N3: bind state scope on first export too)
      let pack = await client.callMcpTool('export_character_pack', {
        character_id: target.character_id,
        columns,
        padding,
        wait_seconds: 0,
      });
      if (pack.delivery_id) {
        await mutateProjectState(projectRoot, (fresh) => {
          assertStateScopeMatches(fresh, { origin: creds.origin, workspaceId: scope.workspaceId, projectId: scope.projectId });
          fresh.origin = creds.origin;
          fresh.workspace_id = scope.workspaceId;
          fresh.project_id = scope.projectId;
          fresh.pack_deliveries = fresh.pack_deliveries ?? {};
          fresh.pack_deliveries[target.character_id] = pack.delivery_id;
        });
      }
      let packRounds = 0;
      while (pack.status !== 'ready' && packRounds < maxPollRounds) {
        packRounds += 1;
        const packDelay = (Number.isFinite(pack?.poll_after_seconds) && Number(pack.poll_after_seconds) > 0 && pollMs >= 100)
          ? Math.max(pollMs, Math.min(30_000, Number(pack.poll_after_seconds) * 1000))
          : pollMs;
        await sleepImpl(packDelay);
        pack = await client.callMcpTool('check_export', {
          delivery_id: pack.delivery_id,
          wait_seconds: 0,
        });
      }
      if (pack.status !== 'ready') {
        throw new ApiClientError('PACK_TIMEOUT', `Timed out waiting for character pack ${pack.delivery_id}. Run export again.`);
      }

      const zipFile = (Array.isArray(pack.files) ? pack.files : []).find(
        (f) => f.mime_type === 'application/zip' || String(f.name).endsWith('.zip'),
      );
      if (!zipFile?.url) {
        throw new ApiClientError('PACK_ZIP_MISSING', 'Character pack delivery did not include a downloadable ZIP artifact.', 409, pack);
      }

      // B9: Authoritative server SHA-256 is REQUIRED — fail closed if unavailable (preserve pack.delivery_id for retry)
      let expectedSha = typeof zipFile.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(zipFile.sha256)
        ? zipFile.sha256.toLowerCase()
        : null;
      if (!expectedSha && pack.delivery_id) {
        let deliveryDetail;
        try {
          deliveryDetail = await client.requestJson(
            'GET',
            `/api/data/workspaces/${encodeURIComponent(scope.workspaceId)}/projects/${encodeURIComponent(scope.projectId)}/deliveries/${encodeURIComponent(pack.delivery_id)}`,
          );
        } catch (err) {
          throw new ApiClientError(
            'DELIVERY_DIGEST_UNAVAILABLE',
            `Could not verify authoritative ZIP SHA-256 for delivery ${pack.delivery_id}: ${err?.message ?? String(err)}. Refusing unverified import.`,
            err instanceof ApiClientError ? err.status : 503,
            { delivery_id: pack.delivery_id },
          );
        }
        const zipArtifact = (deliveryDetail?.delivery?.artifacts ?? []).find(
          (a) => a.mime_type === 'application/zip' || a.name === 'project.zip',
        );
        if (typeof zipArtifact?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(zipArtifact.sha256)) {
          expectedSha = zipArtifact.sha256.toLowerCase();
        }
      }
      if (!expectedSha) {
        throw new ApiClientError(
          'DELIVERY_DIGEST_MISSING',
          `Delivery ${pack.delivery_id ?? 'unknown'} did not provide an authoritative SHA-256 digest for project.zip. Refusing unverified import.`,
          502,
          { delivery_id: pack.delivery_id ?? null },
        );
      }

      // Step 3: Stream-download ZIP outside project assets, verify SHA-256, disambiguate folder (B7), and stage/commit (B8)
      const tempZipPath = join(stageDir, `pack-${randomBytes(8).toString('hex')}.zip`);
      try {
        await streamDownloadToFile({
          url: zipFile.url,
          destinationPath: tempZipPath,
          expectedSha256: expectedSha,
          allowedOrigins: [creds.origin],
          fetchImpl,
        });

        const relCharOut = await resolveCharacterExportDir({
          projectRoot,
          outDir: effectiveOutDir,
          engine: normalizedEngine,
          characterId: target.character_id,
          characterName: target.name,
          origin: creds.origin,
          scope,
        });
        resolveSafeWorkspaceTarget(projectRoot, relCharOut, 'import_report.json', { overwrite: true });

        const synced = normalizedEngine === 'godot4'
          ? await syncGodotCharacterPack({
              workspaceRoot: projectRoot,
              relativeOutDir: relCharOut,
              zipPath: tempZipPath,
              characterId: target.character_id,
              characterName: target.name,
              projectId: scope.projectId,
              qualityFindings,
              creditsSpent: selectedJobs.length ? creditsSpent : null,
            })
          : await syncConvertedCharacterPack({
              engine: normalizedEngine,
              workspaceRoot: projectRoot,
              relativeOutDir: relCharOut,
              zipPath: tempZipPath,
              characterId: target.character_id,
              characterName: target.name,
              projectId: scope.projectId,
              filterMode: normalizedFilter,
              allowShrink: effectiveForce,
              qualityFindings,
              creditsSpent: selectedJobs.length ? creditsSpent : null,
            });

        let unityImport = null;
        if (normalizedEngine === 'unity' && unityBatchmode) {
          const latestState = readProjectState(projectRoot);
          unityImport = await runUnityBatchImport({
            workspaceRoot: projectRoot,
            assetsRelDir: relCharOut,
            unityBin: unityBin ?? env.UNITY_EDITOR_PATH,
            importerRelPath: latestState.unity_importer_path ?? null,
            pixelsPerUnit,
            force: effectiveForce,
            ...(execFileImpl ? { execFileImpl } : {}),
          });
        }

        exportedCharacters.push({
          character_id: target.character_id,
          character_name: target.name,
          delivery_id: pack.delivery_id,
          ...synced,
          ...(exportWarnings.length ? { warnings: exportWarnings } : {}),
          ...(unityImport ? { unity_import: unityImport } : {}),
        });
      } finally {
        if (existsSync(tempZipPath)) {
          try { unlinkSync(tempZipPath); } catch { /* ignored */ }
        }
      }
    }

    return {
      engine: normalizedEngine,
      exported_count: exportedCharacters.length,
      characters: exportedCharacters,
    };
  }, { timeoutMs: 120_000, staleMs: 600_000 });
}

/** 7. `spritecanvas init unity` — installs or upgrades the self-contained single-file Unity importer script and records its path in state.json (R2-B14). */
export async function commandInitUnity({
  projectRoot = process.cwd(),
  targetDir = 'Assets/Editor',
  force = false,
} = {}) {
  const installed = await installUnityImporter({
    workspaceRoot: projectRoot,
    targetDir,
    force,
  });
  await mutateProjectState(projectRoot, (fresh) => {
    fresh.unity_importer_path = installed.installed_path;
  });
  return installed;
}

/** 8. `spritecanvas account` — read-only inspection of credits, API key limits, prices, and whole-character export eligibility. */
export async function commandAccount({
  origin,
  apiKey,
  allowEnvKey = true,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const creds = resolveCredentials({ origin, apiKey, allowEnvKey }, env);
  const client = createSpriteCanvasClient({ origin: creds.origin, apiKey: creds.apiKey, fetchImpl });
  const account = await client.getAccount();
  const exportAllowance = await resolveExportAllowance(client, account);
  const exportEligibility = formatExportEligibility(exportAllowance);
  return {
    origin: creds.origin,
    credential_source: creds.source,
    ...account,
    ...(exportEligibility ? { export_eligibility: exportEligibility } : {}),
  };
}

/** 9. `spritecanvas list [--character <id>]` — read-only list of characters in the scoped project (or adopted slots of one character). */
export async function commandList({
  character,
  projectRoot = process.cwd(),
  origin,
  apiKey,
  allowEnvKey = true,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const creds = resolveCredentials({ origin, apiKey, allowEnvKey }, env);
  const client = createSpriteCanvasClient({ origin: creds.origin, apiKey: creds.apiKey, fetchImpl });
  const state = readProjectState(projectRoot);
  if (character) {
    const fromState = findCharacterInState(state, character);
    const charId = fromState?.character_id ?? character;
    const detail = await client.listCharacters(charId);
    const localJobs = Object.values(state.jobs ?? {}).filter((j) => j.character_id === charId);
    return {
      ...detail,
      local_jobs_count: localJobs.length,
    };
  }
  const result = await client.listCharacters();
  const characters = Array.isArray(result?.characters) ? result.characters : [];
  return {
    count: characters.length,
    characters,
    next: result?.next ?? null,
  };
}
