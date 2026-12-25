#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig } from '../src/config.mjs';
import { getDaemonInfoPath } from '../src/daemon.mjs';
import { sha256 } from '../src/state.mjs';

const MIN_PLAN_LENGTH = 120;
const LONG_PLAN_LENGTH = 900;
const MIN_FILES_FOR_GATE = 3;
const MAX_STATE_ENTRIES = 60;
const MIN_EXCEPTION_REASON_CHARS = 12;

export const VALID_LOCAL_EXCEPTIONS = Object.freeze([
  'tiny_change',
  'interactive_debug',
  'sensitive_context',
  'tightly_coupled',
  'worker_unavailable',
  'user_required_local',
]);

const VALID_EXCEPTION_SET = new Set(VALID_LOCAL_EXCEPTIONS);

const FILE_REF_RE =
  /[\w\u4e00-\u9fa5./\\-]+\.(?:tsx?|jsx?|mjs|cjs|py|vue|svelte|css|scss|html|md|json|ya?ml|ps1|sh|go|rs|java|sql)\b/gi;

const BUILD_OR_BULK_ACTION_RE =
  /(新建|新增|创建|重构|迁移|重写|批量|编写|补测|单测|审查|调研|多文件|多模块|并行|create|refactor|implement|rewrite|migrate|review)/i;

const LONG_PLAN_BULK_RE = /(批量|多文件|多模块|并行|全量审查|深度调研|重构)/i;

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Check whether the local Agy Bridge Sidecar daemon is alive using daemon.json PID.
 * Avoids network calls to keep PreToolUse fast and non-blocking.
 * @param {string} stateDir
 * @param {object} [deps]
 * @returns {boolean}
 */
export function isBridgeDaemonAlive(stateDir, deps = {}) {
  if (!stateDir || typeof stateDir !== 'string') {
    return false;
  }
  const fsImpl = deps.fs ?? fs;
  const checkPid = typeof deps.isPidAlive === 'function' ? deps.isPidAlive : defaultIsPidAlive;
  try {
    const daemonFile = getDaemonInfoPath(stateDir);
    if (!fsImpl.existsSync(daemonFile)) {
      return false;
    }
    const raw = String(fsImpl.readFileSync(daemonFile, 'utf8')).replace(/^\uFEFF/, '');
    const info = JSON.parse(raw);
    const pid = Number(info?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      return false;
    }
    return Boolean(checkPid(pid));
  } catch {
    return false;
  }
}

export function normalizePlanFileRef(ref) {
  const cleaned = String(ref || '')
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  return cleaned.toLowerCase();
}

export function extractUniqueFileRefs(text) {
  const matches = String(text || '').match(FILE_REF_RE) || [];
  const unique = [];
  const seen = new Set();
  for (const m of matches) {
    const norm = normalizePlanFileRef(m);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      unique.push(norm);
    }
  }
  return unique;
}

function extractSectionValue(plan, fieldNames) {
  const lines = String(plan || '').split(/\r?\n/);
  const namePattern = fieldNames.join('|');
  const headerRe = new RegExp(`^\\s*(?:[-*]|#+)?\\s*\\*{0,2}(?:${namePattern})\\*{0,2}\\s*[:：]\\s*(.*)$`, 'i');
  const nextSectionRe =
    /^\s*(?:[-*]|#+)?\s*\*{0,2}(?:external_shards|local_exclusive_work|write_sets|external_write_set|local_write_set|acceptance|local_exception|exception_reason|exception_scope|外派分片|本地独占|写入集合|验收标准|本地例外)\*{0,2}\s*[:：]/i;

  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(headerRe);
    if (!match) {
      continue;
    }
    const collected = [];
    if (match[1] && match[1].trim()) {
      collected.push(match[1].trim());
    }
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (!line.trim()) {
        if (collected.length > 0) {
          break;
        }
        continue;
      }
      if (nextSectionRe.test(line) || /^#{1,4}\s+/.test(line)) {
        break;
      }
      if (/^\s*(?:[-*]|\d+[.)]|\s{2,})/.test(line) || collected.length === 0) {
        collected.push(line.trim());
      } else {
        break;
      }
    }
    return collected.join('\n').trim();
  }
  return '';
}

function extractJsonPlanBlock(plan) {
  const blocks = String(plan || '').matchAll(/```json\s*([\s\S]*?)```/gi);
  for (const m of blocks) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed.external_shards || parsed.write_sets || parsed.local_exception)
      ) {
        return parsed;
      }
    } catch {
      // Ignore non-JSON or unrelated code blocks
    }
  }
  return null;
}

function normalizeStringList(val) {
  if (Array.isArray(val)) {
    return val
      .flatMap((item) => {
        if (typeof item === 'string') {
          return [item];
        }
        if (item && typeof item === 'object') {
          const candidates = [];
          if (Array.isArray(item.write_set)) {
            candidates.push(...item.write_set);
          }
          if (Array.isArray(item.files)) {
            candidates.push(...item.files);
          }
          if (typeof item.file === 'string') {
            candidates.push(item.file);
          }
          return candidates;
        }
        return [];
      })
      .map((s) => normalizePlanFileRef(s))
      .filter(Boolean);
  }
  if (typeof val === 'string') {
    return extractUniqueFileRefs(val);
  }
  return [];
}

/**
 * Parse structured delegation or local-exception declarations from a plan document.
 * Prevents hollow keyword bypasses (e.g. writing "纯本地" or mentioning "agy-bridge delegate" without shards/write_sets).
 * @param {string} plan
 */
export function parseStructuredPlanDeclaration(plan) {
  const text = String(plan || '');
  const jsonBlock = extractJsonPlanBlock(text);

  // 1. Check structured local_exception declaration
  let exceptionCode = '';
  let exceptionReason = '';
  let exceptionScope = '';

  if (jsonBlock?.local_exception) {
    if (typeof jsonBlock.local_exception === 'string') {
      exceptionCode = jsonBlock.local_exception.trim().toLowerCase();
      exceptionReason = String(jsonBlock.exception_reason || jsonBlock.reason || '').trim();
      exceptionScope = String(jsonBlock.exception_scope || jsonBlock.scope || '').trim();
    } else if (typeof jsonBlock.local_exception === 'object') {
      exceptionCode = String(jsonBlock.local_exception.type || jsonBlock.local_exception.code || '')
        .trim()
        .toLowerCase();
      exceptionReason = String(jsonBlock.local_exception.reason || '').trim();
      exceptionScope = String(jsonBlock.local_exception.scope || '').trim();
    }
  } else {
    const excRaw = extractSectionValue(text, ['local_exception', '本地例外']);
    if (excRaw) {
      const codeMatch = excRaw.match(
        /\b(tiny_change|interactive_debug|sensitive_context|tightly_coupled|worker_unavailable|user_required_local)\b/i,
      );
      if (codeMatch) {
        exceptionCode = codeMatch[1].toLowerCase();
        exceptionReason = excRaw
          .replace(codeMatch[0], '')
          .replace(/^[\s\-—:：()（）,，;；]+/, '')
          .trim();
      }
    }
    if (!exceptionReason) {
      exceptionReason = extractSectionValue(text, ['exception_reason', '例外依据', '跳过外派原因']);
    }
    exceptionScope = extractSectionValue(text, ['exception_scope', '例外范围', '作用范围']);
  }

  const hasValidException =
    VALID_EXCEPTION_SET.has(exceptionCode) &&
    exceptionReason.replace(/\s+/g, '').length >= MIN_EXCEPTION_REASON_CHARS;

  // 2. Check structured delegation declaration (external_shards + write_sets + local_exclusive_work + acceptance)
  let externalShards = [];
  let externalWriteSet = [];
  let localWriteSet = [];
  let localExclusiveText = '';
  let acceptanceText = '';
  let expectedKinds = [];

  if (jsonBlock && (Array.isArray(jsonBlock.external_shards) || jsonBlock.write_sets)) {
    if (Array.isArray(jsonBlock.external_shards)) {
      externalShards = jsonBlock.external_shards
        .map((s) => (typeof s === 'string' ? s.trim() : String(s?.id || s?.name || s?.goal || '').trim()))
        .filter(Boolean);
      for (const s of jsonBlock.external_shards) {
        if (s && typeof s === 'object' && typeof s.kind === 'string' && s.kind.trim()) {
          expectedKinds.push(s.kind.trim().toLowerCase());
        }
      }
      externalWriteSet.push(...normalizeStringList(jsonBlock.external_shards));
    }
    if (jsonBlock.write_sets && typeof jsonBlock.write_sets === 'object') {
      externalWriteSet.push(...normalizeStringList(jsonBlock.write_sets.external || jsonBlock.write_sets.dot));
      localWriteSet.push(...normalizeStringList(jsonBlock.write_sets.local || jsonBlock.write_sets.agy));
    }
    localExclusiveText = Array.isArray(jsonBlock.local_exclusive_work)
      ? jsonBlock.local_exclusive_work.join('; ')
      : String(jsonBlock.local_exclusive_work || '').trim();
    localWriteSet.push(...extractUniqueFileRefs(localExclusiveText));
    acceptanceText = Array.isArray(jsonBlock.acceptance)
      ? jsonBlock.acceptance.join('; ')
      : String(jsonBlock.acceptance || '').trim();
  } else {
    const shardsRaw = extractSectionValue(text, ['external_shards', '外派分片']);
    const writeSetsRaw = extractSectionValue(text, ['write_sets', '写入集合']);
    const extWriteRaw = extractSectionValue(text, ['external_write_set', '外部写入集合']);
    const localWriteRaw = extractSectionValue(text, ['local_write_set', '本地写入集合']);
    localExclusiveText = extractSectionValue(text, ['local_exclusive_work', '本地独占']);
    acceptanceText = extractSectionValue(text, ['acceptance', '验收标准']);

    if (shardsRaw) {
      externalShards = shardsRaw
        .split(/\r?\n/)
        .map((l) => l.replace(/^[-*\d.)\s]+/, '').trim())
        .filter(Boolean);
      externalWriteSet.push(...extractUniqueFileRefs(shardsRaw));
    }
    if (extWriteRaw) {
      externalWriteSet.push(...extractUniqueFileRefs(extWriteRaw));
    }
    if (localWriteRaw) {
      localWriteSet.push(...extractUniqueFileRefs(localWriteRaw));
    }
    if (localExclusiveText) {
      localWriteSet.push(...extractUniqueFileRefs(localExclusiveText));
    }
    if (writeSetsRaw) {
      for (const line of writeSetsRaw.split(/\r?\n/)) {
        const lower = line.toLowerCase();
        const refs = extractUniqueFileRefs(line);
        if (!refs.length) {
          continue;
        }
        if (/(local|agy|本地)/.test(lower) && !/(external|dot|astra|外部)/.test(lower)) {
          localWriteSet.push(...refs);
        } else {
          externalWriteSet.push(...refs);
        }
      }
    }
  }

  // Extract explicit --kind hints if present in plan
  const kindMatches = text.matchAll(/--kind\s+(patch|review|research|draft|transform)\b/gi);
  for (const km of kindMatches) {
    expectedKinds.push(km[1].toLowerCase());
  }

  externalWriteSet = Array.from(new Set(externalWriteSet));
  localWriteSet = Array.from(new Set(localWriteSet));
  expectedKinds = Array.from(new Set(expectedKinds));

  // Detect overlap between declared external and local write sets
  const localSet = new Set(localWriteSet);
  const overlappingWriteSet = externalWriteSet.filter((f) => localSet.has(f));

  const hasStructuredDelegation =
    externalShards.length > 0 &&
    externalWriteSet.length > 0 &&
    Boolean(acceptanceText || /验收|test|verify|单测|回归/i.test(text));

  return {
    hasValidException,
    exceptionCode,
    exceptionReason,
    exceptionScope,
    hasStructuredDelegation,
    externalShards,
    externalWriteSet,
    localWriteSet,
    overlappingWriteSet,
    localExclusiveText,
    acceptanceText,
    expectedKinds,
  };
}

export function resolvePlanGateStatePath(cfg, payload) {
  const artifactDir =
    typeof payload?.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath.trim() : '';
  if (artifactDir) {
    return path.join(artifactDir, 'scratch', '.plan-gate-state.json');
  }
  return path.join(cfg.stateDir, 'plan-gate-state.json');
}

export function loadPlanGateState(stateFile, fsImpl = fs) {
  try {
    if (!stateFile || !fsImpl.existsSync(stateFile)) {
      return { version: 2, conversations: {} };
    }
    const raw = String(fsImpl.readFileSync(stateFile, 'utf8')).replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.conversations && typeof parsed.conversations === 'object') {
      return { version: 2, conversations: { ...parsed.conversations } };
    }
  } catch {
    // Ignore malformed state and start clean
  }
  return { version: 2, conversations: {} };
}

function savePlanGateState(stateFile, state, fsImpl) {
  try {
    const entries = Object.entries(state.conversations || {});
    if (entries.length > MAX_STATE_ENTRIES) {
      entries.sort((a, b) => Number(b[1]?.updatedAtMs || 0) - Number(a[1]?.updatedAtMs || 0));
      state.conversations = Object.fromEntries(entries.slice(0, MAX_STATE_ENTRIES));
    }
    const dir = path.dirname(stateFile);
    fsImpl.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.plan-gate-${process.pid}-${crypto.randomBytes(3).toString('hex')}.tmp`);
    fsImpl.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fsImpl.renameSync(tmp, stateFile);
  } catch {
    // Never fail tool execution on state write failure
  }
}

/**
 * Evaluate PreToolUse(exit_plan_mode) with structured split / valid-exception enforcement.
 * Resubmitting the exact same non-compliant plan is NO LONGER allowed to bypass the gate.
 * @param {object} payload
 * @param {object} [deps]
 * @returns {{ decision: 'allow' | 'deny', reason?: string }}
 */
export function evaluatePlanGate(payload, deps = {}) {
  const allow = { decision: 'allow' };
  if (!payload || typeof payload !== 'object') {
    return allow;
  }

  const toolName = payload?.toolCall?.name;
  if (toolName !== 'exit_plan_mode') {
    return allow;
  }

  const plan = String(payload?.toolCall?.args?.plan ?? '');
  if (plan.trim().length < MIN_PLAN_LENGTH) {
    return allow;
  }

  const cfg = deps.config ?? getConfig(deps.env);
  if (!isBridgeDaemonAlive(cfg.stateDir, deps)) {
    return allow;
  }

  const allFileRefs = extractUniqueFileRefs(plan);
  const uniqueFileCount = allFileRefs.length;
  const hasBuildOrBulkAction = BUILD_OR_BULK_ACTION_RE.test(plan);
  const isCandidate =
    (uniqueFileCount >= MIN_FILES_FOR_GATE && hasBuildOrBulkAction) ||
    (plan.length >= LONG_PLAN_LENGTH && LONG_PLAN_BULK_RE.test(plan));

  if (!isCandidate) {
    return allow;
  }

  const parsed = parseStructuredPlanDeclaration(plan);
  const fsImpl = deps.fs ?? fs;
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const stateFile = resolvePlanGateStatePath(cfg, payload);
  const conversationId = String(payload.conversationId || '').trim() || 'unknown';
  const planHash = sha256(plan.trim());

  // Reject overlapping external & local write sets immediately
  if (parsed.overlappingWriteSet.length > 0) {
    return {
      decision: 'deny',
      reason: `计划中声明的外部写入集合与本地写入集合存在文件重叠（${parsed.overlappingWriteSet.join(', ')}）。请将重叠文件严格划分至单一所有权（要么归外部外派分片，要么归 local_exclusive_work），避免并发撞写。`,
    };
  }

  if (parsed.hasStructuredDelegation || parsed.hasValidException) {
    const state = loadPlanGateState(stateFile, fsImpl);
    const workspace =
      Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0
        ? String(payload.workspacePaths[0] || '').trim()
        : '';
    state.conversations[conversationId] = {
      conversationId,
      planHash,
      workspace,
      declaredMode: parsed.hasStructuredDelegation ? 'delegated' : 'local_exception',
      exceptionCode: parsed.hasValidException ? parsed.exceptionCode : '',
      exceptionReason: parsed.hasValidException ? parsed.exceptionReason : '',
      exceptionScope: parsed.hasValidException ? parsed.exceptionScope : '',
      externalShards: parsed.externalShards,
      externalWriteSet: parsed.externalWriteSet,
      localWriteSet: parsed.localWriteSet,
      expectedKinds: parsed.expectedKinds.length
        ? parsed.expectedKinds
        : parsed.hasStructuredDelegation
          ? ['patch']
          : [],
      allFileRefs,
      updatedAtMs: nowMs,
    };
    savePlanGateState(stateFile, state, fsImpl);
    return allow;
  }

  // Record denied attempt for diagnostics (never auto-allow on repeat submission)
  const state = loadPlanGateState(stateFile, fsImpl);
  const prev = state.conversations[conversationId];
  const repeatedSamePlan = Boolean(prev && prev.lastDeniedPlanHash === planHash);
  state.conversations[conversationId] = {
    ...(prev || {}),
    conversationId,
    lastDeniedPlanHash: planHash,
    lastDeniedAtMs: nowMs,
    denyCount: Number(prev?.denyCount || 0) + 1,
    updatedAtMs: nowMs,
  };
  savePlanGateState(stateFile, state, fsImpl);

  const repeatNotice = repeatedSamePlan
    ? '（同一份不合规计划再次提交仍会拒绝，不会自动放行。）'
    : '';

  return {
    decision: 'deny',
    reason: `检测到当前计划涉及多文件/中大型构筑（识别到 ${uniqueFileCount} 个文件），且本机 Agy Bridge（dot + 6.2Astra/6.2Sol/6.1Sol 零额度分档并发）已在线，但缺少结构化拆分或法定本地例外声明${repeatNotice}。请二选一补全后再调用 exit_plan_mode（注意：Plan 阶段只需声明拆分方案，无需提前外发源码）：\n1）外派拆分声明：写明 \`external_shards\`（外派分片及目标文件）、\`write_sets\`（互斥的外部/本地写入集合）、\`local_exclusive_work\`（本地独占活）与 \`acceptance\`（验收标准）；\n2）法定本地例外：写明 \`local_exception\`（枚举之一：${VALID_LOCAL_EXCEPTIONS.join(' | ')}）及至少 ${MIN_EXCEPTION_REASON_CHARS} 字的具体依据与作用范围（仅写“纯本地”或空泛提及 delegate 不予放行）。`,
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
    let output = { decision: 'allow' };
    try {
      const rawInput = (await readStdinText()).trim();
      if (rawInput) {
        const payload = JSON.parse(rawInput);
        output = evaluatePlanGate(payload);
      }
    } catch {
      output = { decision: 'allow' };
    }
    process.stdout.write(`${JSON.stringify(output ?? { decision: 'allow' })}\n`);
  })();
}
