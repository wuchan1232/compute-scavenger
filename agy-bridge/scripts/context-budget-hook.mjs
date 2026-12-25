#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TAIL_WINDOW_STEPS = [131_072, 524_288, 2_097_152]; // 128 KB -> 512 KB -> 2 MB
const MAX_STATE_ENTRIES = 50;
const CRITICAL_THRESHOLD = 200_000;
const CONVERGE_THRESHOLD = 180_000;
const WARN_THRESHOLD = 160_000;
const IDLE_THRESHOLD = 100_000;
const IDLE_MINUTES_THRESHOLD = 10;
const IDLE_COOLDOWN_MS = 10 * 60 * 1000;
const DELTA_TOKENS_THRESHOLD = 30_000;

function readTailChunk(transcriptPath, fsImpl, maxBytes) {
  if (
    typeof fsImpl.statSync === 'function' &&
    typeof fsImpl.openSync === 'function' &&
    typeof fsImpl.readSync === 'function' &&
    typeof fsImpl.closeSync === 'function'
  ) {
    const stat = fsImpl.statSync(transcriptPath);
    const size = Number(stat?.size || 0);
    if (size <= 0) {
      return { text: '', truncatedHead: false, fileSize: 0 };
    }
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const fd = fsImpl.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = fsImpl.readSync(fd, buf, 0, len, start);
      return {
        text: buf.subarray(0, bytesRead).toString('utf8'),
        truncatedHead: start > 0,
        fileSize: size,
      };
    } finally {
      fsImpl.closeSync(fd);
    }
  }

  const raw = String(fsImpl.readFileSync(transcriptPath, 'utf8') ?? '');
  if (raw.length <= maxBytes) {
    return { text: raw, truncatedHead: false, fileSize: raw.length };
  }
  return { text: raw.slice(-maxBytes), truncatedHead: true, fileSize: raw.length };
}

function scanPlannerUsageFromChunk(text, truncatedHead) {
  const lines = text.split(/\r?\n/);
  const minIdx = truncatedHead && lines.length > 1 ? 1 : 0;

  for (let i = lines.length - 1; i >= minIdx; i -= 1) {
    const line = lines[i].trim();
    if (!line) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || parsed.type !== 'PLANNER_RESPONSE') {
      continue;
    }
    const inputTokens = Number(parsed.input_tokens || 0);
    const cacheReadTokens = Number(parsed.cache_read_tokens || 0);
    const safeIn = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
    const safeCache = Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? cacheReadTokens : 0;
    const contextTokens = safeIn + safeCache;
    if (contextTokens <= 0) {
      continue;
    }
    const parsedTime = parsed.created_at ? Date.parse(String(parsed.created_at)) : NaN;
    const createdAtMs = Number.isFinite(parsedTime) ? parsedTime : 0;
    const model = typeof parsed.model === 'string' ? parsed.model : '';
    return {
      contextTokens,
      createdAtMs,
      model,
      cacheReadTokens: safeCache,
      inputTokens: safeIn,
    };
  }
  return null;
}

/**
 * Read the most recent PLANNER_RESPONSE usage metrics from transcript.jsonl.
 * Uses progressive bounded tail windows (128 KB -> 512 KB -> 2 MB) so large tool results
 * at the tail never blind usage observation.
 */
export function readLastPlannerUsage(transcriptPath, fsImpl = fs) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return null;
  }
  try {
    if (!fsImpl.existsSync(transcriptPath)) {
      return null;
    }
    for (const windowBytes of TAIL_WINDOW_STEPS) {
      const { text, truncatedHead } = readTailChunk(transcriptPath, fsImpl, windowBytes);
      if (!text) {
        return null;
      }
      const found = scanPlannerUsageFromChunk(text, truncatedHead);
      if (found) {
        return found;
      }
      if (!truncatedHead) {
        return null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function loadState(stateFile, fsImpl) {
  if (!stateFile) {
    return { conversations: {} };
  }
  try {
    if (!fsImpl.existsSync(stateFile)) {
      return { conversations: {} };
    }
    const raw = String(fsImpl.readFileSync(stateFile, 'utf8')).replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.conversations && typeof parsed.conversations === 'object') {
      return { conversations: { ...parsed.conversations } };
    }
  } catch {
    // Ignore malformed state and start fresh
  }
  return { conversations: {} };
}

function saveState(stateFile, state, fsImpl) {
  if (!stateFile) {
    return;
  }
  try {
    const entries = Object.entries(state.conversations || {});
    if (entries.length > MAX_STATE_ENTRIES) {
      entries.sort((a, b) => Number(b[1]?.warnedAtMs || 0) - Number(a[1]?.warnedAtMs || 0));
      state.conversations = Object.fromEntries(entries.slice(0, MAX_STATE_ENTRIES));
    }
    const dir = path.dirname(stateFile);
    fsImpl.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.ctx-budget-${process.pid}-${crypto.randomBytes(3).toString('hex')}.tmp`);
    fsImpl.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fsImpl.renameSync(tmp, stateFile);
  } catch {
    // State persistence must never break PreInvocation
  }
}

function classifyBucket(contextTokens, idleMinutes) {
  if (contextTokens >= CRITICAL_THRESHOLD) {
    return 'critical_200k';
  }
  if (contextTokens >= CONVERGE_THRESHOLD) {
    return 'converge_180k';
  }
  if (contextTokens >= WARN_THRESHOLD) {
    return 'warn_160k';
  }
  if (contextTokens >= IDLE_THRESHOLD && idleMinutes >= IDLE_MINUTES_THRESHOLD) {
    return 'idle_cold_100k';
  }
  return null;
}

function formatUserMarkdown(bucket, usage, idleMinutes) {
  const kTokens = `${Math.round(usage.contextTokens / 1000)}k tokens`;
  const uncachedK = `${Math.round(usage.inputTokens / 1000)}k 新输入`;
  const idleMins = Math.floor(idleMinutes);
  const idleSuffix = idleMinutes >= IDLE_MINUTES_THRESHOLD ? `（最近停顿 ${idleMins} 分钟）` : '';

  if (bucket === 'critical_200k') {
    return `> **上下文预算高压线（${kTokens} · ${uncachedK}${idleSuffix}）**：已达 200k+ 易触发服务端缓存驱逐与高额缓存读费；请收敛当前安全单元，运行 \`agy-bridge handoff checkpoint\` 落盘 \`HANDOFF.md\` 后再 \`transfer\` 续跑或执行 \`/compact\`。`;
  }
  if (bucket === 'converge_180k') {
    return `> **上下文收敛预警（${kTokens} · ${uncachedK}${idleSuffix}）**：已达 180k，请停止开启新阶段探索或新 Wave，准备在当前阶段边界通过 \`agy-bridge handoff checkpoint\` 落盘交接并切换会话或 \`/compact\`。`;
  }
  if (bucket === 'warn_160k') {
    return `> **上下文预算提醒（${kTokens} · ${uncachedK}${idleSuffix}）**：已达 160k，减少整文件盲读，优先批处理与外派，并开始维护阶段状态以备 Structured Handoff。`;
  }
  return `> **冷缓存提醒（${kTokens}，停顿 ${idleMins} 分钟）**：继续大规模调用易触发冷重算，建议先 Memory Flush 并执行 \`/compact\` 后继续。`;
}

function formatModelDirective(bucket, usage, idleMinutes) {
  const kTokens = `${Math.round(usage.contextTokens / 1000)}k`;
  const uncachedK = `${Math.round(usage.inputTokens / 1000)}k`;
  if (bucket === 'critical_200k') {
    return `[CONTEXT_BUDGET:CRITICAL ${kTokens} tokens (uncached=${uncachedK})] 当前上下文已突破 200k 高压线，极易触发缓存驱逐与高额浪费。严禁再启动新的大范围读盘或新 Wave；请先收尾当前最小安全单元，执行 \`agy-bridge handoff checkpoint\` 落盘结构化 HANDOFF.md（保留逻辑任务与回调所有权）并按需 \`agy-bridge handoff transfer\` 开启新会话续跑，或提醒用户立即 \`/compact\`。`;
  }
  if (bucket === 'converge_180k') {
    return `[CONTEXT_BUDGET:CONVERGE ${kTokens} tokens (uncached=${uncachedK})] 当前上下文已达 180k。请停止开启新的大规模探索或跨模块开发阶段，收敛当前正在进行的子步，准备在最近阶段边界运行 \`agy-bridge handoff checkpoint\` 落盘结构化交接并压缩或切换会话。`;
  }
  if (bucket === 'warn_160k') {
    return `[CONTEXT_BUDGET:WARN ${kTokens} tokens (uncached=${uncachedK})] 当前上下文已达 160k。请避免重复整文件盲读与无效轮询，优先批处理工具与外派/子代理隔离，并持续维护阶段状态以便在 180k–200k 边界平滑执行 Structured Handoff。`;
  }
  return `[CONTEXT_BUDGET:IDLE_COLD ${kTokens} tokens, idle=${Math.floor(idleMinutes)}m] 当前上下文较重且已停顿超过 10 分钟，前缀缓存可能已冷。建议优先提醒用户 Memory Flush 并 /compact 后再开展大批量操作。`;
}

/**
 * Evaluate Antigravity PreInvocation payload across BOTH user turns and autonomous loops.
 * Emits both model-visible systemMessage instructions and UI-visible metadata.user_markdown.
 */
export function evaluateContextBudget(payload, deps = {}) {
  if (!payload || typeof payload !== 'object') {
    return {};
  }

  const fsImpl = deps.fs ?? fs;
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const transcriptPath = String(payload.transcriptPath ?? payload.transcript_path ?? '').trim();
  const artifactDir = typeof payload.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath.trim() : '';
  const stateFile = artifactDir ? path.join(artifactDir, 'scratch', '.context-budget-hook-state.json') : '';
  const conversationId = String(payload.conversationId || '').trim() || 'default';

  const state = stateFile ? loadState(stateFile, fsImpl) : { conversations: {} };
  const prev = state.conversations[conversationId];

  const usage = readLastPlannerUsage(transcriptPath, fsImpl);
  if (!usage) {
    // Observation failure: mark usage_unknown without clearing prior warning state.
    if (stateFile && prev) {
      state.conversations[conversationId] = {
        ...prev,
        usageUnknownAtMs: nowMs,
      };
      saveState(stateFile, state, fsImpl);
    }
    return {};
  }

  const idleMinutes = usage.createdAtMs > 0 ? Math.max(0, (nowMs - usage.createdAtMs) / 60000) : 0;
  const bucket = classifyBucket(usage.contextTokens, idleMinutes);

  if (!bucket) {
    if (stateFile && usage.contextTokens < IDLE_THRESHOLD && Object.hasOwn(state.conversations, conversationId)) {
      delete state.conversations[conversationId];
      saveState(stateFile, state, fsImpl);
    }
    return {};
  }

  if (prev && prev.bucket === bucket) {
    if (bucket === 'idle_cold_100k') {
      if (nowMs - Number(prev.warnedAtMs || 0) < IDLE_COOLDOWN_MS) {
        return {};
      }
    } else {
      const deltaTokens = usage.contextTokens - Number(prev.contextTokens || 0);
      const alreadyWarnedSameStep =
        Number(prev.createdAtMs || 0) === usage.createdAtMs &&
        nowMs - Number(prev.warnedAtMs || 0) < IDLE_COOLDOWN_MS;
      if (deltaTokens < DELTA_TOKENS_THRESHOLD && (idleMinutes < IDLE_MINUTES_THRESHOLD || alreadyWarnedSameStep)) {
        return {};
      }
    }
  }

  if (stateFile) {
    state.conversations[conversationId] = {
      bucket,
      contextTokens: usage.contextTokens,
      inputTokens: usage.inputTokens,
      createdAtMs: usage.createdAtMs,
      warnedAtMs: nowMs,
    };
    saveState(stateFile, state, fsImpl);
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: formatModelDirective(bucket, usage, idleMinutes),
          metadata: {
            user_markdown: formatUserMarkdown(bucket, usage, idleMinutes),
          },
        },
      },
    ],
  };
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
    let output = {};
    try {
      const rawInput = (await readStdinText()).trim();
      if (rawInput) {
        const payload = JSON.parse(rawInput);
        output = evaluateContextBudget(payload);
      }
    } catch {
      output = {};
    }
    process.stdout.write(`${JSON.stringify(output ?? {})}\n`);
  })();
}
