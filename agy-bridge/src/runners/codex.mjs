import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig } from '../config.mjs';
import {
  normalizeDecisionOwner,
  normalizeMode,
  normalizeVerdict,
  renderFeedbackMarkdown,
} from '../protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FEEDBACK_SCHEMA_PATH = path.resolve(
  __dirname,
  '..',
  'schemas',
  'feedback-schema.json',
);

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

/**
 * Parse JSONL events emitted by `codex exec --json` to extract thread_id, actual model, and last message.
 * @param {string} stdout
 */
export function parseCodexJsonlEvents(stdout) {
  let threadId = '';
  let actualModel = '';
  let lastAgentMessage = '';
  const errors = [];

  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith('{')) {
      continue;
    }
    const ev = tryParseJson(trimmed);
    if (!ev || typeof ev !== 'object') {
      continue;
    }

    if (!threadId) {
      const candidate =
        ev.thread_id ||
        ev.threadId ||
        ev.session_id ||
        ev.sessionId ||
        ev.thread?.id ||
        '';
      if (typeof candidate === 'string' && candidate.trim()) {
        threadId = candidate.trim();
      }
    }

    const modelCandidate =
      ev.model ||
      ev.model_name ||
      ev.modelName ||
      ev.turn?.model ||
      ev.response?.model ||
      ev.metadata?.model ||
      '';
    if (typeof modelCandidate === 'string' && modelCandidate.trim()) {
      actualModel = modelCandidate.trim();
    }

    if (
      (ev.type === 'item.completed' || ev.type === 'message') &&
      (ev.item?.type === 'agent_message' || ev.role === 'assistant')
    ) {
      const text = ev.item?.text ?? ev.text ?? ev.content ?? '';
      if (typeof text === 'string' && text.trim()) {
        lastAgentMessage = text.trim();
      }
    }

    if (ev.type === 'error' || ev.type === 'turn.failed') {
      const msg =
        typeof ev.message === 'string'
          ? ev.message
          : typeof ev.error === 'string'
            ? ev.error
            : JSON.stringify(ev.error || ev);
      if (msg) {
        errors.push(msg);
      }
    }
  }

  return {
    threadId,
    actualModel,
    lastAgentMessage,
    errors,
  };
}

/**
 * Read default model from `$CODEX_HOME/config.toml` if event stream did not explicitly emit a model name.
 */
function readConfiguredCodexModel(env = process.env, fsImpl = fs) {
  const codexHome = env?.CODEX_HOME || path.join(os.homedir(), '.codex');
  const configPath = path.join(codexHome, 'config.toml');
  try {
    if (!fsImpl.existsSync(configPath)) {
      return '';
    }
    const raw = fsImpl.readFileSync(configPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      if (trimmed.startsWith('[')) {
        break;
      }
      const match = trimmed.match(/^model\s*=\s*["']([^"']+)["']/);
      if (match) {
        return match[1].trim();
      }
    }
  } catch {
    // Ignore optional config inspection failures
  }
  return '';
}

function buildCodexArgs({
  mode = 'read-only',
  workspace = '',
  model = '',
  images = [],
  conversationId = '',
  schemaPath = DEFAULT_FEEDBACK_SCHEMA_PATH,
  outputPath = '',
  skipGitRepoCheck = true,
}) {
  const normalizedMode = normalizeMode(mode, 'read-only');
  const sandboxMode = normalizedMode === 'write' ? 'workspace-write' : 'read-only';
  const isResume = Boolean(conversationId && String(conversationId).trim());

  const args = ['exec'];
  if (isResume) {
    args.push('resume');
  } else {
    args.push('--sandbox', sandboxMode);
    if (workspace) {
      args.push('-C', path.resolve(workspace));
    }
  }

  // Explicitly override config.toml sandbox_mode on both exec and resume
  args.push('-c', `sandbox_mode="${sandboxMode}"`);

  if (skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }
  if (model && String(model).trim()) {
    args.push('-m', String(model).trim());
  }
  for (const imgPath of images || []) {
    if (imgPath && String(imgPath).trim()) {
      args.push('-i', path.resolve(String(imgPath).trim()));
    }
  }
  args.push('--json');
  if (schemaPath) {
    args.push('--output-schema', schemaPath);
  }
  if (outputPath) {
    args.push('-o', outputPath);
  }

  if (isResume) {
    args.push(String(conversationId).trim());
  }
  // Read prompt from stdin to avoid Windows command-line length and quoting issues
  args.push('-');

  return { args, sandboxMode, isResume };
}

function defaultSpawnCodex(cmd, args, { cwd, env, prompt, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const stdoutChunks = [];
    const stderrChunks = [];

    const child = spawn(cmd, args, {
      cwd: cwd || undefined,
      env: env || process.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill('SIGTERM');
            } catch {
              // Ignore kill errors
            }
            setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                // Ignore force kill errors
              }
            }, 3000).unref?.();
          }, timeoutMs)
        : null;

    const finish = (err, result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    };

    child.stdout?.on('data', (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr?.on('data', (chunk) => stderrChunks.push(Buffer.from(chunk)));
    child.on('error', (err) => finish(err));
    child.on('close', (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        const timeoutErr = new Error(`codex exec timed out after ${timeoutMs}ms`);
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.stdout = stdout;
        timeoutErr.stderr = stderr;
        finish(timeoutErr);
        return;
      }
      finish(null, { exitCode: code ?? 0, signal: signal || '', stdout, stderr });
    });

    try {
      child.stdin?.end(String(prompt ?? ''), 'utf8');
    } catch {
      // Ignore broken stdin pipe
    }
  });
}

function removeFileBestEffort(filePath, fsImpl) {
  if (!filePath) {
    return;
  }
  try {
    if (fsImpl.existsSync(filePath)) {
      fsImpl.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors
  }
}

async function runCodexJob(job = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const cfg = deps.config ?? getConfig(env);
  const fsImpl = deps.fs ?? fs;
  const runProcess = deps.runCodexProcess ?? defaultSpawnCodex;
  const schemaPath = deps.feedbackSchemaPath ?? DEFAULT_FEEDBACK_SCHEMA_PATH;
  const timeoutMs = job.timeoutMs ?? cfg.codexTimeoutMs;
  const mode = normalizeMode(job.mode, 'read-only');
  const stage = String(job.stage || 'execute').trim().toLowerCase();
  const round = Number.isInteger(job.round) && job.round > 0 ? job.round : 1;

  const tmpDir = path.join(cfg.stateDir || os.tmpdir(), 'codex-tmp');
  fsImpl.mkdirSync(tmpDir, { recursive: true });
  const tempOutPath = path.join(
    tmpDir,
    `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`,
  );

  const { args, sandboxMode } = buildCodexArgs({
    mode,
    workspace: job.workspace,
    model: job.model || job.expectedModel || '',
    images: job.images || [],
    conversationId: job.conversationId || '',
    schemaPath,
    outputPath: tempOutPath,
    skipGitRepoCheck: true,
  });

  try {
    const res = await runProcess(cfg.codexCmd || 'codex', args, {
      cwd: job.workspace && fsImpl.existsSync(job.workspace) ? path.resolve(job.workspace) : undefined,
      env,
      prompt: job.prompt,
      timeoutMs,
    });

    const parsedEvents = parseCodexJsonlEvents(res?.stdout || '');
    const conversationId = parsedEvents.threadId || String(job.conversationId || '').trim();
    const configuredModel = readConfiguredCodexModel(env, fsImpl);
    const requestedModel = String(job.model || job.expectedModel || '').trim();
    const actualModel =
      parsedEvents.actualModel ||
      (requestedModel ? `requested:${requestedModel} (unverified)` : configuredModel || 'codex-default');

    if ((res?.exitCode ?? 0) !== 0) {
      const detail =
        parsedEvents.errors.join('; ') ||
        String(res?.stderr || res?.stdout || '').trim().slice(0, 600) ||
        `codex exited with code ${res?.exitCode}`;
      const err = new Error(`Codex execution failed (code ${res?.exitCode}): ${detail}`);
      err.conversationId = conversationId;
      err.actualModel = actualModel;
      throw err;
    }

    let rawJsonText = '';
    if (fsImpl.existsSync(tempOutPath)) {
      rawJsonText = fsImpl.readFileSync(tempOutPath, 'utf8').replace(/^\uFEFF/, '').trim();
    }
    if (!rawJsonText && parsedEvents.lastAgentMessage) {
      rawJsonText = parsedEvents.lastAgentMessage;
    }

    const structured = tryParseJson(rawJsonText);
    const status = structured?.status === 'blocked' ? 'blocked' : 'done';
    const verdict = normalizeVerdict(structured?.verdict, { status, stage });
    const decisionOwner = normalizeDecisionOwner(structured?.decision_owner);

    const feedbackPayload = {
      handoffId: job.handoffId || job.taskId,
      taskId: job.taskId,
      title: job.title || job.taskId,
      stage,
      round,
      status,
      verdict,
      decisionOwner,
      actualRunner: 'codex',
      actualModel,
      mode,
      completed: structured?.completed ?? rawJsonText,
      verified: structured?.verified ?? '',
      unverified: structured?.unverified ?? '',
      artifacts: structured?.artifacts ?? '',
      nextSteps: structured?.next_steps ?? '',
    };

    const feedbackMarkdown = renderFeedbackMarkdown(feedbackPayload);
    if (job.feedbackPath) {
      fsImpl.mkdirSync(path.dirname(job.feedbackPath), { recursive: true });
      fsImpl.writeFileSync(job.feedbackPath, feedbackMarkdown, 'utf8');
    }

    return {
      conversationId,
      actualRunner: 'codex',
      actualModel,
      sandboxMode,
      status,
      verdict,
      decisionOwner,
      feedbackPath: job.feedbackPath || '',
      feedbackMarkdown,
      feedback: feedbackPayload,
      stdout: res?.stdout || '',
    };
  } finally {
    removeFileBestEffort(tempOutPath, fsImpl);
  }
}

export const codexRunner = {
  name: 'codex',
  asyncCompletion: false,
  buildArgs: buildCodexArgs,
  execute(job, deps = {}) {
    return runCodexJob({ ...job, conversationId: '' }, deps);
  },
  resume(job, followUpPrompt, deps = {}) {
    if (!job?.conversationId) {
      throw new Error('codexRunner.resume requires conversationId (thread_id)');
    }
    return runCodexJob(
      {
        ...job,
        prompt: followUpPrompt,
      },
      deps,
    );
  },
};
