import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.mjs';
import { parseTaskDocument, updateFrontmatter } from './frontmatter.mjs';
import { captureDiffSnapshot, captureGitStatusSnapshot } from './git-guard.mjs';
import { createStateStore, sha256 } from './state.mjs';
import {
  ALL_RUNNERS,
  isLocalRunner,
  normalizeHandoffMeta,
  renderChainSummary,
  resolveAttachments,
} from './protocol.mjs';
import {
  ensureAgyReady,
  newConversation,
  sendMessage,
  getConversationMetadata,
} from './agentapi.mjs';
import { agyRunner } from './runners/agy.mjs';
import { codexRunner } from './runners/codex.mjs';
import {
  buildHubTriageBody,
  readHubState,
  saveHubState,
  syncHubWorkspaceDocs,
} from './hub.mjs';
import { sendToast } from './notify.mjs';

const DEFAULT_FEEDBACK_EXCERPT_CHARS = 800;

function slugify(value) {
  return (
    String(value || 'task')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'task'
  );
}

function generateTaskId(project) {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex');
  return `${slugify(project)}-${stamp}-${rand}`;
}

function buildArchivedTaskMarkdown(promptBody, meta) {
  const cleanBody = String(promptBody ?? '').replace(/^\uFEFF/, '');
  const headerOnly = updateFrontmatter('', meta);
  const separator = cleanBody.startsWith('\n') || cleanBody.startsWith('\r\n') ? '' : '\n';
  const trailingNewline = cleanBody.endsWith('\n') ? '' : '\n';
  return `${headerOnly}${separator}${cleanBody}${trailingNewline}`;
}

function syncTaskFileFrontmatter(taskFilePath, patch, fsImpl) {
  if (!taskFilePath || /\.gdoc$/i.test(taskFilePath) || !fsImpl.existsSync(taskFilePath)) {
    return null;
  }
  const raw = fsImpl.readFileSync(taskFilePath, 'utf8');
  const updated = updateFrontmatter(raw, patch);
  fsImpl.writeFileSync(taskFilePath, updated, 'utf8');
  return sha256(updated);
}

async function notifyBestEffort(sendToastFn, title, message, forwardDeps) {
  try {
    await sendToastFn(title, message, forwardDeps);
  } catch {
    // Notifications must never stall or fail dispatch
  }
}

function resolveDependencies(deps = {}) {
  const cfg = deps.config ?? getConfig(deps.env);
  const forwardDeps = { ...deps, config: cfg };
  return {
    cfg,
    forwardDeps,
    store: deps.stateStore ?? createStateStore(cfg.stateDir),
    fsImpl: deps.fs ?? fs,
    ensureAgyReadyFn: deps.ensureAgyReady ?? ensureAgyReady,
    newConversationFn: deps.newConversation ?? newConversation,
    sendMessageFn: deps.sendMessage ?? sendMessage,
    getConversationMetadataFn: deps.getConversationMetadata ?? getConversationMetadata,
    sendToastFn: deps.sendToast ?? sendToast,
    codexRunnerImpl: deps.codexRunner ?? codexRunner,
    agyRunnerImpl: deps.agyRunner ?? agyRunner,
    orchestrator: deps.orchestrator ?? null,
  };
}

/**
 * Build the structured prompt with task tag, permission mode, workspace binding,
 * attachment pointers, and v2 5-section feedback contract.
 */
export function buildStructuredPrompt({
  taskId,
  handoffId = '',
  source = 'manual',
  drafter = '',
  workspace,
  taskFilePath = '',
  feedbackPath,
  body,
  mode = 'write',
  stage = 'execute',
  round = 1,
  attachments = [],
  runner = 'agy',
} = {}) {
  if (!taskId || !String(taskId).trim()) {
    throw new Error('buildStructuredPrompt requires taskId');
  }
  if (!workspace || !String(workspace).trim()) {
    throw new Error('buildStructuredPrompt requires workspace');
  }
  if (!feedbackPath || !String(feedbackPath).trim()) {
    throw new Error('buildStructuredPrompt requires feedbackPath');
  }

  const agentsPath = path.join(workspace, 'AGENTS.md');
  const geminiPath = path.join(workspace, 'GEMINI.md');
  const isReadOnly = String(mode).trim().toLowerCase() === 'read-only';
  const effectiveDrafter = drafter || source || 'manual';

  const lines = [
    `[AGY-BRIDGE-TASK:${taskId}]`,
    `Handoff ID: ${handoffId || taskId}`,
    `Stage: ${stage} (round ${round})`,
    `Source: ${effectiveDrafter}`,
    `Permission Mode: ${isReadOnly ? 'READ-ONLY' : 'WRITE'}`,
    `Target Workspace: ${workspace}`,
    `Feedback Path: ${feedbackPath}`,
  ];

  if (taskFilePath) {
    lines.push(`Task File: ${taskFilePath}`);
  }

  if (Array.isArray(attachments) && attachments.length > 0) {
    lines.push('Attachments:');
    for (const item of attachments) {
      const p = typeof item === 'string' ? item : item?.resolved || item?.raw || '';
      if (p) {
        lines.push(`- ${p}`);
      }
    }
  }

  lines.push('', 'Execution Instructions:');
  lines.push(
    `1. Operate strictly within target workspace ${workspace} (do not assume any currently open IDE window is the target workspace).`,
  );
  lines.push(`2. Read ${agentsPath} and ${geminiPath} if they exist before taking action.`);

  if (isReadOnly && runner === 'codex') {
    lines.push(
      '3. [PERMISSION: READ-ONLY] STRICTLY DO NOT create, edit, delete, or commit any file inside the target workspace. Only inspect/read files and run read-only verification commands. Sidecar will automatically write your structured JSON output to the Feedback Path after completion—do NOT try to write the Feedback Path yourself and do NOT list Feedback Path archiving under unverified or next_steps.',
    );
  } else if (isReadOnly) {
    lines.push(
      '3. [PERMISSION: READ-ONLY] STRICTLY DO NOT create, edit, delete, or commit any file inside the target workspace. Only inspect/read files and run read-only verification commands. The ONLY file you may write is the Feedback Path below.',
    );
  } else {
    lines.push('3. Execute the task below, run relevant tests/verification, and gather exact results.');
  }

  if (runner === 'codex') {
    lines.push(
      '4. Return your final output strictly matching the provided JSON Schema (status, verdict: deliverable|needs_revision|needs_review|blocked, decision_owner: none|runner|user, completed, verified, unverified, artifacts, next_steps).',
    );
  } else {
    lines.push(
      `4. Write a structured Markdown report to ${feedbackPath} with YAML frontmatter (handoff_id, task_id, stage, round, status: done|blocked, verdict: deliverable|needs_revision|needs_review|blocked, decision_owner: none|runner|user, actual_runner: ${runner}, mode: ${isReadOnly ? 'read-only' : 'write'}) and 5 sections: 1. 完成了什么 / 核心发现, 2. 怎么验证的（命令与结果）, 3. 哪些没验证（边界与盲区）, 4. 产物位置, 5. 需要谁决定 / 下一步建议.`,
    );
    if (taskFilePath && stage === 'execute') {
      lines.push(`5. Update YAML frontmatter \`status\` in ${taskFilePath} to \`done\` or \`blocked\`.`);
    }
  }

  lines.push('', '--- Task ---', String(body ?? '').trim());
  return lines.join('\n');
}

/**
 * Dispatch a task to Antigravity, local Codex, or external handoff queue.
 */
export async function dispatchTask(input = {}, deps = {}) {
  if (!input || typeof input !== 'object') {
    throw new Error('dispatchTask requires an input object');
  }
  const rawWorkspace = typeof input.workspace === 'string' ? input.workspace.trim() : '';
  if (!rawWorkspace) {
    throw new Error('dispatchTask requires a non-empty workspace');
  }
  const promptBody = typeof input.prompt === 'string' ? input.prompt : '';
  if (!promptBody.trim()) {
    throw new Error('dispatchTask requires a non-empty prompt');
  }

  const {
    cfg,
    forwardDeps,
    store,
    fsImpl,
    sendToastFn,
    codexRunnerImpl,
    agyRunnerImpl,
    orchestrator,
  } = resolveDependencies(deps);
  const nowFn = typeof deps.now === 'function' ? deps.now : Date.now;

  const workspace = path.resolve(rawWorkspace);
  const project =
    (typeof input.project === 'string' && input.project.trim()) ||
    path.basename(workspace) ||
    'default';
  const generatedId =
    (typeof input.taskId === 'string' && input.taskId.trim()) || generateTaskId(project);

  const norm = normalizeHandoffMeta(
    {
      handoff_id: input.handoffId ?? input.handoff_id,
      task_id: generatedId,
      drafter: input.drafter ?? input.source,
      approved_by: input.approvedBy ?? input.approved_by,
      runner: input.runner,
      expected_model: input.expectedModel ?? input.expected_model ?? input.model,
      mode: input.mode,
      auto_review: input.autoReview ?? input.auto_review,
      review_runner: input.reviewRunner ?? input.review_runner,
      review_model: input.reviewModel ?? input.review_model,
      max_auto_fix_rounds: input.maxAutoFixRounds ?? input.max_auto_fix_rounds,
      attachments: input.attachments,
    },
    { taskId: generatedId, source: 'manual', hub: Boolean(input.hub || input.isHubTask) },
  );

  if (!ALL_RUNNERS.has(norm.runner)) {
    throw new Error(`Unsupported runner: "${norm.runner}". Expected one of: agy, codex, external.`);
  }

  const taskId = norm.task_id;
  const handoffId = norm.handoff_id;
  const source = norm.drafter;
  const title = (typeof input.title === 'string' && input.title.trim()) || `[${project}] ${taskId}`;
  const targetConversationId =
    typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  const rawFeedbackPath =
    typeof input.feedbackPath === 'string' ? input.feedbackPath.trim() : '';
  const feedbackPath = rawFeedbackPath
    ? path.resolve(rawFeedbackPath)
    : path.join(cfg.handoffRoot, project, 'feedback', `${taskId}-result.md`);

  const attachmentResult = norm.attachments
    ? resolveAttachments(norm.attachments, workspace, {
        fs: fsImpl,
        allowMissing: Boolean(input.allowMissingAttachments),
      })
    : { items: [], missing: [] };

  let taskFilePath =
    typeof input.taskFilePath === 'string' && input.taskFilePath.trim()
      ? path.resolve(input.taskFilePath.trim())
      : '';

  const shouldArchive = Boolean(input.handoffArchive || norm.runner === 'external');
  if (shouldArchive) {
    if (!taskFilePath) {
      taskFilePath = path.join(cfg.handoffRoot, project, 'tasks', `${handoffId}.md`);
    }
    const readyMeta = {
      handoff_id: handoffId,
      task_id: taskId,
      title,
      status: 'ready',
      drafter: norm.drafter,
      source: norm.drafter,
      approved_by: norm.approved_by,
      runner: norm.runner,
      mode: norm.mode,
      auto_review: String(norm.auto_review),
      max_auto_fix_rounds: String(norm.max_auto_fix_rounds),
      workspace,
      project,
      feedback_path: feedbackPath,
    };
    if (norm.expected_model) {
      readyMeta.expected_model = norm.expected_model;
      readyMeta.model = norm.expected_model;
    }
    if (norm.review_runner) {
      readyMeta.review_runner = norm.review_runner;
    }
    if (norm.review_model) {
      readyMeta.review_model = norm.review_model;
    }
    if (norm.attachments) {
      readyMeta.attachments = norm.attachments;
    }
    if (targetConversationId) {
      readyMeta.conversation_id = targetConversationId;
    }

    const readyDoc = fsImpl.existsSync(taskFilePath)
      ? updateFrontmatter(fsImpl.readFileSync(taskFilePath, 'utf8'), readyMeta)
      : buildArchivedTaskMarkdown(promptBody, readyMeta);

    // Register readyDoc hash in state.json BEFORE writing to disk so a concurrent watcher scan never double-dispatches it.
    store.upsertTask({
      task_id: taskId,
      handoff_id: handoffId,
      title,
      status: 'ready',
      source,
      drafter: norm.drafter,
      approved_by: norm.approved_by,
      runner: norm.runner,
      mode: norm.mode,
      workspace,
      project,
      feedback_path: feedbackPath,
      file_path: taskFilePath,
      model: norm.expected_model,
      expected_model: norm.expected_model,
      conversation_id: targetConversationId,
      sha256: sha256(readyDoc),
    });

    fsImpl.mkdirSync(path.dirname(taskFilePath), { recursive: true });
    fsImpl.writeFileSync(taskFilePath, readyDoc, 'utf8');
  }

  // External runner: write handoff task file and record state, never execute locally.
  if (norm.runner === 'external') {
    store.upsertChain({
      handoff_id: handoffId,
      main_task_id: taskId,
      title,
      project,
      workspace,
      task_file_path: taskFilePath,
      feedback_dir: path.join(cfg.handoffRoot, project, 'feedback'),
      drafter: norm.drafter,
      approved_by: norm.approved_by,
      runner: 'external',
      expected_model: norm.expected_model,
      mode: norm.mode,
      auto_review: false,
      review_runner: norm.review_runner,
      review_model: norm.review_model,
      max_auto_fix_rounds: norm.max_auto_fix_rounds,
      fix_round: 0,
      status: 'ready',
      verdict: '',
      steps: [],
      dispatched_keys: [],
    });
    return {
      taskId,
      handoffId,
      status: 'ready',
      runner: 'external',
      conversationId: '',
      feedbackPath,
      taskFilePath,
    };
  }

  return store.withWorkspaceLock(workspace, { taskId, source }, async () => {
    const receivedAt = new Date(nowFn()).toISOString();
    let contentHash = sha256(promptBody);

    // Step 1: Write explicit `received` acknowledgement before launching runner
    try {
      const receivedHash = syncTaskFileFrontmatter(
        taskFilePath,
        {
          handoff_id: handoffId,
          task_id: taskId,
          status: 'received',
          received_at: receivedAt,
          actual_runner: norm.runner,
          feedback_path: feedbackPath,
        },
        fsImpl,
      );
      if (receivedHash) {
        contentHash = receivedHash;
      }
    } catch {
      // Best-effort ack sync
    }

    store.upsertTask({
      task_id: taskId,
      handoff_id: handoffId,
      title,
      status: 'received',
      received_at: receivedAt,
      source,
      drafter: norm.drafter,
      approved_by: norm.approved_by,
      runner: norm.runner,
      actual_runner: norm.runner,
      mode: norm.mode,
      workspace,
      project,
      feedback_path: feedbackPath,
      file_path: taskFilePath,
      model: norm.expected_model,
      expected_model: norm.expected_model,
      conversation_id: targetConversationId,
      sha256: contentHash,
      error: '',
    });

    const gitBefore = await captureGitStatusSnapshot(workspace, {
      fs: fsImpl,
      runGit: deps.runGit,
    });

    // Step 2: Transition to `running`
    try {
      const runningHash = syncTaskFileFrontmatter(
        taskFilePath,
        {
          status: 'running',
        },
        fsImpl,
      );
      if (runningHash) {
        contentHash = runningHash;
      }
    } catch {
      // Best-effort frontmatter sync
    }

    store.upsertTask({
      task_id: taskId,
      status: 'running',
      sha256: contentHash,
    });

    const stepRecord = {
      key: 'execute:r1',
      task_id: taskId,
      stage: 'execute',
      round: 1,
      runner: norm.runner,
      actual_runner: norm.runner,
      expected_model: norm.expected_model,
      actual_model: '',
      mode: norm.mode,
      status: 'running',
      feedback_path: feedbackPath,
      started_at: new Date(nowFn()).toISOString(),
      git_before_snapshot: gitBefore,
    };

    store.upsertChain({
      handoff_id: handoffId,
      main_task_id: taskId,
      title,
      project,
      workspace,
      task_file_path: taskFilePath,
      feedback_dir: path.join(cfg.handoffRoot, project, 'feedback'),
      original_prompt: promptBody,
      drafter: norm.drafter,
      approved_by: norm.approved_by,
      runner: norm.runner,
      actual_runner: norm.runner,
      expected_model: norm.expected_model,
      actual_model: '',
      mode: norm.mode,
      auto_review: norm.auto_review,
      review_runner: norm.review_runner,
      review_model: norm.review_model,
      max_auto_fix_rounds: norm.max_auto_fix_rounds,
      fix_round: 0,
      attachments: norm.attachments,
      received_at: receivedAt,
      status: 'running',
      verdict: '',
      decision_owner: 'none',
      active_step: stepRecord,
      steps: [stepRecord],
      dispatched_keys: ['execute:r1'],
    });

    const structuredPrompt = buildStructuredPrompt({
      taskId,
      handoffId,
      source,
      drafter: norm.drafter,
      workspace,
      taskFilePath,
      feedbackPath,
      body: promptBody,
      mode: norm.mode,
      stage: 'execute',
      round: 1,
      attachments: attachmentResult.items,
      runner: norm.runner,
    });

    try {
      if (norm.runner === 'codex') {
        const imagePaths = attachmentResult.items.filter((i) => i.isImage).map((i) => i.resolved);
        const codexJob = {
          handoffId,
          taskId,
          title,
          stage: 'execute',
          round: 1,
          mode: norm.mode,
          workspace,
          model: norm.expected_model,
          images: imagePaths,
          prompt: structuredPrompt,
          feedbackPath,
          conversationId: targetConversationId,
        };

        // Hosted asynchronously by orchestrator when running inside Sidecar daemon
        if (orchestrator && typeof orchestrator.launchCodexStep === 'function') {
          orchestrator.launchCodexStep(handoffId, codexJob);
          await notifyBestEffort(
            sendToastFn,
            `Agy Bridge (Codex): ${taskId}`,
            `Dispatched (${project}) [${norm.mode}]`,
            forwardDeps,
          );
          return {
            taskId,
            handoffId,
            status: 'running',
            runner: 'codex',
            actualRunner: 'codex',
            conversationId: targetConversationId,
            feedbackPath,
            taskFilePath,
          };
        }

        // Foreground single-step codex execution when no daemon orchestrator is active
        const codexRes = targetConversationId
          ? await codexRunnerImpl.resume(codexJob, structuredPrompt, forwardDeps)
          : await codexRunnerImpl.execute(codexJob, forwardDeps);

        const finalStatus = codexRes.status === 'blocked' ? 'blocked' : 'done';
        let diffInfo = { captured: false, head: '', branch: '', diffPath: '' };
        if (norm.mode === 'write' && finalStatus === 'done') {
          const diffOut = path.join(cfg.handoffRoot, project, 'feedback', `${handoffId}-diff-r1.patch`);
          diffInfo = await captureDiffSnapshot({
            workspace,
            outputPath: diffOut,
            baseHead: gitBefore.head,
            deps: { fs: fsImpl, runGit: deps.runGit },
          });
        }

        const summaryPath = path.join(cfg.handoffRoot, project, 'feedback', `${handoffId}-summary.md`);
        const completedStep = {
          ...stepRecord,
          status: finalStatus,
          verdict: codexRes.verdict,
          decision_owner: codexRes.decisionOwner,
          actual_model: codexRes.actualModel,
          conversation_id: codexRes.conversationId,
          diff_path: diffInfo.diffPath || '',
          completed_at: new Date().toISOString(),
        };

        const chainRecord = store.upsertChain({
          handoff_id: handoffId,
          status: finalStatus,
          verdict: codexRes.verdict,
          decision_owner: codexRes.decisionOwner,
          actual_model: codexRes.actualModel,
          conversation_id: codexRes.conversationId,
          git_head: diffInfo.head || gitBefore.head || '',
          git_branch: diffInfo.branch || gitBefore.branch || '',
          diff_path: diffInfo.diffPath || '',
          summary_path: summaryPath,
          active_step: null,
          steps: [completedStep],
        });

        fsImpl.mkdirSync(path.dirname(summaryPath), { recursive: true });
        fsImpl.writeFileSync(summaryPath, renderChainSummary(chainRecord), 'utf8');

        const syncedHash = syncTaskFileFrontmatter(
          taskFilePath,
          {
            status: finalStatus,
            actual_model: codexRes.actualModel,
            verdict: codexRes.verdict,
            summary_path: summaryPath,
            ...(codexRes.conversationId ? { conversation_id: codexRes.conversationId } : {}),
          },
          fsImpl,
        );

        store.upsertTask({
          task_id: taskId,
          status: finalStatus,
          actual_model: codexRes.actualModel,
          verdict: codexRes.verdict,
          conversation_id: codexRes.conversationId || '',
          ...(syncedHash ? { sha256: syncedHash } : {}),
          completed_at: new Date().toISOString(),
        });

        return {
          taskId,
          handoffId,
          status: finalStatus,
          runner: 'codex',
          actualRunner: 'codex',
          actualModel: codexRes.actualModel,
          verdict: codexRes.verdict,
          conversationId: codexRes.conversationId || '',
          feedbackPath,
          summaryPath,
          taskFilePath,
        };
      }

      // Default local runner: agy
      const agyRes = await agyRunnerImpl.execute(
        {
          prompt: structuredPrompt,
          title,
          model: norm.expected_model,
          workspace,
          conversationId: targetConversationId,
        },
        forwardDeps,
      );
      const conversationId = agyRes?.conversationId || '';
      const actualModel = agyRes?.actualModel || (norm.expected_model ? `requested:${norm.expected_model} (unverified)` : 'agy-default');

      if (taskFilePath) {
        try {
          const updatedHash = syncTaskFileFrontmatter(
            taskFilePath,
            {
              actual_model: actualModel,
              ...(conversationId ? { conversation_id: conversationId } : {}),
            },
            fsImpl,
          );
          if (updatedHash) {
            contentHash = updatedHash;
          }
        } catch {
          // Best-effort frontmatter sync
        }
      }

      store.upsertTask({
        task_id: taskId,
        status: 'running',
        actual_model: actualModel,
        conversation_id: conversationId,
        sha256: contentHash,
        last_dispatched_at: new Date().toISOString(),
      });

      const updatedStep = {
        ...stepRecord,
        actual_model: actualModel,
        conversation_id: conversationId,
      };
      store.upsertChain({
        handoff_id: handoffId,
        actual_model: actualModel,
        conversation_id: conversationId,
        active_step: updatedStep,
        steps: [updatedStep],
      });

      await notifyBestEffort(
        sendToastFn,
        `Agy Bridge: ${taskId}`,
        `Dispatched (${project}) -> ${conversationId || 'started'}`,
        forwardDeps,
      );

      return {
        taskId,
        handoffId,
        status: 'running',
        runner: 'agy',
        actualRunner: 'agy',
        actualModel,
        conversationId,
        feedbackPath,
        taskFilePath,
      };
    } catch (err) {
      const errorMessage = err?.message || String(err);
      let failedHash = contentHash;
      try {
        const syncedFailHash = syncTaskFileFrontmatter(
          taskFilePath,
          { status: 'failed', verdict: 'blocked' },
          fsImpl,
        );
        if (syncedFailHash) {
          failedHash = syncedFailHash;
        }
      } catch {
        // Best-effort frontmatter failure update
      }

      store.upsertTask({
        task_id: taskId,
        status: 'failed',
        verdict: 'blocked',
        error: errorMessage,
        sha256: failedHash,
      });

      store.upsertChain({
        handoff_id: handoffId,
        status: 'failed',
        verdict: 'blocked',
        reason: errorMessage,
        active_step: null,
        steps: [{ ...stepRecord, status: 'failed', error: errorMessage }],
      });

      await notifyBestEffort(
        sendToastFn,
        `Agy Bridge Failed: ${taskId}`,
        errorMessage.slice(0, 160),
        forwardDeps,
      );

      throw err;
    }
  });
}

/**
 * Route an unrouted or hub-targeted task through the Dispatch Hub (`任务发派区`).
 */
export async function dispatchToHub(input = {}, deps = {}) {
  if (!input || typeof input !== 'object') {
    throw new Error('dispatchToHub requires an input object');
  }
  const rawPrompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!rawPrompt) {
    throw new Error('dispatchToHub requires a non-empty prompt');
  }

  const { cfg, forwardDeps, store, fsImpl, sendMessageFn } = resolveDependencies(deps);
  const hubWorkspace = path.resolve(
    cfg.hubWorkspace || path.join(cfg.defaultWorkspaceRoot, '_hub'),
  );
  const hubProject =
    (typeof input.project === 'string' && input.project.trim()) ||
    path.basename(hubWorkspace) ||
    '任务发派区';

  const synced = syncHubWorkspaceDocs({
    hubWorkspace,
    defaultWorkspaceRoot: cfg.defaultWorkspaceRoot,
    stateDir: cfg.stateDir,
    handoffRoot: cfg.handoffRoot,
    store,
    fsImpl,
  });

  const explicitConvId =
    typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  const pinnedConvId =
    !input.freshHubConversation && !explicitConvId ? synced.hubState.conversationId : '';

  const triagePrompt = input.skipTriageWrapper
    ? rawPrompt
    : buildHubTriageBody({
        body: rawPrompt,
        projects: synced.projects,
        hubWorkspace,
        defaultWorkspaceRoot: cfg.defaultWorkspaceRoot,
        taskOriginNote: typeof input.originNote === 'string' ? input.originNote : '',
      });

  const baseHubInput = {
    ...input,
    workspace: hubWorkspace,
    project: hubProject,
    runner: 'agy',
    autoReview: false,
    isHubTask: true,
    title:
      (typeof input.title === 'string' && input.title.trim()) || '[任务发派区] 调度分拣',
    prompt: triagePrompt,
  };

  let result;
  if (pinnedConvId) {
    let sendFailed = false;
    const probeDeps = {
      ...forwardDeps,
      sendMessage: async (msgOpts, fwd) => {
        try {
          return await sendMessageFn(msgOpts, fwd);
        } catch (err) {
          sendFailed = true;
          throw err;
        }
      },
    };
    try {
      result = await dispatchTask(
        { ...baseHubInput, conversationId: pinnedConvId },
        probeDeps,
      );
    } catch (err) {
      if (!sendFailed) {
        throw err;
      }
      deps.logger?.(
        `[hub] Pinned Hub conversation ${pinnedConvId} failed (${err?.message || err}); starting fresh Hub conversation.`,
      );
      result = await dispatchTask(
        { ...baseHubInput, conversationId: undefined },
        forwardDeps,
      );
    }
  } else {
    result = await dispatchTask(
      { ...baseHubInput, conversationId: explicitConvId || undefined },
      forwardDeps,
    );
  }

  if (result?.conversationId && !explicitConvId) {
    const currentHub = readHubState(cfg.stateDir, fsImpl);
    if (result.conversationId !== currentHub.conversationId) {
      saveHubState(
        cfg.stateDir,
        { conversationId: result.conversationId, hubWorkspace },
        fsImpl,
      );
    }
  }

  syncHubWorkspaceDocs({
    hubWorkspace,
    defaultWorkspaceRoot: cfg.defaultWorkspaceRoot,
    stateDir: cfg.stateDir,
    handoffRoot: cfg.handoffRoot,
    store,
    fsImpl,
  });

  return {
    ...result,
    hubRouted: true,
    hubWorkspace,
  };
}

function findTaskByTarget(store, target) {
  const direct = store.getTask(target);
  if (direct) {
    return { task: direct, chain: store.getChain(direct.handoff_id || direct.task_id), matchedByTaskId: true };
  }
  const chainDirect = store.getChain(target);
  if (chainDirect) {
    const mainTask = store.getTask(chainDirect.main_task_id || target);
    return { task: mainTask, chain: chainDirect, matchedByTaskId: Boolean(mainTask) };
  }
  const state = store.load();
  for (const candidate of Object.values(state.tasks || {})) {
    if (candidate?.conversation_id === target) {
      return {
        task: candidate,
        chain: store.getChain(candidate.handoff_id || candidate.task_id),
        matchedByTaskId: false,
      };
    }
  }
  return { task: null, chain: null, matchedByTaskId: false };
}

/**
 * Send a follow-up reply to an existing task_id, handoff_id, or conversation_id (supports Agy and Codex).
 */
export async function replyTask(target, message, deps = {}) {
  const trimmedTarget = typeof target === 'string' ? target.trim() : '';
  if (!trimmedTarget) {
    throw new Error('replyTask requires a non-empty task_id or conversation_id');
  }
  if (!message || typeof message !== 'string' || !message.trim()) {
    throw new Error('replyTask requires a non-empty message');
  }

  const {
    cfg,
    forwardDeps,
    store,
    fsImpl,
    agyRunnerImpl,
    codexRunnerImpl,
    orchestrator,
  } = resolveDependencies(deps);

  const { task, chain, matchedByTaskId } = findTaskByTarget(store, trimmedTarget);
  let conversationId = trimmedTarget;

  if (matchedByTaskId || chain) {
    const storedConvId = String(task?.conversation_id || chain?.conversation_id || '').trim();
    if (!storedConvId) {
      throw new Error(`Task "${trimmedTarget}" does not have a conversation_id yet`);
    }
    conversationId = storedConvId;
  }

  const runnerName = String(chain?.actual_runner || chain?.runner || task?.actual_runner || task?.runner || 'agy')
    .trim()
    .toLowerCase();
  const skipAutoReview = deps.autoReview === false || deps.noAutoReview === true;

  const sendReply = async () => {
    const handoffId = chain?.handoff_id || task?.handoff_id || task?.task_id || '';
    const nextRound = (Array.isArray(chain?.steps) ? chain.steps.length : 0) + 1;
    const replyFeedbackPath =
      chain?.feedback_dir
        ? path.join(chain.feedback_dir, `${handoffId}-reply-r${nextRound}.md`)
        : task?.feedback_path || '';

    const reactivateChain = async (stepStatus, extra = {}) => {
      if (!chain) {
        return null;
      }
      const gitBefore = await captureGitStatusSnapshot(chain.workspace, {
        fs: fsImpl,
        runGit: deps.runGit,
      });
      const stepKey = `execute:r${nextRound}`;
      const stepRecord = {
        key: stepKey,
        task_id: `${handoffId}-reply-r${nextRound}`,
        stage: 'execute',
        round: nextRound,
        runner: runnerName,
        actual_runner: runnerName,
        expected_model: chain.expected_model || '',
        actual_model: extra.actualModel || chain.actual_model || '',
        mode: chain.mode || 'write',
        status: stepStatus,
        feedback_path: replyFeedbackPath,
        conversation_id: conversationId,
        started_at: new Date().toISOString(),
        git_before_snapshot: gitBefore,
      };
      const existingSteps = Array.isArray(chain.steps) ? chain.steps : [];
      const existingKeys = Array.isArray(chain.dispatched_keys) ? chain.dispatched_keys : [];
      store.upsertChain({
        handoff_id: handoffId,
        status: stepStatus,
        fix_round: 0,
        auto_review: skipAutoReview ? false : chain.auto_review,
        verdict: '',
        reason: '',
        active_step: stepStatus === 'running' ? stepRecord : null,
        steps: [...existingSteps, stepRecord],
        dispatched_keys: [...existingKeys, stepKey],
      });
      if (chain.task_file_path) {
        try {
          syncTaskFileFrontmatter(chain.task_file_path, { status: stepStatus }, fsImpl);
        } catch {
          // Best-effort frontmatter sync
        }
      }
      return stepRecord;
    };

    if (runnerName === 'codex') {
      const codexJob = {
        handoffId: handoffId || trimmedTarget,
        taskId: `${handoffId || trimmedTarget}-reply-r${nextRound}`,
        title: chain?.title || task?.title || trimmedTarget,
        stage: 'execute',
        round: nextRound,
        mode: chain?.mode || task?.mode || 'write',
        workspace: chain?.workspace || task?.workspace || cfg.defaultWorkspaceRoot,
        model: chain?.expected_model || task?.model || '',
        conversationId,
        prompt: message,
        feedbackPath: replyFeedbackPath,
      };

      if (orchestrator && typeof orchestrator.launchCodexStep === 'function' && chain) {
        await reactivateChain('running');
        orchestrator.launchCodexStep(handoffId, codexJob, { isResume: true });
        if (task?.task_id) {
          store.upsertTask({
            task_id: task.task_id,
            status: 'running',
            last_reply_at: new Date().toISOString(),
          });
        }
        return {
          conversationId,
          handoffId,
          runner: 'codex',
          status: 'running',
          async: true,
          stdout: '',
        };
      }

      const res = await codexRunnerImpl.resume(codexJob, message, forwardDeps);
      if (task?.task_id) {
        store.upsertTask({
          task_id: task.task_id,
          status: res.status || 'done',
          last_reply_at: new Date().toISOString(),
        });
      }
      return {
        conversationId: res.conversationId || conversationId,
        handoffId,
        runner: 'codex',
        status: res.status || 'done',
        verdict: res.verdict,
        feedbackPath: replyFeedbackPath,
        stdout: res.stdout ?? '',
      };
    }

    // Default: Agy reply
    const res = await agyRunnerImpl.resume(
      {
        conversationId,
        title: chain?.title || task?.title || '',
        model: chain?.expected_model || task?.model || '',
        actualModel: chain?.actual_model || task?.actual_model || '',
      },
      chain
        ? buildStructuredPrompt({
            taskId: `${handoffId}-reply-r${nextRound}`,
            handoffId,
            source: 'reply',
            workspace: chain.workspace,
            feedbackPath: replyFeedbackPath,
            body: message,
            mode: chain.mode || 'write',
            stage: 'execute',
            round: nextRound,
            runner: 'agy',
          })
        : message,
      forwardDeps,
    );

    if (chain && (chain.status === 'done' || chain.status === 'blocked' || chain.status === 'failed')) {
      await reactivateChain('running', { actualModel: res.actualModel });
    }

    if (task?.task_id) {
      store.upsertTask({
        task_id: task.task_id,
        last_reply_at: new Date().toISOString(),
        ...(chain && (chain.status === 'done' || chain.status === 'blocked' || chain.status === 'failed')
          ? { status: 'running' }
          : {}),
      });
    }

    return {
      conversationId,
      ...(handoffId ? { handoffId } : {}),
      stdout: res?.stdout ?? '',
    };
  };

  const lockWs = task?.workspace || chain?.workspace;
  if (lockWs) {
    return store.withWorkspaceLock(
      lockWs,
      { taskId: task?.task_id || chain?.handoff_id, action: 'reply' },
      sendReply,
    );
  }

  return sendReply();
}

function readFeedbackInfo(feedbackPath, fsImpl, excerptChars = DEFAULT_FEEDBACK_EXCERPT_CHARS) {
  if (!feedbackPath || !fsImpl.existsSync(feedbackPath)) {
    return { exists: false, path: feedbackPath || '', excerpt: '' };
  }
  let content;
  try {
    content = String(fsImpl.readFileSync(feedbackPath, 'utf8') ?? '').replace(/^\uFEFF/, '');
  } catch {
    return { exists: false, path: feedbackPath, excerpt: '' };
  }
  let updatedAt = '';
  try {
    updatedAt = fsImpl.statSync(feedbackPath).mtime.toISOString();
  } catch {
    // Optional stat
  }
  return {
    exists: true,
    path: feedbackPath,
    length: content.length,
    excerpt: content.slice(0, excerptChars),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function reconcileTaskWithFeedback(task, store, fsImpl) {
  if (!task || task.status !== 'running' || !task.feedback_path) {
    return task;
  }
  try {
    if (!fsImpl.existsSync(task.feedback_path)) {
      return task;
    }
    const raw = String(fsImpl.readFileSync(task.feedback_path, 'utf8') ?? '');
    if (!raw.trim()) {
      return task;
    }
    const parsed = parseTaskDocument(raw);
    const explicitStatus = String(parsed.meta?.status || '').trim().toLowerCase();
    if (explicitStatus === 'running' || explicitStatus === 'ready' || explicitStatus === 'received') {
      return task;
    }
    const fbStatus =
      explicitStatus === 'blocked' || explicitStatus === 'failed' ? explicitStatus : 'done';

    let updatedHash = '';
    if (task.file_path && !/\.gdoc$/i.test(task.file_path)) {
      try {
        const synced = syncTaskFileFrontmatter(task.file_path, { status: fbStatus }, fsImpl);
        if (synced) {
          updatedHash = synced;
        }
      } catch {
        // Best-effort task file frontmatter sync
      }
    }

    return store.upsertTask({
      task_id: task.task_id,
      status: fbStatus,
      completed_at: task.completed_at || new Date().toISOString(),
      ...(updatedHash ? { sha256: updatedHash } : {}),
    });
  } catch {
    return task;
  }
}

/**
 * Query status, conversation metadata, and feedback excerpt for one task or all tracked tasks.
 */
export async function getTaskStatus(taskId, deps = {}) {
  const {
    cfg,
    forwardDeps,
    store,
    fsImpl,
    getConversationMetadataFn,
  } = resolveDependencies(deps);

  const trimmedId = typeof taskId === 'string' ? taskId.trim() : '';
  if (trimmedId) {
    const rawTask = store.getTask(trimmedId);
    if (!rawTask) {
      return {
        found: false,
        taskId: trimmedId,
        task: null,
        metadata: null,
        feedback: { exists: false, path: '', excerpt: '' },
      };
    }

    const task = reconcileTaskWithFeedback(rawTask, store, fsImpl);

    let metadata = null;
    if (task.conversation_id && (task.actual_runner || task.runner || 'agy') === 'agy') {
      try {
        metadata = await getConversationMetadataFn(task.conversation_id, forwardDeps);
      } catch {
        metadata = null;
      }
    }

    const feedback = readFeedbackInfo(task.feedback_path, fsImpl);
    return {
      found: true,
      taskId: task.task_id,
      handoffId: task.handoff_id || task.task_id,
      status: task.status || '',
      runner: task.actual_runner || task.runner || 'agy',
      actualModel: task.actual_model || '',
      verdict: task.verdict || '',
      workspace: task.workspace || '',
      project: task.project || '',
      source: task.source || '',
      conversationId: task.conversation_id || '',
      feedbackPath: task.feedback_path || '',
      taskFilePath: task.file_path || '',
      task,
      metadata,
      feedback,
    };
  }

  const state = store.load();
  const tasks = Object.values(state.tasks || {})
    .map((task) => reconcileTaskWithFeedback(task, store, fsImpl))
    .sort((a, b) => String(b?.updated_at || '').localeCompare(String(a?.updated_at || '')))
    .map((task) => ({
      taskId: task.task_id,
      handoffId: task.handoff_id || task.task_id,
      status: task.status || '',
      runner: task.actual_runner || task.runner || 'agy',
      workspace: task.workspace || '',
      project: task.project || '',
      source: task.source || '',
      conversationId: task.conversation_id || '',
      feedbackPath: task.feedback_path || '',
      feedbackExists: Boolean(task.feedback_path && fsImpl.existsSync(task.feedback_path)),
      updatedAt: task.updated_at || '',
    }));

  const counts = {
    total: tasks.length,
    ready: 0,
    received: 0,
    running: 0,
    reviewing: 0,
    done: 0,
    failed: 0,
    blocked: 0,
  };
  for (const t of tasks) {
    if (Object.hasOwn(counts, t.status)) {
      counts[t.status] += 1;
    }
  }

  return {
    stateDir: cfg.stateDir,
    counts,
    tasks,
  };
}
