import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWatcher } from '../src/watcher.mjs';
import { parseTaskDocument } from '../src/frontmatter.mjs';
import { createStateStore } from '../src/state.mjs';

function makeTempEnv(t, { createHandoff = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-watcher-test-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const defaultWorkspaceRoot = path.join(root, 'workspaces');

  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(defaultWorkspaceRoot, { recursive: true });
  if (createHandoff) {
    fs.mkdirSync(handoffRoot, { recursive: true });
  }

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, handoffRoot, defaultWorkspaceRoot };
}

function makeForbiddenGdocFsProxy() {
  return {
    ...fs,
    readFileSync(targetPath, ...rest) {
      if (String(targetPath).toLowerCase().endsWith('.gdoc')) {
        throw new Error(`FORBIDDEN: must never call readFileSync on .gdoc (${targetPath})`);
      }
      return fs.readFileSync(targetPath, ...rest);
    },
  };
}

test('ignores legacy files without frontmatter, non-ready statuses, and _protocol/feedback/_processed dirs', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);

  const projectTasks = path.join(handoffRoot, 'Demo-Project', 'tasks');
  fs.mkdirSync(projectTasks, { recursive: true });

  // Legacy file without frontmatter (like existing 01-schema-and-table-rules.md)
  fs.writeFileSync(
    path.join(projectTasks, '01-schema-and-table-rules.md'),
    '# Legacy Task\n\nNo YAML frontmatter here.\n',
    'utf8',
  );

  // Project root file outside tasks/
  fs.writeFileSync(
    path.join(handoffRoot, 'Demo-Project', '00-upgrade-overview.md'),
    '---\nstatus: ready\n---\nShould not trigger outside tasks/.\n',
    'utf8',
  );

  // Non-ready statuses
  for (const status of ['draft', 'running', 'done', 'blocked', 'failed']) {
    fs.writeFileSync(
      path.join(projectTasks, `${status}-task.md`),
      `---\ntask_id: t-${status}\nstatus: ${status}\nworkspace: ${path.join(defaultWorkspaceRoot, 'Demo-Project')}\n---\nBody for ${status}\n`,
      'utf8',
    );
  }

  // Ignored top-level directories even if they contain tasks/*.md with status: ready
  for (const ignoredDir of ['_protocol', 'feedback', '_processed']) {
    const dir = path.join(handoffRoot, ignoredDir, 'tasks');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'ignored.md'),
      `---\ntask_id: ignored-${ignoredDir}\nstatus: ready\n---\nMust be ignored.\n`,
      'utf8',
    );
  }

  // Subdirectory inside tasks/ (e.g. tasks/_processed/old.md)
  const subProcessed = path.join(projectTasks, '_processed');
  fs.mkdirSync(subProcessed, { recursive: true });
  fs.writeFileSync(
    path.join(subProcessed, 'old.md'),
    '---\ntask_id: old-sub\nstatus: ready\n---\nShould not scan nested tasks/_processed.\n',
    'utf8',
  );

  const dispatched = [];
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    dispatchTask: async (input) => {
      dispatched.push(input);
      return { taskId: input.taskId || 'x', status: 'running', conversationId: 'c1', feedbackPath: '', taskFilePath: input.taskFilePath };
    },
  });

  const results = await watcher.scanOnce();
  assert.equal(results.length, 0);
  assert.equal(dispatched.length, 0);
});

test('dispatches ready task once and deduplicates subsequent scanOnce calls via state.json hash', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const projectDir = path.join(handoffRoot, 'Demo-Project');
  const tasksDir = path.join(projectDir, 'tasks');
  const targetWorkspace = path.join(defaultWorkspaceRoot, 'Demo-Project');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(targetWorkspace, { recursive: true });

  const taskFile = path.join(tasksDir, '05-new.md');
  const initialContent = [
    '---',
    'task_id: bn-05',
    'title: Implement new feature',
    'status: ready',
    'source: gemini',
    `workspace: ${targetWorkspace}`,
    'model: pro',
    'conversation_id: conv-prev-1',
    '---',
    '',
    'Build feature 05 and run unit tests.',
    '',
  ].join('\r\n');
  fs.writeFileSync(taskFile, initialContent, 'utf8');

  const dispatched = [];
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    // Intentionally mock dispatchTask without mutating taskFile to prove state.json hash deduplication works on its own
    dispatchTask: async (input) => {
      dispatched.push(input);
      return {
        taskId: input.taskId,
        status: 'running',
        conversationId: 'conv-prev-1',
        feedbackPath: path.join(projectDir, 'feedback', 'bn-05-result.md'),
        taskFilePath: input.taskFilePath,
      };
    },
  });

  const first = await watcher.scanOnce();
  assert.equal(first.length, 1);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].taskId, 'bn-05');
  assert.equal(dispatched[0].title, 'Implement new feature');
  assert.equal(dispatched[0].workspace, path.resolve(targetWorkspace));
  assert.equal(dispatched[0].project, 'Demo-Project');
  assert.equal(dispatched[0].source, 'gemini');
  assert.equal(dispatched[0].model, 'pro');
  assert.equal(dispatched[0].conversationId, 'conv-prev-1');
  assert.equal(dispatched[0].taskFilePath, path.resolve(taskFile));
  assert.match(dispatched[0].prompt, /Build feature 05 and run unit tests\./);

  // Second scan must skip because state.json already recorded file_path + sha256
  const second = await watcher.scanOnce();
  assert.equal(second.length, 0);
  assert.equal(dispatched.length, 1);

  // Modifying task file with status: ready changes hash -> dispatches updated content once
  const updatedContent = initialContent.replace('Build feature 05', 'Build feature 05 v2');
  fs.writeFileSync(taskFile, updatedContent, 'utf8');

  const third = await watcher.scanOnce();
  assert.equal(third.length, 1);
  assert.equal(dispatched.length, 2);
  assert.match(dispatched[1].prompt, /Build feature 05 v2/);
});

test('auto-dispatches _inbox .md files (plain and frontmatter workspace), archives to <project>/tasks/, and deduplicates', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  const customWs = path.join(defaultWorkspaceRoot, 'AlphaRepo');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(customWs, { recursive: true });

  // 1. Plain markdown without frontmatter -> default <defaultWorkspaceRoot>\_inbox-tasks
  const plainInbox = path.join(inboxDir, 'quick-note.md');
  fs.writeFileSync(plainInbox, '# Quick Idea\n\nWrite a benchmark script.\n', 'utf8');

  // 2. Markdown with workspace frontmatter (no status field) -> AlphaRepo
  const customInbox = path.join(inboxDir, 'alpha-task.md');
  fs.writeFileSync(
    customInbox,
    `---\nworkspace: ${customWs}\nsource: gemini\n---\n\nFix AlphaRepo build.\n`,
    'utf8',
  );

  const dispatched = [];
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    dispatchTask: async (input) => {
      dispatched.push(input);
      return {
        taskId: input.taskId,
        status: 'running',
        conversationId: `conv-${dispatched.length}`,
        feedbackPath: path.join(handoffRoot, input.project, 'feedback', `${input.taskId}-result.md`),
        taskFilePath: input.taskFilePath,
      };
    },
  });

  const first = await watcher.scanOnce();
  assert.equal(first.length, 2);
  assert.equal(dispatched.length, 2);

  // Originals removed from _inbox/
  assert.equal(fs.existsSync(plainInbox), false);
  assert.equal(fs.existsSync(customInbox), false);

  const byProject = new Map(dispatched.map((d) => [d.project, d]));
  const defaultCall = byProject.get('_inbox-tasks');
  assert.ok(defaultCall);
  assert.equal(defaultCall.workspace, path.join(defaultWorkspaceRoot, '_inbox-tasks'));
  assert.match(defaultCall.prompt, /Write a benchmark script\./);
  const archivedPlain = path.join(handoffRoot, '_inbox-tasks', 'tasks', 'quick-note.md');
  assert.equal(defaultCall.taskFilePath, path.resolve(archivedPlain));
  assert.equal(fs.existsSync(archivedPlain), true);
  assert.equal(parseTaskDocument(fs.readFileSync(archivedPlain, 'utf8')).meta.workspace, path.join(defaultWorkspaceRoot, '_inbox-tasks'));

  const alphaCall = byProject.get('AlphaRepo');
  assert.ok(alphaCall);
  assert.equal(alphaCall.workspace, path.resolve(customWs));
  assert.match(alphaCall.prompt, /Fix AlphaRepo build\./);
  const archivedAlpha = path.join(handoffRoot, 'AlphaRepo', 'tasks', 'alpha-task.md');
  assert.equal(alphaCall.taskFilePath, path.resolve(archivedAlpha));
  assert.equal(fs.existsSync(archivedAlpha), true);

  // Subsequent scanOnce must not re-dispatch archived files
  const second = await watcher.scanOnce();
  assert.equal(second.length, 0);
  assert.equal(dispatched.length, 2);
});

test('_inbox .gdoc resolved flow never calls readFileSync on .gdoc, archives converted .md, moves stub to _processed, and dispatches', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  const targetWs = path.join(defaultWorkspaceRoot, 'Demo-Project');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(targetWs, { recursive: true });

  const gdocPath = path.join(inboxDir, '架构设计方案.gdoc');
  fs.writeFileSync(gdocPath, '{"url":"https://docs.google.com/fake"}', 'utf8');

  const resolvedCalls = [];
  const dispatched = [];

  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    fs: makeForbiddenGdocFsProxy(),
    resolveGdocToMarkdown: async (inGdocPath, outMdPath) => {
      resolvedCalls.push({ inGdocPath, outMdPath });
      const content = [
        '---',
        `workspace: ${targetWs}`,
        'source: gemini',
        '---',
        '',
        '# 架构设计方案',
        '',
        'Implement the resolved architecture.',
        '',
      ].join('\n');
      fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
      fs.writeFileSync(outMdPath, content, 'utf8');
      return { docId: 'gdoc-id-123', mdPath: outMdPath, content };
    },
    dispatchTask: async (input) => {
      dispatched.push(input);
      return {
        taskId: input.taskId,
        status: 'running',
        conversationId: 'conv-gdoc-1',
        feedbackPath: path.join(handoffRoot, input.project, 'feedback', `${input.taskId}-result.md`),
        taskFilePath: input.taskFilePath,
      };
    },
  });

  const results = await watcher.scanOnce();
  assert.equal(results.length, 1);
  assert.equal(resolvedCalls.length, 1);
  assert.equal(resolvedCalls[0].inGdocPath, path.resolve(gdocPath));
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].project, 'Demo-Project');
  assert.equal(dispatched[0].workspace, path.resolve(targetWs));
  assert.match(dispatched[0].prompt, /Implement the resolved architecture\./);

  const archivedMd = path.join(handoffRoot, 'Demo-Project', 'tasks', '架构设计方案.md');
  assert.equal(fs.existsSync(archivedMd), true);
  assert.equal(dispatched[0].taskFilePath, path.resolve(archivedMd));

  // Stub moved to _inbox/_processed/
  assert.equal(fs.existsSync(gdocPath), false);
  const processedStub = path.join(inboxDir, '_processed', '架构设计方案.gdoc');
  assert.equal(fs.existsSync(processedStub), true);

  // Subsequent scanOnce skips
  assert.deepEqual(await watcher.scanOnce(), []);
});

test('_inbox .gdoc auth-fallback dispatches direct Agy gdrive/gdocs instructions, moves stub to _processed, and records state to prevent loops', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  fs.mkdirSync(inboxDir, { recursive: true });

  const gdocPath = path.join(inboxDir, '离线需求文档.gdoc');
  fs.writeFileSync(gdocPath, '{"url":"https://docs.google.com/fake-auth"}', 'utf8');

  const dispatched = [];
  const store = createStateStore(stateDir);

  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    fs: makeForbiddenGdocFsProxy(),
    stateStore: store,
    resolveGdocToMarkdown: async () => {
      const err = new Error('Command failed: gdrive.cmd readonly search --json');
      err.stderr = 'Error: no credentials found; run auth login (401)';
      throw err;
    },
    dispatchTask: async (input) => {
      dispatched.push(input);
      return {
        taskId: input.taskId,
        status: 'running',
        conversationId: 'conv-fallback-1',
        feedbackPath: path.join(handoffRoot, input.project, 'feedback', `${input.taskId}-result.md`),
        taskFilePath: input.taskFilePath || '',
      };
    },
  });

  const first = await watcher.scanOnce();
  assert.equal(first.length, 1);
  assert.equal(dispatched.length, 1);

  // Must instruct Agy to pull <docName> via bare gdrive + gdocs inside Agy's authenticated env
  assert.match(dispatched[0].prompt, /离线需求文档/);
  assert.match(dispatched[0].prompt, /gdrive readonly search --json/);
  assert.match(dispatched[0].prompt, /gdocs readonly pull/);
  assert.equal(dispatched[0].workspace, path.join(defaultWorkspaceRoot, '_inbox-tasks'));
  assert.equal(dispatched[0].taskFilePath || '', '');

  // Stub moved to _inbox/_processed/
  assert.equal(fs.existsSync(gdocPath), false);
  const processedStub = path.join(inboxDir, '_processed', '离线需求文档.gdoc');
  assert.equal(fs.existsSync(processedStub), true);

  // State recorded in state.json so even if stub remained or were recreated identically it won't loop
  const state = store.load();
  const trackedTask = Object.values(state.tasks).find((entry) => entry.task_id === dispatched[0].taskId);
  assert.ok(trackedTask);
  assert.ok(trackedTask.sha256);

  // Next scanOnce does not loop
  assert.deepEqual(await watcher.scanOnce(), []);
});

test('returns [] cleanly when handoffRoot is unmounted or watcher.paused exists', async (t) => {
  // Case 1: unmounted G:\ (non-existent handoffRoot)
  const env1 = makeTempEnv(t, { createHandoff: false });
  const watcher1 = createWatcher({
    config: {
      stateDir: env1.stateDir,
      handoffRoot: path.join(env1.root, 'missing-g-drive'),
      defaultWorkspaceRoot: env1.defaultWorkspaceRoot,
    },
  });
  assert.equal(watcher1.isPaused(), false);
  assert.deepEqual(await watcher1.scanOnce(), []);

  // Case 2: watcher.paused flag file exists
  const env2 = makeTempEnv(t, { createHandoff: true });
  const tasksDir = path.join(env2.handoffRoot, 'ProjA', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(
    path.join(tasksDir, 'ready.md'),
    '---\ntask_id: paused-test\nstatus: ready\n---\nShould not run while paused.\n',
    'utf8',
  );
  fs.writeFileSync(path.join(env2.stateDir, 'watcher.paused'), 'paused\n', 'utf8');

  let called = false;
  const watcher2 = createWatcher({
    config: {
      stateDir: env2.stateDir,
      handoffRoot: env2.handoffRoot,
      defaultWorkspaceRoot: env2.defaultWorkspaceRoot,
    },
    dispatchTask: async () => {
      called = true;
      return {};
    },
  });

  assert.equal(watcher2.isPaused(), true);
  assert.deepEqual(await watcher2.scanOnce(), []);
  assert.equal(called, false);
});

test('start() enforces single-instance watch.pid guard, reclaims stale PID, debounces fs.watch events, and stop() cleans up', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const pidFile = path.join(stateDir, 'watch.pid');

  // Seed a dead PID to verify stale watch.pid reclamation
  fs.writeFileSync(pidFile, '999999\n', 'utf8');

  const dispatched = [];
  const watcher = createWatcher({
    config: {
      stateDir,
      handoffRoot,
      defaultWorkspaceRoot,
      debounceMs: 60,
      pollIntervalMs: 60_000,
    },
    dispatchTask: async (input) => {
      dispatched.push(input);
      return {
        taskId: input.taskId,
        status: 'running',
        conversationId: 'conv-watch-1',
        feedbackPath: '',
        taskFilePath: input.taskFilePath,
      };
    },
  });

  t.after(async () => {
    await watcher.stop();
  });

  await watcher.start();
  assert.equal(fs.existsSync(pidFile), true);
  assert.equal(Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10), process.pid);

  // Second instance against the same stateDir must be rejected while active
  const secondWatcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
  });
  await assert.rejects(() => secondWatcher.start(), /already running/i);

  // Drop a ready file and verify fs.watch + debounce triggers dispatch automatically
  const tasksDir = path.join(handoffRoot, 'LiveProj', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(
    path.join(tasksDir, 'live.md'),
    `---\ntask_id: live-01\nstatus: ready\nworkspace: ${path.join(defaultWorkspaceRoot, 'LiveProj')}\n---\nLive watch test.\n`,
    'utf8',
  );

  // Poll briefly up to 2s for debounced fs.watch dispatch
  const deadline = Date.now() + 2000;
  while (dispatched.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].taskId, 'live-01');

  await watcher.stop();
  assert.equal(fs.existsSync(pidFile), false);
});

test('_inbox .gdoc non-auth error leaves stub in _inbox for retry and logs failure cleanly', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  fs.mkdirSync(inboxDir, { recursive: true });

  const gdocPath = path.join(inboxDir, '同步中文档.gdoc');
  fs.writeFileSync(gdocPath, '{"url":"https://docs.google.com/syncing"}', 'utf8');

  const logs = [];
  let dispatchCalled = false;
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    fs: makeForbiddenGdocFsProxy(),
    logger: (msg) => logs.push(msg),
    resolveGdocToMarkdown: async () => {
      throw new Error('No matching Google Doc found for "同步中文档"');
    },
    dispatchTask: async () => {
      dispatchCalled = true;
      return {};
    },
  });

  const results = await watcher.scanOnce();
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'failed');
  assert.match(results[0].error, /No matching Google Doc found/);
  assert.equal(dispatchCalled, false);
  assert.equal(fs.existsSync(gdocPath), true);
  assert.equal(logs.length, 1);
});

test('integrates end-to-end with real dispatchTask, updating frontmatter status to running and recording conversation_id', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const ws = path.join(defaultWorkspaceRoot, 'RealIntProj');
  const tasksDir = path.join(handoffRoot, 'RealIntProj', 'tasks');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });

  const taskFile = path.join(tasksDir, '10-e2e.md');
  fs.writeFileSync(
    taskFile,
    `---\ntask_id: e2e-10\nstatus: ready\nworkspace: ${ws}\nsource: gemini\n---\n\nRun full integration.\n`,
    'utf8',
  );

  const convCalls = [];
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
    ensureAgyReady: async () => ({ ready: true, launched: false }),
    newConversation: async (opts) => {
      convCalls.push(opts);
      return { conversationId: 'conv-e2e-10' };
    },
    sendToast: async () => {},
  });

  const first = await watcher.scanOnce();
  assert.equal(first.length, 1);
  assert.equal(first[0].taskId, 'e2e-10');
  assert.equal(first[0].status, 'running');
  assert.equal(first[0].conversationId, 'conv-e2e-10');
  assert.equal(convCalls.length, 1);

  const parsedAfter = parseTaskDocument(fs.readFileSync(taskFile, 'utf8'));
  assert.equal(parsedAfter.meta.status, 'running');
  assert.equal(parsedAfter.meta.conversation_id, 'conv-e2e-10');

  // Next scan skips (both status: running and state.json sha256)
  assert.deepEqual(await watcher.scanOnce(), []);
});


test('dispatches different workspaces concurrently in the same scanOnce without head-of-line blocking', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const wsA = path.join(defaultWorkspaceRoot, 'WorkspaceA');
  const wsB = path.join(defaultWorkspaceRoot, 'WorkspaceB');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  const tasksA = path.join(handoffRoot, 'ProjA', 'tasks');
  const tasksB = path.join(handoffRoot, 'ProjB', 'tasks');
  fs.mkdirSync(tasksA, { recursive: true });
  fs.mkdirSync(tasksB, { recursive: true });

  fs.writeFileSync(
    path.join(tasksA, '01-a.md'),
    `---\ntask_id: task-a\nstatus: ready\nworkspace: ${wsA}\n---\nTask A body.\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(tasksB, '01-b.md'),
    `---\ntask_id: task-b\nstatus: ready\nworkspace: ${wsB}\n---\nTask B body.\n`,
    'utf8',
  );

  let releaseA;
  const gateA = new Promise((resolve) => {
    releaseA = resolve;
  });
  let enteredA = false;
  let completedB = false;

  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    dispatchTask: async (input) => {
      if (input.taskId === 'task-a') {
        enteredA = true;
        await gateA;
      } else if (input.taskId === 'task-b') {
        assert.equal(enteredA, true);
        completedB = true;
        releaseA();
      }
      return {
        taskId: input.taskId,
        status: 'running',
        conversationId: `conv-${input.taskId}`,
        feedbackPath: '',
        taskFilePath: input.taskFilePath,
      };
    },
  });

  const results = await watcher.scanOnce();
  assert.equal(completedB, true);
  assert.equal(results.length, 2);
  assert.deepEqual(
    results.map((r) => r.taskId).sort(),
    ['task-a', 'task-b'],
  );
});

test('.gdoc auth-fallback with real dispatchTask retains stub on failure and updates state cleanly on retry success', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  const defaultWs = path.join(defaultWorkspaceRoot, '_inbox-tasks');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(defaultWs, { recursive: true });

  const gdocPath = path.join(inboxDir, '认证回退实测.gdoc');
  fs.writeFileSync(gdocPath, '{"url":"https://docs.google.com/auth-real"}', 'utf8');

  const store = createStateStore(stateDir);
  let shouldFailReady = true;
  let nowMs = 1_000_000;

  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
    fs: makeForbiddenGdocFsProxy(),
    stateStore: store,
    now: () => nowMs,
    logger: () => {},
    resolveGdocToMarkdown: async () => {
      const err = new Error('gdrive auth login required (401)');
      throw err;
    },
    ensureAgyReady: async () => {
      if (shouldFailReady) {
        throw new Error('Antigravity timed out');
      }
      return { ready: true, launched: false };
    },
    newConversation: async () => ({ conversationId: 'conv-auth-real-1' }),
    sendToast: async () => {},
  });

  // Branch 1: dispatchTask fails -> stub MUST stay in _inbox/ and NOT be marked processed in state.files
  const failedResults = await watcher.scanOnce();
  assert.equal(failedResults.length, 1);
  assert.equal(failedResults[0].status, 'failed');
  assert.equal(fs.existsSync(gdocPath), true);
  const processedStub = path.join(inboxDir, '_processed', '认证回退实测.gdoc');
  assert.equal(fs.existsSync(processedStub), false);

  const stateAfterFail = store.load();
  const normGdoc = path.resolve(gdocPath).toLowerCase();
  assert.equal(stateAfterFail.files[normGdoc], undefined);

  // Branch 2: dispatchTask succeeds -> stub moves to _processed/ and state.tasks + state.files preserve resolvedGdoc + stubSignature + running status
  shouldFailReady = false;
  nowMs += 6000;
  const okResults = await watcher.scanOnce();
  assert.equal(okResults.length, 1);
  assert.equal(okResults[0].status, 'running');
  assert.equal(okResults[0].conversationId, 'conv-auth-real-1');
  assert.equal(fs.existsSync(gdocPath), false);
  assert.equal(fs.existsSync(processedStub), true);

  const stateAfterOk = store.load();
  const fileEntry = stateAfterOk.files[normGdoc];
  assert.ok(fileEntry);
  assert.equal(fileEntry.status, 'running');
  assert.ok(fileEntry.sha256);

  const taskEntry = stateAfterOk.tasks[okResults[0].taskId];
  assert.ok(taskEntry);
  assert.equal(taskEntry.file_path, path.resolve(gdocPath));
  assert.equal(taskEntry.sha256, fileEntry.sha256);
  assert.equal(taskEntry.status, 'running');
  assert.equal(taskEntry.conversation_id, 'conv-auth-real-1');
});

test('handles EBUSY on _inbox .md move and .gdoc stub move without leaving orphaned or deadlocked task files', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  const defaultWs = path.join(defaultWorkspaceRoot, '_inbox-tasks');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(defaultWs, { recursive: true });

  const busyMd = path.join(inboxDir, 'busy-note.md');
  const busyGdoc = path.join(inboxDir, 'busy-doc.gdoc');
  fs.writeFileSync(busyMd, '# Busy Note\n\nRetry after EBUSY.\n', 'utf8');
  fs.writeFileSync(busyGdoc, '{"url":"https://docs.google.com/busy"}', 'utf8');

  let injectBusy = true;
  const busyFsProxy = {
    ...makeForbiddenGdocFsProxy(),
    renameSync(src, dest) {
      if (injectBusy) {
        const err = new Error(`EBUSY: resource busy or locked, rename '${src}' -> '${dest}'`);
        err.code = 'EBUSY';
        throw err;
      }
      return fs.renameSync(src, dest);
    },
  };

  const store = createStateStore(stateDir);
  const dispatched = [];
  let nowMs = 2_000_000;
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    fs: busyFsProxy,
    stateStore: store,
    now: () => nowMs,
    logger: () => {},
    resolveGdocToMarkdown: async (_gdoc, outMdPath) => {
      const content = '# Busy Doc\n\nResolved after EBUSY clears.\n';
      fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
      fs.writeFileSync(outMdPath, content, 'utf8');
      return { docId: 'doc-busy-1', mdPath: outMdPath, content };
    },
    dispatchTask: async (input) => {
      dispatched.push(input);
      return { taskId: input.taskId, status: 'running', conversationId: `c-${dispatched.length}`, feedbackPath: '' };
    },
  });

  // 1. Both fail with EBUSY -> originals stay in _inbox/, zero archived .md files or ready state created
  const failScan = await watcher.scanOnce();
  assert.equal(failScan.length, 2);
  assert.ok(failScan.every((r) => r.status === 'failed'));
  assert.equal(dispatched.length, 0);
  assert.equal(fs.existsSync(busyMd), true);
  assert.equal(fs.existsSync(busyGdoc), true);

  const archivedMdFromInbox = path.join(handoffRoot, '_inbox-tasks', 'tasks', 'busy-note.md');
  const archivedMdFromGdoc = path.join(handoffRoot, '_inbox-tasks', 'tasks', 'busy-doc.md');
  assert.equal(fs.existsSync(archivedMdFromInbox), false);
  assert.equal(fs.existsSync(archivedMdFromGdoc), false);
  assert.deepEqual(store.load().tasks, {});

  // 2. EBUSY clears -> next scanOnce processes both cleanly without duplicate or deadlock
  injectBusy = false;
  nowMs += 6000;
  const okScan = await watcher.scanOnce();
  assert.equal(okScan.length, 2);
  assert.ok(okScan.every((r) => r.status === 'running'));
  assert.equal(dispatched.length, 2);
  assert.equal(fs.existsSync(busyMd), false);
  assert.equal(fs.existsSync(busyGdoc), false);
  assert.equal(fs.existsSync(archivedMdFromInbox), true);
  assert.equal(fs.existsSync(archivedMdFromGdoc), true);
  assert.equal(fs.existsSync(path.join(inboxDir, '_processed', 'busy-doc.gdoc')), true);
});

test('3 concurrent scanOnce() calls serialize cleanly without overlapping runScanInternal executions', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.writeFileSync(path.join(inboxDir, 'concurrent.gdoc'), '{"url":"https://docs.google.com/c"}', 'utf8');

  let activeScans = 0;
  let maxConcurrentScans = 0;
  const dispatched = [];

  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    fs: makeForbiddenGdocFsProxy(),
    resolveGdocToMarkdown: async (_gdoc, outMdPath) => {
      activeScans += 1;
      maxConcurrentScans = Math.max(maxConcurrentScans, activeScans);
      await new Promise((r) => setTimeout(r, 40));
      const content = '# Concurrent\n\nSingle execution only.\n';
      fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
      fs.writeFileSync(outMdPath, content, 'utf8');
      activeScans -= 1;
      return { docId: 'doc-conc-1', mdPath: outMdPath, content };
    },
    dispatchTask: async (input) => {
      dispatched.push(input);
      return { taskId: input.taskId, status: 'running', conversationId: 'conv-conc-1', feedbackPath: '' };
    },
  });

  const [r1, r2, r3] = await Promise.all([
    watcher.scanOnce(),
    watcher.scanOnce(),
    watcher.scanOnce(),
  ]);

  assert.equal(maxConcurrentScans, 1);
  assert.equal(dispatched.length, 1);
  assert.equal(r1.length + r2.length + r3.length, 1);
});

test('_inbox .md with project frontmatter and omitted workspace resolves workspace to <defaultWorkspaceRoot>/<project>', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  const expectedWs = path.join(defaultWorkspaceRoot, 'Demo-Project');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(expectedWs, { recursive: true });

  const inboxMd = path.join(inboxDir, 'project-only.md');
  fs.writeFileSync(
    inboxMd,
    '---\nproject: Demo-Project\nsource: gemini\n---\n\nRun tests in Demo-Project.\n',
    'utf8',
  );

  const dispatched = [];
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    dispatchTask: async (input) => {
      dispatched.push(input);
      return {
        taskId: input.taskId,
        status: 'running',
        conversationId: 'conv-proj-only',
        feedbackPath: '',
        taskFilePath: input.taskFilePath,
      };
    },
  });

  const results = await watcher.scanOnce();
  assert.equal(results.length, 1);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].project, 'Demo-Project');
  assert.equal(dispatched[0].workspace, path.resolve(expectedWs));
  const archived = path.join(handoffRoot, 'Demo-Project', 'tasks', 'project-only.md');
  assert.equal(dispatched[0].taskFilePath, path.resolve(archived));
  assert.equal(fs.existsSync(archived), true);
  assert.equal(parseTaskDocument(fs.readFileSync(archived, 'utf8')).meta.workspace, path.resolve(expectedWs));
});

test('prepareInboxMarkdownJob rolls back on writeFileSync EBUSY without recording mismatched hash in state.json', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  const ws = path.join(defaultWorkspaceRoot, 'Demo-Project');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const inboxMd = path.join(inboxDir, 'write-busy.md');
  const originalBody = '---\nproject: Demo-Project\n---\n\nOriginal task body.\n';
  fs.writeFileSync(inboxMd, originalBody, 'utf8');

  let failArchiveWrite = true;
  const store = createStateStore(stateDir);
  const dispatched = [];
  const archivedPath = path.join(handoffRoot, 'Demo-Project', 'tasks', 'write-busy.md');

  const fsProxy = {
    ...fs,
    writeFileSync(targetPath, data, options) {
      if (failArchiveWrite && path.resolve(targetPath).toLowerCase() === path.resolve(archivedPath).toLowerCase()) {
        const err = new Error(`EBUSY: cannot write '${targetPath}'`);
        err.code = 'EBUSY';
        throw err;
      }
      return fs.writeFileSync(targetPath, data, options);
    },
  };

  let nowMs = 3_000_000;
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    fs: fsProxy,
    stateStore: store,
    now: () => nowMs,
    logger: () => {},
    dispatchTask: async (input) => {
      dispatched.push(input);
      return { taskId: input.taskId, status: 'running', conversationId: 'conv-ok', feedbackPath: '' };
    },
  });

  // 1. EBUSY during archivedPath writeFileSync -> rolls back to _inbox, zero state.json entry, clean failed result
  const failScan = await watcher.scanOnce();
  assert.equal(failScan.length, 1);
  assert.equal(failScan[0].status, 'failed');
  assert.match(failScan[0].reason, /EBUSY/);
  assert.equal(dispatched.length, 0);
  assert.equal(fs.existsSync(inboxMd), true);
  assert.equal(fs.readFileSync(inboxMd, 'utf8'), originalBody);
  assert.equal(fs.existsSync(archivedPath), false);
  assert.deepEqual(store.load().tasks, {});
  assert.deepEqual(store.load().files, {});

  // 2. EBUSY clears -> next scanOnce succeeds cleanly
  failArchiveWrite = false;
  nowMs += 6000;
  const okScan = await watcher.scanOnce();
  assert.equal(okScan.length, 1);
  assert.equal(okScan[0].status, 'running');
  assert.equal(dispatched.length, 1);
  assert.equal(fs.existsSync(inboxMd), false);
  assert.equal(fs.existsSync(archivedPath), true);
});

test('prepareProjectTaskJob skips transient EBUSY/EPERM/EACCES when reading <project>/tasks/*.md without crashing scanOnce', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const tasksDir = path.join(handoffRoot, 'ProjT', 'tasks');
  const ws = path.join(defaultWorkspaceRoot, 'ProjT');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const busyTask = path.join(tasksDir, '01-busy.md');
  const goodTask = path.join(tasksDir, '02-good.md');
  fs.writeFileSync(busyTask, `---\ntask_id: t-busy\nstatus: ready\nworkspace: ${ws}\n---\nBusy\n`, 'utf8');
  fs.writeFileSync(goodTask, `---\ntask_id: t-good\nstatus: ready\nworkspace: ${ws}\n---\nGood\n`, 'utf8');

  let injectReadBusy = true;
  const fsProxy = {
    ...fs,
    readFileSync(targetPath, options) {
      if (injectReadBusy && path.resolve(targetPath).toLowerCase() === path.resolve(busyTask).toLowerCase()) {
        const err = new Error(`EBUSY: locked '${targetPath}'`);
        err.code = 'EBUSY';
        throw err;
      }
      return fs.readFileSync(targetPath, options);
    },
  };

  const dispatched = [];
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    fs: fsProxy,
    dispatchTask: async (input) => {
      dispatched.push(input.taskId);
      return { taskId: input.taskId, status: 'running', conversationId: `c-${input.taskId}`, feedbackPath: '' };
    },
  });

  // First scan skips busyTask cleanly and still dispatches goodTask
  const first = await watcher.scanOnce();
  assert.equal(first.length, 1);
  assert.deepEqual(dispatched, ['t-good']);

  // Once transient lock clears, next scan picks up busyTask
  injectReadBusy = false;
  const second = await watcher.scanOnce();
  assert.equal(second.length, 1);
  assert.deepEqual(dispatched, ['t-good', 't-busy']);
});

test('.gdoc auth-fallback uses deterministic fallback taskId across retries and enforces exponential failure backoff', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot } = makeTempEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  const defaultWs = path.join(defaultWorkspaceRoot, '_inbox-tasks');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(defaultWs, { recursive: true });

  const gdocPath = path.join(inboxDir, 'ping-retry.gdoc');
  fs.writeFileSync(gdocPath, '{"doc_id":"doc-retry-fixed","url":"https://docs.google.com/retry"}', 'utf8');

  const store = createStateStore(stateDir);
  let nowMs = 1_000_000;
  let attempts = 0;

  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot },
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
    fs: makeForbiddenGdocFsProxy(),
    stateStore: store,
    now: () => nowMs,
    logger: () => {},
    resolveGdocToMarkdown: async () => {
      throw new Error('gdrive auth required (401)');
    },
    ensureAgyReady: async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error(`agentapi offline attempt ${attempts}`);
      }
      return { ready: true, launched: false };
    },
    newConversation: async () => ({ conversationId: 'conv-det-1', stdout: '{"conversationId":"conv-det-1"}' }),
    sendToast: async () => {},
  });

  // 1. First failure at t=0 (5s initial backoff)
  const fail1 = await watcher.scanOnce();
  assert.equal(fail1.length, 1);
  assert.equal(fail1[0].status, 'failed');
  assert.equal(attempts, 1);
  const firstTaskId = fail1[0].taskId;
  assert.match(firstTaskId, /^ping-retry-[0-9a-f]{8}$/);
  assert.equal(Object.keys(store.load().tasks).length, 1);

  // 2. Scan within 5s window -> skipped by backoff
  nowMs += 1000;
  const skipped1 = await watcher.scanOnce();
  assert.deepEqual(skipped1, []);
  assert.equal(attempts, 1);

  // 3. Past 5s window -> second failure uses the EXACT same deterministic taskId (no flooding) and sets 10s backoff
  nowMs += 4500;
  const fail2 = await watcher.scanOnce();
  assert.equal(fail2.length, 1);
  assert.equal(fail2[0].status, 'failed');
  assert.equal(fail2[0].taskId, firstTaskId);
  assert.equal(attempts, 2);
  assert.deepEqual(Object.keys(store.load().tasks), [firstTaskId]);

  // 4. Scan at +6s after fail2 (< 10s doubled backoff) -> skipped
  nowMs += 6000;
  const skipped2 = await watcher.scanOnce();
  assert.deepEqual(skipped2, []);
  assert.equal(attempts, 2);

  // 5. Past 10s backoff -> third attempt succeeds with the same deterministic taskId
  nowMs += 4500;
  const ok = await watcher.scanOnce();
  assert.equal(ok.length, 1);
  assert.equal(ok[0].status, 'running');
  assert.equal(ok[0].taskId, firstTaskId);
  assert.equal(attempts, 3);
  assert.deepEqual(Object.keys(store.load().tasks), [firstTaskId]);
  assert.equal(store.getTask(firstTaskId)?.status, 'running');
  assert.equal(fs.existsSync(gdocPath), false);
  assert.equal(fs.existsSync(path.join(inboxDir, '_processed', 'ping-retry.gdoc')), true);
});
