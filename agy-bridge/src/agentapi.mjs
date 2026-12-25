import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { getConfig } from './config.mjs';

const execFileAsync = promisify(execFile);

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const DEFAULT_READY_TIMEOUT_MS = 45_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const MAX_EXEC_BUFFER_BYTES = 10 * 1024 * 1024;

function defaultRunner(file, args, options) {
  return execFileAsync(file, args, options);
}

function defaultLauncher(exePath) {
  const child = spawn(exePath, [], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.on('error', () => {});
  child.unref();
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Quote a single argument for invocation inside `cmd.exe /d /s /c`.
 * Normalizes embedded newlines to `\\n` because `cmd.exe` truncates command lines at CR/LF.
 * @param {string} arg
 * @returns {string}
 */
export function quoteCmdArg(arg) {
  const normalized = String(arg).replace(/\r?\n/g, '\\n');
  const escaped = normalized.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * Execute a Windows `.bat` or `.cmd` script via `cmd.exe /d /s /c` with verbatim quoting.
 * @param {string} batchPath
 * @param {string[]} [args]
 * @param {object} [options]
 * @param {Function} [runner]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export async function runBatchFile(batchPath, args = [], options = {}, runner = defaultRunner) {
  const cmdLine = `"${[batchPath, ...args].map(quoteCmdArg).join(' ')}"`;
  return runner(
    'cmd.exe',
    ['/d', '/s', '/c', cmdLine],
    {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
      maxBuffer: MAX_EXEC_BUFFER_BYTES,
      ...options,
    },
  );
}

function resolveDirectAgentApiExecutable(agentapiCmd, fsImpl = fs) {
  if (!agentapiCmd || !/\.(bat|cmd)$/i.test(agentapiCmd)) {
    return null;
  }
  try {
    if (!fsImpl.existsSync(agentapiCmd)) {
      return null;
    }
    const content = fsImpl.readFileSync(agentapiCmd, 'utf8');
    const lines = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/^@?echo\s+off$/i.test(line));
    if (lines.length !== 1) {
      return null;
    }
    const match = lines[0].match(/^(?:"([^"]+)"|(\S+))\s+agentapi\s+%\*\s*$/i);
    const exePath = match ? match[1] || match[2] : '';
    if (!exePath || !fsImpl.existsSync(exePath)) {
      return null;
    }
    return exePath;
  } catch {
    return null;
  }
}

/**
 * Check whether the current environment carries Antigravity session credentials
 * (`ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`) required for `agentapi`.
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function hasAgentApiSessionEnv(env = process.env) {
  return Boolean(env?.ANTIGRAVITY_LS_ADDRESS && env?.ANTIGRAVITY_CSRF_TOKEN);
}

async function runAgentApi(agentapiCmd, args = [], options = {}, deps = {}) {
  const runner = deps.runner ?? defaultRunner;
  const fsImpl = deps.fs ?? fs;
  const envObj = deps.env ?? process.env;
  const envOption = deps.env ? { env: deps.env } : {};

  const defaultAgentApiCmd = getConfig(envObj).agentapiCmd;
  const hasExplicitAgentApiOverride = Boolean(
    deps.config?.agentapiCmd && deps.config.agentapiCmd !== defaultAgentApiCmd,
  );
  const envExe =
    !hasExplicitAgentApiOverride && envObj?.ANTIGRAVITY_AGENTAPI_EXE
      ? String(envObj.ANTIGRAVITY_AGENTAPI_EXE).trim()
      : '';
  if (envExe && fsImpl.existsSync(envExe)) {
    return runner(
      envExe,
      ['agentapi', ...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
        maxBuffer: MAX_EXEC_BUFFER_BYTES,
        ...envOption,
        ...options,
      },
    );
  }

  const directExe = resolveDirectAgentApiExecutable(agentapiCmd, fsImpl);
  if (directExe) {
    return runner(
      directExe,
      ['agentapi', ...args],
      {
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
        maxBuffer: MAX_EXEC_BUFFER_BYTES,
        ...envOption,
        ...options,
      },
    );
  }
  return runBatchFile(agentapiCmd, args, { ...envOption, ...options }, runner);
}

function findIdInObject(value) {
  if (!value || typeof value !== 'object') {
    return '';
  }
  const queue = [value];
  const visited = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || visited.has(current)) {
      continue;
    }
    visited.add(current);
    for (const key of ['conversationId', 'conversation_id', 'id']) {
      if (typeof current[key] === 'string' && current[key].trim()) {
        return current[key].trim();
      }
    }
    for (const child of Object.values(current)) {
      if (child && typeof child === 'object') {
        queue.push(child);
      }
    }
  }
  return '';
}

function tryParseJson(text) {
  if (!text || typeof text !== 'string') {
    return null;
  }
  try {
    return JSON.parse(text.trim());
  } catch {
    return null;
  }
}

function assertNoAgentApiError(stdout) {
  const parsed = tryParseJson(stdout);
  if (parsed && typeof parsed === 'object' && parsed.error) {
    const detail =
      typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error);
    throw new Error(`agentapi error: ${detail}`);
  }
}

/**
 * Extract a conversation UUID/ID from `agentapi` JSON or plain-text stdout.
 * @param {string} stdout
 * @returns {string}
 */
export function extractConversationId(stdout) {
  if (!stdout || typeof stdout !== 'string') {
    return '';
  }

  const wholeParsed = tryParseJson(stdout);
  const fromWhole = findIdInObject(wholeParsed);
  if (fromWhole) {
    return fromWhole;
  }

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    const lineParsed = tryParseJson(trimmed);
    const fromLine = findIdInObject(lineParsed);
    if (fromLine) {
      return fromLine;
    }
  }

  const uuidMatch = stdout.match(UUID_RE);
  return uuidMatch ? uuidMatch[0] : '';
}

async function probeProcesses(runner) {
  const psCommand =
    "Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(Antigravity|language_server)$' } | Select-Object -ExpandProperty ProcessName";
  try {
    const { stdout = '' } = await runner(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCommand],
      { encoding: 'utf8', windowsHide: true, maxBuffer: MAX_EXEC_BUFFER_BYTES },
    );
    const hasAntigravity = /\bAntigravity\b/i.test(stdout);
    const hasLanguageServer = /\blanguage_server\b/i.test(stdout);
    return { hasAntigravity, hasLanguageServer };
  } catch {
    return { hasAntigravity: false, hasLanguageServer: false };
  }
}

/**
 * Ensure `Antigravity.exe` and `language_server` are running, launching Antigravity if needed
 * and polling until `agentapi.bat` responds.
 * @param {object} [deps]
 * @returns {Promise<{ ready: boolean, launched: boolean }>}
 */
export async function ensureAgyReady(deps = {}) {
  const cfg = deps.config ?? getConfig(deps.env);
  const runner = deps.runner ?? defaultRunner;
  const launcher = deps.launcher ?? defaultLauncher;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const initial = await probeProcesses(runner);
  if (initial.hasAntigravity && initial.hasLanguageServer) {
    return { ready: true, launched: false };
  }

  let launched = false;
  if (!initial.hasAntigravity) {
    await launcher(cfg.antigravityExe);
    launched = true;
  }

  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    await sleep(pollIntervalMs);
    const status = await probeProcesses(runner);
    if (!status.hasAntigravity || !status.hasLanguageServer) {
      continue;
    }
    try {
      await runAgentApi(cfg.agentapiCmd, ['--help'], {}, deps);
      return { ready: true, launched };
    } catch {
      // language_server may still be initializing its agentapi endpoint
    }
  }

  throw new Error(`Antigravity did not become ready within ${timeoutMs}ms`);
}

/**
 * Start a new Antigravity conversation via `agentapi.bat new-conversation`.
 * @param {{ prompt: string, title?: string, model?: string, profile?: string, cwd?: string }} params
 * @param {object} [deps]
 * @returns {Promise<{ conversationId: string, stdout: string }>}
 */
export async function newConversation({ prompt, title, model, profile, cwd } = {}, deps = {}) {
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('newConversation requires a non-empty prompt');
  }

  const cfg = deps.config ?? getConfig(deps.env);
  const args = ['new-conversation'];

  if (title) {
    args.push('--title', String(title));
  }
  if (model) {
    args.push('--model', String(model));
  }
  if (profile) {
    args.push('--profile', String(profile));
  }
  args.push('--', prompt);

  const options = cwd ? { cwd } : {};
  const { stdout = '' } = await runAgentApi(cfg.agentapiCmd, args, options, deps);
  assertNoAgentApiError(stdout);
  return {
    conversationId: extractConversationId(stdout),
    stdout,
  };
}

/**
 * Send a follow-up message to an existing Antigravity conversation.
 * @param {{ conversationId: string, content: string, title?: string }} params
 * @param {object} [deps]
 * @returns {Promise<{ stdout: string }>}
 */
export async function sendMessage({ conversationId, content, title } = {}, deps = {}) {
  if (!conversationId || typeof conversationId !== 'string' || !conversationId.trim()) {
    throw new Error('sendMessage requires a non-empty conversationId');
  }
  if (!content || typeof content !== 'string' || !content.trim()) {
    throw new Error('sendMessage requires non-empty content');
  }

  const cfg = deps.config ?? getConfig(deps.env);
  const args = ['send-message'];

  if (title) {
    args.push('--title', String(title));
  }
  args.push('--', conversationId, content);

  const { stdout = '' } = await runAgentApi(cfg.agentapiCmd, args, {}, deps);
  assertNoAgentApiError(stdout);
  return { stdout };
}

/**
 * Retrieve JSON metadata for an existing Antigravity conversation, or `null` if unavailable.
 * @param {string} conversationId
 * @param {object} [deps]
 * @returns {Promise<object | null>}
 */
export async function getConversationMetadata(conversationId, deps = {}) {
  if (!conversationId || typeof conversationId !== 'string' || !conversationId.trim()) {
    return null;
  }

  const cfg = deps.config ?? getConfig(deps.env);

  let stdout = '';
  try {
    const res = await runAgentApi(
      cfg.agentapiCmd,
      ['get-conversation-metadata', conversationId],
      {},
      deps,
    );
    stdout = res.stdout ?? '';
  } catch {
    return null;
  }

  const parsed = tryParseJson(stdout);
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }
  const hasEmptyResponse =
    !parsed.response ||
    (typeof parsed.response === 'object' && Object.keys(parsed.response).length === 0);
  if (parsed.error && hasEmptyResponse) {
    return null;
  }
  return parsed;
}
