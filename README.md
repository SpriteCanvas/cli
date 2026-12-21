# @spritecanvas/cli

Zero-dependency CLI and local stdio MCP server for [SpriteCanvas](https://spritecanvas.com). Upload local character art, quote animation credits before spending, run idempotent generation batches, and sync sprite sheets into Godot 4, Unity, Phaser 3, or PixiJS 8 without overwriting your scenes, prefabs, or code.

Requires **Node.js 22+** and a SpriteCanvas project API key from [spritecanvas.com/app/integrations](https://spritecanvas.com/app/integrations).

## Install and authenticate

Install globally:

```bash
npm install -g @spritecanvas/cli
spritecanvas login
```

Or run directly with `npx`:

```bash
npx -y @spritecanvas/cli@0.1.1 login
```

`spritecanvas login` prompts for your project-scoped API key (hidden terminal input), verifies workspace and project scope via `get_account`, and stores credentials in `~/.config/spritecanvas/credentials.json` with `0600` permissions (Windows user-only ACL). In an interactive terminal, `login` prompts by default (pass `--from-env` to read `SPRITECANVAS_API_KEY` non-interactively).

You can also pass `SPRITECANVAS_API_KEY` for CLI commands (defaults to `https://spritecanvas.com` unless `SPRITECANVAS_ORIGIN` or `--origin` is explicitly set):

```bash
# macOS / Linux
export SPRITECANVAS_API_KEY="sc_..."
```

```powershell
# Windows PowerShell
$env:SPRITECANVAS_API_KEY="sc_..."
```

The local MCP server (`spritecanvas mcp`) reads only the saved `credentials.json` file so plaintext keys stay out of `.mcp.json` and `config.toml`.

## Inspect account and project characters (0 cost)

```bash
spritecanvas account --json
spritecanvas list --json
```

`account` prints live credit balances, API key caps, pricing, and whole-character export eligibility (`export_eligibility`). `list` shows existing characters in your scoped project (pass `--character <id>` to inspect adopted slots).

## 5-step CLI workflow

### 1. Upload local character PNG or WebP files

```bash
spritecanvas upload art/characters/ --json
```

Images must be PNG or WebP and at least **256×256 px** (checked locally before creating any upload session or character). Files are deduplicated by SHA-256, uploaded via SpriteCanvas's 3-step upload API, attached as character baselines, and adopted to `idle/east`. Transparent PNGs queue backdrop flattening automatically on the server.

### 2. Write a manifest and quote credits (0 cost)

Save `spritecanvas.manifest.json` in your game project. This starter manifest costs **5 credits** (fits within an eligible new free account's 14 ready Standard credits, valid for 7 days):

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

To add custom actions beyond the built-ins (`idle`, `walk`, `run`, `jump`, `attack`, `hurt`, `death`), include a non-empty `description` and an explicit `loop` boolean (for example, `{ "action": "shield_bash", "description": "Heavy forward shield bash", "duration_seconds": 5, "loop": false }`, which costs 10 Standard credits).

Quote before spending:

```bash
spritecanvas estimate spritecanvas.manifest.json --json
```

The quote reads live prices from `get_account` (Standard 3s = 5 credits, Standard 5s = 10 credits, Standard 10s = 20 credits; High 5s = 20 credits, High 10s = 40 credits, requiring paid credits and at least 5 seconds) and reports `planned_credits`, `skipped_existing`, `export_eligibility`, budget caps, warnings, and blockers.

### 3. Submit with a hard credit cap

```bash
spritecanvas run spritecanvas.manifest.json --max-credits 5 --json
```

Every planned animation gets a deterministic `request_id` recorded in `.spritecanvas/state.json` before submission. Re-running after a timeout or interrupted terminal recovers existing jobs instead of double charging. If a job ends in terminal `failed` or `canceled`, the next `estimate` marks it `retry_failed` and `run` submits a fresh attempt with a new `request_id`. If a batch hits the API key concurrency limit after submitting at least one job, `run` stops cleanly with `partial: true` and preserves the submitted jobs so you can resume after syncing.

### 4. Sync in the background

```bash
spritecanvas sync --wait --json
```

Polls pending jobs with server-guided backoff (`poll_after_seconds` and `Retry-After`) until finished and records completed video version IDs in `.spritecanvas/state.json`.

### 5. Export and sync into your game engine (paid credit pack or plan)

> **Free vs. paid export note**: `spritecanvas export` downloads whole-character ZIP packs (`export_character_pack`), which require any SpriteCanvas credit pack (starting at $5) or paid plan. Before processing any animation, the CLI checks `export_eligibility`; free accounts stop immediately with `402 EXPORT_FORMAT_PAID` without consuming monthly free exports. Eligible free accounts can still run `login`, `account`, `list`, `upload`, `estimate`, `run`, `sync`, download individual PNG + JSON sheets in the web app or remote MCP `export_animation` within their monthly free export allowance (check `export_eligibility` via `spritecanvas account --json`), or test engine import with free CC0 packs at [spritecanvas.com/free-sprite-sheets/](https://spritecanvas.com/free-sprite-sheets/).

- **Godot 4**:
  ```bash
  spritecanvas export --engine godot4 --out assets/sprites --json
  ```
  Writes under `assets/sprites/<slug>/generated/`, keeps `animations/` relative paths and existing line-1 `uid="uid://..."` headers in `godot/character.tres`, compares anchor drift against your on-disk `.tscn` offset, and never touches `.import` or user `.tscn` files.

- **Unity (2022.2+ and Unity 6)**:
  ```bash
  spritecanvas init unity
  spritecanvas export --engine unity --out Assets/Sprites --json
  ```
  Installs the single-file `Assets/Editor/SpriteCanvasSheetImporter.cs` (zero UPM dependencies). Latest importer verified on both Unity 6000.6.10f1 and Unity 2022.2.21f1 (Windows) across cold Editor restarts. Writes PNG atlases before TexturePacker JSON Hash sheets via atomic rename (never deletes `.meta`), preserves sub-sprite `fileID`s and user curves/events, blocks frame-count shrinks before overwriting PNGs unless `--force` is passed, and scans external `.anim`, `.prefab`, and `.unity` assets under `Assets/` before destructive re-slicing. Add `--unity-batchmode` to run headless import when Unity Editor is closed (`Temp/UnityLockfile` absent).

- **Phaser 3 / PixiJS 8**:
  ```bash
  spritecanvas export --engine phaser --out public/assets/sprites --json
  spritecanvas export --engine pixi --out public/assets/sprites --json
  ```
  Writes TexturePacker JSON Hash sheets (with both `pivot` and `anchor` fields for PixiJS 8 `Spritesheet`) plus `animations_manifest.json` using stable `<char>_<action>_<dir>` keys. Never modifies user `.ts` or `.js` files.

`spritecanvas export` preserves manual web-adopted animation versions by default (pass `--force` to overwrite a web-adopted slot with an older CLI job).

## Local stdio MCP server (7 tools)

Run `spritecanvas login` once in your terminal, then configure your client without putting your API key in the config file (replace `/absolute/path/to/your-game-project` with your game project folder).

**Claude Code / Cursor (`.mcp.json` or `.cursor/mcp.json`)**:

```json
{
  "mcpServers": {
    "spritecanvas": {
      "command": "npx",
      "args": ["-y", "@spritecanvas/cli@0.1.1", "mcp", "--project", "/absolute/path/to/your-game-project"]
    }
  }
}
```

On Windows, if your MCP host does not resolve `npx.cmd` directly, set `"command": "cmd"` and `"args": ["/c", "npx", "-y", "@spritecanvas/cli@0.1.1", "mcp", "--project", "C:\\path\\to\\your-game-project"]`.

**Codex CLI (`~/.codex/config.toml`)**:

```toml
[mcp_servers.spritecanvas]
command = "npx"
args = ["-y", "@spritecanvas/cli@0.1.1", "mcp", "--project", "/absolute/path/to/your-game-project"]
```

On Windows for Codex TOML, if `npx.cmd` is not resolved directly, use `command = "cmd"` and `args = ["/c", "npx", "-y", "@spritecanvas/cli@0.1.1", "mcp", "--project", 'C:\path\to\your-game-project']` (single quotes avoid backslash escaping).

Exposed local tools (all confined to `--project`):

- `spritecanvas_account`: credit balance, API key caps, export eligibility, and live prices (0 credits)
- `spritecanvas_upload`: upload local PNG/WebP character art inside the project
- `spritecanvas_estimate`: dry-run credit quote for a manifest JSON (0 credits)
- `spritecanvas_run`: submit animations with an explicit `max_credits` integer cap
- `spritecanvas_sync`: non-blocking status check (`wait: false` by default)
- `spritecanvas_export`: sync sprite sheets into `godot4`, `unity`, `phaser`, or `pixi` (requires any credit pack or paid plan; for multi-animation exports, running `spritecanvas export` in a terminal avoids short MCP tool timeouts)
- `spritecanvas_init_unity`: install or upgrade `SpriteCanvasSheetImporter.cs`

Need the remote Streamable HTTP endpoint instead? Connect to `https://spritecanvas.com/api/mcp?tools=core` (13 core studio tools). See [spritecanvas.com/mcp/](https://spritecanvas.com/mcp/) and the bundled `SKILL.md` file in this package for agent prompt instructions.

## Glama MCP Directory

Browse SpriteCanvas tools, inspect the server schema, or test requests online with the [Glama MCP Inspector](https://glama.ai/mcp/inspector) on our Glama listing: [SpriteCanvas on Glama](https://glama.ai/mcp/connectors/com.spritecanvas/spritecanvas).

## License

MIT. See the bundled `LICENSE` file.
