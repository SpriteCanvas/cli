import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createSpriteCanvasClient } from './api-client.mjs';
import {
  commandEstimate,
  commandExport,
  commandInitUnity,
  commandRun,
  commandSync,
  commandUpload,
} from './commands.mjs';
import { resolveCredentials } from './credentials.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

/**
 * Compact 7-tool local stdio MCP surface (strictly <= 8 tools per Plan Phase 3).
 * Wraps the exact same CLI core (`commands.mjs`) and strictly reads ~/.config/spritecanvas/credentials.json
 * (allowEnvKey=false, origin-bound) so MCP client config files never store plaintext API keys (B7).
 */
export const LOCAL_MCP_TOOLS = [
  {
    name: 'spritecanvas_account',
    description: 'Inspect SpriteCanvas credit balance, API key daily/lifetime caps, export_allowance eligibility, and current animation prices. Zero credit cost.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'spritecanvas_upload',
    description: 'Upload a local PNG/WebP character baseline image or directory (SHA-256 deduplicated) inside the project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Relative path inside the project workspace to a PNG/WebP file or directory.' },
        name: { type: 'string', minLength: 1, maxLength: 160, description: 'Optional character name (single file upload only).' },
        description: { type: 'string', maxLength: 2000, description: 'Optional character description.' },
        style: { type: 'string', maxLength: 200, description: 'Optional art style hint.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'spritecanvas_estimate',
    description: 'Zero-cost dry-run quote for a sprite manifest JSON inside the project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        manifest_path: { type: 'string', minLength: 1, description: 'Relative path to the manifest JSON file inside the workspace.' },
      },
      required: ['manifest_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'spritecanvas_run',
    description: 'Submit manifest animation jobs with a strict server-enforced max_credits budget cap and deterministic idempotency.',
    inputSchema: {
      type: 'object',
      properties: {
        manifest_path: { type: 'string', minLength: 1, description: 'Relative path to the manifest JSON file inside the workspace.' },
        max_credits: { type: 'integer', minimum: 0, description: 'Explicit non-negative integer budget cap approved by the user.' },
      },
      required: ['manifest_path', 'max_credits'],
      additionalProperties: false,
    },
  },
  {
    name: 'spritecanvas_sync',
    description: 'Poll pending jobs recorded in .spritecanvas/state.json. Defaults to a single non-blocking check (wait=false) to avoid MCP timeouts.',
    inputSchema: {
      type: 'object',
      properties: {
        wait: { type: 'boolean', description: 'When true, polls with backoff until jobs complete or max_wait_seconds elapses (default false).' },
        max_wait_seconds: { type: 'integer', minimum: 1, maximum: 900, description: 'Maximum seconds to wait when wait=true (default 60).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'spritecanvas_export',
    description: 'Non-destructively export and sync character sprite sheets into godot4, unity, phaser, or pixi generated directories (requires a paid credit pack or plan for whole-character ZIP packs). Note: multi-animation exports can take 1-3 minutes and may exceed short MCP client tool timeouts; for large batches prefer running `spritecanvas export` in a terminal.',
    inputSchema: {
      type: 'object',
      properties: {
        engine: { type: 'string', enum: ['godot4', 'unity', 'phaser', 'pixi'], description: 'Target game engine.' },
        out_dir: { type: 'string', minLength: 1, description: 'Optional relative output directory inside the workspace.' },
        character: { type: 'string', minLength: 1, description: 'Optional character ID or name to export.' },
        frames: { type: 'integer', minimum: 2, maximum: 32, description: 'Sampled frame count per animation (default 8).' },
        columns: { type: 'integer', minimum: 1, maximum: 8, description: 'Atlas grid columns (1-8, default 4).' },
        padding: { type: 'integer', minimum: 0, maximum: 16, description: 'Atlas frame padding in pixels (0-16; >=2 for phaser/pixi, default 2).' },
        filter: { type: 'string', enum: ['nearest', 'linear'], description: 'Texture filter recommendation for Unity/Phaser/Pixi.' },
        unity_batchmode: { type: 'boolean', description: 'When true on engine=unity and Temp/UnityLockfile is absent, run Unity -batchmode import.' },
      },
      required: ['engine'],
      additionalProperties: false,
    },
  },
  {
    name: 'spritecanvas_init_unity',
    description: 'Install or upgrade the single-file Assets/Editor/SpriteCanvasSheetImporter.cs script in a Unity project.',
    inputSchema: {
      type: 'object',
      properties: {
        target_dir: { type: 'string', minLength: 1, description: 'Relative editor folder (default Assets/Editor).' },
        force: { type: 'boolean', description: 'Overwrite an existing importer script only when explicitly true.' },
      },
      additionalProperties: false,
    },
  },
];

const TOOL_MAP = new Map(LOCAL_MCP_TOOLS.map((t) => [t.name, t]));

class InvalidParamsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidParamsError';
  }
}

/** Strict JSON-Schema validator for local MCP tool arguments (B8 + N4: rejects coercions like "false" or "5"). */
function validateToolArgs(toolDef, rawArgs) {
  if (rawArgs === undefined) return validateToolArgs(toolDef, {});
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new InvalidParamsError(`Tool "${toolDef.name}" arguments must be a JSON object.`);
  }
  const schema = toolDef.inputSchema;
  const props = schema.properties ?? {};
  const required = schema.required ?? [];

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(rawArgs)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        throw new InvalidParamsError(`Unknown argument "${key}" for tool "${toolDef.name}".`);
      }
    }
  }
  for (const reqKey of required) {
    if (rawArgs[reqKey] === undefined) {
      throw new InvalidParamsError(`Missing required argument "${reqKey}" for tool "${toolDef.name}".`);
    }
  }
  for (const [key, propSchema] of Object.entries(props)) {
    const val = rawArgs[key];
    if (val === undefined) continue;
    if (propSchema.type === 'string') {
      if (typeof val !== 'string') {
        throw new InvalidParamsError(`Argument "${key}" must be a string.`);
      }
      if (propSchema.minLength !== undefined && val.trim().length < propSchema.minLength) {
        throw new InvalidParamsError(`Argument "${key}" must be a non-empty string.`);
      }
      if (propSchema.maxLength !== undefined && val.length > propSchema.maxLength) {
        throw new InvalidParamsError(`Argument "${key}" exceeds maxLength ${propSchema.maxLength}.`);
      }
      if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(val)) {
        throw new InvalidParamsError(`Argument "${key}" must be one of: ${propSchema.enum.join(', ')}.`);
      }
    } else if (propSchema.type === 'boolean') {
      if (typeof val !== 'boolean') {
        throw new InvalidParamsError(`Argument "${key}" must be a strict boolean (true or false).`);
      }
    } else if (propSchema.type === 'integer') {
      if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
        throw new InvalidParamsError(`Argument "${key}" must be a safe integer.`);
      }
      if (propSchema.minimum !== undefined && val < propSchema.minimum) {
        throw new InvalidParamsError(`Argument "${key}" must be >= ${propSchema.minimum}.`);
      }
      if (propSchema.maximum !== undefined && val > propSchema.maximum) {
        throw new InvalidParamsError(`Argument "${key}" must be <= ${propSchema.maximum}.`);
      }
    }
  }
  return rawArgs;
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return String(pkg.version ?? '0.2.0');
  } catch {
    return '0.2.0';
  }
}

/**
 * Pure JSON-RPC 2.0 handler for the local SpriteCanvas stdio MCP server.
 * Testable directly in-memory without spawning child processes.
 */
export function createLocalMcpHandler({
  projectRoot = process.cwd(),
  origin,
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl,
  execFileImpl,
} = {}) {
  const version = readPackageVersion();

  async function callTool(toolDef, args) {
    switch (toolDef.name) {
      case 'spritecanvas_account': {
        // B7: Local MCP reads saved credentials.json ONLY (no plaintext env key) & enforces origin match!
        const creds = resolveCredentials({ origin, allowEnvKey: false }, env);
        const client = createSpriteCanvasClient({ origin: creds.origin, apiKey: creds.apiKey, fetchImpl });
        return client.getAccount();
      }
      case 'spritecanvas_upload': {
        return commandUpload({
          targetPath: args.path,
          projectRoot,
          name: args.name,
          description: args.description,
          style: args.style,
          origin,
          allowEnvKey: false,
          env,
          fetchImpl,
        });
      }
      case 'spritecanvas_estimate': {
        return commandEstimate({
          manifestPath: args.manifest_path,
          projectRoot,
          origin,
          allowEnvKey: false,
          env,
          fetchImpl,
        });
      }
      case 'spritecanvas_run': {
        return commandRun({
          manifestPath: args.manifest_path,
          maxCredits: args.max_credits,
          projectRoot,
          origin,
          allowEnvKey: false,
          env,
          fetchImpl,
        });
      }
      case 'spritecanvas_sync': {
        return commandSync({
          projectRoot,
          wait: args.wait === true,
          maxWaitSeconds: args.max_wait_seconds ?? 60,
          origin,
          allowEnvKey: false,
          env,
          fetchImpl,
          ...(sleepImpl ? { sleepImpl } : {}),
        });
      }
      case 'spritecanvas_export': {
        return commandExport({
          engine: args.engine,
          outDir: args.out_dir,
          character: args.character,
          frames: args.frames ?? 8,
          columns: args.columns ?? 4,
          padding: args.padding ?? 2,
          filterMode: args.filter,
          unityBatchmode: args.unity_batchmode === true,
          projectRoot,
          origin,
          allowEnvKey: false,
          env,
          fetchImpl,
          ...(sleepImpl ? { sleepImpl } : {}),
          ...(execFileImpl ? { execFileImpl } : {}),
        });
      }
      case 'spritecanvas_init_unity': {
        return commandInitUnity({
          projectRoot,
          targetDir: args.target_dir ?? 'Assets/Editor',
          force: args.force === true,
        });
      }
      default:
        throw Object.assign(new Error(`Unknown local MCP tool "${toolDef.name}".`), { code: 'UNKNOWN_TOOL' });
    }
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: (!Array.isArray(msg) && msg?.id !== undefined) ? msg.id : null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
      };
    }

    // B8: Handle notifications (messages with NO `id`) FIRST — NEVER dispatch side-effecting methods or tools without an id!
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    if (!hasId) {
      return null;
    }

    const id = msg.id;
    const validId = id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
    if (!validId) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request id.' },
      };
    }

    if (msg.method === 'initialize') {
      const reqVer = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : null;
      const negotiated = reqVer && SUPPORTED_PROTOCOL_VERSIONS.includes(reqVer)
        ? reqVer
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'spritecanvas-local-mcp', version },
          instructions: 'Run `spritecanvas login` in a terminal once to store credentials safely at ~/.config/spritecanvas/credentials.json. Always call spritecanvas_estimate before spritecanvas_run and pass the user-approved integer max_credits.',
        },
      };
    }
    if (msg.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (msg.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: LOCAL_MCP_TOOLS },
      };
    }
    if (msg.method === 'tools/call') {
      if (!msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params) || typeof msg.params.name !== 'string') {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'tools/call params must include a string tool "name".' },
        };
      }
      const toolDef = TOOL_MAP.get(msg.params.name);
      if (!toolDef) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `UNKNOWN_TOOL: Unknown local MCP tool "${msg.params.name}".` }],
            isError: true,
          },
        };
      }
      let validatedArgs;
      try {
        validatedArgs = validateToolArgs(toolDef, msg.params.arguments);
      } catch (paramErr) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: paramErr.message },
        };
      }
      try {
        const data = await callTool(toolDef, validatedArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            structuredContent: data,
          },
        };
      } catch (err) {
        const code = err?.code ?? 'TOOL_ERROR';
        const message = err?.message ?? String(err);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `${code}: ${message}` }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  };
}

/** Starts the newline-delimited JSON-RPC 2.0 MCP server on stdin/stdout (logs go strictly to stderr). */
export async function runStdioMcpServer(options = {}) {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const handleMessage = createLocalMcpHandler(options);

  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  const writeResponse = (obj) => {
    if (!obj) return;
    stdout.write(`${JSON.stringify(obj)}\n`);
  };

  // Process messages sequentially so tool calls on shared state stay ordered cleanly
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      stderr.write(`[spritecanvas-mcp] Invalid JSON input: ${err?.message ?? String(err)}\n`);
      writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    try {
      const response = await handleMessage(parsed);
      writeResponse(response);
    } catch (err) {
      stderr.write(`[spritecanvas-mcp] Unhandled handler error: ${err?.message ?? String(err)}\n`);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined) {
        writeResponse({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32603, message: err?.message ?? 'Internal error' },
        });
      }
    }
  }
}
