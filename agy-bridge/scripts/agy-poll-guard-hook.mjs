#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const POLL_WINDOW_MS = 45_000;
const MAX_ALLOWED_POLLS_IN_WINDOW = 2;
const MAX_KEYS = 80;
const MAX_SEEN_CALL_IDS = 120;
const READ_ONLY_ACTIONS = new Set(['status', 'list']);

function cleanArgString(val) {
  if (val === undefined || val === null) {
    return '';
  }
  let text = String(val).trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function loadState(stateFile, fsImpl) {
  if (!stateFile) {
    return { buckets: {}, seenCallIds: [] };
  }
  try {
    if (!fsImpl.existsSync(stateFile)) {
      return { buckets: {}, seenCallIds: [] };
    }
    const raw = String(fsImpl.readFileSync(stateFile, 'utf8')).replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        buckets: parsed.buckets && typeof parsed.buckets === 'object' ? { ...parsed.buckets } : {},
        seenCallIds: Array.isArray(parsed.seenCallIds) ? [...parsed.seenCallIds] : [],
      };
    }
  } catch {
    // Ignore malformed state
  }
  return { buckets: {}, seenCallIds: [] };
}

function saveState(stateFile, state, fsImpl) {
  if (!stateFile) {
    return;
  }
  try {
    const entries = Object.entries(state.buckets || {});
    if (entries.length > MAX_KEYS) {
      entries.sort((a, b) => {
        const la = Array.isArray(a[1]) ? a[1][a[1].length - 1] || 0 : 0;
        const lb = Array.isArray(b[1]) ? b[1][b[1].length - 1] || 0 : 0;
        return lb - la;
      });
      state.buckets = Object.fromEntries(entries.slice(0, MAX_KEYS));
    }
    if (Array.isArray(state.seenCallIds) && state.seenCallIds.length > MAX_SEEN_CALL_IDS) {
      state.seenCallIds = state.seenCallIds.slice(-MAX_SEEN_CALL_IDS);
    }
    const dir = path.dirname(stateFile);
    fsImpl.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.poll-guard-${process.pid}-${crypto.randomBytes(3).toString('hex')}.tmp`);
    fsImpl.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fsImpl.renameSync(tmp, stateFile);
  } catch {
    // Fail-open on state write error
  }
}

/**
 * PreToolUse guard targeting `manage_task` pure polling loops (status/list).
 * Never blocks mutating controls (`kill`, `send_input`), first/second checks,
 * or recovery checks spaced further apart than the sliding window.
 */
export function evaluatePollGuard(payload, deps = {}) {
  const allow = { decision: 'allow' };
  if (!payload || typeof payload !== 'object') {
    return allow;
  }

  const toolName = String(payload?.toolCall?.name || '').trim();
  if (toolName !== 'manage_task') {
    return allow;
  }

  const args = payload?.toolCall?.args || {};
  const action = cleanArgString(args.Action ?? args.action).toLowerCase();
  if (!action || !READ_ONLY_ACTIONS.has(action)) {
    // Always allow kill / send_input / unrecognized control operations.
    return allow;
  }

  const taskId = cleanArgString(args.TaskId ?? args.taskId) || (action === 'list' ? '__list__' : '__unknown__');
  const conversationId = String(payload.conversationId || '').trim() || 'default';
  const callId = String(payload?.toolCall?.id || '').trim();
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const windowMs = Number.isFinite(deps.windowMs) ? deps.windowMs : POLL_WINDOW_MS;
  const maxPolls = Number.isFinite(deps.maxPolls) ? deps.maxPolls : MAX_ALLOWED_POLLS_IN_WINDOW;

  const fsImpl = deps.fs ?? fs;
  const artifactDir = typeof payload.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath.trim() : '';
  const stateFile =
    deps.stateFile || (artifactDir ? path.join(artifactDir, 'scratch', '.poll-guard-state.json') : '');

  const state = stateFile ? loadState(stateFile, fsImpl) : { buckets: {}, seenCallIds: [] };
  if (callId && state.seenCallIds.includes(callId)) {
    return allow;
  }

  const bucketKey = `${conversationId}::${action}::${taskId}`;
  const prevTimes = Array.isArray(state.buckets[bucketKey]) ? state.buckets[bucketKey] : [];
  const recent = prevTimes.filter((ts) => Number.isFinite(ts) && nowMs - ts <= windowMs);

  recent.push(nowMs);
  state.buckets[bucketKey] = recent;
  if (callId) {
    state.seenCallIds.push(callId);
  }
  if (stateFile) {
    saveState(stateFile, state, fsImpl);
  }

  if (recent.length > maxPolls) {
    const targetDesc = action === 'list' ? '任务列表 (list)' : `任务 ${taskId}`;
    return {
      decision: 'deny',
      reason: `PreToolUse 防空转门禁：${Math.round(windowMs / 1000)} 秒内已对 ${targetDesc} 重复轮询 ${recent.length} 次。后台任务结束后系统会自动推送完成唤醒消息，严禁循环调用 manage_task 盲轮询。若当前没有与在途任务文件零重叠的独立工作，请立即停止工具调用、结束本轮并静默等待自动唤醒，不要重试本次查询。`,
    };
  }

  return allow;
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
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
    let output = { decision: 'allow' };
    try {
      const rawInput = (await readStdinText()).trim();
      if (rawInput) {
        const payload = JSON.parse(rawInput);
        output = evaluatePollGuard(payload);
      }
    } catch {
      output = { decision: 'allow' };
    }
    process.stdout.write(`${JSON.stringify(output ?? { decision: 'allow' })}\n`);
  })();
}
