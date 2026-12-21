import { closeSync, copyFileSync, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import {
  SafeWriteError,
  atomicRenameWithRetry,
  atomicWriteFile,
  resolveSafeInternalDir,
  resolveSafeWorkspaceTarget,
} from './safe-write.mjs';
import { inspectStoredZipFile, readVerifiedZipEntry } from './zip-extract.mjs';

const TRES_UID_HEADER_RE = /^(\[gd_resource\b[^\r\n]*?\buid="(uid:\/\/[^"]+)"[^\r\n]*\])/;
const TRES_OPEN_HEADER_RE = /^(\[gd_resource\b)([^\r\n]*?)(\])/;
const TRES_EXT_REL_RE = /\[ext_resource\b[^\r\n]*?\bpath="\.\.\/([^"]+)"/g;
const TSCN_OFFSET_RE = /\boffset\s*=\s*Vector2\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/;
const TSCN_FILTER_RE = /\btexture_filter\s*=\s*(\d+)/;

/** Extracts `uid="uid://..."` from line 1 of an existing Godot `.tres` resource. */
export function extractTresHeaderUid(tresContent) {
  const firstLine = String(tresContent ?? '').split(/\r?\n/, 1)[0] ?? '';
  const match = firstLine.match(TRES_UID_HEADER_RE);
  return match ? match[2] : null;
}

/**
 * Injects or replaces `uid="uid://..."` on line 1 of a Godot `[gd_resource ...]` file
 * while leaving all ext_resource, sub_resource, and animation definitions intact.
 */
export function preserveTresHeaderUid(newTresContent, existingUid) {
  if (!existingUid) return newTresContent;
  const content = String(newTresContent);
  const newlineIdx = content.search(/\r?\n/);
  const firstLine = newlineIdx === -1 ? content : content.slice(0, newlineIdx);
  const rest = newlineIdx === -1 ? '' : content.slice(newlineIdx);
  if (/\buid="uid:\/\/[^"]+"/.test(firstLine)) {
    return `${firstLine.replace(/\buid="uid:\/\/[^"]+"/, `uid="${existingUid}"`)}${rest}`;
  }
  const patched = firstLine.replace(TRES_OPEN_HEADER_RE, `$1$2 uid="${existingUid}"$3`);
  return `${patched}${rest}`;
}

/** Parses anchor & texture_filter from a SpriteCanvas-generated Godot `character.tscn`, falling back to `character.json` `godot.pivot_anchor` (N4). */
export function parseGodotSceneMetadata(tscnContent, charMeta = null) {
  const text = String(tscnContent ?? '');
  const offMatch = text.match(TSCN_OFFSET_RE);
  let anchor = offMatch ? { x: -Number(offMatch[1]), y: -Number(offMatch[2]) } : null;
  if (!anchor && charMeta?.godot?.pivot_anchor && typeof charMeta.godot.pivot_anchor.x === 'number' && typeof charMeta.godot.pivot_anchor.y === 'number') {
    anchor = { x: charMeta.godot.pivot_anchor.x, y: charMeta.godot.pivot_anchor.y };
  }
  const filterMatch = text.match(TSCN_FILTER_RE);
  const textureFilter = filterMatch
    ? (Number(filterMatch[1]) === 2 ? 'linear' : 'nearest')
    : (charMeta?.godot?.texture_filter === 'linear' ? 'linear' : 'nearest');
  return { anchor, textureFilter };
}

export async function streamZipEntryToFile(zipPath, entry, destFile) {
  mkdirSync(dirname(destFile), { recursive: true });
  let fd = openSync(destFile, 'wx');
  const out = createWriteStream(destFile, { fd, autoClose: true });
  fd = -1;
  const outClosed = new Promise((r) => out.once('close', r));
  const outError = new Promise((_, reject) => out.once('error', reject));
  outError.catch(() => undefined);
  try {
    await readVerifiedZipEntry(zipPath, entry, {
      onChunk: async (chunk) => {
        if (!out.write(chunk)) {
          await Promise.race([
            new Promise((r) => out.once('drain', r)),
            outError,
          ]);
        }
      },
    });
    await Promise.race([
      new Promise((resolveFinish, rejectFinish) => {
        out.once('finish', resolveFinish);
        out.once('error', rejectFinish);
        out.end();
      }),
      outError,
    ]);
    await outClosed;
  } catch (err) {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignored */ }
    }
    if (!out.closed) {
      out.destroy();
      await outClosed.catch(() => undefined);
    }
    if (existsSync(destFile)) {
      try { unlinkSync(destFile); } catch { /* ignored */ }
    }
    throw err;
  }
}

export function slugifyCharacterFolder(name, fallbackId = 'character') {
  const slug = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return slug || String(fallbackId).slice(0, 16).replace(/[^a-zA-Z0-9_-]/g, '') || 'character';
}

function readJsonOwnerMetadata(filePath) {
  if (!existsSync(filePath)) return { exists: false, id: null, engine: null, valid: true };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const rawId = parsed?.character_id ?? parsed?.character?.id ?? null;
    const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : null;
    const rawEngine = typeof parsed?.engine === 'string' && parsed.engine.trim() ? parsed.engine.trim().toLowerCase() : null;
    return { exists: true, id, engine: rawEngine, valid: id !== null };
  } catch {
    return { exists: true, id: null, engine: null, valid: false };
  }
}

/**
 * Inspects an existing character output directory for ownership & engine (B4 / B9 / R2-B5).
 * - Fail-closed on ANY corrupted metadata (`import_report.json` or `character.json`).
 * - Fail-closed when metadata files disagree on `character_id` or `engine`.
 * - Fail-closed when the directory already contains non-`.meta` user files/subfolders without valid ownership metadata
 *   (e.g. `Hero.prefab`, PNGs, JSONs, `.anim`, `godot/`). Standalone `.meta` sidecars alone remain compatible.
 */
export function inspectCharacterDirectoryOwner(dirPath) {
  const reportInfo = readJsonOwnerMetadata(join(dirPath, 'import_report.json'));
  const charJsonInfo = readJsonOwnerMetadata(join(dirPath, 'character.json'));
  const hasTres = existsSync(join(dirPath, 'godot', 'character.tres'));

  if ((reportInfo.exists && !reportInfo.valid) || (charJsonInfo.exists && !charJsonInfo.valid)) {
    return { status: 'unknown_existing', characterId: null, engine: null, reason: 'corrupt_ownership_metadata' };
  }
  if (reportInfo.id && charJsonInfo.id && reportInfo.id !== charJsonInfo.id) {
    return { status: 'unknown_existing', characterId: null, engine: null, reason: 'conflicting_metadata' };
  }
  if (reportInfo.engine && charJsonInfo.engine && reportInfo.engine !== charJsonInfo.engine) {
    return { status: 'unknown_existing', characterId: null, engine: null, reason: 'conflicting_engine_metadata' };
  }

  const ownerId = reportInfo.id ?? charJsonInfo.id ?? null;
  const ownerEngine = reportInfo.engine ?? charJsonInfo.engine ?? (hasTres ? 'godot4' : null);
  if (ownerId) {
    return { status: 'owned', characterId: ownerId, engine: ownerEngine };
  }
  if (hasTres) {
    return { status: 'unknown_existing', characterId: null, engine: 'godot4', reason: 'unverified_existing_files' };
  }
  if (existsSync(dirPath)) {
    try {
      const entries = readdirSync(dirPath, { withFileTypes: true });
      const hasNonMetaAsset = entries.some((ent) => {
        if (ent.name.startsWith('.spritecanvas-tmp-')) return false;
        if (ent.isDirectory()) return true;
        return !ent.name.toLowerCase().endsWith('.meta');
      });
      if (hasNonMetaAsset) {
        return { status: 'unknown_existing', characterId: null, engine: null, reason: 'unverified_existing_files' };
      }
    } catch {
      return { status: 'unknown_existing', characterId: null, engine: null, reason: 'unreadable_directory' };
    }
  }
  return { status: 'empty', characterId: null, engine: null };
}

export function serializeCompactReport(report) {
  const pretty = `${JSON.stringify(report, null, 2)}\n`;
  if (Buffer.byteLength(pretty, 'utf8') <= 1024) return pretty;
  const compact = `${JSON.stringify(report)}\n`;
  if (Buffer.byteLength(compact, 'utf8') <= 1024) return compact;

  // Progressively trim verbose fields while preserving engine-actionable fields (N5) and guaranteeing <= 1024 UTF-8 bytes
  const slimAnims = Array.isArray(report.animations)
    ? report.animations.map((a) => ({ n: a.name, f: a.frames, l: a.loop }))
    : [];
  const engineExtras = {
    ...(report.manifest_path !== undefined ? { manifest_path: report.manifest_path } : {}),
    ...(report.unity_editor_open !== undefined ? { unity_editor_open: report.unity_editor_open } : {}),
    ...(report.sprite_frames_path !== undefined ? { sprite_frames_path: report.sprite_frames_path } : {}),
    ...(report.preview_scene_path !== undefined ? { preview_scene_path: report.preview_scene_path } : {}),
    ...(report.preview_scene_created !== undefined ? { preview_scene_created: report.preview_scene_created } : {}),
    ...(report.preserved_tres_uid !== undefined ? { preserved_tres_uid: report.preserved_tres_uid } : {}),
    ...(report.anchor !== undefined ? { anchor: report.anchor } : {}),
  };
  const base = {
    schema_version: report.schema_version,
    engine: report.engine,
    character_id: report.character_id,
    character_name: report.character_name,
    synced_at: report.synced_at,
    output_dir: report.output_dir,
    ...engineExtras,
    ...(report.anchor_shift_warning
      ? {
          anchor_shift_warning: {
            previous: report.anchor_shift_warning.previous,
            current: report.anchor_shift_warning.current,
            delta: report.anchor_shift_warning.delta,
          },
        }
      : {}),
    texture_filter_recommendation: report.texture_filter_recommendation,
    animations_count: slimAnims.length,
    animations: slimAnims,
    quality_findings: Array.isArray(report.quality_findings) ? report.quality_findings : [],
    ...(report.credits_spent !== undefined ? { credits_spent: report.credits_spent } : {}),
  };
  let serialized = `${JSON.stringify(base)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') <= 1024) return serialized;

  // Step 2: Trim animations list down to names only, then halve until <= 1024 B
  let names = slimAnims.map((a) => a.n);
  while (names.length > 0) {
    const candidate = { ...base, animations: names, ...(names.length < slimAnims.length ? { animations_truncated: true } : {}) };
    serialized = `${JSON.stringify(candidate)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') <= 1024) return serialized;
    names = names.slice(0, Math.floor(names.length / 2));
  }

  // Step 3: Empty animations preview (retaining animations_count & engineExtras) & trim quality_findings if needed
  let findings = Array.isArray(base.quality_findings) ? [...base.quality_findings] : [];
  while (true) {
    const candidate = {
      ...base,
      animations: [],
      ...(slimAnims.length > 0 ? { animations_truncated: true } : {}),
      quality_findings: findings,
      ...(findings.length < (base.quality_findings?.length ?? 0) ? { quality_findings_truncated: true } : {}),
    };
    serialized = `${JSON.stringify(candidate)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') <= 1024 || findings.length === 0) break;
    findings = findings.slice(0, Math.floor(findings.length / 2));
  }
  if (Buffer.byteLength(serialized, 'utf8') <= 1024) return serialized;

  // Step 4: Guaranteed <= 1024 UTF-8 bytes even with multi-byte long paths; NEVER truncate `character_id` (R2-N5)!
  const trimUtf8 = (str, maxBytes) => {
    let out = String(str ?? '');
    while (Buffer.byteLength(out, 'utf8') > maxBytes && out.length > 0) {
      out = out.slice(0, Math.max(0, out.length - 4));
    }
    return out;
  };
  let pathBudget = 160;
  while (pathBudget >= 16) {
    const minimal = {
      schema_version: report.schema_version,
      engine: report.engine,
      character_id: report.character_id,
      synced_at: report.synced_at,
      output_dir: trimUtf8(report.output_dir, pathBudget),
      ...(report.manifest_path !== undefined ? { manifest_path: trimUtf8(report.manifest_path, pathBudget) } : {}),
      ...(report.unity_editor_open !== undefined ? { unity_editor_open: report.unity_editor_open } : {}),
      ...(report.sprite_frames_path !== undefined ? { sprite_frames_path: trimUtf8(report.sprite_frames_path, pathBudget) } : {}),
      ...(report.preserved_tres_uid !== undefined ? { preserved_tres_uid: report.preserved_tres_uid } : {}),
      ...(report.anchor !== undefined ? { anchor: report.anchor } : {}),
      texture_filter_recommendation: report.texture_filter_recommendation,
      animations_count: slimAnims.length,
      truncated: true,
    };
    const out = `${JSON.stringify(minimal)}\n`;
    if (Buffer.byteLength(out, 'utf8') <= 1024) return out;
    pathBudget = Math.floor(pathBudget / 2);
  }
  return `${JSON.stringify({
    schema_version: report.schema_version,
    engine: report.engine,
    character_id: report.character_id,
    animations_count: slimAnims.length,
    ...(report.unity_editor_open !== undefined ? { unity_editor_open: report.unity_editor_open } : {}),
    truncated: true,
  })}\n`;
}

/**
 * Shared per-animation source identity check used by ALL 4 engines (Godot, Unity, Phaser, PixiJS — R2-B4).
 * - Always rejects explicit character_id or project_id mismatches.
 * - For official production character packs (`character.json` has `format: 'spritecanvas-character-pack-v1'`),
 *   also REQUIRES every animation `export.json` to carry valid matching `source.character_id` (and `source.project_id` when projectId is known).
 */
export function assertAnimationExportOwnership(
  standardExport,
  slotLabel,
  { effectiveCharId = null, projectId = null, requireStrictSource = false } = {},
) {
  const animCharId = typeof standardExport?.source?.character_id === 'string' && standardExport.source.character_id.trim()
    ? standardExport.source.character_id.trim()
    : null;
  const animProjId = typeof standardExport?.source?.project_id === 'string' && standardExport.source.project_id.trim()
    ? standardExport.source.project_id.trim()
    : null;

  if (requireStrictSource && effectiveCharId && !animCharId) {
    throw new SafeWriteError(
      'CHARACTER_PACK_MISMATCH',
      `Animation "${slotLabel}" is missing required source.character_id in a v1 character pack.`,
    );
  }
  if (effectiveCharId && animCharId && animCharId !== effectiveCharId) {
    throw new SafeWriteError(
      'CHARACTER_PACK_MISMATCH',
      `Animation "${slotLabel}" belongs to character "${animCharId}", expected "${effectiveCharId}".`,
    );
  }
  if (requireStrictSource && projectId && !animProjId) {
    throw new SafeWriteError(
      'CHARACTER_PACK_MISMATCH',
      `Animation "${slotLabel}" is missing required source.project_id in a v1 character pack.`,
    );
  }
  if (projectId && animProjId && animProjId !== projectId) {
    throw new SafeWriteError(
      'CHARACTER_PACK_MISMATCH',
      `Animation "${slotLabel}" belongs to project "${animProjId}", expected "${projectId}".`,
    );
  }
}

/**
 * Non-destructively syncs a validated SpriteCanvas character pack ZIP into a Godot 4 project directory:
 * - Requires `godot/character.tres` and validates all `../` ext_resource texture references exist in the archive (B8).
 * - Checks existing `import_report.json` ownership so a different character can NEVER overwrite or inherit another character's UID (B7).
 * - Stages & CRC-32 verifies the ENTIRE archive into `.spritecanvas/stage-*` BEFORE touching a single file in the target folder,
 *   then commits atomically (PNGs first, JSONs next, `.tres` last) with full backup rollback on mid-commit failure (B8).
 * - Preserves existing `uid="uid://..."` header in `godot/character.tres` on re-sync.
 * - Never writes or deletes `.import` files or overwrites any existing `.tscn` files (`godot/preview.tscn` is created ONLY on first sync).
 * - Detects anchor shifts vs previous sync and emits a compact `<= 1 KB` `import_report.json` (N4, N5).
 */
export async function syncGodotCharacterPack({
  workspaceRoot,
  relativeOutDir,
  zipPath,
  characterId = null,
  characterName = null,
  projectId = null,
  qualityFindings = [],
  creditsSpent = null,
  retryDelaysMs,
  renameImpl,
}) {
  const inspected = await inspectStoredZipFile(zipPath);
  const entryMap = new Map(inspected.entries.map((e) => [e.path, e]));

  // B8: A Godot 4 character pack MUST contain godot/character.tres
  const tresEntry = entryMap.get('godot/character.tres') ?? null;
  if (!tresEntry) {
    throw new SafeWriteError('INVALID_CHARACTER_PACK', 'Archive is not a valid Godot 4 character pack (missing godot/character.tres).');
  }

  // Read & verify small metadata entries first (supports top-level `character_id` from production delivery-build.ts AND nested `character.id`)
  const charJsonEntry = entryMap.get('character.json') ?? null;
  const charMeta = charJsonEntry
    ? JSON.parse((await readVerifiedZipEntry(zipPath, charJsonEntry, { collect: true })).toString('utf8'))
    : null;
  const packCharId = charMeta?.character_id ?? charMeta?.character?.id ?? null;
  if (characterId && packCharId && packCharId !== characterId) {
    throw new SafeWriteError(
      'CHARACTER_PACK_MISMATCH',
      `Archive character.json belongs to "${packCharId}", refusing to sync as "${characterId}".`,
    );
  }
  if (projectId && charMeta?.project_id && charMeta.project_id !== projectId) {
    throw new SafeWriteError(
      'CHARACTER_PACK_MISMATCH',
      `Archive character.json belongs to project "${charMeta.project_id}", expected "${projectId}".`,
    );
  }
  const effectiveCharId = characterId ?? packCharId ?? null;
  const requireStrictSource = charMeta?.format === 'spritecanvas-character-pack-v1';

  // R2-B4: Verify EVERY animations/*/export.json inside the archive belongs to the same character & project BEFORE touching disk!
  for (const entry of inspected.entries) {
    const animMatch = entry.path.match(/^animations\/([^/]+)\/export\.json$/);
    if (!animMatch) continue;
    const exportRaw = (await readVerifiedZipEntry(zipPath, entry, { collect: true })).toString('utf8');
    let parsedExport;
    try {
      parsedExport = JSON.parse(exportRaw);
    } catch {
      throw new SafeWriteError('INVALID_CHARACTER_PACK', `Corrupt export.json at "${entry.path}".`);
    }
    assertAnimationExportOwnership(parsedExport, animMatch[1], {
      effectiveCharId,
      projectId,
      requireStrictSource,
    });
  }

  const tscnEntry = entryMap.get('godot/character.tscn') ?? null;
  const tscnText = tscnEntry ? (await readVerifiedZipEntry(zipPath, tscnEntry, { collect: true })).toString('utf8') : null;
  const newTresRaw = (await readVerifiedZipEntry(zipPath, tresEntry, { collect: true })).toString('utf8');

  // Verify every `../<path>` ext_resource referenced by godot/character.tres exists in this archive (B8)
  for (const match of newTresRaw.matchAll(TRES_EXT_REL_RE)) {
    const refRel = match[1];
    if (!entryMap.has(refRel)) {
      throw new SafeWriteError('INVALID_CHARACTER_PACK', `godot/character.tres references missing archive texture "${refRel}".`);
    }
  }

  const sceneMeta = parseGodotSceneMetadata(tscnText, charMeta);

  // Check existing ownership & engine BEFORE writing anything (B4 / B9 / R2-B5 fail-closed)
  const reportTarget = resolveSafeWorkspaceTarget(workspaceRoot, relativeOutDir, 'import_report.json', { overwrite: true });
  const existingOwner = inspectCharacterDirectoryOwner(reportTarget.targetDir);
  if (existingOwner.status === 'owned') {
    if (!effectiveCharId || existingOwner.characterId !== effectiveCharId) {
      throw new SafeWriteError(
        'CHARACTER_FOLDER_CONFLICT',
        `Directory "${relativeOutDir}" already belongs to character "${existingOwner.characterId}", refusing to overwrite with "${effectiveCharId ?? 'unknown'}".`,
      );
    }
    if (existingOwner.engine && existingOwner.engine !== 'godot4') {
      throw new SafeWriteError(
        'CHARACTER_FOLDER_CONFLICT',
        `Directory "${relativeOutDir}" already belongs to engine "${existingOwner.engine}", refusing to overwrite with "godot4".`,
      );
    }
  } else if (existingOwner.status === 'unknown_existing') {
    throw new SafeWriteError(
      'CHARACTER_FOLDER_CONFLICT',
      `Directory "${relativeOutDir}" already contains unverified or corrupted files (${existingOwner.reason}); refusing to overwrite or inherit its Godot UID.`,
    );
  }

  const tresTarget = resolveSafeWorkspaceTarget(workspaceRoot, join(relativeOutDir, 'godot').replace(/\\/g, '/'), 'character.tres', { overwrite: true });
  let preservedTresUid = null;
  if (existsSync(tresTarget.targetFile)) {
    preservedTresUid = extractTresHeaderUid(readFileSync(tresTarget.targetFile, 'utf8'));
  }

  const previewTarget = resolveSafeWorkspaceTarget(workspaceRoot, join(relativeOutDir, 'godot').replace(/\\/g, '/'), 'preview.tscn', { overwrite: true });
  const characterSceneTarget = resolveSafeWorkspaceTarget(workspaceRoot, join(relativeOutDir, 'godot').replace(/\\/g, '/'), 'character.tscn', { overwrite: true });
  // P2: Compare against the actual on-disk .tscn offset FIRST (preview.tscn or character.tscn) so anchor_shift_warning
  // persists across subsequent syncs UNTIL the developer actually updates AnimatedSprite2D.offset in their Godot scene!
  let previousAnchor = null;
  if (existsSync(previewTarget.targetFile)) {
    const prevPreviewMeta = parseGodotSceneMetadata(readFileSync(previewTarget.targetFile, 'utf8'));
    if (prevPreviewMeta.anchor) previousAnchor = prevPreviewMeta.anchor;
  }
  if (!previousAnchor && existsSync(characterSceneTarget.targetFile)) {
    const prevCharSceneMeta = parseGodotSceneMetadata(readFileSync(characterSceneTarget.targetFile, 'utf8'));
    if (prevCharSceneMeta.anchor) previousAnchor = prevCharSceneMeta.anchor;
  }
  if (!previousAnchor && existsSync(reportTarget.targetFile)) {
    try {
      const prevReport = JSON.parse(readFileSync(reportTarget.targetFile, 'utf8'));
      if (prevReport?.anchor && typeof prevReport.anchor.x === 'number' && typeof prevReport.anchor.y === 'number') {
        previousAnchor = { x: prevReport.anchor.x, y: prevReport.anchor.y };
      }
    } catch { /* report corrupt but ownership already verified via character.json */ }
  }

  // Partition archive files: never overwrite any existing `.tscn` (skip arbitrary `.tscn` files other than first-time `preview.tscn`)
  const pngEntries = [];
  const otherEntries = [];
  for (const entry of inspected.entries) {
    if (entry.path === 'godot/character.tres' || entry.path === 'godot/character.tscn') continue;
    const ext = extname(entry.path).toLowerCase();
    if (ext === '.tscn') continue; // Protect user scenes from archive entries (B8)
    if (ext === '.png') pngEntries.push(entry);
    else otherEntries.push(entry);
  }

  const resolveEntryTarget = (entryPath) => {
    const segs = entryPath.split('/');
    const file = segs.pop();
    const subDir = segs.length ? `${relativeOutDir.replace(/\\/g, '/')}/${segs.join('/')}` : relativeOutDir.replace(/\\/g, '/');
    return resolveSafeWorkspaceTarget(workspaceRoot, subDir, file, { overwrite: true });
  };

  // Validate ALL targets upfront (rejects symlinks/escapes before staging)
  const pngTargets = pngEntries.map((entry) => ({ entry, target: resolveEntryTarget(entry.path) }));
  const otherTargets = otherEntries.map((entry) => ({ entry, target: resolveEntryTarget(entry.path) }));

  // Phase 1 (B8 / B6): Stage & CRC-32 verify 100% of archive files inside validated `.spritecanvas/stage-<rand>` BEFORE modifying target dir
  const runId = randomBytes(8).toString('hex');
  const stageRoot = resolveSafeInternalDir(workspaceRoot, '.spritecanvas', `stage-${runId}`).dirPath;
  const backupRoot = join(resolveSafeInternalDir(workspaceRoot, '.spritecanvas').dirPath, `bak-${runId}`);

  const commitPlan = [];
  let preserveBackupRoot = false;
  try {
    let idx = 0;
    for (const { entry, target } of pngTargets) {
      const staged = join(stageRoot, `${idx++}.staged`);
      await streamZipEntryToFile(zipPath, entry, staged);
      commitPlan.push({ staged, targetFile: target.targetFile, relPath: relative(target.realRoot, target.targetFile).split(sep).join('/') });
    }
    for (const { entry, target } of otherTargets) {
      const staged = join(stageRoot, `${idx++}.staged`);
      await streamZipEntryToFile(zipPath, entry, staged);
      commitPlan.push({ staged, targetFile: target.targetFile, relPath: relative(target.realRoot, target.targetFile).split(sep).join('/') });
    }

    // Stage merged godot/character.tres (with preserved header UID)
    const finalTres = preserveTresHeaderUid(newTresRaw, preservedTresUid);
    const stagedTres = join(stageRoot, `${idx++}.tres`);
    await atomicWriteFile(stagedTres, finalTres, { overwrite: true });
    const spriteFramesRel = relative(tresTarget.realRoot, tresTarget.targetFile).split(sep).join('/');
    commitPlan.push({ staged: stagedTres, targetFile: tresTarget.targetFile, relPath: spriteFramesRel });

    // Stage godot/preview.tscn ONLY if absent on disk
    let previewSceneRel = relative(previewTarget.realRoot, previewTarget.targetFile).split(sep).join('/');
    let previewWritten = false;
    if (tscnText !== null && !existsSync(previewTarget.targetFile)) {
      const stagedPreview = join(stageRoot, `${idx++}.tscn`);
      await atomicWriteFile(stagedPreview, tscnText, { overwrite: true });
      commitPlan.push({ staged: stagedPreview, targetFile: previewTarget.targetFile, relPath: previewSceneRel, createOnly: true });
      previewWritten = true;
    } else if (!existsSync(previewTarget.targetFile)) {
      previewSceneRel = null;
    }

    // Build compact import_report.json (<= 1 KB)
    let anchorShiftWarning = null;
    if (previousAnchor && sceneMeta.anchor && (previousAnchor.x !== sceneMeta.anchor.x || previousAnchor.y !== sceneMeta.anchor.y)) {
      const dx = Number((sceneMeta.anchor.x - previousAnchor.x).toFixed(2));
      const dy = Number((sceneMeta.anchor.y - previousAnchor.y).toFixed(2));
      anchorShiftWarning = {
        previous: previousAnchor,
        current: sceneMeta.anchor,
        delta: { x: dx, y: dy },
        message: `Anchor shifted (${dx},${dy})px; update AnimatedSprite2D.offset.`,
      };
    }

    const animationsSummary = Array.isArray(charMeta?.animations)
      ? charMeta.animations.map((a) => ({
          name: a.name ?? `${a.action_id ?? 'action'}_${a.direction ?? 'east'}`,
          action: a.action_id ?? null,
          direction: a.direction ?? null,
          frames: typeof a.frame_count === 'number' ? a.frame_count : (Array.isArray(a.frames) ? a.frames.length : null),
          loop: typeof a.loop === 'boolean' ? a.loop : null,
        }))
      : [];

    const report = {
      schema_version: 1,
      engine: 'godot4',
      character_id: effectiveCharId,
      character_name: characterName ?? charMeta?.character_name ?? charMeta?.character?.name ?? basename(relativeOutDir),
      synced_at: new Date().toISOString(),
      output_dir: relative(reportTarget.realRoot, reportTarget.targetDir).split(sep).join('/'),
      sprite_frames_path: spriteFramesRel,
      preview_scene_path: previewSceneRel,
      preview_scene_created: previewWritten,
      preserved_tres_uid: preservedTresUid,
      anchor: sceneMeta.anchor,
      anchor_shift_warning: anchorShiftWarning,
      texture_filter_recommendation: sceneMeta.textureFilter,
      animations: animationsSummary,
      quality_findings: Array.isArray(qualityFindings) ? qualityFindings : [],
      ...(creditsSpent !== null ? { credits_spent: creditsSpent } : {}),
    };

    const stagedReport = join(stageRoot, `${idx++}.report.json`);
    await atomicWriteFile(stagedReport, serializeCompactReport(report), { overwrite: true });
    const reportRel = relative(reportTarget.realRoot, reportTarget.targetFile).split(sep).join('/');
    commitPlan.push({ staged: stagedReport, targetFile: reportTarget.targetFile, relPath: reportRel, isReport: true });

    // Phase 2 (B8 / R2-B6): Atomic commit with backup + verified rollback; preserves backupRoot if rollback fails!
    const committedBackups = [];
    const committedCreated = [];
    const writtenFiles = [];
    try {
      for (let i = 0; i < commitPlan.length; i += 1) {
        const step = commitPlan[i];
        mkdirSync(dirname(step.targetFile), { recursive: true });
        if (step.createOnly && existsSync(step.targetFile)) {
          continue;
        }
        const existedBefore = existsSync(step.targetFile);
        let bakFile = null;
        if (existedBefore) {
          mkdirSync(backupRoot, { recursive: true });
          bakFile = join(backupRoot, `${i}.bak`);
          copyFileSync(step.targetFile, bakFile);
        }
        try {
          await atomicRenameWithRetry(step.staged, step.targetFile, { retryDelaysMs, renameImpl });
        } catch (stepErr) {
          // Rename failed before replacing targetFile -> remove unused backup of the untouched file
          if (bakFile && existsSync(bakFile)) {
            try { unlinkSync(bakFile); } catch { /* ignored */ }
          }
          throw stepErr;
        }
        // Register ONLY after rename actually succeeded (R2-B6)
        if (existedBefore && bakFile) {
          committedBackups.push({ bakFile, targetFile: step.targetFile });
        } else {
          committedCreated.push(step.targetFile);
        }
        if (!step.isReport) writtenFiles.push(step.relPath);
      }
    } catch (commitErr) {
      const rollbackFailures = [];
      for (const { bakFile, targetFile } of committedBackups.reverse()) {
        try {
          await atomicRenameWithRetry(bakFile, targetFile, { retryDelaysMs, renameImpl });
        } catch (rbErr) {
          rollbackFailures.push({ target: targetFile, backup: bakFile, error: rbErr?.message ?? String(rbErr) });
        }
      }
      for (const created of committedCreated.reverse()) {
        try {
          if (existsSync(created)) unlinkSync(created);
        } catch (rbErr) {
          rollbackFailures.push({ target: created, backup: null, error: rbErr?.message ?? String(rbErr) });
        }
      }
      if (rollbackFailures.length > 0) {
        preserveBackupRoot = true;
        const detail = rollbackFailures.map((f) => `${f.target} (${f.error})`).join('; ');
        throw new SafeWriteError(
          'ROLLBACK_INCOMPLETE',
          `Sync failed (${commitErr?.message ?? String(commitErr)}) and rollback could not restore: ${detail}. Backups preserved at "${backupRoot}".`,
        );
      }
      throw commitErr;
    }

    return {
      report,
      report_path: reportRel,
      files_written: writtenFiles,
    };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
    if (!preserveBackupRoot) {
      rmSync(backupRoot, { recursive: true, force: true });
    }
  }
}
