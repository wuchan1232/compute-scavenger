import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.mjs';
import { dispatchTask, dispatchToHub } from './dispatcher.mjs';
import { parseTaskDocument, updateFrontmatter } from './frontmatter.mjs';
import { resolveGdocToMarkdown } from './gdoc-resolver.mjs';
import { isLocalRunner, normalizeHandoffMeta } from './protocol.mjs';
import { createStateStore, sha256 } from './state.mjs';

const IGNORED_TOP_DIRS = new Set(['_inbox', '_protocol', '_processed', '_drafts', 'feedback']);
const GDOC_AUTH_ERROR_RE =
  /(?:no credentials found|auth\s+login|\b401\b|unauthenticated|unauthorized|not authenticated|login required|invalid_grant|token.*expired)/i;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const activePidFiles = new Set();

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

function isHiddenOrTempName(name) {
  if (!name) {
    return true;
  }
  const lower = name.toLowerCase();
  return name.startsWith('.') || name.startsWith('~') || lower.endsWith('.tmp');
}

function normalizePathKey(filePath) {
  return path.resolve(filePath).toLowerCase();
}

function isPidAlive(pid) {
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

function isGdocAuthError(err) {
  const text = [err?.message, err?.stderr, err?.stdout].filter(Boolean).join('\n');
  return GDOC_AUTH_ERROR_RE.test(text);
}

function resolveUniquePath(dir, fileName, fsImpl) {
  const initial = path.join(dir, fileName);
  if (!fsImpl.existsSync(initial)) {
    return initial;
  }
  const ext = path.extname(fileName);
  const stem = path.basename(fileName, ext);
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  for (let i = 0; i < 8; i += 1) {
    const rand = crypto.randomBytes(2).toString('hex');
    const candidate = path.join(dir, `${stem}-${stamp}-${rand}${ext}`);
    if (!fsImpl.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(dir, `${stem}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${ext}`);
}

function moveFileSafe(srcPath, destPath, fsImpl, { allowCopyFallback = true } = {}) {
  fsImpl.mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    fsImpl.renameSync(srcPath, destPath);
    return;
  } catch (err) {
    if (err?.code === 'EXDEV' && allowCopyFallback) {
      const content = fsImpl.readFileSync(srcPath, 'utf8');
      fsImpl.writeFileSync(destPath, content, 'utf8');
      try {
        fsImpl.unlinkSync(srcPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') {
          removeFileBestEffort(destPath, fsImpl);
          throw unlinkErr;
        }
      }
      return;
    }
    throw err;
  }
}

function removeFileBestEffort(filePath, fsImpl) {
  if (!filePath) {
    return;
  }
  try {
    fsImpl.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors for transient staging files
  }
}

function safeReadDir(dirPath, fsImpl) {
  try {
    return fsImpl.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || TRANSIENT_FS_CODES.has(err?.code)) {
      return [];
    }
    throw err;
  }
}

function isDirectoryEntry(parentDir, entry, fsImpl) {
  if (entry?.isDirectory?.()) {
    return true;
  }
  if (entry?.isFile?.()) {
    return false;
  }
  try {
    return fsImpl.statSync(path.join(parentDir, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

function isFileEntry(parentDir, entry, fsImpl) {
  if (entry?.isFile?.()) {
    return true;
  }
  if (entry?.isDirectory?.()) {
    return false;
  }
  try {
    return fsImpl.statSync(path.join(parentDir, entry.name)).isFile();
  } catch {
    return false;
  }
}

function buildGdocAuthFallbackPrompt({ docName, gdocPath, defaultWorkspace, defaultWorkspaceRoot, useHub = false }) {
  const routingLine = useHub
    ? `3. Inspect whether the pulled Markdown defines a YAML frontmatter \`workspace\` (or \`project\`); otherwise match an existing project under ${defaultWorkspaceRoot || '<WORKSPACE_ROOT>'} (see \`PROJECTS.md\` and \`CONTEXT.md\`) or create a new project folder, then dispatch the concrete task to that target workspace via \`agy-bridge dispatch -w "<target>" --handoff\`.`
    : `3. Check whether the pulled Markdown defines a YAML frontmatter \`workspace\` (or \`project\`); if so, operate strictly in that target workspace, otherwise use ${defaultWorkspace}.`;
  return [
    `A Google Doc task "${docName}" was submitted to _inbox (${gdocPath}; stub archived to _inbox/_processed/ upon dispatch).`,
    'Standalone gdrive.cmd outside Antigravity sessions does not have OAuth credentials, so pull and execute this Google Doc inside your authenticated Agy session:',
    `1. Run \`gdrive readonly search --json --name-contains "${docName}"\` to locate the exact \`application/vnd.google-apps.document\` file ID for "${docName}".`,
    '2. Run `gdocs readonly pull <fileId> <local-temp.md>` to download the full Markdown task specification.',
    routingLine,
    '4. Read target workspace `AGENTS.md` and `GEMINI.md` if present, complete (or dispatch via Hub) the task, verify results, and write the completion report to Feedback Path.',
  ].join('\n');
}

function shouldIgnoreWatchFilename(filename) {
  if (!filename) {
    return false;
  }
  const normalized = String(filename).replace(/\//g, '\\');
  const segments = normalized.split('\\').filter(Boolean);
  if (segments.length === 0) {
    return true;
  }
  const baseName = segments[segments.length - 1];
  if (isHiddenOrTempName(baseName)) {
    return true;
  }
  const ext = path.extname(baseName).toLowerCase();
  if (ext !== '.md' && ext !== '.gdoc') {
    return true;
  }
  for (const seg of segments.slice(0, -1)) {
    const lower = seg.toLowerCase();
    if (
      lower === '_protocol' ||
      lower === '_drafts' ||
      lower === 'feedback' ||
      lower === '_processed' ||
      seg.startsWith('.')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Create a Google Drive Handoff Watcher covering `<project>/tasks/*.md`, `_inbox/*.md`, and `_inbox/*.gdoc`.
 * @param {object} [opts]
 * @returns {{ scanOnce: () => Promise<Array>, start: () => Promise<void>, stop: () => Promise<void>, isPaused: () => boolean }}
 */
export function createWatcher(opts = {}) {
  const baseCfg = getConfig(opts.env);
  const rawCfg = opts.config || {};
  const cfg = {
    ...baseCfg,
    ...rawCfg,
    hubWorkspace:
      opts.config && !Object.hasOwn(rawCfg, 'hubWorkspace') && !opts.env?.AGY_BRIDGE_HUB_WORKSPACE
        ? ''
        : String(rawCfg.hubWorkspace ?? baseCfg.hubWorkspace ?? '').trim(),
    debounceMs:
      Number.isFinite(Number(rawCfg.debounceMs)) && Number(rawCfg.debounceMs) >= 0
        ? Number(rawCfg.debounceMs)
        : baseCfg.debounceMs,
    pollIntervalMs:
      Number.isFinite(Number(rawCfg.pollIntervalMs)) && Number(rawCfg.pollIntervalMs) > 0
        ? Number(rawCfg.pollIntervalMs)
        : baseCfg.pollIntervalMs,
  };

  const fsImpl = opts.fs ?? fs;
  const store = opts.stateStore ?? createStateStore(cfg.stateDir);
  const dispatchTaskFn = opts.dispatchTask ?? dispatchTask;
  const dispatchToHubFn = opts.dispatchToHub ?? (opts.dispatchTask ? null : dispatchToHub);
  const resolveGdocFn = opts.resolveGdocToMarkdown ?? resolveGdocToMarkdown;
  const orchestrator = opts.orchestrator ?? null;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const logger = typeof opts.logger === 'function' ? opts.logger : (...args) => console.error(...args);
  const forwardDeps = { ...opts, config: cfg, fs: fsImpl, stateStore: store, ...(orchestrator ? { orchestrator } : {}) };

  const pidFilePath = path.resolve(cfg.stateDir, 'watch.pid');
  const pausedFilePath = path.resolve(cfg.stateDir, 'watcher.paused');
  const inboxDir = path.resolve(cfg.handoffRoot, '_inbox');
  const inboxProcessedDir = path.resolve(inboxDir, '_processed');

  let running = false;
  let ownsPidFile = false;
  let fsWatcher = null;
  let pollTimer = null;
  let activeScanPromise = null;
  let rescanQueued = false;
  const debounceTimers = new Map();
  const failureBackoff = new Map();

  function shouldSkipBackoff(key, now = nowFn()) {
    const entry = failureBackoff.get(key);
    if (!entry) {
      return false;
    }
    return now < entry.nextRetryAt;
  }

  function recordFailureBackoff(key, now = nowFn()) {
    const prev = failureBackoff.get(key);
    const count = (prev?.count || 0) + 1;
    const delayMs = Math.min(60_000, 5_000 * (2 ** (count - 1)));
    failureBackoff.set(key, { count, nextRetryAt: now + delayMs });
  }

  function clearFailureBackoff(key) {
    failureBackoff.delete(key);
  }

  function isPaused() {
    try {
      return fsImpl.existsSync(pausedFilePath);
    } catch {
      return false;
    }
  }

  function isDebouncingPath(filePath) {
    return debounceTimers.has(normalizePathKey(filePath));
  }

  function resolveWorkspaceAndProject(meta, fallbackProject) {
    const rawWs = typeof meta?.workspace === 'string' ? meta.workspace.trim() : '';
    const rawProject = typeof meta?.project === 'string' ? meta.project.trim() : '';
    if (!rawWs && !rawProject && cfg.hubWorkspace) {
      const hubWs = path.resolve(cfg.hubWorkspace);
      return {
        workspace: hubWs,
        project: path.basename(hubWs) || '任务发派区',
        routeViaHub: true,
      };
    }
    const projectFallback = rawProject || fallbackProject || '_inbox-tasks';
    const workspace = rawWs
      ? path.resolve(rawWs)
      : path.join(cfg.defaultWorkspaceRoot, projectFallback);
    const project = rawProject || (rawWs ? path.basename(workspace) : projectFallback) || '_inbox-tasks';
    return { workspace, project, routeViaHub: false };
  }

  async function executeAndRecordDispatch(dispatchInput, metaInfo) {
    try {
      const dispatcherFn = dispatchInput.hub && dispatchToHubFn ? dispatchToHubFn : dispatchTaskFn;
      const result = await dispatcherFn(dispatchInput, forwardDeps);
      return {
        taskId: result?.taskId || dispatchInput.taskId,
        status: result?.status || 'running',
        source: dispatchInput.source,
        workspace: dispatchInput.workspace,
        project: dispatchInput.project,
        filePath: dispatchInput.taskFilePath || metaInfo.originPath,
        originPath: metaInfo.originPath,
        kind: metaInfo.kind,
        conversationId: result?.conversationId || '',
        feedbackPath: result?.feedbackPath || '',
      };
    } catch (err) {
      const errorMessage = err?.message || String(err);
      try {
        store.upsertTask({
          task_id: dispatchInput.taskId,
          status: 'failed',
          error: errorMessage,
        });
      } catch {
        // Best-effort state failure update
      }
      logger(`[watcher] Failed dispatching ${dispatchInput.taskId}: ${errorMessage}`);
      return {
        taskId: dispatchInput.taskId,
        status: 'failed',
        source: dispatchInput.source,
        workspace: dispatchInput.workspace,
        project: dispatchInput.project,
        filePath: dispatchInput.taskFilePath || metaInfo.originPath,
        originPath: metaInfo.originPath,
        kind: metaInfo.kind,
        conversationId: '',
        feedbackPath: '',
        error: errorMessage,
      };
    }
  }

  async function prepareProjectTaskJob(filePath, projectName, claimedWorkspaces = new Set()) {
    const resolvedPath = path.resolve(filePath);
    if (isDebouncingPath(resolvedPath)) {
      return null;
    }

    let raw;
    try {
      raw = fsImpl.readFileSync(resolvedPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT' || TRANSIENT_FS_CODES.has(err?.code)) {
        return null;
      }
      throw err;
    }

    const parsed = parseTaskDocument(raw);
    if (!parsed.hasFrontmatter) {
      return null;
    }

    const status = String(parsed.meta.status || '').trim().toLowerCase();
    if (status !== 'ready') {
      return null;
    }

    const { workspace, project } = resolveWorkspaceAndProject(parsed.meta, projectName);
    const taskId = (parsed.meta.task_id || '').trim() || generateTaskId(project);
    const norm = normalizeHandoffMeta(parsed.meta, { taskId, source: 'gemini' });

    // Never claim tasks addressed to external or unsupported runners
    if (!isLocalRunner(norm.runner)) {
      return null;
    }

    // Per-workspace full-lifecycle serialization: keep ready task queued while an active chain owns this workspace
    const wsKey = normalizePathKey(workspace);
    if (claimedWorkspaces.has(wsKey) || store.hasActiveWorkspaceChain(workspace)) {
      return null;
    }

    const contentHash = sha256(raw);
    if (store.isAlreadyProcessed(resolvedPath, contentHash)) {
      return null;
    }

    const backoffKey = `${normalizePathKey(resolvedPath)}:${contentHash}`;
    if (shouldSkipBackoff(backoffKey, nowFn())) {
      return null;
    }

    claimedWorkspaces.add(wsKey);

    const title = (parsed.meta.title || '').trim() || path.basename(resolvedPath, '.md');
    const source = norm.drafter;
    const model = norm.expected_model;
    const conversationId = (parsed.meta.conversation_id || '').trim();
    const feedbackPath = (parsed.meta.feedback_path || '').trim();
    const prompt = parsed.body.trim() || title;

    store.upsertTask({
      task_id: taskId,
      handoff_id: norm.handoff_id,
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
      file_path: resolvedPath,
      model,
      expected_model: model,
      conversation_id: conversationId,
      sha256: contentHash,
    });

    return async () => {
      const outcome = await executeAndRecordDispatch(
        {
          taskId,
          handoffId: norm.handoff_id,
          title,
          prompt,
          workspace,
          project,
          source,
          drafter: norm.drafter,
          approvedBy: norm.approved_by,
          runner: norm.runner,
          model,
          expectedModel: model,
          mode: norm.mode,
          autoReview: norm.auto_review,
          reviewRunner: norm.review_runner,
          reviewModel: norm.review_model,
          maxAutoFixRounds: norm.max_auto_fix_rounds,
          attachments: norm.attachments,
          conversationId,
          feedbackPath,
          taskFilePath: resolvedPath,
        },
        { originPath: resolvedPath, kind: 'task' },
      );
      if (outcome.status === 'failed') {
        recordFailureBackoff(backoffKey, nowFn());
      } else {
        clearFailureBackoff(backoffKey);
      }
      return outcome;
    };
  }

  async function prepareInboxMarkdownJob(inboxFilePath, claimedWorkspaces = new Set()) {
    const resolvedInbox = path.resolve(inboxFilePath);
    if (isDebouncingPath(resolvedInbox)) {
      return null;
    }

    let raw;
    try {
      raw = fsImpl.readFileSync(resolvedInbox, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return null;
      }
      if (TRANSIENT_FS_CODES.has(err?.code)) {
        const errorMessage = err?.message || String(err);
        const readBackoffKey = `${normalizePathKey(resolvedInbox)}:read`;
        if (shouldSkipBackoff(readBackoffKey, nowFn())) {
          return null;
        }
        recordFailureBackoff(readBackoffKey, nowFn());
        logger(`[watcher] Failed reading _inbox markdown ${resolvedInbox}: ${errorMessage}`);
        return async () => ({
          taskId: '',
          status: 'failed',
          source: 'gemini',
          workspace: path.join(cfg.defaultWorkspaceRoot, '_inbox-tasks'),
          project: '_inbox-tasks',
          filePath: resolvedInbox,
          originPath: resolvedInbox,
          kind: 'inbox-md',
          conversationId: '',
          feedbackPath: '',
          error: errorMessage,
        });
      }
      throw err;
    }

    const rawHash = sha256(raw);
    const backoffKey = `${normalizePathKey(resolvedInbox)}:${rawHash}`;
    if (shouldSkipBackoff(backoffKey, nowFn())) {
      return null;
    }

    const parsed = parseTaskDocument(raw);
    if (parsed.hasFrontmatter && parsed.meta.status) {
      const explicitStatus = parsed.meta.status.trim().toLowerCase();
      if (explicitStatus && explicitStatus !== 'ready') {
        return null;
      }
    }

    const { workspace, project, routeViaHub } = resolveWorkspaceAndProject(parsed.meta, '_inbox-tasks');
    const taskId = (parsed.meta.task_id || '').trim() || generateTaskId(project);
    const norm = normalizeHandoffMeta(parsed.meta, { taskId, source: 'gemini', hub: routeViaHub });

    // Leave runner: external (or unsupported runner) untouched in _inbox/
    if (!isLocalRunner(norm.runner)) {
      return null;
    }

    const wsKey = normalizePathKey(workspace);
    if (!routeViaHub && (claimedWorkspaces.has(wsKey) || store.hasActiveWorkspaceChain(workspace))) {
      return null;
    }

    const title = (parsed.meta.title || '').trim() || path.basename(resolvedInbox, '.md');
    const source = norm.drafter;
    const model = norm.expected_model;
    const conversationId = (parsed.meta.conversation_id || '').trim();
    const feedbackPath = (parsed.meta.feedback_path || '').trim();
    const prompt = parsed.body.trim() || (parsed.meta.title || '').trim();
    if (!prompt) {
      return null;
    }

    if (!routeViaHub) {
      claimedWorkspaces.add(wsKey);
    }

    const targetTasksDir = path.join(cfg.handoffRoot, project, 'tasks');
    fsImpl.mkdirSync(targetTasksDir, { recursive: true });
    const archivedPath = path.resolve(
      resolveUniquePath(targetTasksDir, path.basename(resolvedInbox), fsImpl),
    );

    const patch = {
      handoff_id: norm.handoff_id,
      task_id: taskId,
      title,
      status: 'ready',
      drafter: norm.drafter,
      source,
      approved_by: norm.approved_by,
      runner: norm.runner,
      mode: norm.mode,
      auto_review: String(norm.auto_review),
      max_auto_fix_rounds: String(norm.max_auto_fix_rounds),
      workspace,
      project,
    };
    if (model) {
      patch.model = model;
      patch.expected_model = model;
    }
    if (norm.review_runner) {
      patch.review_runner = norm.review_runner;
    }
    if (norm.review_model) {
      patch.review_model = norm.review_model;
    }
    if (norm.attachments) {
      patch.attachments = norm.attachments;
    }
    if (conversationId) {
      patch.conversation_id = conversationId;
    }
    if (feedbackPath) {
      patch.feedback_path = feedbackPath;
    }

    const archivedContent = updateFrontmatter(raw, patch);
    const archivedHash = sha256(archivedContent);

    try {
      moveFileSafe(resolvedInbox, archivedPath, fsImpl, { allowCopyFallback: true });
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return null;
      }
      const errorMessage = err?.message || String(err);
      recordFailureBackoff(backoffKey, nowFn());
      logger(`[watcher] Failed moving _inbox markdown ${resolvedInbox}: ${errorMessage}`);
      return async () => ({
        taskId,
        status: 'failed',
        source,
        workspace,
        project,
        filePath: resolvedInbox,
        originPath: resolvedInbox,
        kind: 'inbox-md',
        conversationId: '',
        feedbackPath: '',
        error: errorMessage,
      });
    }

    try {
      fsImpl.writeFileSync(archivedPath, archivedContent, 'utf8');
      store.upsertTask({
        task_id: taskId,
        title,
        status: 'ready',
        source,
        workspace,
        project,
        feedback_path: feedbackPath,
        file_path: archivedPath,
        model,
        conversation_id: conversationId,
        sha256: archivedHash,
      });
    } catch (persistErr) {
      try {
        if (fsImpl.existsSync(resolvedInbox)) {
          removeFileBestEffort(archivedPath, fsImpl);
        } else if (fsImpl.existsSync(archivedPath)) {
          moveFileSafe(archivedPath, resolvedInbox, fsImpl, { allowCopyFallback: true });
        }
      } catch {
        // Best-effort rollback to _inbox
      }
      const errorMessage = persistErr?.message || String(persistErr);
      recordFailureBackoff(backoffKey, nowFn());
      logger(`[watcher] Failed archiving _inbox markdown ${archivedPath}: ${errorMessage}`);
      return async () => ({
        taskId,
        status: 'failed',
        reason: errorMessage,
        source,
        workspace,
        project,
        filePath: resolvedInbox,
        originPath: resolvedInbox,
        kind: 'inbox-md',
        conversationId: '',
        feedbackPath: '',
        error: errorMessage,
      });
    }

    const archivedBackoffKey = `${normalizePathKey(archivedPath)}:${archivedHash}`;
    return async () => {
      const outcome = await executeAndRecordDispatch(
        {
          taskId,
          handoffId: norm.handoff_id,
          title,
          prompt,
          workspace,
          project,
          source,
          drafter: norm.drafter,
          approvedBy: norm.approved_by,
          runner: norm.runner,
          model,
          expectedModel: model,
          mode: norm.mode,
          autoReview: norm.auto_review,
          reviewRunner: norm.review_runner,
          reviewModel: norm.review_model,
          maxAutoFixRounds: norm.max_auto_fix_rounds,
          attachments: norm.attachments,
          conversationId,
          feedbackPath,
          taskFilePath: archivedPath,
          ...(routeViaHub ? { hub: true, originNote: `_inbox/${path.basename(resolvedInbox)}` } : {}),
        },
        { originPath: resolvedInbox, kind: 'inbox-md' },
      );
      if (outcome.status === 'failed') {
        recordFailureBackoff(backoffKey, nowFn());
        recordFailureBackoff(archivedBackoffKey, nowFn());
      } else {
        clearFailureBackoff(backoffKey);
        clearFailureBackoff(archivedBackoffKey);
      }
      return outcome;
    };
  }

  function computeGdocStubSignature(gdocPath) {
    const stat = fsImpl.statSync(gdocPath);
    return sha256(
      JSON.stringify({
        name: path.basename(gdocPath),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      }),
    );
  }

  function moveGdocStubToProcessed(gdocPath) {
    const processedPath = path.resolve(
      resolveUniquePath(inboxProcessedDir, path.basename(gdocPath), fsImpl),
    );
    moveFileSafe(gdocPath, processedPath, fsImpl, { allowCopyFallback: false });
    return processedPath;
  }

  async function prepareInboxGdocJob(gdocPath) {
    const resolvedGdoc = path.resolve(gdocPath);
    if (isDebouncingPath(resolvedGdoc)) {
      return null;
    }

    const docName = path.basename(resolvedGdoc, path.extname(resolvedGdoc)).trim();
    if (!docName) {
      return null;
    }

    let stubSignature;
    try {
      stubSignature = computeGdocStubSignature(resolvedGdoc);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return null;
      }
      throw err;
    }

    if (store.isAlreadyProcessed(resolvedGdoc, stubSignature)) {
      try {
        if (fsImpl.existsSync(resolvedGdoc)) {
          moveGdocStubToProcessed(resolvedGdoc);
        }
      } catch {
        // Best-effort cleanup of duplicate stub
      }
      return null;
    }

    const backoffKey = `${normalizePathKey(resolvedGdoc)}:${stubSignature}`;
    if (shouldSkipBackoff(backoffKey, nowFn())) {
      return null;
    }

    const stagingDir = path.join(cfg.stateDir, 'staging');
    const stagingMdPath = path.join(
      stagingDir,
      `${slugify(docName)}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}.md`,
    );

    try {
      const resolved = await resolveGdocFn(resolvedGdoc, stagingMdPath, forwardDeps);
      const rawMd = String(resolved?.content ?? '');
      const parsed = parseTaskDocument(rawMd);

      if (parsed.hasFrontmatter && parsed.meta.status) {
        const explicitStatus = parsed.meta.status.trim().toLowerCase();
        if (explicitStatus && explicitStatus !== 'ready') {
          removeFileBestEffort(stagingMdPath, fsImpl);
          moveGdocStubToProcessed(resolvedGdoc);
          return null;
        }
      }

      const { workspace, project, routeViaHub } = resolveWorkspaceAndProject(parsed.meta, '_inbox-tasks');
      const taskId = (parsed.meta.task_id || '').trim() || generateTaskId(project);
      const title = (parsed.meta.title || '').trim() || docName;
      const source = (parsed.meta.source || '').trim() || 'gemini';
      const model = (parsed.meta.model || '').trim();
      const conversationId = (parsed.meta.conversation_id || '').trim();
      const feedbackPath = (parsed.meta.feedback_path || '').trim();
      const prompt = parsed.body.trim() || title;

      const targetTasksDir = path.join(cfg.handoffRoot, project, 'tasks');
      fsImpl.mkdirSync(targetTasksDir, { recursive: true });
      const archivedMdPath = path.resolve(
        resolveUniquePath(targetTasksDir, `${docName}.md`, fsImpl),
      );

      const patch = {
        task_id: taskId,
        title,
        status: 'ready',
        source,
        workspace,
        project,
      };
      if (resolved?.docId) {
        patch.gdoc_id = resolved.docId;
      }
      if (model) {
        patch.model = model;
      }
      if (conversationId) {
        patch.conversation_id = conversationId;
      }
      if (feedbackPath) {
        patch.feedback_path = feedbackPath;
      }

      const archivedContent = updateFrontmatter(rawMd, patch);
      const archivedHash = sha256(archivedContent);

      // Move .gdoc stub out of _inbox/ BEFORE creating archivedMdPath or recording state so transient EBUSY/EPERM leaves no deadlocked task file.
      let processedGdocPath = '';
      try {
        processedGdocPath = moveGdocStubToProcessed(resolvedGdoc);
      } catch (moveErr) {
        removeFileBestEffort(stagingMdPath, fsImpl);
        const errorMessage = moveErr?.message || String(moveErr);
        recordFailureBackoff(backoffKey, nowFn());
        logger(`[watcher] Failed moving .gdoc stub ${resolvedGdoc}: ${errorMessage}`);
        return async () => ({
          taskId,
          status: 'failed',
          source,
          workspace,
          project,
          filePath: resolvedGdoc,
          originPath: resolvedGdoc,
          kind: 'inbox-gdoc',
          conversationId: '',
          feedbackPath: '',
          error: errorMessage,
        });
      }

      try {
        fsImpl.writeFileSync(archivedMdPath, archivedContent, 'utf8');
      } catch (writeErr) {
        removeFileBestEffort(archivedMdPath, fsImpl);
        try {
          if (processedGdocPath && fsImpl.existsSync(processedGdocPath)) {
            moveFileSafe(processedGdocPath, resolvedGdoc, fsImpl, { allowCopyFallback: false });
          }
        } catch {
          // Best-effort rollback of .gdoc stub
        }
        removeFileBestEffort(stagingMdPath, fsImpl);
        const errorMessage = writeErr?.message || String(writeErr);
        recordFailureBackoff(backoffKey, nowFn());
        logger(`[watcher] Failed writing archived .md ${archivedMdPath}: ${errorMessage}`);
        return async () => ({
          taskId,
          status: 'failed',
          source,
          workspace,
          project,
          filePath: resolvedGdoc,
          originPath: resolvedGdoc,
          kind: 'inbox-gdoc',
          conversationId: '',
          feedbackPath: '',
          error: errorMessage,
        });
      }

      removeFileBestEffort(stagingMdPath, fsImpl);

      store.upsertTask({
        task_id: taskId,
        title,
        status: 'ready',
        source,
        workspace,
        project,
        feedback_path: feedbackPath,
        file_path: archivedMdPath,
        model,
        conversation_id: conversationId,
        sha256: archivedHash,
      });

      const archivedBackoffKey = `${normalizePathKey(archivedMdPath)}:${archivedHash}`;
      return async () => {
        const outcome = await executeAndRecordDispatch(
          {
            taskId,
            title,
            prompt,
            workspace,
            project,
            source,
            model,
            conversationId,
            feedbackPath,
            taskFilePath: archivedMdPath,
            ...(routeViaHub ? { hub: true, originNote: `_inbox/${path.basename(resolvedGdoc)}` } : {}),
          },
          { originPath: resolvedGdoc, kind: 'inbox-gdoc' },
        );
        if (outcome.status === 'failed') {
          recordFailureBackoff(backoffKey, nowFn());
          recordFailureBackoff(archivedBackoffKey, nowFn());
        } else {
          clearFailureBackoff(backoffKey);
          clearFailureBackoff(archivedBackoffKey);
        }
        return outcome;
      };
    } catch (err) {
      removeFileBestEffort(stagingMdPath, fsImpl);

      if (!isGdocAuthError(err)) {
        const errorMessage = err?.message || String(err);
        recordFailureBackoff(backoffKey, nowFn());
        logger(`[watcher] Failed resolving .gdoc ${resolvedGdoc}: ${errorMessage}`);
        return async () => ({
          taskId: '',
          status: 'failed',
          source: 'gemini',
          workspace: path.join(cfg.defaultWorkspaceRoot, '_inbox-tasks'),
          project: '_inbox-tasks',
          filePath: resolvedGdoc,
          originPath: resolvedGdoc,
          kind: 'inbox-gdoc',
          conversationId: '',
          feedbackPath: '',
          error: errorMessage,
        });
      }

      const useHub = Boolean(cfg.hubWorkspace);
      const workspace = useHub
        ? path.resolve(cfg.hubWorkspace)
        : path.join(cfg.defaultWorkspaceRoot, '_inbox-tasks');
      const project = useHub ? path.basename(workspace) || '任务发派区' : '_inbox-tasks';
      const taskId = `${slugify(docName)}-${stubSignature.slice(0, 8)}`;
      const prompt = buildGdocAuthFallbackPrompt({
        docName,
        gdocPath: resolvedGdoc,
        defaultWorkspace: workspace,
        defaultWorkspaceRoot: cfg.defaultWorkspaceRoot,
        useHub,
      });

      return async () => {
        const outcome = await executeAndRecordDispatch(
          {
            taskId,
            title: docName,
            prompt,
            workspace,
            project,
            source: 'gemini',
            taskFilePath: '',
            ...(useHub ? { hub: true, originNote: `_inbox/${path.basename(resolvedGdoc)}` } : {}),
          },
          { originPath: resolvedGdoc, kind: 'inbox-gdoc-fallback' },
        );

        if (outcome.status === 'failed') {
          recordFailureBackoff(backoffKey, nowFn());
          return outcome;
        }

        try {
          if (fsImpl.existsSync(resolvedGdoc)) {
            moveGdocStubToProcessed(resolvedGdoc);
          }
        } catch (moveErr) {
          const errorMessage = moveErr?.message || String(moveErr);
          recordFailureBackoff(backoffKey, nowFn());
          logger(`[watcher] Failed moving .gdoc stub after fallback dispatch ${resolvedGdoc}: ${errorMessage}`);
          return {
            ...outcome,
            status: 'failed',
            error: errorMessage,
          };
        }

        clearFailureBackoff(backoffKey);

        store.upsertTask({
          task_id: taskId,
          title: docName,
          status: outcome.status || 'running',
          source: 'gemini',
          workspace,
          project,
          file_path: resolvedGdoc,
          sha256: stubSignature,
          conversation_id: outcome.conversationId || '',
          feedback_path: outcome.feedbackPath || '',
        });

        return {
          ...outcome,
          filePath: resolvedGdoc,
        };
      };
    }
  }

  async function runScanInternal() {
    if (isPaused()) {
      return [];
    }
    try {
      if (!fsImpl.existsSync(cfg.handoffRoot)) {
        return [];
      }
    } catch {
      return [];
    }

    if (orchestrator && typeof orchestrator.reconcileAll === 'function') {
      try {
        await orchestrator.reconcileAll();
      } catch (reconcileErr) {
        logger(`[watcher] Orchestrator reconcile error: ${reconcileErr?.message || String(reconcileErr)}`);
      }
    }

    const jobs = [];
    const claimedWorkspaces = new Set();

    // 1. Scan _inbox/ for .md and .gdoc drops
    if (fsImpl.existsSync(inboxDir)) {
      const inboxEntries = safeReadDir(inboxDir, fsImpl);
      for (const entry of inboxEntries) {
        if (!entry?.name || isHiddenOrTempName(entry.name)) {
          continue;
        }
        if (!isFileEntry(inboxDir, entry, fsImpl)) {
          continue;
        }
        const fullPath = path.join(inboxDir, entry.name);
        const ext = path.extname(entry.name).toLowerCase();
        let job = null;
        if (ext === '.md') {
          job = await prepareInboxMarkdownJob(fullPath, claimedWorkspaces);
        } else if (ext === '.gdoc') {
          job = await prepareInboxGdocJob(fullPath);
        }
        if (job) {
          jobs.push(job);
        }
      }
    }

    // 2. Scan <handoffRoot>/<project>/tasks/*.md
    const topEntries = safeReadDir(cfg.handoffRoot, fsImpl);
    for (const entry of topEntries) {
      if (!entry?.name || isHiddenOrTempName(entry.name)) {
        continue;
      }
      if (IGNORED_TOP_DIRS.has(entry.name.toLowerCase())) {
        continue;
      }
      if (!isDirectoryEntry(cfg.handoffRoot, entry, fsImpl)) {
        continue;
      }
      const projectName = entry.name;
      const tasksDir = path.join(cfg.handoffRoot, projectName, 'tasks');
      if (!fsImpl.existsSync(tasksDir)) {
        continue;
      }

      const taskEntries = safeReadDir(tasksDir, fsImpl);
      for (const taskEntry of taskEntries) {
        if (!taskEntry?.name || isHiddenOrTempName(taskEntry.name)) {
          continue;
        }
        if (path.extname(taskEntry.name).toLowerCase() !== '.md') {
          continue;
        }
        if (!isFileEntry(tasksDir, taskEntry, fsImpl)) {
          continue;
        }
        const taskFilePath = path.join(tasksDir, taskEntry.name);
        const job = await prepareProjectTaskJob(taskFilePath, projectName, claimedWorkspaces);
        if (job) {
          jobs.push(job);
        }
      }
    }

    if (jobs.length === 0) {
      return [];
    }

    const settled = await Promise.allSettled(jobs.map((job) => job()));
    const results = [];
    for (const entry of settled) {
      if (entry.status === 'fulfilled' && entry.value) {
        results.push(entry.value);
      } else if (entry.status === 'rejected') {
        logger(`[watcher] Dispatch job rejected: ${entry.reason?.message || String(entry.reason)}`);
      }
    }
    return results;
  }

  async function scanOnce() {
    while (activeScanPromise) {
      await activeScanPromise;
    }
    const current = runScanInternal();
    activeScanPromise = current;
    try {
      return await current;
    } finally {
      if (activeScanPromise === current) {
        activeScanPromise = null;
      }
    }
  }

  function scheduleBackgroundScan() {
    if (!running) {
      return;
    }
    if (activeScanPromise) {
      rescanQueued = true;
      return;
    }
    const runLoop = async () => {
      try {
        await scanOnce();
      } catch (err) {
        logger(`[watcher] Scan error: ${err?.message || String(err)}`);
      }
      if (running && rescanQueued) {
        rescanQueued = false;
        void runLoop();
      }
    };
    void runLoop();
  }

  function closeFsWatcher() {
    if (fsWatcher) {
      try {
        fsWatcher.close();
      } catch {
        // Ignore close errors
      }
      fsWatcher = null;
    }
  }

  function handleWatchEvent(_eventType, filename) {
    if (!running || isPaused()) {
      return;
    }
    const fileStr = filename ? String(filename) : '';
    if (fileStr && shouldIgnoreWatchFilename(fileStr)) {
      return;
    }
    const key = fileStr ? normalizePathKey(path.resolve(cfg.handoffRoot, fileStr)) : '*';
    const existingTimer = debounceTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    const timer = setTimeout(() => {
      debounceTimers.delete(key);
      if (running) {
        scheduleBackgroundScan();
      }
    }, cfg.debounceMs);
    debounceTimers.set(key, timer);
  }

  function resolveWatchRoot() {
    try {
      if (typeof fsImpl.realpathSync?.native === 'function') {
        return fsImpl.realpathSync.native(cfg.handoffRoot);
      }
      if (typeof fsImpl.realpathSync === 'function') {
        return fsImpl.realpathSync(cfg.handoffRoot);
      }
    } catch {
      // Fall back to configured handoffRoot when realpath resolution fails
    }
    return cfg.handoffRoot;
  }

  function attachFsWatcher() {
    if (!running || fsWatcher) {
      return;
    }
    try {
      if (!fsImpl.existsSync(cfg.handoffRoot)) {
        return;
      }
      const watchRoot = resolveWatchRoot();
      const watcherInstance = fsImpl.watch(
        watchRoot,
        { recursive: true },
        handleWatchEvent,
      );
      watcherInstance.on('error', () => {
        closeFsWatcher();
      });
      fsWatcher = watcherInstance;
    } catch {
      closeFsWatcher();
    }
  }

  function acquirePidGuard() {
    const pidKey = normalizePathKey(pidFilePath);
    if (activePidFiles.has(pidKey)) {
      throw new Error(`Watcher already running (PID ${process.pid})`);
    }
    fsImpl.mkdirSync(path.dirname(pidFilePath), { recursive: true });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = fsImpl.openSync(pidFilePath, 'wx');
        try {
          fsImpl.writeSync(fd, `${process.pid}\n`, 0, 'utf8');
        } finally {
          fsImpl.closeSync(fd);
        }
        activePidFiles.add(pidKey);
        ownsPidFile = true;
        return;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          throw err;
        }
        let existingPid = 0;
        try {
          existingPid = Number.parseInt(fsImpl.readFileSync(pidFilePath, 'utf8').trim(), 10);
        } catch (readErr) {
          if (readErr?.code === 'ENOENT') {
            continue;
          }
          throw readErr;
        }
        if (Number.isInteger(existingPid) && existingPid > 0 && isPidAlive(existingPid)) {
          throw new Error(`Watcher already running (PID ${existingPid})`);
        }
        try {
          fsImpl.unlinkSync(pidFilePath);
        } catch (unlinkErr) {
          if (unlinkErr?.code !== 'ENOENT') {
            throw unlinkErr;
          }
        }
      }
    }
    throw new Error(`Failed to acquire watcher PID guard: ${pidFilePath}`);
  }

  function releasePidGuard() {
    if (!ownsPidFile) {
      return;
    }
    ownsPidFile = false;
    activePidFiles.delete(normalizePathKey(pidFilePath));
    try {
      const content = fsImpl.readFileSync(pidFilePath, 'utf8').trim();
      const recordedPid = Number.parseInt(content, 10);
      if (recordedPid === process.pid) {
        fsImpl.unlinkSync(pidFilePath);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Ignore cleanup errors on exit
      }
    }
  }

  async function start() {
    if (running) {
      return;
    }
    acquirePidGuard();
    running = true;

    try {
      attachFsWatcher();
      pollTimer = setInterval(() => {
        if (!running) {
          return;
        }
        try {
          if (fsImpl.existsSync(cfg.handoffRoot)) {
            if (!fsWatcher) {
              attachFsWatcher();
            }
          } else if (fsWatcher) {
            closeFsWatcher();
          }
        } catch {
          closeFsWatcher();
        }
        scheduleBackgroundScan();
      }, cfg.pollIntervalMs);

      await scanOnce();
    } catch (err) {
      await stop();
      throw err;
    }
  }

  async function stop() {
    running = false;
    rescanQueued = false;

    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const timer of debounceTimers.values()) {
      clearTimeout(timer);
    }
    debounceTimers.clear();
    closeFsWatcher();

    if (activeScanPromise) {
      try {
        await activeScanPromise;
      } catch {
        // Ignore errors from in-flight scan during shutdown
      }
    }
    releasePidGuard();
  }

  return {
    scanOnce,
    start,
    stop,
    isPaused,
  };
}
