import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildBoundedAnimationKey,
  buildWebEngineManifest,
  convertStandardExportToTexturePackerHash,
  normalizeDirection,
  stableSlotDisambiguator,
} from './atlas-convert.mjs';
import {
  assertAnimationExportOwnership,
  inspectCharacterDirectoryOwner,
  parseGodotSceneMetadata,
  serializeCompactReport,
  slugifyCharacterFolder,
  streamZipEntryToFile,
} from './godot-sync.mjs';
import {
  SafeWriteError,
  atomicRenameWithRetry,
  atomicWriteFile,
  resolveSafeInternalDir,
  resolveSafeWorkspaceTarget,
} from './safe-write.mjs';
import { inspectStoredZipFile, readVerifiedZipEntry } from './zip-extract.mjs';

const execFileAsync = promisify(execFile);
const UNITY_IMPORTER_TEMPLATE_PATH = fileURLToPath(new URL('../templates/SpriteCanvasSheetImporter.cs', import.meta.url));
const ANIM_EXPORT_RE = /^animations\/([^/]+)\/export\.json$/;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function computeFileSha256(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolveHash, rejectHash) => {
    const rs = createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', resolveHash);
    rs.on('error', rejectHash);
  });
  return hash.digest('hex');
}

function readPngDimensions(filePath) {
  const head = Buffer.alloc(24);
  const fd = openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, head, 0, 24, 0);
  } finally {
    closeSync(fd);
  }
  if (bytesRead < 24 || !PNG_SIG.every((b, i) => head[i] === b) || head.toString('ascii', 12, 16) !== 'IHDR') {
    throw new SafeWriteError('INVALID_PNG', `Atlas file "${basename(filePath)}" is not a valid PNG.`);
  }
  return {
    width: head.readUInt32BE(16),
    height: head.readUInt32BE(20),
  };
}

/** Detects whether Unity Editor currently holds the project lock (`Temp/UnityLockfile`). */
export function hasUnityLockfile(workspaceRoot) {
  return existsSync(join(resolve(workspaceRoot), 'Temp', 'UnityLockfile'));
}

/** Validates that a relative path sits inside a real Unity Editor script folder (`Assets/.../Editor...` or `Packages/.../Editor...`). */
export function isValidUnityEditorDir(relDir) {
  const segs = String(relDir ?? '').replace(/\\/g, '/').split('/').filter((s) => s.length > 0 && s !== '.');
  if (segs.length < 2) return false;
  if (segs[0] !== 'Assets' && segs[0] !== 'Packages') return false;
  return segs.some((seg, idx) => idx >= 1 && seg === 'Editor');
}

function findInstalledUnityImporter(absRoot, recordedRelPath = null) {
  if (recordedRelPath) {
    const cleanRecorded = String(recordedRelPath).replace(/\\/g, '/').replace(/^\/+/, '');
    const parentDir = dirname(cleanRecorded).replace(/\\/g, '/');
    if (isValidUnityEditorDir(parentDir)) {
      try {
        const candidate = resolveSafeWorkspaceTarget(absRoot, parentDir, basename(cleanRecorded), { overwrite: true }).targetFile;
        if (existsSync(candidate)) return candidate;
      } catch { /* fall through to search */ }
    }
  }
  const defaultPath = resolveSafeWorkspaceTarget(absRoot, 'Assets/Editor', 'SpriteCanvasSheetImporter.cs', { overwrite: true }).targetFile;
  if (existsSync(defaultPath)) return defaultPath;

  // Fallback scan under Assets/**/Editor/SpriteCanvasSheetImporter.cs (bounded depth <= 6)
  const assetsRoot = join(absRoot, 'Assets');
  if (!existsSync(assetsRoot)) return null;
  const walk = (dir, depth, insideEditor) => {
    if (depth > 6) return null;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isFile() && insideEditor && ent.name === 'SpriteCanvasSheetImporter.cs') {
        return join(dir, ent.name);
      }
      if (ent.isDirectory()) {
        const hit = walk(join(dir, ent.name), depth + 1, insideEditor || ent.name === 'Editor');
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(assetsRoot, 0, false);
}

/**
 * Installs or upgrades the self-contained single-file `SpriteCanvasSheetImporter.cs`
 * into a valid Unity Editor folder (default `Assets/Editor`).
 * Never writes `.meta` files (Unity manages `.meta` GUIDs itself).
 */
export async function installUnityImporter({
  workspaceRoot,
  targetDir = 'Assets/Editor',
  force = false,
}) {
  if (!isValidUnityEditorDir(targetDir)) {
    throw new SafeWriteError(
      'INVALID_UNITY_EDITOR_DIR',
      `Unity importer target "${targetDir}" must be inside an Editor folder under Assets/ or Packages/ (for example "Assets/Editor" or "Assets/Tools/Editor").`,
    );
  }
  if (!existsSync(UNITY_IMPORTER_TEMPLATE_PATH)) {
    throw new SafeWriteError('TEMPLATE_MISSING', `Bundled Unity importer template not found at "${UNITY_IMPORTER_TEMPLATE_PATH}".`);
  }
  const templateText = readFileSync(UNITY_IMPORTER_TEMPLATE_PATH, 'utf8');
  const templateSha = createHash('sha256').update(templateText, 'utf8').digest('hex');
  const target = resolveSafeWorkspaceTarget(workspaceRoot, targetDir, 'SpriteCanvasSheetImporter.cs', { overwrite: true });
  const relPath = relative(target.realRoot, target.targetFile).split(sep).join('/');

  if (existsSync(target.targetFile)) {
    const existingText = readFileSync(target.targetFile, 'utf8');
    const existingSha = createHash('sha256').update(existingText, 'utf8').digest('hex');
    if (existingSha === templateSha) {
      return {
        installed_path: relPath,
        status: 'up_to_date',
        sha256: templateSha,
      };
    }
    if (!force) {
      const looksLikeSpriteCanvas = existingText.includes('namespace SpriteCanvas.Editor')
        && existingText.includes('class SpriteCanvasSheetImporter');
      throw new SafeWriteError(
        'IMPORTER_EXISTS',
        looksLikeSpriteCanvas
          ? `"${relPath}" already exists with different content (older or customized SpriteCanvas importer). Re-run with --force to upgrade it.`
          : `"${relPath}" already exists and does not appear to be a SpriteCanvas importer. Re-run with --force only if you intend to replace it.`,
      );
    }
  }

  await atomicWriteFile(target.targetFile, templateText, { overwrite: true });
  return {
    installed_path: relPath,
    status: 'installed',
    sha256: templateSha,
  };
}

/**
 * Runs Unity headless `-batchmode` to execute `SpriteCanvasSheetImporter.BatchImport` on `assetsRelDir`.
 * Strictly refuses to launch if `Temp/UnityLockfile` exists (prevents Unity project lock collision).
 * Supports custom Editor installation directories recorded by `spritecanvas init unity --target-dir` (R2-B14).
 */
export async function runUnityBatchImport({
  workspaceRoot,
  assetsRelDir,
  unityBin,
  importerRelPath = null,
  pixelsPerUnit = 100,
  force = false,
  timeoutMs = 180_000,
  execFileImpl = execFileAsync,
}) {
  const absRoot = resolve(workspaceRoot);
  if (hasUnityLockfile(absRoot)) {
    return {
      executed: false,
      skipped_reason: 'unity_editor_open',
      message: 'Unity Editor has this project open (Temp/UnityLockfile detected); skipped -batchmode. Run Assets > SpriteCanvas > Import All Generated Sheets inside Unity.',
      batch_report: null,
    };
  }
  const cleanRel = String(assetsRelDir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleanRel.startsWith('Assets/') && cleanRel !== 'Assets') {
    throw new SafeWriteError('INVALID_UNITY_DIR', `Unity batchmode requires an output directory inside Assets/ (got "${cleanRel}").`);
  }
  if (!unityBin || !existsSync(unityBin)) {
    throw new SafeWriteError(
      'UNITY_BIN_NOT_FOUND',
      'Unity Editor binary not found. Pass --unity-bin <path/to/Unity.exe> or set UNITY_EDITOR_PATH, or run Assets > SpriteCanvas > Import All Generated Sheets manually in Unity.',
    );
  }
  const importerPath = findInstalledUnityImporter(absRoot, importerRelPath);
  if (!importerPath) {
    throw new SafeWriteError(
      'UNITY_IMPORTER_MISSING',
      'SpriteCanvasSheetImporter.cs is not installed in any Unity Editor folder yet. Run `spritecanvas init unity` first.',
    );
  }

  const tmpDir = resolveSafeInternalDir(absRoot, '.spritecanvas', 'tmp').dirPath;
  const reportFile = join(tmpDir, `unity-batch-${randomBytes(6).toString('hex')}.json`);
  const logFile = join(tmpDir, `unity-batch-${randomBytes(6).toString('hex')}.log`);

  const args = [
    '-batchmode',
    '-quit',
    '-nographics',
    '-projectPath', absRoot,
    '-executeMethod', 'SpriteCanvas.Editor.SpriteCanvasSheetImporter.BatchImport',
    '-spritecanvasDir', cleanRel,
    '-spritecanvasPpu', String(pixelsPerUnit),
    '-spritecanvasReport', reportFile,
    '-logFile', logFile,
    ...(force ? ['-spritecanvasForce'] : []),
  ];

  try {
    await execFileImpl(unityBin, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    // N2: Require the batch report file to exist, contain >= 1 sheet, and have 0 errors!
    if (!existsSync(reportFile)) {
      throw new SafeWriteError('UNITY_BATCHMODE_FAILED', `Unity -batchmode exited 0 without producing batch report "${reportFile}".`);
    }
    const batchReport = JSON.parse(readFileSync(reportFile, 'utf8').replace(/^\uFEFF/, ''));
    if (!batchReport || !Array.isArray(batchReport.sheets) || !Array.isArray(batchReport.errors)) {
      throw new SafeWriteError('UNITY_BATCHMODE_FAILED', 'Unity -batchmode produced a malformed batch report.');
    }
    if (batchReport.errors.length > 0) {
      throw new SafeWriteError('UNITY_BATCHMODE_FAILED', `Unity -batchmode reported errors: ${batchReport.errors.join('; ')}`);
    }
    if (batchReport.sheets.length === 0) {
      throw new SafeWriteError('UNITY_BATCHMODE_FAILED', `Unity -batchmode imported 0 sprite sheets under "${cleanRel}".`);
    }
    return {
      executed: true,
      skipped_reason: null,
      batch_report: batchReport,
      log_path: relative(absRoot, logFile).split(sep).join('/'),
    };
  } catch (err) {
    if (err instanceof SafeWriteError) throw err;
    if (existsSync(reportFile)) {
      try {
        const failedReport = JSON.parse(readFileSync(reportFile, 'utf8').replace(/^\uFEFF/, ''));
        if (failedReport && Array.isArray(failedReport.errors) && failedReport.errors.length > 0) {
          throw new SafeWriteError(
            'UNITY_BATCHMODE_FAILED',
            `Unity -batchmode reported errors: ${failedReport.errors.join('; ')}`,
          );
        }
      } catch (reportErr) {
        if (reportErr instanceof SafeWriteError) throw reportErr;
      }
    }
    let tail = '';
    if (existsSync(logFile)) {
      try {
        const lines = readFileSync(logFile, 'utf8').split(/\r?\n/);
        tail = lines.slice(-30).join('\n');
      } catch { /* ignored */ }
    }
    throw new SafeWriteError(
      'UNITY_BATCHMODE_FAILED',
      `Unity -batchmode import failed (${err?.code ?? err?.message ?? 'exit non-zero'}). Log: ${logFile}${tail ? `\n${tail}` : ''}`,
    );
  } finally {
    if (existsSync(reportFile)) {
      try { unlinkSync(reportFile); } catch { /* ignored */ }
    }
  }
}

/**
 * Non-destructively converts & syncs a validated SpriteCanvas character pack ZIP into a
 * Unity (`unity`), Phaser 3 (`phaser`), or PixiJS 8 (`pixi`) project directory.
 *
 * Hard invariants:
 * - B4: Verifies archive character_id / project_id AND every animation's source.character_id / source.project_id;
 *   fail-closed ownership & engine check (`inspectCharacterDirectoryOwner`) rejects existing unverified assets.
 * - B10: Normalizes short/full directions (`E` -> `east`), bounds final keys to <= 64 chars BEFORE deduplication,
 *   and uses deterministic slot-hash disambiguation when collisions occur.
 * - B11: Resolves default filter from real `godot/character.tscn` (`parseGodotSceneMetadata`) and `character.json.normal_map.mode`.
 * - N6: Validates real PNG IHDR dimensions match `export.json.atlas` dimensions.
 * - Strict commit order: ALL `.png` files FIRST, ALL sheet `.json` files NEXT, manifests/report LAST.
 */
export async function syncConvertedCharacterPack({
  engine,
  workspaceRoot,
  relativeOutDir,
  zipPath,
  characterId = null,
  characterName = null,
  projectId = null,
  filterMode = null,
  allowShrink = false,
  qualityFindings = [],
  creditsSpent = null,
  retryDelaysMs,
  renameImpl,
}) {
  if (!['unity', 'phaser', 'pixi'].includes(engine)) {
    throw new SafeWriteError('UNSUPPORTED_ENGINE', `syncConvertedCharacterPack does not handle engine "${engine}".`);
  }

  const inspected = await inspectStoredZipFile(zipPath);
  const entryMap = new Map(inspected.entries.map((e) => [e.path, e]));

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
  const effectiveCharName = characterName ?? charMeta?.character_name ?? charMeta?.character?.name ?? basename(relativeOutDir);
  const requireStrictSource = charMeta?.format === 'spritecanvas-character-pack-v1';

  // R2-B10: Derive character key prefix from the disambiguated character folder name (e.g. `knight_b2c3d4e5` vs `knight`)
  // so two same-named characters NEVER collide in Phaser's global AnimationManager / texture cache!
  const relSegments = relativeOutDir.replace(/\\/g, '/').split('/').filter(Boolean);
  const lastSeg = relSegments[relSegments.length - 1] ?? '';
  const folderSeg = (lastSeg.toLowerCase() === 'generated' && relSegments.length >= 2)
    ? relSegments[relSegments.length - 2]
    : null;
  const baseNameSlug = slugifyCharacterFolder(effectiveCharName, effectiveCharId ?? 'character');
  const charSlug = folderSeg && folderSeg.toLowerCase().startsWith(`${baseNameSlug}_`)
    ? slugifyCharacterFolder(folderSeg, baseNameSlug)
    : baseNameSlug;

  // B11: Resolve filter mode from explicit CLI option -> real godot/character.tscn -> character.json normal_map.mode -> godot.texture_filter -> nearest
  let effectiveFilter = filterMode;
  if (!effectiveFilter) {
    const tscnEntry = entryMap.get('godot/character.tscn') ?? null;
    if (tscnEntry) {
      const tscnText = (await readVerifiedZipEntry(zipPath, tscnEntry, { collect: true })).toString('utf8');
      const sceneMeta = parseGodotSceneMetadata(tscnText, charMeta);
      if (sceneMeta.textureFilter === 'linear') effectiveFilter = 'linear';
    }
  }
  if (!effectiveFilter) {
    if (charMeta?.normal_map?.mode === 'smooth' || charMeta?.godot?.texture_filter === 'linear') {
      effectiveFilter = 'linear';
    } else {
      effectiveFilter = 'nearest';
    }
  }

  // Discover all `animations/<slot>/export.json` entries inside the verified STORED archive
  const animEntries = [];
  for (const entry of inspected.entries) {
    const match = entry.path.match(ANIM_EXPORT_RE);
    if (!match) continue;
    const slotFolder = match[1];
    const atlasPath = `animations/${slotFolder}/atlas.png`;
    const atlasEntry = entryMap.get(atlasPath);
    if (!atlasEntry) {
      throw new SafeWriteError('INVALID_CHARACTER_PACK', `Animation "${slotFolder}" is missing "${atlasPath}" in archive.`);
    }
    animEntries.push({ slotFolder, exportEntry: entry, atlasEntry });
  }
  animEntries.sort((a, b) => a.slotFolder.localeCompare(b.slotFolder));
  if (animEntries.length === 0) {
    throw new SafeWriteError('INVALID_CHARACTER_PACK', 'Archive contains no animations/*/export.json entries to convert.');
  }

  const charAnimLookup = new Map();
  if (Array.isArray(charMeta?.animations)) {
    for (const a of charMeta.animations) {
      if (typeof a?.name === 'string') charAnimLookup.set(a.name, a);
    }
  }

  const cleanRelOut = relativeOutDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const reportTarget = resolveSafeWorkspaceTarget(workspaceRoot, cleanRelOut, 'import_report.json', { overwrite: true });

  // B4 + B9: Fail-closed ownership & engine check BEFORE writing a single byte
  const existingOwner = inspectCharacterDirectoryOwner(reportTarget.targetDir);
  if (existingOwner.status === 'owned') {
    if (!effectiveCharId || existingOwner.characterId !== effectiveCharId) {
      throw new SafeWriteError(
        'CHARACTER_FOLDER_CONFLICT',
        `Directory "${relativeOutDir}" already belongs to character "${existingOwner.characterId}", refusing to overwrite with "${effectiveCharId ?? 'unknown'}".`,
      );
    }
    if (existingOwner.engine && existingOwner.engine !== engine) {
      throw new SafeWriteError(
        'CHARACTER_FOLDER_CONFLICT',
        `Directory "${relativeOutDir}" already belongs to engine "${existingOwner.engine}", refusing to overwrite with "${engine}".`,
      );
    }
  } else if (existingOwner.status === 'unknown_existing') {
    throw new SafeWriteError(
      'CHARACTER_FOLDER_CONFLICT',
      `Directory "${relativeOutDir}" already contains unverified or corrupted files (${existingOwner.reason}); refusing to overwrite.`,
    );
  }

  const runId = randomBytes(8).toString('hex');
  const stageRoot = resolveSafeInternalDir(workspaceRoot, '.spritecanvas', `stage-${runId}`).dirPath;
  const backupRoot = join(resolveSafeInternalDir(workspaceRoot, '.spritecanvas').dirPath, `bak-${runId}`);

  // R2-B10: Load persisted `animation_key_map` from existing character.json so removing/adding colliding actions
  // (`A -> A+B -> B -> A`) NEVER reassigns or hijacks an existing action's PNG/JSON path or key!
  const previousKeyMap = {};
  const existingCharJsonPath = join(reportTarget.targetDir, 'character.json');
  if (existingOwner.status === 'owned' && existsSync(existingCharJsonPath)) {
    try {
      const prevChar = JSON.parse(readFileSync(existingCharJsonPath, 'utf8'));
      if (prevChar?.animation_key_map && typeof prevChar.animation_key_map === 'object') {
        for (const [k, v] of Object.entries(prevChar.animation_key_map)) {
          if (typeof v === 'string' && v.trim()) previousKeyMap[k] = v.trim();
        }
      }
      if (Array.isArray(prevChar?.animations)) {
        for (const a of prevChar.animations) {
          const rawAct = typeof a?.raw_action_id === 'string' ? a.raw_action_id : a?.action_id;
          const dir = typeof a?.direction === 'string' ? normalizeDirection(a.direction, 'east') : null;
          if (rawAct && dir && typeof a?.name === 'string' && a.name.trim()) {
            const rk = `${rawAct}|${dir}`;
            if (!previousKeyMap[rk]) previousKeyMap[rk] = a.name.trim();
          }
        }
      }
    } catch { /* ignored; ownership already verified */ }
  }
  const mergedKeyMap = { ...previousKeyMap };
  const reservedKeys = new Set(Object.values(mergedKeyMap));

  const pngSteps = [];
  const jsonSteps = [];
  const metaSteps = [];
  const convertedAnims = [];
  const usedFinalKeys = new Set();
  let preserveBackupRoot = false;

  try {
    // First pass: parse & verify ALL export.json metadata and detect unallocated base-key collisions (R2-B4 + R2-B10)
    const parsedEntries = [];
    const unallocatedBaseKeyCounts = new Map();
    for (const item of animEntries) {
      const exportRaw = (await readVerifiedZipEntry(zipPath, item.exportEntry, { collect: true })).toString('utf8');
      const standardExport = JSON.parse(exportRaw);
      const metaHint = charAnimLookup.get(item.slotFolder) ?? null;

      // R2-B4: Shared strict per-animation ownership verification
      assertAnimationExportOwnership(standardExport, item.slotFolder, {
        effectiveCharId,
        projectId,
        requireStrictSource,
      });

      // B10: Prefer canonical direction (normalized to full name: E -> east, NW -> northwest)
      let rawAction = standardExport?.source?.action_id ?? metaHint?.action_id ?? null;
      let rawDirection = metaHint?.direction ?? standardExport?.source?.direction ?? null;
      if (!rawAction || !rawDirection) {
        const parts = item.slotFolder.split('_');
        if (parts.length >= 2) {
          rawDirection = rawDirection ?? parts[parts.length - 1];
          rawAction = rawAction ?? parts.slice(0, -1).join('_');
        } else {
          rawAction = rawAction ?? item.slotFolder;
          rawDirection = rawDirection ?? 'east';
        }
      }
      const direction = normalizeDirection(rawDirection, 'east');
      const loop = typeof standardExport.loop === 'boolean'
        ? standardExport.loop
        : (typeof metaHint?.loop === 'boolean' ? metaHint.loop : false);

      const rawSlotKey = `${rawAction}|${direction}`;
      const baseKey = buildBoundedAnimationKey(charSlug, rawAction, direction);
      if (!mergedKeyMap[rawSlotKey]) {
        unallocatedBaseKeyCounts.set(baseKey, (unallocatedBaseKeyCounts.get(baseKey) ?? 0) + 1);
      }
      parsedEntries.push({ ...item, standardExport, rawAction, direction, loop, rawSlotKey, baseKey });
    }

    let idx = 0;
    for (const entry of parsedEntries) {
      // Stream & CRC-32 verify PNG into staging directory, hash it, and verify real PNG IHDR matches export.json (N6)
      const stagedPng = join(stageRoot, `${idx++}.png`);
      await streamZipEntryToFile(zipPath, entry.atlasEntry, stagedPng);
      const pngDims = readPngDimensions(stagedPng);
      if (
        entry.standardExport?.atlas?.width !== pngDims.width
        || entry.standardExport?.atlas?.height !== pngDims.height
      ) {
        throw new SafeWriteError(
          'INVALID_STANDARD_EXPORT',
          `Animation "${entry.slotFolder}" atlas.png dimensions (${pngDims.width}x${pngDims.height}) do not match export.json (${entry.standardExport?.atlas?.width}x${entry.standardExport?.atlas?.height}).`,
        );
      }
      const atlasSha256 = await computeFileSha256(stagedPng);

      // R2-B10: Reuse historical assignment if present; otherwise allocate bounded key avoiding ALL historical & current reserved keys!
      let finalKey = mergedKeyMap[entry.rawSlotKey] ?? null;
      if (!finalKey) {
        const collidesInBatch = (unallocatedBaseKeyCounts.get(entry.baseKey) ?? 0) > 1;
        if (!collidesInBatch && !reservedKeys.has(entry.baseKey) && !usedFinalKeys.has(entry.baseKey)) {
          finalKey = entry.baseKey;
        } else {
          const disambig = stableSlotDisambiguator(entry.rawSlotKey);
          finalKey = buildBoundedAnimationKey(charSlug, entry.rawAction, entry.direction, disambig);
          let bump = 2;
          while (reservedKeys.has(finalKey) || usedFinalKeys.has(finalKey)) {
            finalKey = buildBoundedAnimationKey(charSlug, entry.rawAction, entry.direction, `${disambig}${bump++}`);
          }
        }
        mergedKeyMap[entry.rawSlotKey] = finalKey;
        reservedKeys.add(finalKey);
      }
      usedFinalKeys.add(finalKey);

      const pngFileName = `${finalKey}.png`;
      const jsonFileName = `${finalKey}.json`;
      const converted = convertStandardExportToTexturePackerHash(entry.standardExport, {
        engine,
        characterId: effectiveCharId,
        characterName: effectiveCharName,
        characterSlug: charSlug,
        action: entry.rawAction,
        direction: entry.direction,
        animationKey: finalKey,
        imageFileName: pngFileName,
        loop: entry.loop,
        filterMode: effectiveFilter,
        atlasSha256,
      });

      const pngTarget = resolveSafeWorkspaceTarget(workspaceRoot, cleanRelOut, pngFileName, { overwrite: true });
      const jsonTarget = resolveSafeWorkspaceTarget(workspaceRoot, cleanRelOut, jsonFileName, { overwrite: true });

      const stagedJson = join(stageRoot, `${idx++}.json`);
      await atomicWriteFile(stagedJson, `${JSON.stringify(converted.sheet, null, 2)}\n`, { overwrite: true });

      const pngRel = relative(pngTarget.realRoot, pngTarget.targetFile).split(sep).join('/');
      const jsonRel = relative(jsonTarget.realRoot, jsonTarget.targetFile).split(sep).join('/');

      pngSteps.push({ staged: stagedPng, targetFile: pngTarget.targetFile, relPath: pngRel });
      jsonSteps.push({ staged: stagedJson, targetFile: jsonTarget.targetFile, relPath: jsonRel });
      convertedAnims.push({
        ...converted,
        rawAction: entry.rawAction,
        imageFileName: pngFileName,
        jsonFileName,
        imageRelPath: pngRel,
        jsonRelPath: jsonRel,
      });
    }

    // B9: Unity pre-disk-write shrink guard! Before overwriting ANY existing PNG/JSON on disk,
    // verify no animation shrank in frame count unless `allowShrink` (--force) was explicitly passed.
    if (engine === 'unity' && !allowShrink && existingOwner.status === 'owned') {
      const prevFrameCounts = new Map();
      if (existsSync(existingCharJsonPath)) {
        try {
          const prevChar = JSON.parse(readFileSync(existingCharJsonPath, 'utf8'));
          if (Array.isArray(prevChar?.animations)) {
            for (const prevAnim of prevChar.animations) {
              if (typeof prevAnim?.name === 'string' && Number.isInteger(prevAnim?.frame_count) && prevAnim.frame_count > 0) {
                prevFrameCounts.set(prevAnim.name, prevAnim.frame_count);
              }
            }
          }
        } catch { /* ignored */ }
      }
      const shrunk = [];
      for (const a of convertedAnims) {
        let prevCount = prevFrameCounts.get(a.animationKey) ?? null;
        const existingSheetPath = join(reportTarget.targetDir, a.jsonFileName);
        if (existsSync(existingSheetPath)) {
          try {
            const prevSheet = JSON.parse(readFileSync(existingSheetPath, 'utf8'));
            if (prevSheet?.frames && typeof prevSheet.frames === 'object' && !Array.isArray(prevSheet.frames)) {
              const sheetCount = Object.keys(prevSheet.frames).length;
              if (sheetCount > 0) prevCount = prevCount === null ? sheetCount : Math.max(prevCount, sheetCount);
            }
          } catch { /* ignored */ }
        }
        if (prevCount !== null && a.frameCount < prevCount) {
          shrunk.push({ animation: a.animationKey, previous_frames: prevCount, new_frames: a.frameCount });
        }
      }
      if (shrunk.length > 0) {
        const summary = shrunk.map((s) => `${s.animation} (${s.previous_frames} -> ${s.new_frames} frames)`).join(', ');
        throw new SafeWriteError(
          'UNITY_SHRINK_CONFIRMATION_REQUIRED',
          `Refusing to overwrite Unity sprite sheet(s) on disk because frame count shrank: ${summary}. Shrinking slices can break Sprite references in Unity Prefabs, Scenes, or custom AnimationClips. Verify no Unity assets depend on removed frames, then re-run with --force.`,
        );
      }
    }

    // Write engine-specific manifest for Phaser 3 / PixiJS 8
    let manifestRel = null;
    if (engine === 'phaser' || engine === 'pixi') {
      const manifestTarget = resolveSafeWorkspaceTarget(workspaceRoot, cleanRelOut, 'animations_manifest.json', { overwrite: true });
      const webManifest = buildWebEngineManifest({
        engine,
        characterId: effectiveCharId,
        characterName: effectiveCharName,
        characterSlug: charSlug,
        filterMode: effectiveFilter,
        animations: convertedAnims,
      });
      const stagedManifest = join(stageRoot, `${idx++}.manifest.json`);
      await atomicWriteFile(stagedManifest, `${JSON.stringify(webManifest, null, 2)}\n`, { overwrite: true });
      manifestRel = relative(manifestTarget.realRoot, manifestTarget.targetFile).split(sep).join('/');
      metaSteps.push({ staged: stagedManifest, targetFile: manifestTarget.targetFile, relPath: manifestRel });
    }

    // Write normalized character.json with top-level `character_id`, `engine`, and persisted `animation_key_map` (R2-B10)
    const charOutTarget = resolveSafeWorkspaceTarget(workspaceRoot, cleanRelOut, 'character.json', { overwrite: true });
    const normalizedCharJson = {
      schema_version: 1,
      engine,
      character_id: effectiveCharId,
      character_name: effectiveCharName,
      character_slug: charSlug,
      filter: effectiveFilter,
      animation_key_map: mergedKeyMap,
      animations: convertedAnims.map((a) => ({
        name: a.animationKey,
        action_id: a.action,
        raw_action_id: a.rawAction,
        direction: a.direction,
        frame_count: a.frameCount,
        duration_ms: a.totalDurationMs,
        loop: a.loop,
        image: a.imageFileName,
        json: a.jsonFileName,
      })),
    };
    const stagedCharJson = join(stageRoot, `${idx++}.character.json`);
    await atomicWriteFile(stagedCharJson, `${JSON.stringify(normalizedCharJson, null, 2)}\n`, { overwrite: true });
    metaSteps.push({
      staged: stagedCharJson,
      targetFile: charOutTarget.targetFile,
      relPath: relative(charOutTarget.realRoot, charOutTarget.targetFile).split(sep).join('/'),
    });

    const unityLockOpen = engine === 'unity' ? hasUnityLockfile(workspaceRoot) : false;
    const report = {
      schema_version: 1,
      engine,
      character_id: effectiveCharId,
      character_name: effectiveCharName,
      synced_at: new Date().toISOString(),
      output_dir: relative(reportTarget.realRoot, reportTarget.targetDir).split(sep).join('/'),
      ...(manifestRel ? { manifest_path: manifestRel } : {}),
      ...(engine === 'unity' ? { unity_editor_open: unityLockOpen } : {}),
      texture_filter_recommendation: effectiveFilter,
      animations: convertedAnims.map((a) => ({
        name: a.animationKey,
        action: a.action,
        direction: a.direction,
        frames: a.frameCount,
        loop: a.loop,
      })),
      quality_findings: Array.isArray(qualityFindings) ? qualityFindings : [],
      ...(creditsSpent !== null ? { credits_spent: creditsSpent } : {}),
    };
    const stagedReport = join(stageRoot, `${idx++}.report.json`);
    await atomicWriteFile(stagedReport, serializeCompactReport(report), { overwrite: true });
    const reportRel = relative(reportTarget.realRoot, reportTarget.targetFile).split(sep).join('/');
    metaSteps.push({ staged: stagedReport, targetFile: reportTarget.targetFile, relPath: reportRel, isReport: true });

    // Strict commit order: ALL PNGs first -> ALL JSON sheets next -> manifests/character.json/import_report.json last!
    const commitPlan = [...pngSteps, ...jsonSteps, ...metaSteps];
    const committedBackups = [];
    const committedCreated = [];
    const writtenFiles = [];
    try {
      for (let i = 0; i < commitPlan.length; i += 1) {
        const step = commitPlan[i];
        mkdirSync(dirname(step.targetFile), { recursive: true });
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
          if (bakFile && existsSync(bakFile)) {
            try { unlinkSync(bakFile); } catch { /* ignored */ }
          }
          throw stepErr;
        }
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
      ...(manifestRel ? { manifest_path: manifestRel } : {}),
      ...(engine === 'unity' ? { unity_editor_open: unityLockOpen } : {}),
    };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
    if (!preserveBackupRoot) {
      rmSync(backupRoot, { recursive: true, force: true });
    }
  }
}
