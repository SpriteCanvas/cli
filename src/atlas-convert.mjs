import { createHash } from 'node:crypto';
import { SafeWriteError } from './safe-write.mjs';

const MAX_STANDARD_EXPORT_FRAMES = 256;
const MAX_ANIMATION_KEY_LENGTH = 64;
const SAMPLED_FRAME_ID_RE = /^sample:[a-f0-9]+:(\d+)$/i;

const DIRECTION_CANONICAL_MAP = new Map([
  ['e', 'east'],
  ['east', 'east'],
  ['w', 'west'],
  ['west', 'west'],
  ['n', 'north'],
  ['north', 'north'],
  ['s', 'south'],
  ['south', 'south'],
  ['ne', 'northeast'],
  ['northeast', 'northeast'],
  ['nw', 'northwest'],
  ['northwest', 'northwest'],
  ['se', 'southeast'],
  ['southeast', 'southeast'],
  ['sw', 'southwest'],
  ['southwest', 'southwest'],
]);

export function sanitizeIdentifier(raw, fallback = 'item', maxLen = 64) {
  const clean = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, maxLen);
  return clean || fallback;
}

/**
 * Normalizes both short server codes (`E`, `NW`, ...) and full direction names (`east`, `northwest`, ...)
 * into canonical full names so `export.json.source.direction` and `character.json` never diverge (B10).
 */
export function normalizeDirection(raw, fallback = 'east') {
  const clean = String(raw ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');
  return DIRECTION_CANONICAL_MAP.get(clean) ?? (clean ? sanitizeIdentifier(clean, fallback, 16) : fallback);
}

/**
 * Constructs a bounded <= 64 char deterministic animation key `<char>_<action>_<dir>[_<suffix>]`
 * that ALWAYS preserves the full direction and any disambiguation suffix intact (B10).
 */
export function buildBoundedAnimationKey(charSlug, actionSlug, dirSlug, disambigSuffix = '') {
  const cleanDir = normalizeDirection(dirSlug, 'east');
  const cleanSuffix = disambigSuffix ? `_${sanitizeIdentifier(disambigSuffix, 's', 12)}` : '';
  const tail = `_${cleanDir}${cleanSuffix}`;
  const budget = MAX_ANIMATION_KEY_LENGTH - tail.length;
  const safeChar = sanitizeIdentifier(charSlug, 'char', 64);
  const safeAction = sanitizeIdentifier(actionSlug, 'action', 64);

  if (safeChar.length + 1 + safeAction.length <= budget) {
    return `${safeChar}_${safeAction}${tail}`;
  }
  const actionBudget = Math.max(8, Math.min(safeAction.length, Math.floor((budget - 1) / 2)));
  const charBudget = Math.max(4, budget - 1 - actionBudget);
  const trimmedChar = safeChar.slice(0, charBudget).replace(/_+$/, '') || 'char';
  const trimmedAction = safeAction.slice(0, actionBudget).replace(/_+$/, '') || 'act';
  const base = `${trimmedChar}_${trimmedAction}${tail}`;
  if (base.length <= MAX_ANIMATION_KEY_LENGTH) return base;
  return `${trimmedChar.slice(0, Math.max(1, MAX_ANIMATION_KEY_LENGTH - tail.length))}${tail}`;
}

/** Derives a stable 6-char disambiguation token from a slot identifier (independent of slot list ordering — B10). */
export function stableSlotDisambiguator(slotId) {
  return createHash('sha256').update(String(slotId)).digest('hex').slice(0, 6);
}

function normalizeFilter(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'linear' || v === 'bilinear' || v === 'smooth') return 'linear';
  return 'nearest';
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new SafeWriteError('INVALID_STANDARD_EXPORT', `${label} must be a positive integer (got ${value}).`);
  }
}

function assertNonNegativeInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new SafeWriteError('INVALID_STANDARD_EXPORT', `${label} must be a non-negative integer (got ${value}).`);
  }
}

/**
 * Deterministically converts a SpriteCanvas `spritecanvas-standard-v1` animation export
 * into a TexturePacker JSON Hash atlas compatible with Unity (`SpriteCanvasSheetImporter.cs`),
 * Phaser 3 (`load.atlas`), and PixiJS 8 (`Spritesheet` with `anchor`).
 *
 * Guarantees:
 * - B2: Decouples engine slice names from ephemeral `sample:<cache_sig16>:<idx>` IDs so resamples
 *   (e.g. 8 -> 12 -> 8 frames or new video version) keep stable slice names `<animKey>_f000..`
 *   while preserving original `source_frame_id` for provenance.
 * - B10: Uses pre-bounded <= 64 char `animationKey` without post-dedup truncation; normalizes directions.
 * - B11: Emits both `pivot` (Unity/Phaser) and `anchor` (PixiJS 8 `Spritesheet` `defaultAnchor`).
 * - N6: Strict contract validation (max 256 frames, unique non-empty frame_id, required source_size & pivot,
 *   exact total_duration_ms sum match, bounds checks, Unity rotated-frame rejection).
 */
export function convertStandardExportToTexturePackerHash(standardExport, options = {}) {
  if (!standardExport || typeof standardExport !== 'object') {
    throw new SafeWriteError('INVALID_STANDARD_EXPORT', 'Standard export manifest must be a JSON object.');
  }
  if (standardExport.format !== 'spritecanvas-standard-v1') {
    throw new SafeWriteError(
      'INVALID_STANDARD_EXPORT',
      `Unsupported export format "${standardExport.format ?? 'unknown'}"; expected "spritecanvas-standard-v1".`,
    );
  }
  const engine = String(options.engine ?? 'unity').toLowerCase();
  const atlas = standardExport.atlas;
  if (!atlas || typeof atlas !== 'object') {
    throw new SafeWriteError('INVALID_STANDARD_EXPORT', 'Standard export is missing atlas metadata.');
  }
  assertPositiveInt(atlas.width, 'atlas.width');
  assertPositiveInt(atlas.height, 'atlas.height');

  if (!Array.isArray(standardExport.frames) || standardExport.frames.length === 0) {
    throw new SafeWriteError('INVALID_STANDARD_EXPORT', 'Standard export contains no frames.');
  }
  if (standardExport.frames.length > MAX_STANDARD_EXPORT_FRAMES) {
    throw new SafeWriteError(
      'INVALID_STANDARD_EXPORT',
      `Standard export has ${standardExport.frames.length} frames, exceeding maximum ${MAX_STANDARD_EXPORT_FRAMES}.`,
    );
  }

  if (!Number.isInteger(standardExport.total_duration_ms) || standardExport.total_duration_ms <= 0) {
    throw new SafeWriteError('INVALID_STANDARD_EXPORT', 'Standard export is missing a positive integer total_duration_ms.');
  }

  const charSlug = sanitizeIdentifier(options.characterSlug ?? options.characterName ?? standardExport.source?.character_id, 'character');
  const actionSlug = sanitizeIdentifier(options.action ?? standardExport.source?.action_id, 'action');
  const dirSlug = normalizeDirection(options.direction ?? standardExport.source?.direction, 'east');
  const animKey = options.animationKey
    ? String(options.animationKey).trim()
    : buildBoundedAnimationKey(charSlug, actionSlug, dirSlug);
  if (!animKey || animKey.length > MAX_ANIMATION_KEY_LENGTH || !/^[a-z0-9_]+$/.test(animKey)) {
    throw new SafeWriteError('INVALID_STANDARD_EXPORT', `Invalid animationKey "${animKey}".`);
  }
  const imageFileName = String(options.imageFileName ?? `${animKey}.png`);
  const loop = typeof options.loop === 'boolean' ? options.loop : Boolean(standardExport.loop);
  const filter = normalizeFilter(options.filterMode);

  const framesHash = {};
  const frameOrder = [];
  const timelineFrames = [];
  const seenSourceFrameIds = new Set();
  const usedFrameKeys = new Set();
  let totalDurationMs = 0;

  for (let i = 0; i < standardExport.frames.length; i += 1) {
    const f = standardExport.frames[i];
    if (!f || typeof f !== 'object') {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `frames[${i}] is not an object.`);
    }
    if (typeof f.frame_id !== 'string' || !f.frame_id.trim()) {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `frames[${i}] is missing a non-empty string frame_id.`);
    }
    const sourceFrameId = f.frame_id.trim();
    if (seenSourceFrameIds.has(sourceFrameId)) {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `Duplicate frame_id "${sourceFrameId}" in standard export.`);
    }
    seenSourceFrameIds.add(sourceFrameId);

    if (f.rotated !== undefined && typeof f.rotated !== 'boolean') {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `frames[${i}].rotated must be a boolean when provided.`);
    }
    const rotated = f.rotated === true;
    if (rotated && engine === 'unity') {
      throw new SafeWriteError('UNSUPPORTED_ROTATED_FRAME', `Frame ${sourceFrameId} is rotated; Unity sprite slicing does not support rotated frames.`);
    }
    const r = f.rect ?? f.frame;
    if (!r || typeof r !== 'object') {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `frames[${i}] is missing rect.`);
    }
    const rx = r.x;
    const ry = r.y;
    const rw = r.width ?? r.w;
    const rh = r.height ?? r.h;
    assertNonNegativeInt(rx, `frames[${i}].rect.x`);
    assertNonNegativeInt(ry, `frames[${i}].rect.y`);
    assertPositiveInt(rw, `frames[${i}].rect.width`);
    assertPositiveInt(rh, `frames[${i}].rect.height`);
    if (rx + rw > atlas.width || ry + rh > atlas.height) {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `frames[${i}] rect exceeds atlas bounds ${atlas.width}x${atlas.height}.`);
    }

    if (!f.source_size || typeof f.source_size !== 'object') {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `frames[${i}] is missing required source_size.`);
    }
    const srcW = f.source_size.width ?? f.source_size.w;
    const srcH = f.source_size.height ?? f.source_size.h;
    assertPositiveInt(srcW, `frames[${i}].source_size.width`);
    assertPositiveInt(srcH, `frames[${i}].source_size.height`);

    if (!f.trim_offset || typeof f.trim_offset !== 'object') {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `frames[${i}] is missing required trim_offset.`);
    }
    const trimX = f.trim_offset.x;
    const trimY = f.trim_offset.y;
    assertNonNegativeInt(trimX, `frames[${i}].trim_offset.x`);
    assertNonNegativeInt(trimY, `frames[${i}].trim_offset.y`);

    const logicalW = rotated ? rh : rw;
    const logicalH = rotated ? rw : rh;
    if (trimX + logicalW > srcW || trimY + logicalH > srcH) {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `frames[${i}] trim_offset + size exceeds source_size ${srcW}x${srcH}.`);
    }

    const durationMs = f.duration_ms;
    assertPositiveInt(durationMs, `frames[${i}].duration_ms`);

    if (!f.pivot || typeof f.pivot !== 'object'
      || typeof f.pivot.x !== 'number' || !Number.isFinite(f.pivot.x)
      || typeof f.pivot.y !== 'number' || !Number.isFinite(f.pivot.y)) {
      throw new SafeWriteError('INVALID_STANDARD_EXPORT', `frames[${i}] is missing valid numeric pivot.`);
    }
    const pivotX = f.pivot.x;
    const pivotY = f.pivot.y;

    // B2 + R2-B12:
    // - Server sampled IDs (`sample:<cacheSig16>:<idx>`) map to stable slot names (`f000`, `f001`, ...).
    // - Non-sampled IDs keep clean names when lossless; when normalization is lossy (e.g. `hero-1`, uppercase, >32 chars),
    //   append a deterministic 6-char hash of the full raw `sourceFrameId` so valid distinct IDs (`hero-1` vs `hero_1`) never collide!
    const sampledMatch = sourceFrameId.match(SAMPLED_FRAME_ID_RE);
    let stableSlotSuffix;
    if (sampledMatch) {
      stableSlotSuffix = `f${String(Number(sampledMatch[1])).padStart(3, '0')}`;
    } else {
      const normalized = sanitizeIdentifier(sourceFrameId, `f${String(i).padStart(3, '0')}`, 32);
      if (normalized === sourceFrameId) {
        stableSlotSuffix = normalized;
      } else {
        const hash6 = createHash('sha256').update(sourceFrameId).digest('hex').slice(0, 6);
        const prefix = sanitizeIdentifier(sourceFrameId, 'f', 25);
        stableSlotSuffix = `${prefix}_${hash6}`;
      }
    }
    const frameKey = `${animKey}_${stableSlotSuffix}`;
    if (usedFrameKeys.has(frameKey)) {
      throw new SafeWriteError(
        'INVALID_STANDARD_EXPORT',
        `Normalized frame key collision "${frameKey}" for source frame_id "${sourceFrameId}".`,
      );
    }
    usedFrameKeys.add(frameKey);

    const trimmed = trimX !== 0 || trimY !== 0 || logicalW !== srcW || logicalH !== srcH;
    framesHash[frameKey] = {
      filename: frameKey,
      source_frame_id: sourceFrameId,
      frame: { x: rx, y: ry, w: rw, h: rh },
      rotated,
      trimmed,
      spriteSourceSize: { x: trimX, y: trimY, w: logicalW, h: logicalH },
      sourceSize: { w: srcW, h: srcH },
      pivot: { x: pivotX, y: pivotY },
      // B11: PixiJS 8 Spritesheet reads `anchor` to populate `texture.defaultAnchor`
      anchor: { x: pivotX, y: pivotY },
      duration: durationMs,
    };
    frameOrder.push(frameKey);
    timelineFrames.push({
      name: frameKey,
      frame_id: sourceFrameId,
      duration_ms: durationMs,
      start_ms: totalDurationMs,
    });
    totalDurationMs += durationMs;
  }

  if (standardExport.total_duration_ms !== totalDurationMs) {
    throw new SafeWriteError(
      'INVALID_STANDARD_EXPORT',
      `total_duration_ms (${standardExport.total_duration_ms}) does not equal sum of frame durations (${totalDurationMs}).`,
    );
  }

  const sheet = {
    frames: framesHash,
    animations: {
      [animKey]: frameOrder,
    },
    meta: {
      app: 'SpriteCanvas',
      version: '1',
      format: 'RGBA8888',
      image: imageFileName,
      size: { w: atlas.width, h: atlas.height },
      scale: '1',
      loop,
      filter,
      character_id: options.characterId ?? standardExport.source?.character_id ?? null,
      action: actionSlug,
      direction: dirSlug,
      total_duration_ms: totalDurationMs,
      spritecanvas_generated: true,
      ...(options.atlasSha256 ? { atlas_sha256: options.atlasSha256 } : {}),
    },
  };

  return {
    animationKey: animKey,
    action: actionSlug,
    direction: dirSlug,
    loop,
    filter,
    frameCount: frameOrder.length,
    totalDurationMs,
    frameOrder,
    timelineFrames,
    sheet,
  };
}

/**
 * Builds a character-level engine manifest for Phaser 3 (`anims.create` ready)
 * or PixiJS 8 (`Spritesheet` + per-frame timeline ready).
 */
export function buildWebEngineManifest({
  engine,
  characterId,
  characterName,
  characterSlug,
  filterMode,
  animations,
}) {
  const filter = normalizeFilter(filterMode);
  if (engine === 'phaser') {
    return {
      schema_version: 1,
      engine: 'phaser',
      character_id: characterId,
      character_name: characterName,
      character_key: characterSlug,
      pixel_art: filter === 'nearest',
      animations: animations.map((a) => ({
        key: a.animationKey,
        action: a.action,
        direction: a.direction,
        atlas_key: a.animationKey,
        atlas_image: a.imageRelPath,
        atlas_json: a.jsonRelPath,
        loop: a.loop,
        repeat: a.loop ? -1 : 0,
        total_duration_ms: a.totalDurationMs,
        frames: a.timelineFrames.map((f) => ({
          key: a.animationKey,
          frame: f.name,
          duration: f.duration_ms,
        })),
      })),
    };
  }
  return {
    schema_version: 1,
    engine: 'pixi',
    character_id: characterId,
    character_name: characterName,
    character_key: characterSlug,
    scale_mode: filter,
    animations: animations.map((a) => ({
      name: a.animationKey,
      action: a.action,
      direction: a.direction,
      sheet_image: a.imageRelPath,
      sheet_json: a.jsonRelPath,
      loop: a.loop,
      timing_mode: 'per_frame_duration',
      total_duration_ms: a.totalDurationMs,
      frames: a.timelineFrames.map((f) => ({
        name: f.name,
        frame_id: f.frame_id,
        duration_ms: f.duration_ms,
        start_ms: f.start_ms,
      })),
    })),
  };
}
