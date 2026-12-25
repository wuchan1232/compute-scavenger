#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig } from '../src/config.mjs';
import { getDaemonInfoPath } from '../src/daemon.mjs';
import { parseTaskDocument, updateFrontmatter } from '../src/frontmatter.mjs';
import { inspectConversationHandoffState } from '../src/handoff.mjs';
import { sendToast } from '../src/notify.mjs';
import { createStateStore, sha256 } from '../src/state.mjs';

const BRIDGE_TASK_RE = /\[AGY-BRIDGE-TASK:([A-Za-z0-9][A-Za-z0-9._-]*)\]/;
const TRANSCRIPT_PREFIX_BYTES = 64 * 1024;
const NON_USER_STEP_TYPE_RE = /"type"\s*:\s*"(?:PLANNER_RESPONSE|GENERIC|SYSTEM_MESSAGE|TOOL_CALL|TOOL_RESULT)"/;

function extractTaskIdFromText(text) {
  if (typeof text !== 'string' || !text) {
    return '';
  }
  const match = text.match(BRIDGE_TASK_RE);
  return match ? match[1] : '';
}

function readTranscriptPrefix(transcriptPath, fsImpl, maxBytes = TRANSCRIPT_PREFIX_BYTES) {
  if (!transcriptPath || typeof transcriptPath !== 'string' || !fsImpl.existsSync(transcriptPath)) {
    return '';
  }

  if (
    typeof fsImpl.openSync === 'function' &&
    typeof fsImpl.readSync === 'function' &&
    typeof fsImpl.closeSync === 'function'
  ) {
    const fd = fsImpl.openSync(transcriptPath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(maxBytes);
      const bytesRead = fsImpl.readSync(fd, buffer, 0, maxBytes, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      fsImpl.closeSync(fd);
    }
  }

  const raw = String(fsImpl.readFileSync(transcriptPath, 'utf8') ?? '');
  return raw.slice(0, maxBytes);
}

function extractTaskIdFromTranscriptChunk(chunk) {
  if (!chunk) {
    return '';
  }
  for (const line of chunk.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    let parsed = null;
    let parsedOk = false;
    try {
      parsed = JSON.parse(trimmed);
      parsedOk = true;
    } catch {
      parsedOk = false;
    }

    if (parsedOk && parsed && typeof parsed === 'object') {
      const hasStepMeta =
        Object.hasOwn(parsed, 'type') ||
        Object.hasOwn(parsed, 'source') ||
        Object.hasOwn(parsed, 'role');
      const isUserEntry =
        !hasStepMeta ||
        parsed.type === 'USER_INPUT' ||
        parsed.source === 'USER_EXPLICIT' ||
        parsed.role === 'user';

      if (!isUserEntry) {
        continue;
      }

      const candidate =
        parsed.content ??
        parsed.text ??
        parsed.lastUserInput ??
        parsed.last_user_input ??
        parsed.prompt ??
        '';
      const found = extractTaskIdFromText(String(candidate));
      if (found) {
        return found;
      }
      continue;
    }

    if (!NON_USER_STEP_TYPE_RE.test(trimmed)) {
      const found = extractTaskIdFromText(trimmed);
      if (found) {
        return found;
      }
    }
  }
  return '';
}

function extractPromptHints(text) {
  const hints = {
    feedbackPath: '',
    taskFilePath: '',
    workspace: '',
  };
  if (typeof text !== 'string' || !text) {
    return hints;
  }

  for (const line of text.split(/\r?\n/)) {
    const feedbackMatch = line.match(/^Feedback Path:\s*(.+)$/);
    if (feedbackMatch && !hints.feedbackPath) {
      hints.feedbackPath = feedbackMatch[1].trim();
      continue;
    }
    const taskFileMatch = line.match(/^Task File:\s*(.+)$/);
    if (taskFileMatch && !hints.taskFilePath) {
      hints.taskFilePath = taskFileMatch[1].trim();
      continue;
    }
    const workspaceMatch = line.match(/^Target Workspace:\s*(.+)$/);
    if (workspaceMatch && !hints.workspace) {
      hints.workspace = workspaceMatch[1].trim();
    }
  }
  return hints;
}

function syncTaskFileStatus(taskFilePath, patch, fsImpl) {
  if (!taskFilePath || /\.gdoc$/i.test(taskFilePath) || !fsImpl.existsSync(taskFilePath)) {
    return null;
  }
  const raw = fsImpl.readFileSync(taskFilePath, 'utf8');
  const parsed = parseTaskDocument(raw);
  const currentStatus = String(parsed.meta?.status || '').trim();
  if (currentStatus === patch.status && (!patch.conversation_id || parsed.meta?.conversation_id === patch.conversation_id)) {
    return null;
  }
  const updated = updateFrontmatter(raw, patch);
  fsImpl.writeFileSync(taskFilePath, updated, 'utf8');
  return sha256(updated);
}

async function notifyBestEffort(sendToastFn, title, message, forwardDeps) {
  try {
    await sendToastFn(title, message, forwardDeps);
  } catch {
    // Stop hook notifications must never fail or block agent termination
  }
}

async function wakeDaemonReconcileBestEffort(stateDir, deps = {}) {
  if (deps.skipDaemonWake) {
    return;
  }
  const fsImpl = deps.fs ?? fs;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return;
  }
  const daemonFile = getDaemonInfoPath(stateDir);
  if (!fsImpl.existsSync(daemonFile)) {
    return;
  }
  try {
    const info = JSON.parse(String(fsImpl.readFileSync(daemonFile, 'utf8')).replace(/^\uFEFF/, ''));
    const host = info?.host || '127.0.0.1';
    const port = Number(info?.port);
    const token = String(info?.token || '');
    if (!Number.isInteger(port) || port <= 0 || !token) {
      return;
    }
    const urlHost = host === '::1' ? '[::1]' : host;
    await fetchImpl(`http://${urlHost}:${port}/reconcile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: '{}',
      signal: AbortSignal.timeout(deps.reconcileWakeTimeoutMs ?? 600),
    });
  } catch {
    // Must never block or fail Antigravity stop hook; watcher polling will reconcile anyway
  }
}

function buildFallbackFeedbackMarkdown({
  taskId,
  feedbackPath,
  terminationReason,
  errorDetail,
  conversationId,
  recordedAt,
}) {
  const frontmatter = updateFrontmatter('', {
    task_id: taskId,
    status: 'blocked',
    termination_reason: terminationReason,
  });

  const lines = [
    frontmatter.trimEnd(),
    '',
    '# Task Stopped Without Result Report',
    '',
    `- **Task ID**: \`${taskId}\``,
    '- **Status**: `blocked`',
    `- **Termination Reason**: \`${terminationReason}\``,
    `- **Conversation ID**: \`${conversationId || '(unknown)'}\``,
    `- **Recorded At**: \`${recordedAt}\``,
  ];

  if (errorDetail) {
    lines.push(`- **Error**: ${errorDetail}`);
  }

  lines.push(
    '',
    `Antigravity stopped before writing \`${feedbackPath}\`. Inspect the conversation or re-dispatch the task.`,
    '',
  );

  return lines.join('\n');
}

/**
 * Extract `[AGY-BRIDGE-TASK:<task_id>]` from Stop hook input or transcript prefix.
 * Returns empty string for normal non-bridge sessions.
 * @param {object} payload
 * @param {object} [fsImpl]
 * @returns {string}
 */
export function extractBridgeTaskId(payload, fsImpl = fs) {
  if (!payload || typeof payload !== 'object') {
    return '';
  }

  const lastUserInput = payload.lastUserInput ?? payload.last_user_input ?? '';
  const fromInput = extractTaskIdFromText(String(lastUserInput));
  if (fromInput) {
    return fromInput;
  }

  const transcriptPath = payload.transcriptPath ?? payload.transcript_path ?? '';
  if (!transcriptPath) {
    return '';
  }

  try {
    const chunk = readTranscriptPrefix(String(transcriptPath), fsImpl);
    return extractTaskIdFromTranscriptChunk(chunk);
  } catch {
    return '';
  }
}

/**
 * Process an Antigravity `Stop` hook payload strictly for `[AGY-BRIDGE-TASK:<id>]` sessions.
 * Always returns `{}` so Antigravity can stop cleanly without blocking.
 * @param {object} payload
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
export async function processStopHookPayload(payload, deps = {}) {
  if (!payload || typeof payload !== 'object') {
    return {};
  }

  const fsImpl = deps.fs ?? fs;
  const taskId = extractBridgeTaskId(payload, fsImpl);
  if (!taskId) {
    return {};
  }

  const cfg = deps.config ?? getConfig(deps.env);
  const forwardDeps = { ...deps, config: cfg };
  const store = deps.stateStore ?? createStateStore(cfg.stateDir);
  const sendToastFn = deps.sendToast ?? sendToast;

  const existingTask = store.getTask(taskId);
  const lastUserInput = String(payload.lastUserInput ?? payload.last_user_input ?? '');
  const hints = extractPromptHints(lastUserInput);

  const project = existingTask?.project || (hints.workspace ? path.basename(hints.workspace) : '_inbox-tasks');
  const workspace = existingTask?.workspace || hints.workspace || '';
  const feedbackPath =
    existingTask?.feedback_path ||
    hints.feedbackPath ||
    path.join(cfg.handoffRoot, project, 'feedback', `${taskId}-result.md`);
  const taskFilePath = existingTask?.file_path || hints.taskFilePath || '';
  const conversationId = String(
    existingTask?.conversation_id || payload.conversationId || payload.conversation_id || '',
  ).trim();
  const nowIso = new Date().toISOString();

  const feedbackExists = Boolean(feedbackPath && fsImpl.existsSync(feedbackPath));
  const shouldTransition =
    !existingTask ||
    existingTask.status === 'running' ||
    existingTask.status === 'ready' ||
    !existingTask.status;

  if (feedbackExists) {
    let finalStatus = 'done';
    try {
      const feedbackRaw = fsImpl.readFileSync(feedbackPath, 'utf8');
      const parsedFeedback = parseTaskDocument(feedbackRaw);
      if (parsedFeedback.meta?.status === 'blocked') {
        finalStatus = 'blocked';
      }
    } catch {
      finalStatus = 'done';
    }

    let updatedHash = null;
    try {
      updatedHash = syncTaskFileStatus(
        taskFilePath,
        {
          status: finalStatus,
          ...(conversationId ? { conversation_id: conversationId } : {}),
        },
        fsImpl,
      );
    } catch {
      updatedHash = null;
    }

    if (shouldTransition) {
      store.upsertTask({
        task_id: taskId,
        status: finalStatus,
        feedback_path: feedbackPath,
        ...(taskFilePath ? { file_path: taskFilePath } : {}),
        ...(workspace ? { workspace } : {}),
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(updatedHash ? { sha256: updatedHash } : {}),
        completed_at: nowIso,
      });

      await notifyBestEffort(
        sendToastFn,
        `Agy Bridge: ${taskId}`,
        `Task ${finalStatus} (${project})`,
        forwardDeps,
      );
    } else if (updatedHash) {
      store.upsertTask({
        task_id: taskId,
        sha256: updatedHash,
      });
    }

    await wakeDaemonReconcileBestEffort(cfg.stateDir, deps);
    return {};
  }

  // Phase 2: Recognize legitimate Structured Handoff states (checkpointing / transferring / transferred)
  // so stopping an old session during clean handover never fabricates a false `blocked` report.
  const handoffState = inspectConversationHandoffState(store, conversationId);
  const explicitTaskHandoffState =
    existingTask &&
    (existingTask.status === 'checkpointing' ||
      existingTask.status === 'transferring' ||
      existingTask.status === 'transferred');
  if (handoffState.isHandoffControlled || explicitTaskHandoffState) {
    if (shouldTransition && existingTask) {
      store.upsertTask({
        task_id: taskId,
        status: handoffState.state || existingTask.status || 'transferred',
        handoff_job_id: handoffState.jobId || existingTask.handoff_job_id || '',
        stopped_at: nowIso,
      });
    }
    await wakeDaemonReconcileBestEffort(cfg.stateDir, deps);
    return {};
  }

  const terminationReason = String(
    payload.terminationReason ?? payload.termination_reason ?? 'UNKNOWN',
  ).trim() || 'UNKNOWN';
  const errorDetail = String(payload.error ?? '').trim();

  const fallbackMarkdown = buildFallbackFeedbackMarkdown({
    taskId,
    feedbackPath,
    terminationReason,
    errorDetail,
    conversationId,
    recordedAt: nowIso,
  });

  fsImpl.mkdirSync(path.dirname(feedbackPath), { recursive: true });
  fsImpl.writeFileSync(feedbackPath, fallbackMarkdown, 'utf8');

  let updatedHash = null;
  try {
    updatedHash = syncTaskFileStatus(
      taskFilePath,
      {
        status: 'blocked',
        ...(conversationId ? { conversation_id: conversationId } : {}),
      },
      fsImpl,
    );
  } catch {
    updatedHash = null;
  }

  if (shouldTransition) {
    store.upsertTask({
      task_id: taskId,
      status: 'blocked',
      feedback_path: feedbackPath,
      ...(taskFilePath ? { file_path: taskFilePath } : {}),
      ...(workspace ? { workspace } : {}),
      ...(conversationId ? { conversation_id: conversationId } : {}),
      ...(updatedHash ? { sha256: updatedHash } : {}),
      error: errorDetail || `Stopped without feedback (${terminationReason})`,
      stopped_at: nowIso,
    });

    await notifyBestEffort(
      sendToastFn,
      `Agy Bridge Blocked: ${taskId}`,
      `Stopped (${terminationReason}) without feedback`,
      forwardDeps,
    );
  } else if (updatedHash) {
    store.upsertTask({
      task_id: taskId,
      sha256: updatedHash,
    });
  }

  await wakeDaemonReconcileBestEffort(cfg.stateDir, deps);
  return {};
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isScriptEntrypoint() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
    const entryPath = fs.realpathSync(path.resolve(process.argv[1])).toLowerCase();
    return selfPath === entryPath;
  } catch {
    return (
      path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
      path.resolve(process.argv[1]).toLowerCase()
    );
  }
}

if (isScriptEntrypoint()) {
  (async () => {
    let output = {};
    try {
      const rawInput = (await readStdinText()).trim();
      if (rawInput) {
        const payload = JSON.parse(rawInput);
        output = await processStopHookPayload(payload);
      }
    } catch {
      output = {};
    }
    process.stdout.write(`${JSON.stringify(output ?? {})}\n`);
  })();
}
