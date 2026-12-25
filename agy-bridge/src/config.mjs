import os from 'node:os';
import path from 'node:path';

const DEFAULT_DEBOUNCE_MS = 3000;
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_CODEX_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_AGY_TIMEOUT_MS = 30 * 60 * 1000;

function parseBoundedNumber(raw, fallback, { min = 0, allowZero = true } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  if (allowZero ? num < min : num <= min) {
    return fallback;
  }
  return num;
}

/**
 * Resolve canonical agy-bridge paths and timing settings from environment variables.
 * @param {Record<string, string | undefined>} [env]
 */
export function getConfig(env = process.env) {
  const safeEnv = env ?? {};
  const home = os.homedir();
  const defaultWorkspaceRoot = safeEnv.AGY_BRIDGE_WORKSPACE_ROOT || path.join(home, 'workspace');
  return {
    handoffRoot: safeEnv.AGY_BRIDGE_HANDOFF_ROOT || path.join(home, 'Agy-Handoff'),
    stateDir: safeEnv.AGY_BRIDGE_STATE_DIR || path.join(home, '.gemini', 'agy-bridge'),
    defaultWorkspaceRoot,
    hubWorkspace: safeEnv.AGY_BRIDGE_HUB_WORKSPACE || path.join(defaultWorkspaceRoot, '_hub'),
    agentapiCmd: safeEnv.AGY_BRIDGE_AGENTAPI_CMD || path.join(home, '.gemini', 'antigravity', 'bin', 'agentapi.bat'),
    gdocsCmd: safeEnv.AGY_BRIDGE_GDOCS_CMD || path.join(home, '.gemini', 'antigravity', 'bin', 'gdocs.cmd'),
    gdriveCmd: safeEnv.AGY_BRIDGE_GDRIVE_CMD || path.join(home, '.gemini', 'antigravity', 'bin', 'gdrive.cmd'),
    antigravityExe: safeEnv.AGY_BRIDGE_ANTIGRAVITY_EXE || path.join(home, 'AppData', 'Local', 'Programs', 'antigravity', 'Antigravity.exe'),
    grokbotExe: safeEnv.AGY_BRIDGE_GROKBOT_EXE || path.join(home, 'AppData', 'Local', 'Programs', 'Grok Bot', 'Grok Bot.exe'),
    codexCmd: safeEnv.AGY_BRIDGE_CODEX_CMD || 'codex',
    codexTimeoutMs: parseBoundedNumber(safeEnv.AGY_BRIDGE_CODEX_TIMEOUT_MS, DEFAULT_CODEX_TIMEOUT_MS, {
      min: 0,
      allowZero: false,
    }),
    agyTimeoutMs: parseBoundedNumber(safeEnv.AGY_BRIDGE_AGY_TIMEOUT_MS, DEFAULT_AGY_TIMEOUT_MS, {
      min: 0,
      allowZero: false,
    }),
    debounceMs: parseBoundedNumber(safeEnv.AGY_BRIDGE_DEBOUNCE_MS, DEFAULT_DEBOUNCE_MS, {
      min: 0,
      allowZero: true,
    }),
    pollIntervalMs: parseBoundedNumber(safeEnv.AGY_BRIDGE_POLL_MS, DEFAULT_POLL_INTERVAL_MS, {
      min: 0,
      allowZero: false,
    }),
  };
}
