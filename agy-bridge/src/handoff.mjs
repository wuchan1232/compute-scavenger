import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.mjs';
import { agyRunner } from './runners/agy.mjs';
import { createStateStore, sha256 } from './state.mjs';

const TRANSITIONING_STATUSES = new Set(['checkpointing', 'transferring']);

function slugify(value, fallback = 'job') {
  const s = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || fallback;
}

export function getJobDir(stateDir, jobId) {
  return path.join(path.resolve(stateDir), 'jobs', slugify(jobId, 'job'));
}

export function generateLogicalJobId(project = 'task', nowMs = Date.now()) {
  const stamp = new Date(nowMs)
    .toISOString()
    .replace(/[-:TZ.]/g, '')
    .slice(0, 14);
  const rand = crypto.randomBytes(2).toString('hex');
  return `job-${slugify(project, 'task')}-${stamp}-${rand}`;
}

/**
 * Capture a lightweight workspace Git baseline (branch, HEAD, dirty files).
 * Safely degrades on non-git directories or timeouts.
 */
export function captureWorkspaceBaseline(workspace, deps = {}) {
  const resolvedWs = workspace ? path.resolve(String(workspace).trim()) : '';
  const fsImpl = deps.fs ?? fs;
  const runGit = deps.runGit;
  const nowIso = new Date().toISOString();

  if (!resolvedWs || !fsImpl.existsSync(resolvedWs)) {
    return {
      workspace: resolvedWs,
      captured_at: nowIso,
      is_git: false,
      branch: '',
      head: '',
      dirty_files: [],
      status_digest: sha256('missing'),
    };
  }

  const execGit = (args) => {
    if (typeof runGit === 'function') {
      return runGit(args, resolvedWs);
    }
    const res = spawnSync('git', args, {
      cwd: resolvedWs,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    return { status: res.status, stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
  };

  try {
    const revHead = execGit(['rev-parse', 'HEAD']);
    if (revHead.status !== 0) {
      return {
        workspace: resolvedWs,
        captured_at: nowIso,
        is_git: false,
        branch: '',
        head: '',
        dirty_files: [],
        status_digest: sha256('non-git'),
      };
    }
    const head = revHead.stdout.trim();
    const revBranch = execGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = revBranch.status === 0 ? revBranch.stdout.trim() : '';
    const statusRes = execGit(['status', '--short']);
    const dirtyFiles = statusRes.status === 0
      ? statusRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trimEnd())
          .filter(Boolean)
          .slice(0, 80)
      : [];
    const statusDigest = sha256(`${branch}\n${head}\n${dirtyFiles.join('\n')}`);
    return {
      workspace: resolvedWs,
      captured_at: nowIso,
      is_git: true,
      branch,
      head,
      dirty_files: dirtyFiles,
      status_digest: statusDigest,
    };
  } catch {
    return {
      workspace: resolvedWs,
      captured_at: nowIso,
      is_git: false,
      branch: '',
      head: '',
      dirty_files: [],
      status_digest: sha256('git-error'),
    };
  }
}

export function compareWorkspaceBaselines(expected, current) {
  if (!expected || !current || !expected.is_git || !current.is_git) {
    return { drifted: false, reasons: [] };
  }
  const reasons = [];
  if (expected.head && current.head && expected.head !== current.head) {
    reasons.push(`HEAD drifted (${expected.head.slice(0, 10)} -> ${current.head.slice(0, 10)})`);
  }
  if (expected.branch && current.branch && expected.branch !== current.branch) {
    reasons.push(`branch changed (${expected.branch} -> ${current.branch})`);
  }
  if (expected.status_digest && current.status_digest && expected.status_digest !== current.status_digest) {
    reasons.push('working tree dirty files changed since checkpoint');
  }
  return { drifted: reasons.length > 0, reasons };
}

/**
 * Create or attach a logical job identity decoupled from individual conversation IDs.
 */
export function createOrAttachLogicalJob(
  {
    jobId = '',
    conversationId = '',
    workspace = '',
    project = '',
    title = '',
    goal = '',
    constraints = '',
  } = {},
  deps = {},
) {
  const cfg = deps.config ?? getConfig(deps.env);
  const fsImpl = deps.fs ?? fs;
  const store = deps.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });

  const resolvedWs = workspace ? path.resolve(String(workspace).trim()) : '';
  const resolvedProject = String(project || '').trim() || (resolvedWs ? path.basename(resolvedWs) : '_inbox-tasks');
  const convId = String(conversationId || '').trim();

  let existing = jobId ? store.getJob(jobId) : null;
  if (!existing && convId) {
    const found = store.findJobByConversation(convId);
    if (found && found.role === 'current') {
      existing = found.job;
    }
  }

  const finalJobId = existing?.logical_job_id || jobId || generateLogicalJobId(resolvedProject);
  const jobDir = getJobDir(cfg.stateDir, finalJobId);
  fsImpl.mkdirSync(path.join(jobDir, 'checkpoints'), { recursive: true });

  const job = store.upsertJob({
    logical_job_id: finalJobId,
    project: existing?.project || resolvedProject,
    workspace: existing?.workspace || resolvedWs,
    title: title || existing?.title || `${resolvedProject} long-running job`,
    goal: goal || existing?.goal || '',
    constraints: constraints || existing?.constraints || '',
    current_conversation_id: convId || existing?.current_conversation_id || '',
    owner_epoch: existing?.owner_epoch || 1,
    status: existing?.status || 'active',
    handoff_dir: jobDir,
    handoff_file: path.join(jobDir, 'HANDOFF.md'),
  });

  return job;
}

/**
 * Link an external delegation handoff chain to a logical job so callbacks follow ownership transfers.
 */
export function linkChainToLogicalJob(store, jobId, handoffId) {
  if (!store || !jobId || !handoffId) {
    return null;
  }
  const job = store.getJob(jobId);
  if (!job) {
    return null;
  }
  const chainIds = Array.isArray(job.chain_ids) ? [...job.chain_ids] : [];
  if (!chainIds.includes(handoffId)) {
    chainIds.push(handoffId);
  }
  return store.upsertJob({
    logical_job_id: jobId,
    chain_ids: chainIds,
  });
}

function collectJobChains(store, job) {
  const allChains = store.listChains();
  const linkedIds = new Set(Array.isArray(job?.chain_ids) ? job.chain_ids : []);
  const convSet = new Set(
    [job?.current_conversation_id, ...(Array.isArray(job?.previous_conversations) ? job.previous_conversations : [])]
      .filter(Boolean),
  );
  return allChains.filter((c) => {
    if (!c) {
      return false;
    }
    if (c.logical_job_id === job.logical_job_id || linkedIds.has(c.handoff_id)) {
      return true;
    }
    const targetConv = c.external_callback?.target_conversation_id;
    return Boolean(targetConv && convSet.has(targetConv));
  });
}

export function renderHandoffMarkdown({
  job,
  checkpointSeq,
  baseline,
  chains = [],
  stage = '',
  goal = '',
  constraints = '',
  completedEvidence = '',
  decisions = '',
  unresolved = '',
  nextSteps = '',
  forbidden = '',
} = {}) {
  const lines = [
    `# 当前任务：${job.title || job.logical_job_id}`,
    '',
    `- **Logical Job ID**: \`${job.logical_job_id}\``,
    `- **Owner Epoch**: \`${job.owner_epoch}\``,
    `- **Checkpoint**: \`#${String(checkpointSeq).padStart(3, '0')}\``,
    `- **Current Conversation**: \`${job.current_conversation_id || '(unassigned)'}\``,
    `- **Stage**: ${stage || job.stage || 'in_progress'}`,
    `- **Generated At**: \`${new Date().toISOString()}\``,
    '',
    '## 1. 原始目标与用户硬约束',
    goal || job.goal || '（请在接管后对照最新用户指令确认）',
    '',
    constraints || job.constraints || '- 遵守项目 AGENTS.md、外部写集互斥及验证后再交付原则。',
    '',
    '## 2. 已完成阶段及真实验证证据',
    completedEvidence || '（由模型补充已完成项与真实测试/命令证据）',
    '',
    '## 3. 当前工作区、分支、HEAD、未提交改动',
    `- **Workspace**: \`${baseline?.workspace || job.workspace || '(none)'}\``,
    `- **Git Branch**: \`${baseline?.branch || '(non-git)'}\``,
    `- **Git HEAD**: \`${baseline?.head || '(none)'}\``,
    `- **Baseline Digest**: \`${baseline?.status_digest || ''}\``,
  ];

  if (Array.isArray(baseline?.dirty_files) && baseline.dirty_files.length > 0) {
    lines.push('- **Uncommitted Changes**:');
    for (const f of baseline.dirty_files.slice(0, 40)) {
      lines.push(`  - \`${f}\``);
    }
    if (baseline.dirty_files.length > 40) {
      lines.push(`  - ... (+${baseline.dirty_files.length - 40} more)`);
    }
  } else {
    lines.push('- **Uncommitted Changes**: (clean)');
  }

  lines.push(
    '',
    '## 4. 已确定的架构决策及原因',
    decisions || '（由模型补充关键决策与取舍理由）',
    '',
    '## 5. 正在进行的外派及写入集合',
  );

  if (chains.length === 0) {
    lines.push('- 当前无关联外部外派链。');
  } else {
    for (const c of chains) {
      const cb = c.external_callback || {};
      const wsText = Array.isArray(cb.write_set) && cb.write_set.length ? cb.write_set.join(', ') : '(unspecified)';
      lines.push(
        `- \`${c.handoff_id}\` | worker=\`${cb.worker || c.review_runner || 'external'}\` | kind=\`${cb.kind || '-'}\` | r${cb.round || 1} | status=\`${cb.status || c.status}\` | delivery=\`${cb.delivery_state || '-'}\` | write_set=\`${wsText}\` | reply=\`${cb.expected_reply_path || '-'}\``,
      );
    }
  }

  lines.push(
    '',
    '## 6. 尚未解决的问题与失败尝试',
    unresolved || '（无已知未决阻塞）',
    '',
    '## 7. 下一步具体动作与验收标准',
    nextSteps || '（接管后先核对工作区基线，随后推进下一阶段并跑通回归验证）',
    '',
    '## 8. 禁止重复执行或覆盖的操作',
    forbidden ||
      '- 严禁在未检查 git status 与已应用补丁记录前重复应用同一 `planHash`。\n- 严禁修改仍在 `waiting` 状态外派链的 `write_set` 文件。\n- 严禁使用过期 `owner_epoch` 执行写盘操作。',
    '',
  );

  return lines.join('\n');
}

/**
 * Create a structured checkpoint, write HANDOFF.md + checkpoints/NNN.md,
 * and mark the logical job `checkpointing` so in-flight callbacks defer safely.
 */
export function createCheckpoint(
  {
    jobId = '',
    conversationId = '',
    workspace = '',
    project = '',
    title = '',
    expectedEpoch,
    stage = '',
    goal = '',
    constraints = '',
    completedEvidence = '',
    decisions = '',
    unresolved = '',
    nextSteps = '',
    forbidden = '',
  } = {},
  deps = {},
) {
  const cfg = deps.config ?? getConfig(deps.env);
  const fsImpl = deps.fs ?? fs;
  const store = deps.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });

  const job = createOrAttachLogicalJob(
    { jobId, conversationId, workspace, project, title, goal, constraints },
    { ...deps, config: cfg, stateStore: store, fs: fsImpl },
  );

  const curEpoch = Number(job.owner_epoch || 1);
  if (expectedEpoch !== undefined && curEpoch !== Number(expectedEpoch)) {
    throw new Error(
      `stale_owner_epoch: job ${job.logical_job_id} is at epoch ${curEpoch}, cannot checkpoint with epoch ${expectedEpoch}`,
    );
  }

  const baseline = captureWorkspaceBaseline(job.workspace || workspace, deps);
  const chains = collectJobChains(store, job);
  const existingCheckpoints = Array.isArray(job.checkpoints) ? job.checkpoints : [];
  const checkpointSeq = existingCheckpoints.length + 1;
  const jobDir = job.handoff_dir || getJobDir(cfg.stateDir, job.logical_job_id);
  const checkpointsDir = path.join(jobDir, 'checkpoints');
  const checkpointFile = path.join(checkpointsDir, `${String(checkpointSeq).padStart(3, '0')}.md`);
  const handoffFile = path.join(jobDir, 'HANDOFF.md');

  const markdown = renderHandoffMarkdown({
    job,
    checkpointSeq,
    baseline,
    chains,
    stage,
    goal,
    constraints,
    completedEvidence,
    decisions,
    unresolved,
    nextSteps,
    forbidden,
  });

  fsImpl.mkdirSync(checkpointsDir, { recursive: true });
  fsImpl.writeFileSync(checkpointFile, markdown, 'utf8');
  fsImpl.writeFileSync(handoffFile, markdown, 'utf8');

  const checkpointMeta = {
    seq: checkpointSeq,
    file: checkpointFile,
    sha256: sha256(markdown),
    owner_epoch: curEpoch,
    baseline_digest: baseline.status_digest,
    created_at: new Date().toISOString(),
  };

  const transition = store.transitionJob({
    jobId: job.logical_job_id,
    expectedEpoch: curEpoch,
    patch: {
      status: 'checkpointing',
      stage: stage || job.stage || 'checkpointing',
      workspace: job.workspace || baseline.workspace,
      baseline,
      handoff_dir: jobDir,
      handoff_file: handoffFile,
      latest_checkpoint: checkpointMeta,
      checkpoints: [...existingCheckpoints, checkpointMeta],
      chain_ids: Array.from(new Set([...(job.chain_ids || []), ...chains.map((c) => c.handoff_id)])),
    },
  });

  if (!transition.ok) {
    throw new Error(`Failed transitioning job ${job.logical_job_id} to checkpointing (${transition.reason})`);
  }

  return {
    job: transition.job,
    handoffFile,
    checkpointFile,
    checkpointSeq,
    baseline,
  };
}

export function buildContinuationPrompt({ job, nextEpoch, handoffFile }) {
  return [
    `[AGY-BRIDGE-HANDOFF:${job.logical_job_id}:epoch=${nextEpoch}]`,
    '',
    '你正在接管一个跨会话持续执行的 Antigravity 逻辑任务，请严格按顺序完成接管确认后再继续推进：',
    `1. 读取交接正本文件：\`${handoffFile}\`（禁止依赖旧会话记忆猜测进度）。`,
    `2. 核对目标工作区 \`${job.workspace || '(见 HANDOFF.md)'}\` 的当前 git 状态/HEAD 与交接基线是否一致；若发生基线漂移，先核对受影响文件。`,
    `3. 确认无误后执行接管 ACK 命令以原子迁移回调路由与所有权（并接收交接窗口内暂存的外派回执）：`,
    `   \`agy-bridge handoff ack ${job.logical_job_id} --epoch ${nextEpoch} --conversation-id <当前会话ID>\``,
    '4. ACK 成功后按 HANDOFF.md 第 7 节继续执行，严禁重复落盘已完成补丁或触碰第 8 节禁止操作。',
  ].join('\n');
}

/**
 * Spawn a new Antigravity continuation session via existing agentapi/agyRunner.
 * If spawning fails, atomically preserves the old session's active ownership and epoch.
 */
export async function initiateTransfer(
  {
    jobId,
    expectedEpoch,
    model = '',
    title = '',
  } = {},
  deps = {},
) {
  const cfg = deps.config ?? getConfig(deps.env);
  const fsImpl = deps.fs ?? fs;
  const store = deps.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });
  const runner = deps.agyRunner ?? agyRunner;

  const job = store.getJob(jobId);
  if (!job) {
    throw new Error(`Logical job not found: ${jobId}`);
  }
  const curEpoch = Number(job.owner_epoch || 1);
  if (expectedEpoch !== undefined && curEpoch !== Number(expectedEpoch)) {
    throw new Error(`stale_owner_epoch: expected ${expectedEpoch}, actual ${curEpoch}`);
  }
  if (!job.handoff_file || !fsImpl.existsSync(job.handoff_file)) {
    throw new Error(`Cannot transfer job ${jobId} without a written HANDOFF.md checkpoint.`);
  }

  const nextEpoch = curEpoch + 1;
  const markTransferring = store.transitionJob({
    jobId,
    expectedEpoch: curEpoch,
    expectedStatuses: ['active', 'checkpointing'],
    patch: {
      status: 'transferring',
      transfer_started_at: new Date().toISOString(),
    },
  });
  if (!markTransferring.ok) {
    throw new Error(`Cannot start transfer for ${jobId}: ${markTransferring.reason}`);
  }

  const prompt = buildContinuationPrompt({
    job: markTransferring.job,
    nextEpoch,
    handoffFile: job.handoff_file,
  });

  try {
    const startFn =
      typeof runner.startHandoffContinuation === 'function'
        ? runner.startHandoffContinuation
        : (opts, d) => runner.execute(opts, d);
    const started = await startFn(
      {
        prompt,
        title: title || `${job.title || job.logical_job_id} [epoch ${nextEpoch}]`,
        model,
        workspace: job.workspace,
      },
      deps,
    );
    const newConversationId = String(started?.conversationId || '').trim();
    if (!newConversationId) {
      throw new Error('newConversation succeeded without returning a conversationId');
    }

    const recorded = store.transitionJob({
      jobId,
      expectedEpoch: curEpoch,
      expectedStatuses: ['transferring'],
      patch: {
        pending_owner: {
          conversation_id: newConversationId,
          target_epoch: nextEpoch,
          created_at: new Date().toISOString(),
        },
      },
    });
    return {
      ok: true,
      job: recorded.job || store.getJob(jobId),
      newConversationId,
      targetEpoch: nextEpoch,
      handoffFile: job.handoff_file,
    };
  } catch (err) {
    // Creation failed: preserve old owner and keep old session eligible to continue.
    store.transitionJob({
      jobId,
      expectedEpoch: curEpoch,
      expectedStatuses: ['transferring'],
      patch: {
        status: 'active',
        pending_owner: null,
        last_transfer_error: err?.message || String(err),
      },
    });
    return {
      ok: false,
      error: err?.message || String(err),
      job: store.getJob(jobId),
      preservedOwner: job.current_conversation_id,
      preservedEpoch: curEpoch,
    };
  }
}

/**
 * Acknowledge takeover from the new session, verify workspace baseline, atomically bump owner_epoch,
 * reroute active chains, and return deferred callbacks ready for delivery.
 */
export function acknowledgeTransfer(
  {
    jobId,
    conversationId,
    targetEpoch,
    forceOnDrift = false,
  } = {},
  deps = {},
) {
  const cfg = deps.config ?? getConfig(deps.env);
  const fsImpl = deps.fs ?? fs;
  const store = deps.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });

  const job = store.getJob(jobId);
  if (!job) {
    return { ok: false, reason: 'missing_job', error: `Logical job not found: ${jobId}` };
  }
  const currentBaseline = captureWorkspaceBaseline(job.workspace, deps);
  const drift = compareWorkspaceBaselines(job.baseline, currentBaseline);
  if (drift.drifted && !forceOnDrift) {
    return {
      ok: false,
      reason: 'baseline_drifted',
      drifted: true,
      driftReasons: drift.reasons,
      error: `工作区基线发生漂移（${drift.reasons.join('；')}），请先核对受影响文件后再加 --force 确认接管。`,
      job,
    };
  }

  const transferred = store.transferJobOwnership({
    jobId,
    newConversationId: String(conversationId || '').trim(),
    targetEpoch,
    baselineVerified: !drift.drifted,
  });
  if (!transferred.ok) {
    return {
      ok: false,
      reason: transferred.reason,
      error: `接管 ACK 失败（${transferred.reason}）`,
      job: transferred.job,
    };
  }

  const drained = store.drainPendingCallbacks(jobId, transferred.job.owner_epoch);
  return {
    ok: true,
    job: drained.job || transferred.job,
    ownerEpoch: transferred.job.owner_epoch,
    conversationId: transferred.job.current_conversation_id,
    reroutedChains: transferred.reroutedChains,
    pendingCallbacks: drained.callbacks || [],
    baselineDrifted: drift.drifted,
    driftReasons: drift.reasons,
  };
}

/**
 * Resolve where an arriving external callback should be delivered right now.
 * - If the owning logical job is checkpointing/transferring, returns action='defer' so Sidecar queues it.
 * - If active (including after transfer), routes dynamically to the latest owner conversationId.
 */
export function resolveCallbackTarget(store, chain) {
  const cb = chain?.external_callback || {};
  const fallbackConv = String(cb.target_conversation_id || '').trim();
  if (!store || typeof store.getJob !== 'function') {
    return { action: 'deliver', conversationId: fallbackConv, jobId: '', ownerEpoch: null };
  }

  let job = chain?.logical_job_id ? store.getJob(chain.logical_job_id) : null;
  if (!job && fallbackConv && typeof store.findJobByConversation === 'function') {
    const found = store.findJobByConversation(fallbackConv);
    if (found?.job) {
      job = found.job;
    }
  }

  if (!job) {
    return { action: 'deliver', conversationId: fallbackConv, jobId: '', ownerEpoch: null };
  }

  if (TRANSITIONING_STATUSES.has(job.status)) {
    return {
      action: 'defer',
      jobId: job.logical_job_id,
      ownerEpoch: Number(job.owner_epoch || 1),
      reason: `job ${job.logical_job_id} is ${job.status}`,
      conversationId: '',
    };
  }

  return {
    action: 'deliver',
    jobId: job.logical_job_id,
    ownerEpoch: Number(job.owner_epoch || 1),
    conversationId: String(job.current_conversation_id || fallbackConv).trim(),
  };
}

/**
 * Assert that a caller's owner_epoch is still active for the logical job.
 * Rejects stale patch apply or state mutations from retired sessions.
 */
export function assertJobOwnerEpoch(store, jobId, expectedEpoch) {
  if (!jobId || expectedEpoch === undefined || expectedEpoch === null || expectedEpoch === '') {
    return { ok: true };
  }
  if (!store || typeof store.getJob !== 'function') {
    return { ok: true };
  }
  const job = store.getJob(jobId);
  if (!job) {
    return { ok: false, reason: 'missing_job', error: `Logical job not found: ${jobId}` };
  }
  const actualEpoch = Number(job.owner_epoch || 1);
  if (Number(expectedEpoch) !== actualEpoch) {
    return {
      ok: false,
      reason: 'stale_owner_epoch',
      error: `拒绝执行：会话所有权已过期（job=${jobId}, 传入 epoch=${expectedEpoch}，当前有效 epoch=${actualEpoch}，当前 owner=${job.current_conversation_id || 'unknown'}）。`,
    };
  }
  if (job.status === 'retired') {
    return {
      ok: false,
      reason: 'job_retired',
      error: `拒绝执行：逻辑任务 ${jobId} 已退休。`,
    };
  }
  return { ok: true, job };
}

/**
 * Determine whether a stopping conversation is legitimately checkpointing, transferring,
 * or already transferred/retired so Stop Hook must NOT emit a false `blocked` fallback.
 */
export function inspectConversationHandoffState(store, conversationId) {
  const convId = String(conversationId || '').trim();
  if (!convId || !store || typeof store.findJobByConversation !== 'function') {
    return { isHandoffControlled: false, state: '', jobId: '' };
  }
  const found = store.findJobByConversation(convId);
  if (!found || !found.job) {
    return { isHandoffControlled: false, state: '', jobId: '' };
  }
  const { job, role } = found;
  if (role === 'retired') {
    return { isHandoffControlled: true, state: 'transferred', jobId: job.logical_job_id };
  }
  if (role === 'current' && (job.status === 'checkpointing' || job.status === 'transferring' || job.status === 'retired')) {
    return { isHandoffControlled: true, state: job.status, jobId: job.logical_job_id };
  }
  return { isHandoffControlled: false, state: job.status, jobId: job.logical_job_id };
}
