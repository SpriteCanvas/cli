#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  commandAccount,
  commandEstimate,
  commandExport,
  commandInitUnity,
  commandList,
  commandLogin,
  commandRun,
  commandSync,
  commandUpload,
} from './commands.mjs';
import { DEFAULT_ORIGIN } from './credentials.mjs';
import { runStdioMcpServer } from './mcp-stdio.mjs';

const BOOLEAN_FLAGS = new Set([
  'json',
  'wait',
  'unity-batchmode',
  'force',
  'help',
  'version',
  'from-env',
]);

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          // B6: Boolean flags NEVER swallow the following positional argument (e.g., `upload --json art/`)!
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] ?? 'help', rest: positionals.slice(1), flags };
}

function promptHiddenKey() {
  return new Promise((resolveKey, rejectKey) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { data += chunk; });
      process.stdin.on('end', () => resolveKey(data.trim()));
      process.stdin.on('error', rejectKey);
      return;
    }
    process.stderr.write('Paste your SpriteCanvas API key (input hidden): ');
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off('data', onData);
        process.stderr.write('\n');
        resolveKey(value.trim());
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off('data', onData);
        process.stderr.write('\n');
        rejectKey(new Error('Canceled by user.'));
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function printHelp() {
  process.stdout.write(`SpriteCanvas CLI — AI sprite sheet pipeline & non-destructive engine sync

Usage:
  spritecanvas login [--origin <url>] [--from-env] [--json]
  spritecanvas account [--origin <url>] [--json]
  spritecanvas list [--character <id-or-name>] [--project <dir>] [--json]
  spritecanvas upload <file-or-dir> [--project <dir>] [--name <name>] [--description <text>] [--style <text>] [--json]
  spritecanvas estimate <manifest.json> [--project <dir>] [--json]
  spritecanvas run <manifest.json> --max-credits <N> [--project <dir>] [--json]
  spritecanvas sync [--wait] [--max-wait-s <sec>] [--project <dir>] [--json]
  spritecanvas export --engine godot4|unity|phaser|pixi [--out <rel-dir>] [--character <id-or-name>] [--frames <n>] [--columns <n>] [--padding <n>] [--filter nearest|linear] [--unity-batchmode] [--unity-bin <path>] [--ppu <n>] [--force] [--project <dir>] [--json]
  spritecanvas init unity [--target-dir <Assets/Editor>] [--force] [--project <dir>] [--json]
  spritecanvas mcp [--project <dir>] [--origin <url>]

Environment:
  SPRITECANVAS_API_KEY       Scoped project API key (overrides ~/.config/spritecanvas/credentials.json; defaults to ${DEFAULT_ORIGIN})
  SPRITECANVAS_ORIGIN        Explicit API origin override (default: ${DEFAULT_ORIGIN})
  SPRITECANVAS_CONFIG_DIR    Custom directory for credentials.json
  UNITY_EDITOR_PATH          Optional path to Unity.exe for --unity-batchmode
`);
}

function printResult(data, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data)}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function parseBooleanFlag(value, flagName) {
  if (value === undefined || value === false) return false;
  if (value === true) return true;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`Invalid boolean value "${value}" for --${flagName}. Use true or false.`);
}

function parseIntFlag(value, flagName, fallback) {
  if (value === undefined) return fallback;
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid integer value "${value}" for --${flagName}.`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Integer out of range for --${flagName}: "${value}".`);
  }
  return num;
}

function parsePositiveNumberFlag(value, flagName, fallback) {
  if (value === undefined) return fallback;
  const num = Number(String(value).trim());
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid positive number "${value}" for --${flagName}.`);
  }
  return num;
}

function wantsJsonOutput(argv) {
  return argv.some((arg) => arg === '--json' || arg === '--json=true' || arg === '--json=1');
}

export async function runCli(argv = process.argv.slice(2)) {
  const { command, rest, flags } = parseCliArgs(argv);
  const asJson = parseBooleanFlag(flags.json, 'json');
  const projectRoot = typeof flags.project === 'string' ? flags.project : process.cwd();
  const origin = typeof flags.origin === 'string' ? flags.origin : undefined;

  if (flags.version) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (asJson) {
      printResult({ name: pkg.name, version: pkg.version }, true);
    } else {
      process.stdout.write(`${pkg.name} ${pkg.version}\n`);
    }
    return;
  }
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  let out;
  switch (command) {
    case 'login': {
      const fromEnv = parseBooleanFlag(flags['from-env'], 'from-env');
      let key;
      if (typeof flags['api-key'] === 'string') {
        process.stderr.write('Warning: avoid passing --api-key in shell history; prefer interactive `spritecanvas login`.\n');
        key = flags['api-key'];
      } else if (fromEnv || (!process.stdin.isTTY && process.env.SPRITECANVAS_API_KEY)) {
        key = process.env.SPRITECANVAS_API_KEY;
      } else {
        if (process.env.SPRITECANVAS_API_KEY) {
          process.stderr.write('Note: SPRITECANVAS_API_KEY is set in your environment; prompting interactively (pass --from-env to save the env key).\n');
        }
        key = await promptHiddenKey();
      }
      out = await commandLogin({ apiKey: key, origin: origin ?? DEFAULT_ORIGIN });
      break;
    }
    case 'account': {
      out = await commandAccount({ origin });
      break;
    }
    case 'list': {
      out = await commandList({
        character: typeof flags.character === 'string' ? flags.character : rest[0],
        projectRoot,
        origin,
      });
      break;
    }
    case 'upload': {
      if (!rest[0]) throw new Error('Usage: spritecanvas upload <file-or-dir>');
      out = await commandUpload({
        targetPath: rest[0],
        projectRoot,
        name: typeof flags.name === 'string' ? flags.name : undefined,
        description: typeof flags.description === 'string' ? flags.description : undefined,
        style: typeof flags.style === 'string' ? flags.style : undefined,
        origin,
      });
      break;
    }
    case 'estimate': {
      if (!rest[0]) throw new Error('Usage: spritecanvas estimate <manifest.json>');
      out = await commandEstimate({ manifestPath: rest[0], projectRoot, origin });
      break;
    }
    case 'run': {
      if (!rest[0]) throw new Error('Usage: spritecanvas run <manifest.json> --max-credits <N>');
      const maxCredits = flags['max-credits'] !== undefined ? parseIntFlag(flags['max-credits'], 'max-credits', undefined) : undefined;
      out = await commandRun({ manifestPath: rest[0], maxCredits, projectRoot, origin });
      break;
    }
    case 'sync': {
      out = await commandSync({
        projectRoot,
        wait: parseBooleanFlag(flags.wait, 'wait'),
        maxWaitSeconds: parseIntFlag(flags['max-wait-s'], 'max-wait-s', 900),
        origin,
      });
      break;
    }
    case 'export': {
      const forceFlag = parseBooleanFlag(flags.force, 'force');
      out = await commandExport({
        engine: typeof flags.engine === 'string' ? flags.engine : 'godot4',
        outDir: typeof flags.out === 'string' ? flags.out : undefined,
        character: typeof flags.character === 'string' ? flags.character : undefined,
        frames: parseIntFlag(flags.frames, 'frames', 8),
        columns: parseIntFlag(flags.columns, 'columns', 4),
        padding: parseIntFlag(flags.padding, 'padding', 2),
        filterMode: typeof flags.filter === 'string' ? flags.filter : undefined,
        unityBatchmode: parseBooleanFlag(flags['unity-batchmode'], 'unity-batchmode'),
        unityBin: typeof flags['unity-bin'] === 'string' ? flags['unity-bin'] : undefined,
        pixelsPerUnit: parsePositiveNumberFlag(flags.ppu, 'ppu', 100),
        unityForce: forceFlag,
        force: forceFlag,
        projectRoot,
        origin,
      });
      break;
    }
    case 'init': {
      const target = String(rest[0] ?? '').trim().toLowerCase();
      if (target !== 'unity') {
        throw new Error('Usage: spritecanvas init unity [--target-dir Assets/Editor] [--force]');
      }
      out = await commandInitUnity({
        projectRoot,
        targetDir: typeof flags['target-dir'] === 'string' ? flags['target-dir'] : 'Assets/Editor',
        force: parseBooleanFlag(flags.force, 'force'),
      });
      break;
    }
    case 'mcp': {
      await runStdioMcpServer({ projectRoot, origin });
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Run \`spritecanvas --help\` to see available commands.`);
  }
  printResult(out, asJson);
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const entry = realpathSync(process.argv[1]);
    const self = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isDirectExecution()) {
  const argv = process.argv.slice(2);
  runCli(argv).catch((err) => {
    const code = err?.code ?? 'CLI_ERROR';
    const message = err?.message ?? String(err);
    const status = Number.isInteger(err?.status) && err.status > 0 ? err.status : undefined;
    if (wantsJsonOutput(argv)) {
      const payload = {
        ok: false,
        error: {
          code,
          message,
          ...(status !== undefined ? { status } : {}),
          ...(err?.details !== undefined && err?.details !== null ? { details: err.details } : {}),
        },
      };
      process.stderr.write(`${JSON.stringify(payload)}\n`);
    } else {
      process.stderr.write(`${code}: ${message}\n`);
    }
    process.exitCode = 1;
  });
}
