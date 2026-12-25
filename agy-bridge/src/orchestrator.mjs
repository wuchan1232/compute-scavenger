import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConversationMetadata } from './agentapi.mjs';
import { getConfig } from './config.mjs';
import { buildStructuredPrompt } from './dispatcher.mjs';
import { updateFrontmatter } from './frontmatter.mjs';
import {
  captureDiffSnapshot,
  captureGitStatusSnapshot,
  detectReadOnlyViolation,
} from './git-guard.mjs';
import { notifyDoorbellIfNeeded } from './doorbell.mjs';
import { sendToast } from './notify.mjs';
import {
  buildExternalRequestMarkdown,
  getExternalKindLabel,
  normalizeExternalKind,
  packAttachmentSlices,
} from './contracts.mjs';
import {
  prepareDriveAttachmentBundle,
  shouldInlineSmallBundle,
} from './attachments.mjs';
import {
  extractSummaryExcerpt,
  parseFeedbackReport,
  renderChainSummary,
  renderFeedbackMarkdown,
  resolveReviewRunner,
  upsertProjectIndex,
} from './protocol.mjs';
import { agyRunner } from './runners/agy.mjs';
import { codexRunner } from './runners/codex.mjs';
import { linkChainToLogicalJob, resolveCallbackTarget } from './handoff.mjs';
import { syncHubWorkspaceDocs } from './hub.mjs';
import { createStateStore, sha256, sha256Buffer } from './state.mjs';
import { buildReplyMetrics } from './stats.mjs';
import { shouldAutoBounce, verifyExternalDelivery } from './verifier.mjs';
import {
  CURRENT_PROTOCOL_VERSION,
  isWorkerEligibleForPolicy,
  resolveParallelism,
  resolveProducerPolicy,
  validateStructuredShards,
} from './producer-policy.mjs';
import { executeDirectWorker, loadWorkersConfig, resolvePoolCandidates } from './workers.mjs';

const ACTIVE_STATUSES = new Set(['received', 'running', 'reviewing']);
const DEFAULT_EXTERNAL_MAX_ROUNDS = 3;
const MAX_EXTERNAL_ROUNDS_CAP = 5;
const DEFAULT_EXTERNAL_SETTLE_MS = 2000;
const MAX_EXTERNAL_RESUME_RETRIES = 3;
const MAX_EXTERNAL_RESUME_BODY_CHARS = 12_000;

function slugifyIdPart(raw, fallback = 'dot-task') {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || fallback;
}

function clampExternalMaxRounds(raw, fallback = DEFAULT_EXTERNAL_MAX_ROUNDS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const num = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(num) || num < 1) {
    return fallback;
  }
  return Math.min(num, MAX_EXTERNAL_ROUNDS_CAP);
}

function formatRelativeToRoot(targetPath, rootDir) {
  const rawTarget = String(targetPath || '').trim();
  if (!rawTarget) {
    return '';
  }
  const rawRoot = String(rootDir || '').trim();
  if (rawRoot) {
    const rel = path.relative(rawRoot, rawTarget);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return path.basename(rawTarget);
}

function buildExternalCallbackResumePrompt(chain, cb, parsed, rawBody, gateResult = null) {
  const handoffId = chain.handoff_id;
  const round = Number(cb.round || 1);
  const kind = normalizeExternalKind(cb.kind || 'review');
  const verdict =
    parsed.status === 'blocked' || parsed.status === 'failed'
      ? 'blocked'
      : gateResult && !gateResult.passed
        ? 'needs_revision'
        : parsed.verdict || 'needs_review';
  const decisionOwner = parsed.decisionOwner || 'none';
  const blockedReason = String(parsed.blockedReason || parsed.meta?.blocked_reason || cb.blocked_reason || '').trim();
  const actualRunner = parsed.actualRunner || cb.worker || 'dot';
  const actualModel = parsed.actualModel ? ` (${parsed.actualModel})` : '';
  const replyPath = cb.expected_reply_path || '';
  const eventId = cb.event_id || '';
  const bodyText = String(rawBody || '').trim();
  const clippedBody =
    bodyText.length > MAX_EXTERNAL_RESUME_BODY_CHARS
      ? `${bodyText.slice(0, MAX_EXTERNAL_RESUME_BODY_CHARS)}\n\n... [内容已截断，完整报告请直接读取 ${replyPath}]`
      : bodyText;

  const callbackTag =
    actualRunner === 'dot'
      ? `[AGY-DOT-CALLBACK:${handoffId}:r${round}]`
      : `[AGY-WORKER-CALLBACK:${handoffId}:r${round}]`;

  const maxRounds = Number(cb.max_rounds || DEFAULT_EXTERNAL_MAX_ROUNDS);
  const isBlockedOrFailed = parsed.status === 'blocked' || parsed.status === 'failed' || verdict === 'blocked';
  let actionGuide = '';
  if (decisionOwner === 'user') {
    actionGuide =
      `${actualRunner} 标记了 \`decision_owner: user\`（存在需人类拍板的取舍或风险）。请先向用户清晰汇总发现与待决策选项，等待用户拍板，不要擅自改动代码。`;
  } else if (isBlockedOrFailed && blockedReason === 'spec_ambiguous') {
    actionGuide =
      `${actualRunner} 因契约/规格不明（\`blocked_reason: spec_ambiguous\`，\`decision_owner: ${decisionOwner}\`）阻塞并回传待确认项（阻塞或失败，**尚未通过交付验收**）。请由你核对下方缺失字段、接口口径与代码现场，自主补全契约或附件后通过 \`agy-bridge delegate --handoff-id ${handoffId}\` 发起下一轮重派；仅当涉及不可逆操作、费用或账号授权等必须人工拍板的事项时才向用户请示，严禁当作可落盘补丁直接应用。`;
  } else if (isBlockedOrFailed) {
    const reasonTag = blockedReason ? `，\`blocked_reason: ${blockedReason}\`` : '';
    actionGuide =
      `${actualRunner} 返回了 \`status: ${parsed.status || 'blocked'}\`${reasonTag}（已阻塞或失败，**尚未通过交付验收**）。请核对下方阻塞原因与缺口，补充上下文/附件或向用户汇报后再决定是否重派，严禁当作可落盘补丁直接应用。`;
  } else if (kind === 'research') {
    actionGuide =
      `${actualRunner} 已完成你此前外派的深度调研/分析。请直接吸收以下成果，结合当前上下文继续推进原先未完成的任务。`;
  } else if (kind === 'patch') {
    if (gateResult && !gateResult.passed) {
      if (gateResult.stats?.baselineDrifted) {
        actionGuide =
          `本地工作区文件基线已漂移，Sidecar 已停止自动返工：${gateResult.issues.join('；')}。请先核对工作区最新代码基线后由你重新定界并派发新单。`;
      } else {
        actionGuide =
          `自动门禁检测到补丁格式、溯源或 search 锚点问题且无法继续自动返工：${gateResult.issues.join('；')}。请核对报告正文并谨慎人工落盘或补充上下文后重派。`;
      }
    } else if (verdict === 'deliverable' && !gateResult?.stats?.skipped) {
      const verifyHint = cb.verify_cmd ? `并运行验证命令 \`${cb.verify_cmd}\`` : '并运行对应聚焦验证';
      const planHashHint = gateResult?.stats?.planHash ? ` --plan-hash ${gateResult.stats.planHash}` : '';
      actionGuide =
        `${actualRunner} 已生成并通过本地门禁干跑的受控补丁（\`FILE_EDIT\` / \`FILE_WRITE\`）。请先用 \`agy-bridge patch preview ${handoffId}\` / \`agy-bridge patch apply ${handoffId} --yes${planHashHint}\`（或核对后精准落盘），${verifyHint} 确认通过后向用户汇报收尾。`;
    } else if (verdict === 'needs_review' && decisionOwner === 'runner') {
      actionGuide =
        `${actualRunner} 按保守口径完成了主体交付并返回 \`needs_review\`（\`decision_owner: runner\`），列明了契约缺口与保守假设。请先核对缺口并决定是查看 \`agy-bridge patch preview ${handoffId}\` 后人工落盘收尾，还是补充契约后重派；仅涉及不可逆/费用/授权事项时再向用户请示。`;
    } else {
      actionGuide =
        `${actualRunner} 返回了 \`${verdict}\`。请核对下方补丁建议与阻塞说明，决定直接修改或向用户请示。`;
    }
  } else if (kind === 'draft') {
    actionGuide =
      `${actualRunner} 已完成受控内容/文档起草（\`${verdict}\`）。请核对是否满足原验收标准与风格约束，可直接定稿落盘或微调后交付。`;
  } else if (kind === 'transform') {
    if (gateResult && !gateResult.passed) {
      actionGuide =
        `结构化数据输出未通过本地 JSON/格式门禁：${gateResult.issues.join('；')}。请核对报告内容处理后使用。`;
    } else {
      actionGuide =
        `${actualRunner} 已完成结构化数据清洗/转换并通过本地格式门禁。请直接提取下方结果写入目标产物或继续后续步骤。`;
    }
  } else if (verdict === 'needs_revision') {
    const nextRoundNote =
      round < maxRounds
        ? `修完并跑通聚焦验证后，如改动关键可再次运行 \`agy-bridge delegate --handoff-id ${handoffId} --diff\` 发起第 ${round + 1} 轮复核（上限 ${maxRounds} 轮）。`
        : `已达到本链自动复核轮次上限（${maxRounds} 轮），修完复测后直接向用户汇报收尾，不要再自动外派。`;
    actionGuide = `${actualRunner} 审查返回 \`needs_revision\`。请独立核实每条发现（不盲从、不扩 scope），修复原始范围内的真实缺陷并补充针对性验证。${nextRoundNote}`;
  } else if (verdict === 'deliverable') {
    actionGuide =
      `${actualRunner} 审查已签收通过（\`deliverable\`）。请向用户简洁汇总审查结论，完成收尾（若有未竟步骤可继续推进）。`;
  } else {
    actionGuide =
      `${actualRunner} 返回了 \`needs_review\` 或补充建议。请结合报告内容判断是补充证据/验证，还是向用户汇报并请示下一步。`;
  }

  return [
    callbackTag,
    `外置算力 \`${actualRunner}\`${actualModel} 已完成第 ${round} 轮${getExternalKindLabel(kind)}并写回结果，现自动唤醒当前会话继续工作。`,
    '',
    `- **Handoff ID**: \`${handoffId}\`${eventId ? ` | **Event ID**: \`${eventId}\`` : ''}`,
    `- **算力池 / Worker**: \`${cb.pool || 'primary'}\` / \`${actualRunner}\``,
    `- **任务类型**: \`${kind}\` (round ${round}/${maxRounds})`,
    `- **结论 Verdict**: \`${verdict}\` | **Decision Owner**: \`${decisionOwner}\`${blockedReason ? ` | **Blocked Reason**: \`${blockedReason}\`` : ''}`,
    ...(gateResult ? [`- **本地自动门禁**: ${gateResult.summary}`] : []),
    ...(cb.verify_cmd ? [`- **建议本地实测命令**: \`${cb.verify_cmd}\``] : []),
    `- **完整报告路径**: \`${replyPath}\``,
    '',
    '### 下一步执行指引',
    actionGuide,
    '',
    '### 外部 Worker 回传报告原文',
    clippedBody,
  ].join('\n');
}

function syncTaskFileSafe(taskFilePath, patch, fsImpl) {
  if (!taskFilePath || /\.gdoc$/i.test(taskFilePath) || !fsImpl.existsSync(taskFilePath)) {
    return null;
  }
  try {
    const raw = fsImpl.readFileSync(taskFilePath, 'utf8');
    const updated = updateFrontmatter(raw, patch);
    fsImpl.writeFileSync(taskFilePath, updated, 'utf8');
    return sha256(updated);
  } catch {
    return null;
  }
}

function buildReviewPrompt(chain, executeStep, executeFeedback, diffInfo) {
  const lines = [
    `You are performing an independent READ-ONLY cross-model review (round ${executeStep.round}) for handoff \`${chain.handoff_id}\`.`,
    'Review strictly against the original goal and acceptance criteria. Do NOT invent out-of-scope requirements, and DO NOT modify any workspace file.',
    'Do not trust execution self-reports without checking actual code/diff/evidence. If something could not be verified, report it explicitly under unverified.',
    '',
    '### Original Task',
    String(chain.original_prompt || chain.title || '').trim(),
    '',
    '### Execution Report',
    `Executor: ${executeStep.actual_runner || executeStep.runner} (${executeStep.actual_model || 'unknown'})`,
    `Report Path: ${executeStep.feedback_path || '(none)'}`,
    String(executeFeedback?.body || '').trim(),
  ];
  if (diffInfo?.diffPath) {
    lines.push('', `### Diff Snapshot`, `Git HEAD: ${diffInfo.head || '(unknown)'}`, `Patch Path: ${diffInfo.diffPath}`);
  }
  lines.push(
    '',
    '### Verdict Rules',
    '- `deliverable`: acceptance criteria met with solid evidence and no blocking defects.',
    '- `needs_revision`: concrete, actionable defects within original scope that the executor can fix without user policy decisions (`decision_owner: runner`).',
    '- `needs_review`: insufficient evidence, ambiguous product/architecture trade-offs requiring human decision (`decision_owner: user`), or unverifiable runtime risk.',
  );
  return lines.join('\n');
}

function buildFixPrompt(chain, reviewStep, reviewFeedback, fixRound) {
  const findings = reviewFeedback?.sections?.completed || reviewFeedback?.body || '';
  const nextSteps = reviewFeedback?.sections?.nextSteps || '';
  return [
    `An independent read-only review (${reviewStep.actual_runner || reviewStep.runner}, round ${reviewStep.round}) returned \`needs_revision\` for handoff \`${chain.handoff_id}\`.`,
    `This is automatic fix round ${fixRound} of ${chain.max_auto_fix_rounds}.`,
    '',
    'IMPORTANT SCOPE GUARD:',
    '- Independently verify each finding against the original task goal and acceptance criteria.',
    '- Fix only valid defects strictly within the original task scope. Do NOT accept out-of-scope suggestions or silently widen scope.',
    '- Re-run relevant verification commands after fixing.',
    '',
    '### Review Findings',
    String(findings).trim(),
    ...(nextSteps ? ['', '### Review Action Items', String(nextSteps).trim()] : []),
    '',
    `Reference Review Report: ${reviewStep.feedback_path || '(none)'}`,
  ].join('\n');
}

/**
 * Create the multi-model pipeline orchestrator managing cross-runner review,
 * bounded auto-fix loops, read-only git guards, diff snapshots, and Agy timeout recovery.
 */
export function createOrchestrator(deps = {}) {
  const env = deps.env ?? process.env;
  const cfg = deps.config ?? getConfig(env);
  const fsImpl = deps.fs ?? fs;
  const store = deps.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });
  const agyRunnerImpl = deps.agyRunner ?? agyRunner;
  const codexRunnerImpl = deps.codexRunner ?? codexRunner;
  const getConversationMetadataFn = deps.getConversationMetadata ?? getConversationMetadata;
  const sendToastFn = deps.sendToast ?? sendToast;
  const notifyDoorbellFn = deps.notifyDoorbell ?? notifyDoorbellIfNeeded;
  const nowFn = typeof deps.now === 'function' ? deps.now : Date.now;
  const logger = typeof deps.logger === 'function' ? deps.logger : (...args) => console.error(...args);
  const forwardDeps = { ...deps, config: cfg, env, fs: fsImpl, stateStore: store };

  const inFlightChains = new Set();
  const runningCodexPromises = new Map();

  async function notifyBestEffort(title, msg) {
    try {
      await sendToastFn(title, msg, forwardDeps);
    } catch {
      // Ignore notification errors
    }
  }

  function updateStepInChain(chain, updatedStep) {
    const steps = Array.isArray(chain.steps) ? [...chain.steps] : [];
    const idx = steps.findIndex((s) => s?.key === updatedStep.key);
    if (idx >= 0) {
      steps[idx] = { ...steps[idx], ...updatedStep };
    } else {
      steps.push(updatedStep);
    }
    return steps;
  }

  async function finalizeChain(
    chain,
    { status, verdict, decisionOwner = 'none', reason = '', unverified = '', nextSteps = '', steps, externalCallback },
  ) {
    const feedbackDir =
      chain.feedback_dir || path.join(cfg.handoffRoot, chain.project || '_inbox-tasks', 'feedback');
    const summaryPath = path.join(feedbackDir, `${chain.handoff_id}-summary.md`);

    const finalChain = store.upsertChain({
      handoff_id: chain.handoff_id,
      status,
      verdict,
      decision_owner: decisionOwner,
      reason,
      unverified: unverified || chain.unverified || '',
      next_steps: nextSteps || chain.next_steps || '',
      summary_path: summaryPath,
      active_step: null,
      completed_at: new Date().toISOString(),
      ...(steps ? { steps } : {}),
      ...(externalCallback !== undefined ? { external_callback: externalCallback } : {}),
    });

    fsImpl.mkdirSync(path.dirname(summaryPath), { recursive: true });
    fsImpl.writeFileSync(summaryPath, renderChainSummary(finalChain), 'utf8');

    try {
      const projectDir = path.dirname(feedbackDir);
      if (projectDir && projectDir !== feedbackDir) {
        upsertProjectIndex(path.join(projectDir, 'INDEX.md'), finalChain, { fs: fsImpl });
      }
    } catch {
      // Index update is best-effort and must never stall chain finalization
    }

    const syncedHash = syncTaskFileSafe(
      finalChain.task_file_path,
      {
        status,
        verdict,
        summary_path: summaryPath,
        ...(finalChain.actual_model ? { actual_model: finalChain.actual_model } : {}),
      },
      fsImpl,
    );

    if (finalChain.main_task_id) {
      store.upsertTask({
        task_id: finalChain.main_task_id,
        status,
        verdict,
        summary_path: summaryPath,
        ...(syncedHash ? { sha256: syncedHash } : {}),
        completed_at: new Date().toISOString(),
      });
    }

    await notifyBestEffort(
      `Agy Handoff [${verdict}]: ${finalChain.handoff_id}`,
      reason || `${finalChain.project || ''} -> ${status} (${verdict})`,
    );

    const doorbellRes = await notifyDoorbellFn(finalChain, {
      stateDir: cfg.stateDir,
      handoffRoot: cfg.handoffRoot,
      env,
      fs: fsImpl,
      fetchImpl: deps.fetch,
      doorbellConfig: deps.doorbellConfig,
      logger,
    });
    if (doorbellRes?.sent && doorbellRes.dedupeKey) {
      const notifiedKeys = Array.isArray(finalChain.doorbell_notified_keys)
        ? [...finalChain.doorbell_notified_keys]
        : [];
      if (!notifiedKeys.includes(doorbellRes.dedupeKey)) {
        notifiedKeys.push(doorbellRes.dedupeKey);
        return store.upsertChain({
          handoff_id: finalChain.handoff_id,
          doorbell_notified_keys: notifiedKeys,
          last_doorbell_at: new Date(nowFn()).toISOString(),
          last_doorbell_result: doorbellRes,
        });
      }
    }

    if (doorbellRes && !doorbellRes.sent) {
      return store.upsertChain({
        handoff_id: finalChain.handoff_id,
        last_doorbell_result: doorbellRes,
      });
    }

    return finalChain;
  }

  async function dispatchFollowUpStep(chain, stepSpec) {
    const existingKeys = Array.isArray(chain.dispatched_keys) ? chain.dispatched_keys : [];
    if (existingKeys.includes(stepSpec.key)) {
      return chain;
    }

    const gitBefore = await captureGitStatusSnapshot(chain.workspace, {
      fs: fsImpl,
      runGit: deps.runGit,
    });

    const stepRecord = {
      key: stepSpec.key,
      task_id: stepSpec.taskId,
      stage: stepSpec.stage,
      round: stepSpec.round,
      runner: stepSpec.runner,
      actual_runner: stepSpec.runner,
      expected_model: stepSpec.model || '',
      actual_model: '',
      mode: stepSpec.mode,
      status: 'running',
      feedback_path: stepSpec.feedbackPath,
      conversation_id: stepSpec.conversationId || '',
      started_at: new Date(nowFn()).toISOString(),
      git_before_snapshot: gitBefore,
    };

    const nextChainStatus = stepSpec.stage === 'review' ? 'reviewing' : 'running';
    const nextSteps = updateStepInChain(chain, stepRecord);
    const updatedChain = store.upsertChain({
      handoff_id: chain.handoff_id,
      status: nextChainStatus,
      fix_round: stepSpec.fixRound ?? chain.fix_round ?? 0,
      active_step: stepRecord,
      steps: nextSteps,
      dispatched_keys: [...existingKeys, stepSpec.key],
    });

    syncTaskFileSafe(chain.task_file_path, { status: nextChainStatus }, fsImpl);

    const structuredPrompt = buildStructuredPrompt({
      taskId: stepSpec.taskId,
      handoffId: chain.handoff_id,
      source: 'orchestrator',
      drafter: chain.drafter,
      workspace: chain.workspace,
      feedbackPath: stepSpec.feedbackPath,
      body: stepSpec.body,
      mode: stepSpec.mode,
      stage: stepSpec.stage,
      round: stepSpec.round,
      runner: stepSpec.runner,
    });

    if (stepSpec.runner === 'codex') {
      const codexJob = {
        handoffId: chain.handoff_id,
        taskId: stepSpec.taskId,
        title: `${chain.title || chain.handoff_id} [${stepSpec.stage} r${stepSpec.round}]`,
        stage: stepSpec.stage,
        round: stepSpec.round,
        mode: stepSpec.mode,
        workspace: chain.workspace,
        model: stepSpec.model || '',
        conversationId: stepSpec.conversationId || '',
        prompt: structuredPrompt,
        feedbackPath: stepSpec.feedbackPath,
      };
      launchCodexStep(chain.handoff_id, codexJob, { isResume: Boolean(stepSpec.conversationId) });
      return updatedChain;
    }

    // Local Agy step
    try {
      const agyRes = stepSpec.conversationId
        ? await agyRunnerImpl.resume(
            {
              conversationId: stepSpec.conversationId,
              title: `${chain.title || chain.handoff_id} [${stepSpec.stage} r${stepSpec.round}]`,
              model: stepSpec.model || '',
            },
            structuredPrompt,
            forwardDeps,
          )
        : await agyRunnerImpl.execute(
            {
              prompt: structuredPrompt,
              title: `${chain.title || chain.handoff_id} [${stepSpec.stage} r${stepSpec.round}]`,
              model: stepSpec.model || '',
              workspace: chain.workspace,
            },
            forwardDeps,
          );

      const enrichedStep = {
        ...stepRecord,
        actual_model: agyRes.actualModel || '',
        conversation_id: agyRes.conversationId || stepSpec.conversationId || '',
      };

      store.upsertTask({
        task_id: stepSpec.taskId,
        handoff_id: chain.handoff_id,
        title: `${chain.title || chain.handoff_id} [${stepSpec.stage} r${stepSpec.round}]`,
        status: 'running',
        runner: 'agy',
        actual_runner: 'agy',
        actual_model: enrichedStep.actual_model,
        mode: stepSpec.mode,
        workspace: chain.workspace,
        project: chain.project,
        feedback_path: stepSpec.feedbackPath,
        conversation_id: enrichedStep.conversation_id,
      });

      return store.upsertChain({
        handoff_id: chain.handoff_id,
        active_step: enrichedStep,
        steps: updateStepInChain(updatedChain, enrichedStep),
      });
    } catch (err) {
      const errorMessage = err?.message || String(err);
      const failedStep = { ...stepRecord, status: 'failed', error: errorMessage };
      return finalizeChain(updatedChain, {
        status: 'failed',
        verdict: 'blocked',
        decisionOwner: 'user',
        reason: `Failed dispatching ${stepSpec.stage} (r${stepSpec.round}) to agy: ${errorMessage}`,
        steps: updateStepInChain(updatedChain, failedStep),
      });
    }
  }

  async function handleStepCompleted(chain, step, parsed) {
    const completedAt = new Date(nowFn()).toISOString();
    const feedbackDir =
      chain.feedback_dir || path.join(cfg.handoffRoot, chain.project || '_inbox-tasks', 'feedback');

    const latestExcerpt = extractSummaryExcerpt(parsed.sections?.completed || parsed.body || '', 420);
    const verifiedSummary = extractSummaryExcerpt(parsed.sections?.verified || '', 260);

    let stepRecord = {
      ...step,
      status: parsed.status,
      verdict: parsed.verdict,
      decision_owner: parsed.decisionOwner,
      actual_runner: parsed.actualRunner || step.actual_runner || step.runner,
      actual_model: parsed.actualModel || step.actual_model || '',
      ...(latestExcerpt ? { excerpt: latestExcerpt } : {}),
      completed_at: completedAt,
    };

    // Read-only violation check for Agy steps (Codex already uses OS sandbox)
    if (step.mode === 'read-only' && step.runner === 'agy' && step.git_before_snapshot?.isGitRepo) {
      const afterSnap = await captureGitStatusSnapshot(chain.workspace, {
        fs: fsImpl,
        runGit: deps.runGit,
      });
      const violation = detectReadOnlyViolation(step.git_before_snapshot, afterSnap);
      if (violation.violated) {
        const reason = `Read-only violation detected during ${step.stage} (r${step.round}): modified ${violation.changedFiles.join(', ')}`;
        stepRecord = { ...stepRecord, status: 'blocked', verdict: 'blocked', error: reason };
        const steps = updateStepInChain(chain, stepRecord);
        return finalizeChain(chain, {
          status: 'blocked',
          verdict: 'blocked',
          decisionOwner: 'user',
          reason,
          unverified: parsed.sections?.unverified || '',
          nextSteps: 'Inspect git status in workspace and verify unauthorized changes before continuing.',
          steps,
        });
      }
    }

    // Write stages: execute or fix
    if (step.stage === 'execute' || step.stage === 'fix') {
      if (parsed.status === 'blocked' || parsed.status === 'failed') {
        const steps = updateStepInChain(chain, stepRecord);
        return finalizeChain(chain, {
          status: parsed.status,
          verdict: 'blocked',
          decisionOwner: 'user',
          reason: `${step.stage} (r${step.round}) ended with ${parsed.status}.`,
          unverified: parsed.sections?.unverified || '',
          nextSteps: parsed.sections?.nextSteps || '',
          steps,
        });
      }

      // Capture fixed Git HEAD + diff snapshot on write stages so workspace lock can be released cleanly
      let diffInfo = { captured: false, head: '', branch: '', diffPath: '' };
      if (step.mode === 'write') {
        const diffRound = step.stage === 'execute' ? step.round : (chain.fix_round || step.round) + 1;
        const diffPath = path.join(feedbackDir, `${chain.handoff_id}-diff-r${diffRound}.patch`);
        diffInfo = await captureDiffSnapshot({
          workspace: chain.workspace,
          outputPath: diffPath,
          baseHead: step.git_before_snapshot?.head || '',
          deps: { fs: fsImpl, runGit: deps.runGit },
        });
        if (diffInfo.captured) {
          stepRecord.diff_path = diffInfo.diffPath;
        }
      }

      const stepsAfterWrite = updateStepInChain(chain, stepRecord);
      const refreshedChain = store.upsertChain({
        handoff_id: chain.handoff_id,
        actual_model:
          step.stage === 'execute' && stepRecord.actual_model
            ? stepRecord.actual_model
            : chain.actual_model,
        ...(diffInfo.head ? { git_head: diffInfo.head } : {}),
        ...(diffInfo.branch ? { git_branch: diffInfo.branch } : {}),
        ...(diffInfo.diffPath ? { diff_path: diffInfo.diffPath } : {}),
        ...(diffInfo.shortStat ? { diff_stat: diffInfo.shortStat } : {}),
        ...(latestExcerpt ? { latest_excerpt: latestExcerpt } : {}),
        ...(verifiedSummary ? { verified_summary: verifiedSummary } : {}),
        unverified: parsed.sections?.unverified || chain.unverified || '',
        next_steps: parsed.sections?.nextSteps || chain.next_steps || '',
        steps: stepsAfterWrite,
      });

      // Read-only or auto_review disabled -> finalize directly
      if (chain.mode === 'read-only' || !chain.auto_review) {
        return finalizeChain(refreshedChain, {
          status: 'done',
          verdict: parsed.verdict || 'deliverable',
          decisionOwner: parsed.decisionOwner || 'none',
          reason: `Completed ${step.stage} (auto_review disabled or read-only).`,
          unverified: parsed.sections?.unverified || '',
          nextSteps: parsed.sections?.nextSteps || '',
          steps: stepsAfterWrite,
        });
      }

      const reviewRunner = resolveReviewRunner(chain.runner, chain.review_runner);

      // External review handoff -> freeze diff snapshot, mark needs_review, register auto-callback if Agy conv known, and release workspace lock immediately
      if (reviewRunner === 'external') {
        const extRound = (chain.fix_round || 0) + 1;
        const expectedReplyPath = path.join(feedbackDir, `${refreshedChain.handoff_id}-review-r${extRound}.md`);
        const targetConvId = String(refreshedChain.conversation_id || stepRecord.conversation_id || '').trim();
        const externalCallback = targetConvId
          ? {
              status: 'waiting',
              kind: 'review',
              round: extRound,
              target_conversation_id: targetConvId,
              expected_reply_path: expectedReplyPath,
              request_path: stepRecord.feedback_path || '',
              diff_path: diffInfo.diffPath || refreshedChain.diff_path || '',
              auto_resume: true,
              auto_execute: true,
              max_rounds: DEFAULT_EXTERNAL_MAX_ROUNDS,
              requested_at: new Date(nowFn()).toISOString(),
              retry_count: 0,
            }
          : undefined;
        return finalizeChain(refreshedChain, {
          status: 'done',
          verdict: 'needs_review',
          decisionOwner: 'user',
          reason: 'Execution complete; diff snapshot captured. Waiting for external review (dot / Gemini).',
          unverified: parsed.sections?.unverified || '',
          nextSteps: parsed.sections?.nextSteps || 'Review diff snapshot and execution report; write report to reply_file so Agy resumes automatically.',
          steps: stepsAfterWrite,
          ...(externalCallback ? { externalCallback } : {}),
        });
      }

      // Dispatch heterogeneous read-only review
      const reviewRound = (chain.fix_round || 0) + 1;
      const reviewTaskId = `${chain.handoff_id}-review-r${reviewRound}`;
      const reviewFeedbackPath = path.join(feedbackDir, `${chain.handoff_id}-review-r${reviewRound}.md`);
      return dispatchFollowUpStep(refreshedChain, {
        key: `review:r${reviewRound}`,
        taskId: reviewTaskId,
        stage: 'review',
        round: reviewRound,
        runner: reviewRunner,
        model: chain.review_model || '',
        mode: 'read-only',
        feedbackPath: reviewFeedbackPath,
        body: buildReviewPrompt(refreshedChain, stepRecord, parsed, diffInfo),
      });
    }

    // Review stage
    const stepsAfterReview = updateStepInChain(chain, stepRecord);
    const chainAfterReview =
      latestExcerpt || verifiedSummary
        ? store.upsertChain({
            handoff_id: chain.handoff_id,
            ...(latestExcerpt ? { latest_excerpt: latestExcerpt } : {}),
            ...(verifiedSummary ? { verified_summary: verifiedSummary } : {}),
            steps: stepsAfterReview,
          })
        : chain;

    if (parsed.status === 'blocked' || parsed.status === 'failed' || parsed.verdict === 'blocked') {
      return finalizeChain(chainAfterReview, {
        status: 'blocked',
        verdict: 'blocked',
        decisionOwner: 'user',
        reason: `Review (r${step.round}) ended with ${parsed.status}.`,
        unverified: parsed.sections?.unverified || '',
        nextSteps: parsed.sections?.nextSteps || '',
        steps: stepsAfterReview,
      });
    }

    if (parsed.verdict === 'deliverable') {
      return finalizeChain(chainAfterReview, {
        status: 'done',
        verdict: 'deliverable',
        decisionOwner: 'none',
        reason: `Passed cross-model review (r${step.round}) by ${stepRecord.actual_runner}.`,
        unverified: parsed.sections?.unverified || '',
        nextSteps: parsed.sections?.nextSteps || '',
        steps: stepsAfterReview,
      });
    }

    const currentFixRound = Number(chain.fix_round || 0);
    const maxFixRounds = Number(chain.max_auto_fix_rounds ?? 1);
    const canAutoFix =
      parsed.verdict === 'needs_revision' &&
      parsed.decisionOwner !== 'user' &&
      currentFixRound < maxFixRounds;

    if (canAutoFix) {
      const nextFixRound = currentFixRound + 1;
      const fixTaskId = `${chain.handoff_id}-fix-r${nextFixRound}`;
      const fixFeedbackPath = path.join(feedbackDir, `${chain.handoff_id}-fix-r${nextFixRound}.md`);
      const mainConvId = String(chain.conversation_id || '').trim();

      const updatedBeforeFix = store.upsertChain({
        handoff_id: chain.handoff_id,
        steps: stepsAfterReview,
      });

      return dispatchFollowUpStep(updatedBeforeFix, {
        key: `fix:r${nextFixRound}`,
        taskId: fixTaskId,
        stage: 'fix',
        round: nextFixRound,
        fixRound: nextFixRound,
        runner: chain.actual_runner || chain.runner || 'agy',
        model: chain.expected_model || '',
        mode: 'write',
        conversationId: mainConvId,
        feedbackPath: fixFeedbackPath,
        body: buildFixPrompt(updatedBeforeFix, stepRecord, parsed, nextFixRound),
      });
    }

    // Needs human decision or hit max auto-fix rounds -> stop cleanly
    const stopReason =
      parsed.decisionOwner === 'user'
        ? `Review (r${step.round}) requires human decision (decision_owner=user).`
        : parsed.verdict === 'needs_revision'
          ? `Review (r${step.round}) still needs revision after reaching max_auto_fix_rounds (${maxFixRounds}).`
          : `Review (r${step.round}) returned needs_review (insufficient evidence or human review required).`;

    return finalizeChain(chainAfterReview, {
      status: 'done',
      verdict: parsed.verdict || 'needs_review',
      decisionOwner: 'user',
      reason: stopReason,
      unverified: parsed.sections?.unverified || '',
      nextSteps: parsed.sections?.nextSteps || '',
      steps: stepsAfterReview,
    });
  }

  function launchCodexStep(handoffId, codexJob, { isResume = false } = {}) {
    const key = `${handoffId}:${codexJob.stage}:r${codexJob.round}`;
    if (runningCodexPromises.has(key)) {
      return runningCodexPromises.get(key);
    }

    const promise = (async () => {
      try {
        const res = isResume
          ? await codexRunnerImpl.resume(codexJob, codexJob.prompt, forwardDeps)
          : await codexRunnerImpl.execute(codexJob, forwardDeps);

        const chain = store.getChain(handoffId);
        if (!chain) {
          return null;
        }
        const activeStep = chain.active_step || {
          key: `${codexJob.stage}:r${codexJob.round}`,
          task_id: codexJob.taskId,
          stage: codexJob.stage,
          round: codexJob.round,
          runner: 'codex',
          actual_runner: 'codex',
          mode: codexJob.mode,
          feedback_path: codexJob.feedbackPath,
        };

        const enrichedStep = {
          ...activeStep,
          actual_runner: 'codex',
          actual_model: res.actualModel || '',
          conversation_id: res.conversationId || activeStep.conversation_id || '',
        };

        // Persist main conversation_id if codex is the main runner
        const chainPatch = {
          handoff_id: handoffId,
          active_step: enrichedStep,
          steps: updateStepInChain(chain, enrichedStep),
        };
        if (codexJob.stage === 'execute') {
          if (res.conversationId) {
            chainPatch.conversation_id = res.conversationId;
          }
          if (res.actualModel) {
            chainPatch.actual_model = res.actualModel;
          }
          if (chain.main_task_id) {
            store.upsertTask({
              task_id: chain.main_task_id,
              ...(res.conversationId ? { conversation_id: res.conversationId } : {}),
              ...(res.actualModel ? { actual_model: res.actualModel } : {}),
            });
          }
          syncTaskFileSafe(
            chain.task_file_path,
            {
              ...(res.conversationId ? { conversation_id: res.conversationId } : {}),
              ...(res.actualModel ? { actual_model: res.actualModel } : {}),
            },
            fsImpl,
          );
        }

        const updatedChain = store.upsertChain(chainPatch);
        const parsed = {
          status: res.status || 'done',
          verdict: res.verdict,
          decisionOwner: res.decisionOwner || 'none',
          actualRunner: 'codex',
          actualModel: res.actualModel || '',
          sections: {
            completed: res.feedback?.completed || '',
            verified: res.feedback?.verified || '',
            unverified: res.feedback?.unverified || '',
            artifacts: res.feedback?.artifacts || '',
            nextSteps: res.feedback?.nextSteps || '',
          },
          body: res.feedbackMarkdown || '',
        };

        return await handleStepCompleted(updatedChain, enrichedStep, parsed);
      } catch (err) {
        const errorMessage = err?.message || String(err);
        logger(`[orchestrator] Codex step ${key} failed: ${errorMessage}`);
        const chain = store.getChain(handoffId);
        if (!chain) {
          return null;
        }
        const activeStep = chain.active_step || {
          key: `${codexJob.stage}:r${codexJob.round}`,
          task_id: codexJob.taskId,
          stage: codexJob.stage,
          round: codexJob.round,
          runner: 'codex',
          mode: codexJob.mode,
          feedback_path: codexJob.feedbackPath,
        };
        if (codexJob.feedbackPath) {
          try {
            fsImpl.mkdirSync(path.dirname(codexJob.feedbackPath), { recursive: true });
            fsImpl.writeFileSync(
              codexJob.feedbackPath,
              renderFeedbackMarkdown({
                handoffId,
                taskId: codexJob.taskId,
                title: codexJob.title,
                stage: codexJob.stage,
                round: codexJob.round,
                status: 'blocked',
                verdict: 'blocked',
                decisionOwner: 'user',
                actualRunner: 'codex',
                actualModel: err?.actualModel || '',
                mode: codexJob.mode,
                completed: `Codex execution failed: ${errorMessage}`,
                unverified: 'Step did not complete.',
                nextSteps: 'Check Codex login/network/quota and retry or reply.',
              }),
              'utf8',
            );
          } catch {
            // Best-effort error feedback write
          }
        }
        const failedStep = {
          ...activeStep,
          status: 'failed',
          verdict: 'blocked',
          error: errorMessage,
        };
        return await finalizeChain(chain, {
          status: 'failed',
          verdict: 'blocked',
          decisionOwner: 'user',
          reason: `Codex ${codexJob.stage} (r${codexJob.round}) failed: ${errorMessage}`,
          nextSteps: 'Inspect error details and retry when Codex is healthy.',
          steps: updateStepInChain(chain, failedStep),
        });
      } finally {
        runningCodexPromises.delete(key);
      }
    })();

    runningCodexPromises.set(key, promise);
    return promise;
  }

  async function reconcileChain(handoffId) {
    if (!handoffId || inFlightChains.has(handoffId)) {
      return null;
    }
    inFlightChains.add(handoffId);
    try {
      const chain = store.getChain(handoffId);
      if (!chain || !ACTIVE_STATUSES.has(chain.status)) {
        return chain;
      }

      const step = chain.active_step;
      if (!step) {
        return chain;
      }

      // Codex steps are driven directly by their hosted child process promise
      if (step.runner === 'codex') {
        const codexKey = `${handoffId}:${step.stage}:r${step.round}`;
        if (runningCodexPromises.has(codexKey)) {
          return chain;
        }
        // If daemon restarted while a codex step was running and feedback already exists, consume it
        if (step.feedback_path && fsImpl.existsSync(step.feedback_path)) {
          const raw = fsImpl.readFileSync(step.feedback_path, 'utf8');
          if (raw.trim()) {
            const parsed = parseFeedbackReport(raw, { stage: step.stage });
            return await handleStepCompleted(chain, step, parsed);
          }
        }
        return chain;
      }

      // Agy step: check if feedback file has landed
      if (step.feedback_path && fsImpl.existsSync(step.feedback_path)) {
        const raw = fsImpl.readFileSync(step.feedback_path, 'utf8');
        if (raw.trim()) {
          const parsed = parseFeedbackReport(raw, { stage: step.stage });
          return await handleStepCompleted(chain, step, parsed);
        }
      }

      // Check Agy timeout recovery (default 30 min) to avoid deadlocking the workspace queue
      const startedMs = Date.parse(step.started_at || chain.updated_at || '');
      const timeoutMs = cfg.agyTimeoutMs || 30 * 60 * 1000;
      if (Number.isFinite(startedMs) && nowFn() - startedMs >= timeoutMs) {
        let stillRunningMeta = false;
        if (step.conversation_id) {
          try {
            const meta = await getConversationMetadataFn(step.conversation_id, forwardDeps);
            const metaStr = JSON.stringify(meta || '').toLowerCase();
            if (metaStr.includes('"running"') || metaStr.includes('"in_progress"')) {
              stillRunningMeta = true;
            }
          } catch {
            stillRunningMeta = false;
          }
        }
        if (!stillRunningMeta) {
          const reason = `Agy ${step.stage} (r${step.round}) timed out after ${Math.round(timeoutMs / 1000)}s without feedback.`;
          if (step.feedback_path) {
            try {
              fsImpl.mkdirSync(path.dirname(step.feedback_path), { recursive: true });
              fsImpl.writeFileSync(
                step.feedback_path,
                renderFeedbackMarkdown({
                  handoffId,
                  taskId: step.task_id,
                  title: chain.title,
                  stage: step.stage,
                  round: step.round,
                  status: 'blocked',
                  verdict: 'blocked',
                  decisionOwner: 'user',
                  actualRunner: 'agy',
                  actualModel: step.actual_model || '',
                  mode: step.mode,
                  completed: reason,
                  unverified: 'Session timed out without writing a report.',
                  nextSteps: 'Inspect Antigravity conversation and reply or re-dispatch.',
                }),
                'utf8',
              );
            } catch {
              // Ignore write error
            }
          }
          const timedOutStep = { ...step, status: 'blocked', verdict: 'blocked', error: reason };
          return await finalizeChain(chain, {
            status: 'blocked',
            verdict: 'blocked',
            decisionOwner: 'user',
            reason,
            nextSteps: 'Inspect Antigravity conversation and reply or re-dispatch.',
            steps: updateStepInChain(chain, timedOutStep),
          });
        }
      }

      return chain;
    } finally {
      inFlightChains.delete(handoffId);
    }
  }

  async function processExternalReply(chain, cb, raw, contentHash, opts = {}) {
    const handoffId = chain.handoff_id;
    const round = Number(cb.round || 1);
    const maxRounds = Number(cb.max_rounds || DEFAULT_EXTERNAL_MAX_ROUNDS);
    const kind = normalizeExternalKind(cb.kind || 'review');
    const replyPath = String(cb.expected_reply_path || '').trim();
    const parseStage = kind === 'review' ? 'review' : 'execute';
    const parsed = parseFeedbackReport(raw, { stage: parseStage, external: true });
    const nowIso = new Date(nowFn()).toISOString();
    const actualRunner = parsed.actualRunner || cb.worker || 'dot';
    const excerpt = extractSummaryExcerpt(parsed.sections?.completed || parsed.body || raw, 420);
    const claimedRevision = opts.claimedRevision;

    const effectiveProtocolVersion = Number.isFinite(Number(cb.protocol_version))
      ? Number(cb.protocol_version)
      : 1;
    const baseGateResult = verifyExternalDelivery({
      kind,
      rawBody: raw,
      parsed,
      workspace: chain.workspace || '',
      outputFormat: cb.output_format || '',
      writeSet: cb.write_set || null,
      baseHashes: cb.base_hashes || null,
      expectedShards: cb.shards || null,
      producerPolicy: cb.producer_policy || '',
      protocolVersion: effectiveProtocolVersion,
      fanout: cb.fanout || '',
      fs: fsImpl,
    });

    // Enforce strict frontmatter identity matching (handoff_id / round) on external replies.
    const identityIssues = [];
    const metaHandoff = String(parsed.meta?.handoff_id || '').trim();
    if (metaHandoff && metaHandoff !== handoffId) {
      identityIssues.push(`回执 frontmatter handoff_id ("${metaHandoff}") 与当前链 ("${handoffId}") 不一致`);
    }
    const metaRoundRaw = parsed.meta?.round;
    if (metaRoundRaw !== undefined && String(metaRoundRaw).trim() !== '') {
      const metaRound = Number.parseInt(String(metaRoundRaw).trim(), 10);
      if (!Number.isFinite(metaRound) || metaRound !== round) {
        identityIssues.push(`回执 frontmatter round ("${metaRoundRaw}") 与当前期望轮次 (${round}) 不一致`);
      }
    }

    const gateResult = identityIssues.length
      ? {
          ...baseGateResult,
          passed: false,
          issues: [...identityIssues, ...(baseGateResult.issues || [])],
          summary: `自动门禁未通过（${identityIssues.length + (baseGateResult.issues?.length || 0)} 项问题）：${[
            ...identityIssues,
            ...(baseGateResult.issues || []),
          ].join('；')}`,
        }
      : baseGateResult;

    if (
      shouldAutoBounce({
        kind,
        autoBounce: cb.auto_bounce,
        gateResult,
        parsed,
        round,
        maxRounds,
      })
    ) {
      const bouncedStep = {
        key: `external-${kind}:r${round}`,
        task_id: `${handoffId}-review-r${round}`,
        stage: kind === 'review' ? 'review' : kind,
        round,
        runner: 'external',
        actual_runner: actualRunner,
        actual_model: parsed.actualModel || '',
        mode: 'read-only',
        status: 'needs_revision',
        verdict: 'needs_revision',
        decision_owner: 'runner',
        feedback_path: replyPath,
        gate_passed: false,
        gate_issues: gateResult.issues,
        ...(excerpt ? { excerpt } : {}),
        completed_at: nowIso,
      };
      const updatedSteps = updateStepInChain(chain, bouncedStep);
      const bounceTransition = store.transitionExternalCallback({
        handoffId,
        expectedRound: round,
        ...(claimedRevision !== undefined ? { expectedRevision: claimedRevision } : {}),
        patch: {
          status: 'bounced',
          delivery_state: 'rejected',
          wake_status: 'skipped',
          delivered_at: nowIso,
          delivered_sha256: contentHash,
          gate_passed: false,
          gate_skipped: false,
          provenance_valid: gateResult.stats?.provenance_valid ?? null,
          validated_plan_hash: '',
          gate_issues: gateResult.issues,
          gate_summary: gateResult.summary,
        },
        chainPatch: {
          verdict: 'needs_revision',
          gate_passed: false,
          latest_excerpt: gateResult.summary,
          steps: updatedSteps,
        },
      });

      if (!bounceTransition.ok) {
        return {
          chain: bounceTransition.chain || store.getChain(handoffId),
          bounced: false,
          gateResult,
          skippedStale: true,
        };
      }

      const canPinpointShards =
        Array.isArray(cb.shards) &&
        cb.shards.length > 0 &&
        Array.isArray(gateResult.stats?.failedShardIds) &&
        gateResult.stats.failedShardIds.length > 0 &&
        !gateResult.stats?.unattributedFailures &&
        gateResult.stats?.provenance_valid !== false;
      const retryShardIds = canPinpointShards ? gateResult.stats.failedShardIds : [];

      const baseTask = String(chain.original_prompt || '').trim();
      const issueLines = gateResult.issues.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
      const prevReplyRel = formatRelativeToRoot(replyPath, cfg.handoffRoot);
      const bounceStrategyNote =
        retryShardIds.length > 0
          ? `本轮支持定点返工失败分片（${retryShardIds.join(', ')}）。请从上一轮回执 \`${prevReplyRel}\`（\`sha256=${contentHash}\`）原样保留其余已通过分片的全部交付块与 \`agy-provenance\` 记录，仅重跑失败分片并全量合并写回新的回执文件。`
          : '本次失败无法可靠归属到单个分片或存在全局格式/溯源问题，请退回整包返工，修正全部问题后输出完整可用回执。';
      const bouncePrompt = [
        baseTask,
        '',
        '---',
        `### 第 ${round} 轮自动门禁未通过，请直接修复以下问题（第 ${round + 1} 轮自动返工）`,
        issueLines,
        '',
        bounceStrategyNote,
      ].join('\n');

      const nextResult = await delegateExternal({
        handoffId,
        workspace: chain.workspace || '',
        project: chain.project || '',
        title: chain.title || '',
        kind,
        pool: cb.pool || 'primary',
        worker: cb.worker || '',
        round: round + 1,
        maxRounds,
        prompt: bouncePrompt,
        _originalPrompt: baseTask,
        attachments: cb.attachments || '',
        attachmentSnapshotDir: cb.attachment_snapshot_dir || '',
        attachmentManifestPath: cb.attachment_manifest_path || '',
        expectedManifestSha256: cb.attachment_manifest_sha256 || '',
        frozenBaseHashes: cb.base_hashes || null,
        allowMissingAttachments: true,
        inlineAttachments: cb.inline_attachments !== false,
        transport: cb.transport || 'auto',
        producerPolicy: cb.producer_policy || '',
        parallelism: cb.parallelism,
        protocolVersion: effectiveProtocolVersion,
        acceptance: cb.acceptance || '',
        constraints: cb.constraints || '',
        outputFormat: cb.output_format || '',
        verifyCmd: cb.verify_cmd || '',
        fanout: cb.fanout || '',
        shards: cb.shards || null,
        retryShardIds,
        previousReplyPath: replyPath,
        previousReplySha256: contentHash,
        writeSet: cb.write_set || null,
        autoBounce: cb.auto_bounce,
        includeDiff: Boolean(cb.diff_path),
        conversationId: cb.target_conversation_id || '',
        autoResume: cb.auto_resume !== false,
      });

      return { chain: store.getChain(handoffId), bounced: true, gateResult, nextResult };
    }

    const isBlockedOrFailed =
      parsed.status === 'blocked' || parsed.status === 'failed' || parsed.verdict === 'blocked';
    const blockedReason = String(parsed.blockedReason || parsed.meta?.blocked_reason || '').trim();
    const effectiveStatus = isBlockedOrFailed
      ? parsed.status === 'failed'
        ? 'failed'
        : 'blocked'
      : 'done';
    const effectiveVerdict = isBlockedOrFailed
      ? 'blocked'
      : !gateResult.passed
        ? 'needs_revision'
        : parsed.verdict || 'needs_review';
    const deliveryState = isBlockedOrFailed
      ? 'blocked'
      : !gateResult.passed
        ? 'rejected'
        : gateResult.stats?.skipped
          ? 'received'
          : 'validated';
    const eventId = cb.event_id || `evt-${handoffId}-r${round}-${contentHash.slice(0, 8)}`;

    const validatedPlanHash =
      gateResult.passed && !gateResult.stats?.skipped && !isBlockedOrFailed && gateResult.stats?.planHash
        ? String(gateResult.stats.planHash)
        : '';
    const provenanceValid =
      gateResult.stats?.provenance_valid !== undefined ? Boolean(gateResult.stats.provenance_valid) : null;

    const reviewStep = {
      key: `external-${kind}:r${round}`,
      task_id: `${handoffId}-review-r${round}`,
      stage: kind === 'review' ? 'review' : kind,
      round,
      runner: 'external',
      actual_runner: actualRunner,
      actual_model: parsed.actualModel || '',
      mode: 'read-only',
      status: effectiveStatus,
      verdict: effectiveVerdict,
      decision_owner: parsed.decisionOwner || 'none',
      ...(blockedReason ? { blocked_reason: blockedReason } : {}),
      feedback_path: replyPath,
      gate_passed: Boolean(gateResult.passed && !gateResult.stats?.skipped && !isBlockedOrFailed),
      ...(provenanceValid !== null ? { provenance_valid: provenanceValid } : {}),
      delivery_state: deliveryState,
      ...(gateResult.issues.length ? { gate_issues: gateResult.issues } : {}),
      ...(excerpt ? { excerpt } : {}),
      completed_at: nowIso,
    };
    const updatedSteps = updateStepInChain(chain, reviewStep);
    const feedbackDir =
      chain.feedback_dir || path.join(cfg.handoffRoot, chain.project || '_inbox-tasks', 'feedback');
    const summaryPath = chain.summary_path || path.join(feedbackDir, `${handoffId}-summary.md`);

    const replyMetrics = buildReplyMetrics({
      rawText: raw,
      requestedAt: cb.requested_at || chain.created_at,
      deliveredAt: nowIso,
    });
    const needsWake = Boolean(cb.auto_resume && cb.target_conversation_id);
    const preWakeTransition = store.transitionExternalCallback({
      handoffId,
      expectedRound: round,
      ...(claimedRevision !== undefined ? { expectedRevision: claimedRevision } : {}),
      patch: {
        status: needsWake ? 'received' : 'delivered',
        delivery_state: deliveryState,
        wake_status: needsWake ? 'pending' : 'skipped',
        event_id: eventId,
        delivered_at: nowIso,
        delivered_sha256: contentHash,
        reply_verdict: effectiveVerdict,
        reply_decision_owner: parsed.decisionOwner || 'none',
        blocked_reason: blockedReason,
        reply_metrics: replyMetrics,
        gate_passed: gateResult.passed,
        gate_skipped: Boolean(gateResult.stats?.skipped),
        ...(provenanceValid !== null ? { provenance_valid: provenanceValid } : {}),
        validated_plan_hash: validatedPlanHash,
        gate_issues: gateResult.issues,
        gate_summary: gateResult.summary,
        last_error: '',
      },
      chainPatch: {
        status: effectiveStatus,
        verdict: effectiveVerdict,
        gate_passed: gateResult.passed,
        decision_owner: parsed.decisionOwner || 'none',
        blocked_reason: blockedReason,
        reason: needsWake
          ? `Received ${actualRunner} reply (r${round}, state=${deliveryState}, verdict=${effectiveVerdict}${blockedReason ? `, blocked_reason=${blockedReason}` : ''}); waking Agy conversation ${cb.target_conversation_id}.`
          : `Received ${actualRunner} reply (r${round}, state=${deliveryState}, verdict=${effectiveVerdict}${blockedReason ? `, blocked_reason=${blockedReason}` : ''}).`,
        ...(excerpt ? { latest_excerpt: excerpt } : {}),
        verified_summary: gateResult.summary,
        unverified: parsed.sections?.unverified || chain.unverified || '',
        next_steps: parsed.sections?.nextSteps || chain.next_steps || '',
        summary_path: summaryPath,
        steps: updatedSteps,
      },
    });

    if (!preWakeTransition.ok) {
      return { chain: preWakeTransition.chain || store.getChain(handoffId), bounced: false, gateResult, skippedStale: true };
    }

    let persistedChain = preWakeTransition.chain;
    const preWakeRev = preWakeTransition.revision;

    if (persistedChain.main_task_id) {
      store.upsertTask({
        task_id: persistedChain.main_task_id,
        ...(persistedChain.project ? { project: persistedChain.project } : {}),
        ...(persistedChain.workspace ? { workspace: persistedChain.workspace } : {}),
        ...(persistedChain.conversation_id ? { conversation_id: persistedChain.conversation_id } : {}),
        status: effectiveStatus,
        verdict: effectiveVerdict,
        summary_path: summaryPath,
      });
    }

    if (needsWake) {
      const route = resolveCallbackTarget(store, persistedChain);
      if (route.action === 'defer' && route.jobId) {
        store.enqueuePendingCallback(route.jobId, {
          handoff_id: handoffId,
          round,
          event_id: eventId,
          reply_path: replyPath,
          verdict: effectiveVerdict,
          delivery_state: deliveryState,
        });
        const deferTransition = store.transitionExternalCallback({
          handoffId,
          expectedRound: round,
          expectedRevision: preWakeRev,
          patch: {
            status: 'waiting_transfer',
            wake_status: 'deferred',
            deferred_job_id: route.jobId,
            deferred_at: new Date(nowFn()).toISOString(),
            last_error: '',
          },
          chainPatch: {
            logical_job_id: route.jobId,
            reason: `Received ${actualRunner} reply (r${round}, state=${deliveryState}, verdict=${effectiveVerdict}); deferred wake while ${route.reason}.`,
          },
        });
        persistedChain = deferTransition.chain || store.getChain(handoffId);
        try {
          fsImpl.mkdirSync(path.dirname(summaryPath), { recursive: true });
          fsImpl.writeFileSync(summaryPath, renderChainSummary(persistedChain), 'utf8');
        } catch {
          // Best-effort summary refresh
        }
        return {
          chain: persistedChain,
          bounced: false,
          deferred: true,
          deferredJobId: route.jobId,
          gateResult,
          parsed: { ...parsed, verdict: effectiveVerdict },
        };
      }

      const resolvedTargetConv = route.conversationId || cb.target_conversation_id;
      const cbForPrompt = {
        ...persistedChain.external_callback,
        target_conversation_id: resolvedTargetConv,
        event_id: eventId,
      };
      const resumePrompt = buildExternalCallbackResumePrompt(
        persistedChain,
        cbForPrompt,
        { ...parsed, verdict: effectiveVerdict },
        raw,
        gateResult,
      );
      try {
        await agyRunnerImpl.resume(
          {
            conversationId: resolvedTargetConv,
            title: `${chain.title || handoffId} [${actualRunner} r${round}]`,
          },
          resumePrompt,
          forwardDeps,
        );
      } catch (err) {
        const resumeError = err?.message || String(err);
        const nextRetries = Number(cb.retry_count || 0) + 1;
        logger(
          `[orchestrator] Failed waking Agy conversation ${resolvedTargetConv} for external reply ${handoffId} (attempt ${nextRetries}/${MAX_EXTERNAL_RESUME_RETRIES}): ${resumeError}`,
        );
        const exhausted = nextRetries >= MAX_EXTERNAL_RESUME_RETRIES;
        const errTransition = store.transitionExternalCallback({
          handoffId,
          expectedRound: round,
          expectedRevision: preWakeRev,
          patch: {
            status: exhausted ? 'failed' : 'waiting',
            wake_status: exhausted ? 'failed' : 'pending',
            retry_count: nextRetries,
            last_error: resumeError,
            last_attempt_at: nowIso,
            delivered_sha256: '',
          },
        });
        const updatedErrChain = errTransition.chain || store.getChain(handoffId);
        if (exhausted) {
          await notifyBestEffort(
            `${actualRunner} 已回传但唤醒 Agy 失败: ${handoffId}`,
            `报告已同步到 ${path.basename(replyPath)}，请手动查看（${resumeError}）`,
          );
        }
        return { chain: updatedErrChain, bounced: false, gateResult, resumeFailed: true };
      }

      // Conditionally mark delivered ONLY if no newer round superseded this callback while resume() was running.
      const postWakeTransition = store.transitionExternalCallback({
        handoffId,
        expectedRound: round,
        expectedRevision: preWakeRev,
        patch: {
          status: 'delivered',
          wake_status: 'sent',
          target_conversation_id: resolvedTargetConv,
          ...(route.ownerEpoch ? { owner_epoch: route.ownerEpoch } : {}),
          woken_at: new Date(nowFn()).toISOString(),
          last_error: '',
        },
        chainPatch: {
          ...(route.jobId ? { logical_job_id: route.jobId } : {}),
          reason: `Received ${actualRunner} reply (r${round}, state=${deliveryState}, verdict=${effectiveVerdict}) and automatically resumed Agy conversation ${resolvedTargetConv}.`,
        },
      });
      if (postWakeTransition.ok) {
        persistedChain = postWakeTransition.chain;
      } else {
        // Newer round started during async resume(); keep newer round intact and skip overwriting summary/index.
        return {
          chain: postWakeTransition.chain || store.getChain(handoffId),
          bounced: false,
          gateResult,
          parsed: { ...parsed, verdict: effectiveVerdict },
          supersededDuringWake: true,
        };
      }
    }

    try {
      fsImpl.mkdirSync(path.dirname(summaryPath), { recursive: true });
      fsImpl.writeFileSync(summaryPath, renderChainSummary(persistedChain), 'utf8');
      const projectDir = path.dirname(feedbackDir);
      if (projectDir && projectDir !== feedbackDir) {
        upsertProjectIndex(path.join(projectDir, 'INDEX.md'), persistedChain, { fs: fsImpl });
      }
      if (cfg.hubWorkspace && fsImpl.existsSync(cfg.hubWorkspace)) {
        syncHubWorkspaceDocs({
          hubWorkspace: cfg.hubWorkspace,
          defaultWorkspaceRoot: cfg.defaultWorkspaceRoot,
          stateDir: cfg.stateDir,
          handoffRoot: cfg.handoffRoot,
          store,
          fsImpl,
        });
      }
    } catch {
      // Best-effort summary refresh after callback delivery
    }

    await notifyBestEffort(
      `${actualRunner} 已回传 [${effectiveVerdict}]: ${handoffId}`,
      needsWake
        ? `已自动唤醒原 Agy 会话继续工作（r${round}）`
        : `报告已同步：${path.basename(replyPath)}`,
    );

    return { chain: persistedChain, bounced: false, gateResult, parsed: { ...parsed, verdict: effectiveVerdict } };
  }

  async function delegateExternal(input = {}) {
    const promptText = String(input.prompt || '').trim();
    if (!promptText) {
      throw new Error('delegate/ask-dot requires a non-empty prompt (via --prompt, --file, or positional text).');
    }

    const kind = normalizeExternalKind(input.kind);
    const workspace = input.workspace ? path.resolve(String(input.workspace).trim()) : '';
    const project =
      String(input.project || '').trim() ||
      (workspace ? path.basename(workspace) : '_inbox-tasks');

    const workersCfg = loadWorkersConfig({
      stateDir: cfg.stateDir,
      env,
      fs: fsImpl,
      workersConfig: deps.workersConfig ?? input.workersConfig,
    });
    const targetPool = String(input.pool || workersCfg.defaultPool || 'primary').trim() || 'primary';
    const targetWorker = String(input.worker || '').trim();
    const candidates = resolvePoolCandidates(workersCfg, { pool: targetPool, worker: targetWorker });
    const primaryCandidateName = targetWorker || candidates[0]?.name || 'dot';

    const requestedHandoffId = String(input.handoffId || input.handoff_id || '').trim();
    const existingChain = requestedHandoffId ? store.getChain(requestedHandoffId) : null;
    const stamp = new Date(nowFn()).toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const rand = crypto.randomBytes(2).toString('hex');
    const idKindSlug =
      primaryCandidateName === 'dot' && (kind === 'review' || kind === 'research')
        ? `dot-${kind}`
        : `${slugifyIdPart(primaryCandidateName, 'ext')}-${kind}`;
    const handoffId = requestedHandoffId || `${slugifyIdPart(project)}-${idKindSlug}-${stamp}-${rand}`;

    const maxRounds = clampExternalMaxRounds(
      input.maxRounds ?? input.max_rounds ?? existingChain?.external_callback?.max_rounds,
      DEFAULT_EXTERNAL_MAX_ROUNDS,
    );
    const prevRound = Number(existingChain?.external_callback?.round || 0);
    const explicitRound = Number.parseInt(String(input.round || '').trim(), 10);
    const round =
      Number.isFinite(explicitRound) && explicitRound > 0
        ? explicitRound
        : existingChain
          ? prevRound + 1
          : 1;

    if (round > maxRounds) {
      throw new Error(
        `External dot handoff "${handoffId}" exceeded max_rounds (${maxRounds}). Escalate to user instead of looping.`,
      );
    }

    const targetConversationId = String(
      input.conversationId ||
        input.conversation_id ||
        existingChain?.external_callback?.target_conversation_id ||
        existingChain?.conversation_id ||
        env?.ANTIGRAVITY_CONVERSATION_ID ||
        '',
    ).trim();
    const autoResume = input.autoResume !== false && Boolean(targetConversationId);
    const title = String(input.title || existingChain?.title || `${project} ${primaryCandidateName} ${kind}`).trim();

    const feedbackDir = path.join(cfg.handoffRoot, project, 'feedback');
    fsImpl.mkdirSync(feedbackDir, { recursive: true });

    const inlineAttachments = input.inlineAttachments !== false && input.inline_attachments !== false;
    const requestedTransport = String(
      input.transport ?? existingChain?.external_callback?.transport ?? 'auto',
    )
      .trim()
      .toLowerCase();
    const normalizedTransport =
      requestedTransport === 'drive' || requestedTransport === 'inline' ? requestedTransport : 'auto';
    const requestedProducerPolicy = String(
      input.producerPolicy ?? input.producer_policy ?? existingChain?.external_callback?.producer_policy ?? '',
    ).trim();
    const rawWriteSet = input.writeSet ?? input.write_set ?? existingChain?.external_callback?.write_set ?? null;
    const rawWriteSetList = Array.isArray(rawWriteSet)
      ? rawWriteSet.map((s) => String(s || '').trim()).filter(Boolean)
      : typeof rawWriteSet === 'string' && rawWriteSet.trim()
        ? rawWriteSet
            .split(/[\r\n,]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const rawShards =
      input.shards !== undefined
        ? input.shards
        : Array.isArray(existingChain?.external_callback?.shards)
          ? existingChain.external_callback.shards
          : null;

    // Freeze producer policy and validate parallelism & structured shards BEFORE entering candidate loop.
    const policyResolution = resolveProducerPolicy({
      requestedPolicy: requestedProducerPolicy,
      workerName: primaryCandidateName,
      workerType: candidates[0]?.type || '',
      shards: rawShards,
    });
    const frozenProducerPolicy = policyResolution.policy;
    const resolvedParallelism = resolveParallelism(
      input.parallelism ?? input.maxParallelism ?? existingChain?.external_callback?.parallelism,
    );
    const protocolVersion = Number.isFinite(Number(input.protocolVersion))
      ? Number(input.protocolVersion)
      : CURRENT_PROTOCOL_VERSION;

    const shardValidation = validateStructuredShards({
      shards: rawShards,
      kind,
      producerPolicy: frozenProducerPolicy,
      writeSet: rawWriteSetList,
    });
    const shards = shardValidation.shards;
    const writeSetList = shardValidation.effectiveWriteSet;
    const retryShardIds = Array.isArray(input.retryShardIds)
      ? input.retryShardIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [];
    const previousReplyPath = String(input.previousReplyPath || '').trim();
    const previousReplySha256 = String(input.previousReplySha256 || '').trim();

    const acceptance = String(input.acceptance ?? existingChain?.external_callback?.acceptance ?? '').trim();
    const constraints = String(input.constraints ?? existingChain?.external_callback?.constraints ?? '').trim();
    const outputFormat = String(
      input.outputFormat ?? input.output_format ?? existingChain?.external_callback?.output_format ?? '',
    ).trim();
    const verifyCmd = String(
      input.verifyCmd ?? input.verify_cmd ?? existingChain?.external_callback?.verify_cmd ?? '',
    ).trim();
    const fanout = String(input.fanout ?? existingChain?.external_callback?.fanout ?? '').trim();
    const autoBounce =
      input.autoBounce !== undefined
        ? input.autoBounce
        : input.auto_bounce !== undefined
          ? input.auto_bounce
          : existingChain?.external_callback?.auto_bounce;

    const shouldCaptureDiff =
      input.includeDiff === true ||
      (input.includeDiff !== false && kind === 'review' && Boolean(workspace));

    let diffInfo = { captured: false, head: '', branch: '', diffPath: '', shortStat: '' };
    if (shouldCaptureDiff && workspace) {
      const diffPath = path.join(feedbackDir, `${handoffId}-diff-r${round}.patch`);
      const primaryIsDrive = candidates[0]?.type === 'doorbell-drive' && normalizedTransport !== 'inline';
      diffInfo = await captureDiffSnapshot({
        workspace,
        outputPath: diffPath,
        ...(primaryIsDrive ? { maxBytes: 0 } : {}),
        deps: { fs: fsImpl, runGit: deps.runGit },
      });
    }

    const hasFrozenBaseHashes = Boolean(input.frozenBaseHashes && typeof input.frozenBaseHashes === 'object');
    const baseHashes = hasFrozenBaseHashes ? { ...input.frozenBaseHashes } : {};
    if (!hasFrozenBaseHashes && workspace && writeSetList.length > 0 && fsImpl.existsSync(workspace)) {
      for (const relTarget of writeSetList) {
        const cleanRel = relTarget.replace(/\\/g, '/').replace(/^\.\//, '');
        const absTarget = path.resolve(workspace, cleanRel);
        if (fsImpl.existsSync(absTarget)) {
          try {
            const rawBuf = fsImpl.readFileSync(absTarget);
            baseHashes[cleanRel] = sha256Buffer(Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf ?? ''), 'utf8'));
          } catch {
            // Skip unreadable target
          }
        }
      }
    }

    const requestPath = path.join(feedbackDir, `${handoffId}-request-r${round}.md`);
    const expectedReplyPath = path.join(feedbackDir, `${handoffId}-review-r${round}.md`);
    const originalPromptToStore = String(input._originalPrompt || existingChain?.original_prompt || promptText);
    const nowIso = new Date(nowFn()).toISOString();
    const attemptedWorkers = [];

    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      if (!isWorkerEligibleForPolicy(candidate, frozenProducerPolicy)) {
        attemptedWorkers.push({
          worker: candidate.name,
          type: candidate.type,
          error: `skipped_by_controlled_producer_policy(${frozenProducerPolicy})`,
        });
        continue;
      }

      const effectiveTransport =
        normalizedTransport === 'auto'
          ? candidate.type === 'doorbell-drive'
            ? 'drive'
            : 'inline'
          : normalizedTransport;

      let attachmentBundle = null;
      let attachInfo = { items: [], missing: [], inlinedMarkdown: '', inlinedCount: 0, totalChars: 0 };

      if (effectiveTransport === 'drive' && (input.attachments || diffInfo.captured || input.attachmentManifestPath)) {
        attachmentBundle = prepareDriveAttachmentBundle({
          rawAttachments: input.attachments,
          workspace: workspace || cfg.defaultWorkspaceRoot,
          feedbackDir,
          handoffId,
          round,
          handoffRoot: cfg.handoffRoot,
          diffPath: diffInfo.captured ? diffInfo.diffPath : '',
          allowMissing: Boolean(input.allowMissingAttachments),
          shards,
          reuseManifestPath: input.attachmentManifestPath || '',
          expectedManifestSha256: input.expectedManifestSha256 || '',
          fs: fsImpl,
        });
        if (shards && attachmentBundle.files?.length > 0) {
          validateStructuredShards({
            shards,
            kind,
            producerPolicy: frozenProducerPolicy,
            writeSet: writeSetList,
            validAttachmentIds: new Set(attachmentBundle.files.map((f) => f.id)),
          });
        }
        if (!hasFrozenBaseHashes) {
          Object.assign(baseHashes, attachmentBundle.baseHashes || {});
        }
        if (
          normalizedTransport === 'auto' &&
          inlineAttachments &&
          input.attachments &&
          shouldInlineSmallBundle(attachmentBundle)
        ) {
          attachInfo = packAttachmentSlices(input.attachments, workspace || cfg.defaultWorkspaceRoot, {
            fs: fsImpl,
            allowMissing: Boolean(input.allowMissingAttachments),
            inline: true,
          });
        }
      } else if (input.attachments) {
        attachInfo = packAttachmentSlices(input.attachments, workspace || cfg.defaultWorkspaceRoot, {
          fs: fsImpl,
          allowMissing: Boolean(input.allowMissingAttachments),
          inline: inlineAttachments,
        });
      }

      const remainingEligibleFallback = candidates
        .slice(idx + 1)
        .some((c) => isWorkerEligibleForPolicy(c, frozenProducerPolicy));
      const requestMarkdown = buildExternalRequestMarkdown({
        handoffId,
        title,
        project,
        workspace,
        kind,
        round,
        pool: targetPool,
        worker: candidate.name,
        transport: effectiveTransport,
        producerPolicy: frozenProducerPolicy,
        parallelism: resolvedParallelism,
        protocolVersion,
        prompt: promptText,
        acceptance,
        constraints,
        outputFormat,
        verifyCmd,
        fanout,
        shards,
        retryShardIds,
        previousReplyPath,
        previousReplySha256,
        writeSet: writeSetList,
        diffPath: diffInfo.captured ? diffInfo.diffPath : '',
        replyPath: expectedReplyPath,
        handoffRoot: cfg.handoffRoot,
        attachments: attachInfo.items,
        attachmentBundle,
        inlinedContext: attachInfo.inlinedMarkdown,
        conversationId: targetConversationId,
      });
      fsImpl.writeFileSync(requestPath, requestMarkdown, 'utf8');

      const stepRecord = {
        key: `ask-dot:r${round}`,
        task_id: `${handoffId}-request-r${round}`,
        stage: 'execute',
        round,
        runner: 'agy',
        actual_runner: 'agy',
        actual_model: existingChain?.actual_model || 'agy-session',
        mode: 'read-only',
        status: 'done',
        verdict: 'needs_review',
        feedback_path: requestPath,
        ...(diffInfo.captured ? { diff_path: diffInfo.diffPath } : {}),
        conversation_id: targetConversationId,
        excerpt: extractSummaryExcerpt(promptText, 300),
        completed_at: nowIso,
      };

      const explicitJobId = String(
        input.jobId || input.logical_job_id || existingChain?.logical_job_id || '',
      ).trim();
      let resolvedJobId = explicitJobId;
      let resolvedOwnerEpoch = undefined;
      if (!resolvedJobId && targetConversationId && typeof store.findJobByConversation === 'function') {
        const foundJob = store.findJobByConversation(targetConversationId);
        if (foundJob?.job && foundJob.role === 'current') {
          resolvedJobId = foundJob.job.logical_job_id;
          resolvedOwnerEpoch = Number(foundJob.job.owner_epoch || 1);
        }
      } else if (resolvedJobId && typeof store.getJob === 'function') {
        const jobRec = store.getJob(resolvedJobId);
        if (jobRec) {
          resolvedOwnerEpoch = Number(jobRec.owner_epoch || 1);
        }
      }

      const existingSteps = Array.isArray(existingChain?.steps) ? existingChain.steps : [];
      const nextSteps = updateStepInChain({ steps: existingSteps }, stepRecord);
      const seededChain = store.upsertChain({
        handoff_id: handoffId,
        ...(resolvedJobId ? { logical_job_id: resolvedJobId } : {}),
        main_task_id: existingChain?.main_task_id || handoffId,
        title,
        drafter: existingChain?.drafter || 'agy',
        approved_by: 'auto',
        runner: 'agy',
        actual_runner: 'agy',
        review_runner: 'external',
        mode: 'read-only',
        auto_review: true,
        project,
        workspace,
        feedback_dir: feedbackDir,
        conversation_id: targetConversationId,
        original_prompt: originalPromptToStore,
        latest_excerpt: extractSummaryExcerpt(promptText, 420),
        ...(diffInfo.head ? { git_head: diffInfo.head } : {}),
        ...(diffInfo.branch ? { git_branch: diffInfo.branch } : {}),
        ...(diffInfo.captured ? { diff_path: diffInfo.diffPath } : {}),
        ...(diffInfo.shortStat ? { diff_stat: diffInfo.shortStat } : {}),
        steps: nextSteps,
      });
      if (resolvedJobId) {
        linkChainToLogicalJob(store, resolvedJobId, handoffId);
      }

      const externalCallback = {
        status: 'waiting',
        delivery_state: 'prepared',
        wake_status: autoResume ? 'pending' : 'skipped',
        revision: Number(existingChain?.external_callback?.revision || 0) + 1,
        ...(resolvedOwnerEpoch !== undefined ? { owner_epoch: resolvedOwnerEpoch } : {}),
        kind,
        pool: targetPool,
        worker: candidate.name,
        worker_type: candidate.type,
        round,
        target_conversation_id: targetConversationId,
        expected_reply_path: expectedReplyPath,
        request_path: requestPath,
        diff_path: diffInfo.captured ? diffInfo.diffPath : '',
        attachments: Array.isArray(input.attachments)
          ? [...input.attachments]
          : typeof input.attachments === 'string'
            ? input.attachments
            : '',
        transport: effectiveTransport,
        producer_policy: frozenProducerPolicy,
        protocol_version: protocolVersion,
        parallelism: resolvedParallelism,
        ...(attachmentBundle?.bundleDir ? { attachment_snapshot_dir: attachmentBundle.bundleDir } : {}),
        ...(attachmentBundle?.manifestPath ? { attachment_manifest_path: attachmentBundle.manifestPath } : {}),
        ...(attachmentBundle?.manifestSha256 ? { attachment_manifest_sha256: attachmentBundle.manifestSha256 } : {}),
        ...(writeSetList.length > 0 ? { write_set: writeSetList } : {}),
        ...(Object.keys(baseHashes).length > 0 ? { base_hashes: baseHashes } : {}),
        ...(shards ? { shards } : {}),
        ...(retryShardIds.length > 0 ? { retry_shard_ids: retryShardIds } : {}),
        ...(previousReplyPath ? { previous_reply_path: previousReplyPath } : {}),
        ...(previousReplySha256 ? { previous_reply_sha256: previousReplySha256 } : {}),
        inline_attachments: inlineAttachments,
        acceptance,
        constraints,
        output_format: outputFormat,
        verify_cmd: verifyCmd,
        ...(fanout ? { fanout } : {}),
        ...(autoBounce !== undefined ? { auto_bounce: Boolean(autoBounce) } : {}),
        auto_resume: autoResume,
        auto_execute: true,
        max_rounds: maxRounds,
        requested_at: nowIso,
        retry_count: 0,
      };

      if (candidate.type === 'doorbell-drive') {
        const finalized = await finalizeChain(seededChain, {
          status: 'done',
          verdict: 'needs_review',
          decisionOwner: 'none',
          reason: `Dispatched ${kind} request (r${round}) to ${candidate.name}; waiting for reply at ${path.basename(expectedReplyPath)}.`,
          nextSteps: `${candidate.name} will auto-execute and write ${formatRelativeToRoot(expectedReplyPath, cfg.handoffRoot)}; Sidecar will automatically wake conversation ${targetConversationId || '(none)'}.`,
          steps: nextSteps,
          externalCallback,
        });

        const doorbellRes = finalized.last_doorbell_result || null;
        if (doorbellRes && !doorbellRes.sent && !doorbellRes.skipped && remainingEligibleFallback) {
          const errMsg = doorbellRes.error || doorbellRes.reason || 'doorbell_failed';
          attemptedWorkers.push({ worker: candidate.name, type: candidate.type, error: errMsg });
          logger(`[orchestrator] Worker "${candidate.name}" doorbell failed (${errMsg}), falling back to next eligible worker...`);
          continue;
        }

        return {
          handoffId,
          project,
          workspace,
          title,
          kind,
          pool: targetPool,
          worker: candidate.name,
          workerType: candidate.type,
          mode: 'async',
          round,
          maxRounds,
          requestPath,
          diffPath: diffInfo.captured ? diffInfo.diffPath : '',
          diffCaptured: Boolean(diffInfo.captured),
          inlinedAttachments: attachInfo.inlinedCount,
          inlinedChars: attachInfo.totalChars,
          transport: effectiveTransport,
          producerPolicy: frozenProducerPolicy,
          protocolVersion,
          parallelism: resolvedParallelism,
          ...(retryShardIds.length > 0 ? { retryShardIds } : {}),
          attachmentCount: attachmentBundle?.files?.length || 0,
          attachmentBytes: attachmentBundle?.totalBytes || 0,
          manifestPath: attachmentBundle?.manifestPath || '',
          manifestSha256: attachmentBundle?.manifestSha256 || '',
          summaryPath: finalized.summary_path,
          expectedReplyPath,
          expectedReplyRel: formatRelativeToRoot(expectedReplyPath, cfg.handoffRoot),
          targetConversationId,
          autoResume,
          attemptedWorkers,
          doorbell: doorbellRes,
        };
      }

      // Direct synchronous adapters: openai-compat | cli-exec
      try {
        const execRes = await executeDirectWorker(
          candidate,
          {
            requestMarkdown,
            requestPath,
            replyPath: expectedReplyPath,
            workspace,
            handoffId,
            kind,
            round,
          },
          { ...forwardDeps },
        );

        fsImpl.writeFileSync(expectedReplyPath, execRes.content, 'utf8');
        const chainWithCb = store.upsertChain({
          handoff_id: handoffId,
          summary_path: existingChain?.summary_path || path.join(feedbackDir, `${handoffId}-summary.md`),
          external_callback: externalCallback,
        });

        const processed = await processExternalReply(
          chainWithCb,
          externalCallback,
          execRes.content,
          sha256(execRes.content),
        );

        if (processed?.bounced && processed.nextResult) {
          return {
            ...processed.nextResult,
            bouncedFromRound: round,
            attemptedWorkers: [...attemptedWorkers, ...(processed.nextResult.attemptedWorkers || [])],
          };
        }

        const finalChain = processed?.chain || store.getChain(handoffId);
        return {
          handoffId,
          project,
          workspace,
          title,
          kind,
          pool: targetPool,
          worker: candidate.name,
          workerType: candidate.type,
          actualModel: execRes.actualModel || '',
          mode: 'sync',
          round,
          maxRounds,
          requestPath,
          diffPath: diffInfo.captured ? diffInfo.diffPath : '',
          diffCaptured: Boolean(diffInfo.captured),
          inlinedAttachments: attachInfo.inlinedCount,
          inlinedChars: attachInfo.totalChars,
          summaryPath: finalChain?.summary_path || '',
          expectedReplyPath,
          expectedReplyRel: formatRelativeToRoot(expectedReplyPath, cfg.handoffRoot),
          targetConversationId,
          autoResume,
          finalVerdict: finalChain?.verdict || '',
          gatePassed: processed?.gateResult?.passed ?? true,
          gateSummary: processed?.gateResult?.summary || '',
          attemptedWorkers,
          doorbell: null,
        };
      } catch (err) {
        const errMsg = err?.message || String(err);
        attemptedWorkers.push({ worker: candidate.name, type: candidate.type, error: errMsg });
        if (remainingEligibleFallback) {
          logger(`[orchestrator] Worker "${candidate.name}" failed (${errMsg}), falling back to next eligible worker...`);
          continue;
        }
        throw new Error(
          `All candidate workers in pool "${targetPool}" failed for ${handoffId}: ${attemptedWorkers.map((a) => `${a.worker}: ${a.error}`).join(' | ')}`,
        );
      }
    }

    throw new Error(
      `No eligible workers executed for pool "${targetPool}" under producer_policy="${frozenProducerPolicy}"${attemptedWorkers.length ? `: ${attemptedWorkers.map((a) => `${a.worker}: ${a.error}`).join(' | ')}` : ''}.`,
    );
  }

  async function reconcileExternalCallback(handoffId) {
    if (!handoffId || inFlightChains.has(handoffId)) {
      return null;
    }
    inFlightChains.add(handoffId);
    try {
      const chain = store.getChain(handoffId);
      const cb = chain?.external_callback;
      if (!chain || !cb || cb.status !== 'waiting') {
        return null;
      }

      const replyPath = String(cb.expected_reply_path || '').trim();
      if (!replyPath || !fsImpl.existsSync(replyPath)) {
        return null;
      }

      const settleMs =
        deps.externalSettleMs !== undefined && Number.isFinite(Number(deps.externalSettleMs))
          ? Math.max(0, Number(deps.externalSettleMs))
          : DEFAULT_EXTERNAL_SETTLE_MS;
      if (settleMs > 0 && typeof fsImpl.statSync === 'function') {
        try {
          const stat = fsImpl.statSync(replyPath);
          if (stat && Number.isFinite(stat.mtimeMs) && nowFn() - stat.mtimeMs < settleMs) {
            return null;
          }
        } catch {
          return null;
        }
      }

      let raw = '';
      try {
        raw = fsImpl.readFileSync(replyPath, 'utf8');
      } catch {
        return null;
      }
      if (raw.trim().length < 20) {
        return null;
      }

      const contentHash = sha256(raw);
      if (cb.delivered_sha256 && cb.delivered_sha256 === contentHash) {
        return chain;
      }

      // Atomically claim waiting -> received under state lock so concurrent orchestrators/processes never double-wake.
      const claim = store.transitionExternalCallback({
        handoffId,
        expectedRound: Number(cb.round || 1),
        expectedStatuses: ['waiting'],
        ...(cb.revision !== undefined ? { expectedRevision: Number(cb.revision) } : {}),
        patch: {
          status: 'received',
          claimed_at: new Date(nowFn()).toISOString(),
        },
      });
      if (!claim.ok) {
        return null;
      }

      const processed = await processExternalReply(
        claim.chain,
        claim.chain.external_callback,
        raw,
        contentHash,
        { claimedRevision: claim.revision },
      );
      return processed?.chain || store.getChain(handoffId);
    } finally {
      inFlightChains.delete(handoffId);
    }
  }

  async function flushDeferredCallbackForChain(handoffId) {
    if (!handoffId || inFlightChains.has(handoffId)) {
      return null;
    }
    inFlightChains.add(handoffId);
    try {
      const chain = store.getChain(handoffId);
      const cb = chain?.external_callback;
      if (!chain || !cb || cb.status !== 'waiting_transfer') {
        return null;
      }
      const route = resolveCallbackTarget(store, chain);
      if (route.action !== 'deliver' || !route.conversationId) {
        return null;
      }
      const replyPath = String(cb.expected_reply_path || '').trim();
      if (!replyPath || !fsImpl.existsSync(replyPath)) {
        return null;
      }
      const raw = fsImpl.readFileSync(replyPath, 'utf8');
      const round = Number(cb.round || 1);
      const claim = store.transitionExternalCallback({
        handoffId,
        expectedRound: round,
        expectedStatuses: ['waiting_transfer'],
        ...(cb.revision !== undefined ? { expectedRevision: Number(cb.revision) } : {}),
        patch: {
          status: 'received',
          wake_status: 'pending',
          target_conversation_id: route.conversationId,
          ...(route.ownerEpoch ? { owner_epoch: route.ownerEpoch } : {}),
        },
      });
      if (!claim.ok) {
        return null;
      }
      const parsed = parseFeedbackReport(raw);
      const gateResult = {
        passed: Boolean(cb.gate_passed),
        issues: Array.isArray(cb.gate_issues) ? cb.gate_issues : [],
        summary: String(cb.gate_summary || ''),
        stats: { skipped: Boolean(cb.gate_skipped) },
      };
      const resumePrompt = buildExternalCallbackResumePrompt(
        claim.chain,
        claim.chain.external_callback,
        { ...parsed, verdict: cb.reply_verdict || parsed.verdict || 'needs_review' },
        raw,
        gateResult,
      );
      try {
        await agyRunnerImpl.resume(
          {
            conversationId: route.conversationId,
            title: `${chain.title || handoffId} [${cb.worker || 'external'} r${round}]`,
          },
          resumePrompt,
          forwardDeps,
        );
      } catch (err) {
        store.transitionExternalCallback({
          handoffId,
          expectedRound: round,
          expectedRevision: claim.revision,
          patch: {
            status: 'waiting_transfer',
            wake_status: 'deferred',
            last_error: err?.message || String(err),
          },
        });
        return null;
      }
      const done = store.transitionExternalCallback({
        handoffId,
        expectedRound: round,
        expectedRevision: claim.revision,
        patch: {
          status: 'delivered',
          wake_status: 'sent',
          target_conversation_id: route.conversationId,
          ...(route.ownerEpoch ? { owner_epoch: route.ownerEpoch } : {}),
          woken_at: new Date(nowFn()).toISOString(),
          last_error: '',
        },
        chainPatch: {
          reason: `Delivered deferred ${cb.worker || 'external'} reply (r${round}) to new owner conversation ${route.conversationId} (epoch=${route.ownerEpoch || 1}).`,
        },
      });
      return done.chain || store.getChain(handoffId);
    } finally {
      inFlightChains.delete(handoffId);
    }
  }

  async function flushDeferredCallbacks(jobId = '') {
    const allChains = store.listChains();
    const deferred = allChains.filter((c) => {
      const cb = c?.external_callback;
      if (!cb || cb.status !== 'waiting_transfer') {
        return false;
      }
      if (!jobId) {
        return true;
      }
      return c.logical_job_id === jobId || cb.deferred_job_id === jobId;
    });
    const delivered = [];
    for (const c of deferred) {
      const updated = await flushDeferredCallbackForChain(c.handoff_id);
      if (updated) {
        delivered.push(updated);
      }
    }
    return delivered;
  }

  async function reconcileAll() {
    const allChains = store.listChains();
    const activeChains = allChains.filter((c) => c && ACTIVE_STATUSES.has(c.status));
    const results = [];
    for (const c of activeChains) {
      const updated = await reconcileChain(c.handoff_id);
      if (updated) {
        results.push(updated);
      }
    }
    const waitingExternal = allChains.filter(
      (c) => c && c.external_callback && c.external_callback.status === 'waiting',
    );
    for (const c of waitingExternal) {
      const updated = await reconcileExternalCallback(c.handoff_id);
      if (updated) {
        results.push(updated);
      }
    }
    const flushed = await flushDeferredCallbacks();
    for (const updated of flushed) {
      results.push(updated);
    }
    return results;
  }

  async function waitIdle() {
    while (runningCodexPromises.size > 0) {
      await Promise.allSettled(Array.from(runningCodexPromises.values()));
    }
  }

  function getChainStatus(handoffId) {
    if (handoffId && String(handoffId).trim()) {
      const chain = store.getChain(String(handoffId).trim());
      if (!chain) {
        return { found: false, handoffId: String(handoffId).trim(), chain: null };
      }
      return { found: true, handoffId: chain.handoff_id, chain };
    }
    const chains = store.listChains();
    return { total: chains.length, chains };
  }

  return {
    reconcileAll,
    reconcileChain,
    reconcileExternalCallback,
    flushDeferredCallbacks,
    delegateExternal,
    requestExternalDot: delegateExternal,
    launchCodexStep,
    waitIdle,
    getChainStatus,
  };
}
