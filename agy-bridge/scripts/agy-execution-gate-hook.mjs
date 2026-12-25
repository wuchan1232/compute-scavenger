#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig } from '../src/config.mjs';
import { createStateStore } from '../src/state.mjs';
import {
  isBridgeDaemonAlive,
  loadPlanGateState,
  normalizePlanFileRef,
  resolvePlanGateStatePath,
} from './agy-bridge-plan-gate-hook.mjs';

const WRITE_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'mcp_agy-fast_fast_apply_edits',
]);

const ACTIVE_EXTERNAL_CB_STATUSES = new Set(['waiting', 'received', 'waiting_transfer']);
const PLAN_STALE_MS = 6 * 60 * 60 * 1000;
const DELEGATION_MATCH_WINDOW_MS = 6 * 60 * 60 * 1000;

function normalizeAbsOrRel(filePath, workspace) {
  const raw = String(filePath || '').trim();
  if (!raw) {
    return '';
  }
  const resolved = workspace && !path.isAbsolute(raw) ? path.resolve(workspace, raw) : path.resolve(raw);
  return resolved.replace(/\\/g, '/').toLowerCase();
}

function toRelPath(filePath, workspace) {
  const raw = String(filePath || '').trim();
  if (!raw) {
    return '';
  }
  if (!workspace) {
    return normalizePlanFileRef(raw);
  }
  const absTarget = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw);
  const absWs = path.resolve(workspace);
  const rel = path.relative(absWs, absTarget);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return normalizePlanFileRef(rel);
  }
  return normalizePlanFileRef(raw);
}

export function extractWriteTargetPaths(toolCall, workspace = '') {
  const name = String(toolCall?.name || '').trim();
  const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const targets = [];

  if (name === 'edit_file' || name === 'write_file') {
    const p = args.Path ?? args.path ?? args.TargetFile ?? args.filePath ?? '';
    if (typeof p === 'string' && p.trim()) {
      targets.push(p.trim());
    }
  } else if (name === 'mcp_agy-fast_fast_apply_edits') {
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : workspace;
    let edits = args.edits;
    if (typeof edits === 'string') {
      try {
        edits = JSON.parse(edits);
      } catch {
        edits = [];
      }
    }
    if (Array.isArray(edits)) {
      for (const entry of edits) {
        const p = entry?.path;
        if (typeof p === 'string' && p.trim()) {
          targets.push(cwd && !path.isAbsolute(p) ? path.resolve(cwd, p) : p.trim());
        }
      }
    }
  }

  return Array.from(new Set(targets));
}

function matchesDeclaredSet(targetPath, declaredSet, workspace) {
  if (!Array.isArray(declaredSet) || declaredSet.length === 0) {
    return false;
  }
  const rel = toRelPath(targetPath, workspace);
  const absNorm = normalizeAbsOrRel(targetPath, workspace);
  for (const item of declaredSet) {
    const normItem = normalizePlanFileRef(item);
    if (!normItem) {
      continue;
    }
    if (rel === normItem || absNorm.endsWith(`/${normItem}`) || rel.endsWith(`/${normItem}`)) {
      return true;
    }
  }
  return false;
}

function isRealAcceptedDelegation(chain, { conversationId, workspace, expectedKinds, sinceMs }) {
  if (!chain || !chain.external_callback) {
    return false;
  }
  const cb = chain.external_callback;
  // Must have actually been published/dispatched (not failed doorbell with no delivery)
  if (cb.status === 'failed' || cb.delivery_state === 'failed') {
    return false;
  }
  const createdMs = Date.parse(String(chain.created_at || chain.updated_at || ''));
  if (Number.isFinite(sinceMs) && Number.isFinite(createdMs) && createdMs < sinceMs - 60_000) {
    return false;
  }

  const sameConv =
    conversationId &&
    String(cb.target_conversation_id || '').trim() === String(conversationId).trim();
  const sameWs =
    workspace &&
    chain.workspace &&
    path.resolve(chain.workspace).toLowerCase() === path.resolve(workspace).toLowerCase();
  if (!sameConv && !sameWs) {
    return false;
  }

  const kind = String(cb.kind || '').trim().toLowerCase();
  if (Array.isArray(expectedKinds) && expectedKinds.length > 0) {
    if (!expectedKinds.includes(kind)) {
      return false;
    }
  }
  return true;
}

/**
 * Evaluate PreToolUse on file-writing tools to prevent hollow plans and in-flight write_set collisions.
 * 1) Always blocks local writes colliding with an active external chain's write_set.
 * 2) For plans that declared `delegated` mode, verifies a real matching Bridge delegation exists
 *    before allowing writes to declared external_write_set files or bulk unsplit writes.
 * @param {object} payload
 * @param {object} [deps]
 * @returns {{ decision: 'allow' | 'deny', reason?: string }}
 */
export function evaluateExecutionGate(payload, deps = {}) {
  const allow = { decision: 'allow' };
  if (!payload || typeof payload !== 'object') {
    return allow;
  }

  const toolCall = payload.toolCall;
  const toolName = String(toolCall?.name || '').trim();
  if (!WRITE_TOOL_NAMES.has(toolName)) {
    return allow;
  }

  // Skip dryRun validation-only apply_edits
  if (toolName === 'mcp_agy-fast_fast_apply_edits' && toolCall?.args?.dryRun === true) {
    return allow;
  }

  const cfg = deps.config ?? getConfig(deps.env);
  const fsImpl = deps.fs ?? fs;
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const conversationId = String(payload.conversationId || '').trim();
  const workspace =
    (toolName === 'mcp_agy-fast_fast_apply_edits' && typeof toolCall?.args?.cwd === 'string' && toolCall.args.cwd.trim()) ||
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    '';

  const targets = extractWriteTargetPaths(toolCall, workspace);
  if (targets.length === 0) {
    return allow;
  }

  const store = deps.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });
  let chains = [];
  try {
    chains = store.listChains();
  } catch {
    chains = [];
  }

  // Rule 1: Always enforce write_set mutual exclusion against active in-flight external chains
  for (const chain of chains) {
    const cb = chain?.external_callback;
    if (!cb || !ACTIVE_EXTERNAL_CB_STATUSES.has(cb.status)) {
      continue;
    }
    const chainWriteSet = Array.isArray(cb.write_set) ? cb.write_set : [];
    if (chainWriteSet.length === 0) {
      continue;
    }
    const chainWs = chain.workspace || workspace;
    const collisions = targets.filter((t) => matchesDeclaredSet(t, chainWriteSet, chainWs));
    if (collisions.length > 0) {
      const displayFiles = collisions.map((c) => toRelPath(c, chainWs)).join(', ');
      return {
        decision: 'deny',
        reason: `写入目标与在途外部外派链 ${chain.handoff_id}（${cb.worker || 'external'} r${cb.round || 1}, status=${cb.status}）的授权 write_set 冲突：${displayFiles}。禁止本地与外部代理并发修改同一文件；请只操作本地独占文件，或待外部回执到达后通过 \`agy-bridge patch apply ${chain.handoff_id}\` 统一落盘。`,
      };
    }
  }

  // Rule 2: Verify real delegation when current session committed to a delegated plan
  if (!isBridgeDaemonAlive(cfg.stateDir, deps)) {
    return allow;
  }

  const stateFile = resolvePlanGateStatePath(cfg, payload);
  const planState = loadPlanGateState(stateFile, fsImpl);
  const planRecord = conversationId ? planState.conversations?.[conversationId] : null;
  if (!planRecord || planRecord.declaredMode !== 'delegated') {
    return allow;
  }
  if (nowMs - Number(planRecord.updatedAtMs || 0) > PLAN_STALE_MS) {
    return allow;
  }

  const planWs = planRecord.workspace || workspace;
  const externalWriteSet = Array.isArray(planRecord.externalWriteSet) ? planRecord.externalWriteSet : [];
  const localWriteSet = Array.isArray(planRecord.localWriteSet) ? planRecord.localWriteSet : [];
  const expectedKinds = Array.isArray(planRecord.expectedKinds) ? planRecord.expectedKinds : ['patch'];

  // Local exclusive work is always allowed to run in parallel with delegation
  const nonLocalTargets = targets.filter((t) => !matchesDeclaredSet(t, localWriteSet, planWs));
  if (nonLocalTargets.length === 0) {
    return allow;
  }

  const hittingExternalTargets = nonLocalTargets.filter((t) =>
    matchesDeclaredSet(t, externalWriteSet, planWs),
  );
  const isBulkWriteOutsideLocal = nonLocalTargets.length >= 3;

  if (hittingExternalTargets.length === 0 && !isBulkWriteOutsideLocal) {
    return allow;
  }

  const sinceMs = Math.max(Number(planRecord.updatedAtMs || 0), nowMs - DELEGATION_MATCH_WINDOW_MS);
  const matchingDelegation = chains.find((c) =>
    isRealAcceptedDelegation(c, {
      conversationId,
      workspace: planWs,
      expectedKinds,
      sinceMs,
    }),
  );

  if (!matchingDelegation) {
    const targetList = (hittingExternalTargets.length ? hittingExternalTargets : nonLocalTargets)
      .map((t) => toRelPath(t, planWs))
      .join(', ');
    return {
      decision: 'deny',
      reason: `执行门禁拦截：当前计划已声明外派拆分（预期工种：${expectedKinds.join('/')}），但本地 Bridge 状态中尚无匹配该任务的真实外派记录，禁止跳过外派直接本地重写已规划外部文件（${targetList}）。请先运行 \`agy-bridge delegate --kind ${expectedKinds[0] || 'patch'} ...\` 完成真实发单；若需改为本地直做，请重新提交带合法 \`local_exception\` 的计划。`,
    };
  }

  // Even after delegation exists, if it's still active/waiting and targets hit externalWriteSet,
  // Rule 1 above already blocked if chain.write_set matched; here guard against undeclared write_set on chain.
  if (
    hittingExternalTargets.length > 0 &&
    ACTIVE_EXTERNAL_CB_STATUSES.has(matchingDelegation.external_callback?.status)
  ) {
    const targetList = hittingExternalTargets.map((t) => toRelPath(t, planWs)).join(', ');
    return {
      decision: 'deny',
      reason: `外派链 ${matchingDelegation.handoff_id} 仍在等待外部交付（status=${matchingDelegation.external_callback.status}），禁止提前本地修改计划归属外部的写入集合（${targetList}）。请先处理 local_exclusive_work，或待回执到达后通过 \`agy-bridge patch\` 落盘。`,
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
        output = evaluateExecutionGate(payload);
      }
    } catch {
      output = { decision: 'allow' };
    }
    process.stdout.write(`${JSON.stringify(output ?? { decision: 'allow' })}\n`);
  })();
}
