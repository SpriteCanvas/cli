---
name: spritecanvas
description: Run SpriteCanvas animations from local character PNG/WebP files, quote credits before spending, track jobs asynchronously, and sync sprite sheets into Godot 4, Unity, Phaser 3, or PixiJS 8 without breaking existing scenes, prefabs, or code.
---

# SpriteCanvas Agent Skill

Use `@spritecanvas/cli` (zero dependencies, Node >= 22) to upload local character art, quote credits, submit idempotent animation batches, wait in the background, and sync sprite sheets into Godot 4, Unity, Phaser 3, or PixiJS 8 without touching user scenes, prefabs, or code.

## Hard rules

1. **Never handle raw API keys in chat or committed files.** Ask the user to run `spritecanvas login` in their own terminal (stores `~/.config/spritecanvas/credentials.json` with `0600` permissions). CLI commands also accept `SPRITECANVAS_API_KEY` (defaults to `https://spritecanvas.com` unless `SPRITECANVAS_ORIGIN` or `--origin` is set), while the local stdio MCP server (`spritecanvas mcp`) reads only the saved `credentials.json`. Never echo secrets or place plaintext keys in `.mcp.json`, `config.toml`, or `state.json`.
2. **Always estimate and get explicit approval before spending.** Run `spritecanvas estimate spritecanvas.manifest.json --json` first. Show the user `planned_credits`, `skipped_existing`, available balance, `export_eligibility`, and warnings. Only run `spritecanvas run` after the user approves a `--max-credits` cap.
3. **Always declare `loop` explicitly on custom actions.** Built-in actions default to their standard cycle (`idle`/`walk`/`run` loop; `attack`/`jump`/`hurt`/`death` play once). Custom actions default to `false` and require a non-empty `description`; set `"loop": true` or `"loop": false` explicitly so generation and frame sampling match.
4. **Never poll long jobs in chat turns.** Animations typically take a few minutes. Submit with `spritecanvas run`, then run `spritecanvas sync --wait` as a background shell process so the conversation stays short and resumable via `.spritecanvas/state.json`.
5. **Distinguish transport retries from failed-job retries.** On a timeout or interrupted call, re-running `spritecanvas run` or `spritecanvas sync` reuses the existing `request_id` in `.spritecanvas/state.json` and avoids double charging. When a job reaches terminal `failed` or `canceled`, the next `estimate` marks it `retry_failed` and `run` automatically mints a fresh `request_id` for a new attempt after budget approval.

## 5-step pipeline

### 1. Install and authenticate (user runs in terminal)

```bash
npm install -g @spritecanvas/cli
spritecanvas login
```

Install globally with `npm install -g @spritecanvas/cli` to run `spritecanvas` directly, or prefix every command below with `npx -y @spritecanvas/cli@0.1.1`. `login` verifies the project-scoped key via `get_account` and saves `workspace_id` and `project_id` locally. Check existing balance, export eligibility, or characters anytime with `spritecanvas account --json` and `spritecanvas list --json`.

### 2. Upload local PNG or WebP character art

```bash
spritecanvas upload art/characters/ --json
```

Validates PNG/WebP format and >= 256×256 px dimensions locally before calling the API, deduplicates by SHA-256, runs the 3-step upload API, creates deterministic characters, attaches baselines (transparent PNGs queue backdrop flattening automatically), and adopts `idle/east`.

### 3. Write a manifest and estimate cost (0 credits)

Create `spritecanvas.manifest.json` (this 1-action starter costs 5 credits and fits an eligible new free account's 14 ready Standard credits, valid for 7 days; add custom actions with explicit `description` and `loop` as needed):

```json
{
  "defaults": { "quality": "standard", "direction": "east", "duration_seconds": 3 },
  "characters": [
    {
      "source": "art/characters/knight.png",
      "name": "Knight",
      "animations": [
        { "action": "walk", "duration_seconds": 3, "loop": true }
      ]
    }
  ]
}
```

Quote before spending:

```bash
spritecanvas estimate spritecanvas.manifest.json --json
```

Pricing reference (read live from `get_account`): Standard 3s = 5 credits, Standard 5s = 10 credits, Standard 10s = 20 credits; High 5s = 20 credits, High 10s = 40 credits (High requires paid credits and >= 5s).

### 4. Submit with hard credit cap and sync in background

```bash
spritecanvas run spritecanvas.manifest.json --max-credits 5 --json
# Run as a background process in your agent/terminal so chat turns do not block:
spritecanvas sync --wait --json
```

Every submitted `job_id` persists in `.spritecanvas/state.json`. Interrupted runs resume without duplicate charges. If a batch hits the API key concurrency limit after submitting at least one job, `run` returns `partial: true` with the submitted jobs; wait for them with `sync --wait` and re-run `run` to submit the remainder.

### 5. Export and sync into your game engine (paid credit pack or plan)

`spritecanvas export` checks `export_eligibility` before processing any animation. Whole-character ZIP packs (`export_character_pack`) require any SpriteCanvas credit pack (starting at $5) or paid plan; free accounts fail cleanly with `402 EXPORT_FORMAT_PAID` and 0 free exports consumed. Eligible free accounts can still export individual PNG + JSON sheets via the web app or remote MCP `export_animation` (subject to account `export_eligibility` and the free monthly export allowance).

Normal `export` preserves versions manually adopted in the web app (pass `--force` to overwrite with an older CLI job). For multi-animation exports, run `spritecanvas export` in a terminal rather than through a short-timeout MCP tool call.

- **Godot 4**: `spritecanvas export --engine godot4 --out assets/sprites --json` — writes under `assets/sprites/<slug>/generated/`, keeps `animations/` relative paths and existing line-1 `uid="uid://..."` headers in `godot/character.tres`, checks anchor drift against on-disk `.tscn` offsets, and never touches `.import` or user `.tscn` files.
- **Unity (2022.2+ and Unity 6)**: run `spritecanvas init unity` once to install `Assets/Editor/SpriteCanvasSheetImporter.cs`, then `spritecanvas export --engine unity --out Assets/Sprites --json`. Latest importer verified on both Unity 6000.6.10f1 and Unity 2022.2.21f1 (Windows) across cold Editor restarts. Writes PNGs before JSON Hash sheets with atomic rename (never deletes `.meta`), preserves sub-sprite `fileID`s and user curves/events, blocks frame-count shrinks before overwriting PNGs unless `--force` is passed, scans external `.anim`/`.prefab`/`.unity` assets before destructive re-slicing; add `--unity-batchmode` to run headless import when Unity Editor is closed (skipped automatically when `Temp/UnityLockfile` exists).
- **Phaser 3 / PixiJS 8**: `spritecanvas export --engine phaser --out public/assets/sprites --json` (or `--engine pixi`) — writes TexturePacker JSON Hash sheets plus `animations_manifest.json` with stable `<char>_<action>_<dir>` keys without touching user `.ts`/`.js` code.

Read the compact `import_report.json` before editing game code and report any `anchor_shift_warning` or `quality_findings` to the user.

## Local stdio MCP and remote MCP

- **Local stdio MCP (7 tools, reads saved credentials)**: run `spritecanvas mcp --project /absolute/path/to/your-game-project` (no plaintext API key in `.mcp.json` or `~/.codex/config.toml`).
- **Remote Streamable HTTP MCP**: connect to `https://spritecanvas.com/api/mcp?tools=core` for the 13 core studio tools.
