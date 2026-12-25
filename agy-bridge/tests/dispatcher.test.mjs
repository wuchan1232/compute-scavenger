import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildStructuredPrompt,
  dispatchTask,
  replyTask,
  getTaskStatus,
} from '../src/dispatcher.mjs';
import { parseTaskDocument } from '../src/frontmatter.mjs';
import { createStateStore, sha256 } from '../src/state.mjs';

function makeTempDirs(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-dispatcher-test-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const workspace = path.join(root, 'workspaces', 'Demo-Project');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, handoffRoot, workspace };
}

test('buildStructuredPrompt includes task tag, workspace, AGENTS.md/GEMINI.md instruction, and feedbackPath', () => {
  const workspace = 'C:\\workspace\\Demo-Project';
  const feedbackPath = 'C:\\handoff\\Agy-Handoff\\Demo-Project\\feedback\\task-01-result.md';
  const taskFilePath = 'C:\\handoff\\Agy-Handoff\\Demo-Project\\tasks\\task-01.md';

  const prompt = buildStructuredPrompt({
    taskId: 'task-01',
    source: 'grok-bot',
    workspace,
    taskFilePath,
    feedbackPath,
    body: 'Implement feature X and run tests.',
  });

  assert.ok(prompt.includes('[AGY-BRIDGE-TASK:task-01]'));
  assert.ok(prompt.includes(workspace));
  assert.ok(prompt.includes('AGENTS.md'));
  assert.ok(prompt.includes('GEMINI.md'));
  assert.ok(prompt.includes(feedbackPath));
  assert.ok(prompt.includes(taskFilePath));
  assert.ok(prompt.includes('grok-bot'));
  assert.ok(prompt.includes('Implement feature X and run tests.'));
});

test('dispatchTask derives default feedbackPath, records running + sha256 before agentapi, and updates conversationId on return', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const store = createStateStore(stateDir);
  const events = [];
  let capturedOpts = null;

  const result = await dispatchTask(
    {
      taskId: 'bn-01',
      title: 'Fix parser',
      prompt: 'Fix the CRLF parser bug.',
      workspace,
      source: 'grok-bot',
      model: 'pro',
    },
    {
      config: { stateDir, handoffRoot },
      env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
      stateStore: store,
      ensureAgyReady: async () => {
        const midState = store.getTask('bn-01');
        events.push({ step: 'ensureAgyReady', status: midState?.status, sha: midState?.sha256 });
        return { ready: true, launched: false };
      },
      newConversation: async (opts) => {
        capturedOpts = opts;
        const midState = store.getTask('bn-01');
        events.push({ step: 'newConversation', status: midState?.status, sha: midState?.sha256 });
        return { conversationId: 'conv-uuid-001', stdout: '{"conversationId":"conv-uuid-001"}' };
      },
      sendToast: async (title, message) => {
        events.push({ step: 'toast', title, message });
      },
    },
  );

  const expectedFeedback = path.join(handoffRoot, 'Demo-Project', 'feedback', 'bn-01-result.md');
  assert.equal(result.taskId, 'bn-01');
  assert.equal(result.status, 'running');
  assert.equal(result.conversationId, 'conv-uuid-001');
  assert.equal(result.feedbackPath, expectedFeedback);
  assert.equal(result.taskFilePath, '');

  assert.equal(events[0].step, 'ensureAgyReady');
  assert.equal(events[0].status, 'running');
  assert.equal(events[0].sha, sha256('Fix the CRLF parser bug.'));
  assert.equal(events[1].step, 'newConversation');
  assert.equal(events[1].status, 'running');
  assert.equal(events[2].step, 'toast');

  assert.equal(capturedOpts.title, 'Fix parser');
  assert.equal(capturedOpts.model, 'pro');
  assert.ok(capturedOpts.prompt.includes('[AGY-BRIDGE-TASK:bn-01]'));
  assert.ok(capturedOpts.prompt.includes(expectedFeedback));
  assert.ok(capturedOpts.prompt.includes('AGENTS.md'));
  assert.ok(capturedOpts.prompt.includes('GEMINI.md'));

  const saved = store.getTask('bn-01');
  assert.equal(saved.status, 'running');
  assert.equal(saved.conversation_id, 'conv-uuid-001');
  assert.equal(saved.feedback_path, expectedFeedback);
  assert.equal(saved.sha256, sha256('Fix the CRLF parser bug.'));
});

test('dispatchTask with handoffArchive: true writes normalized .md task file and updates status: running when executing', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const observedFileStatus = [];

  const result = await dispatchTask(
    {
      taskId: 'archive-01',
      prompt: 'Build archive feature.',
      workspace,
      project: 'CustomProj',
      source: 'grok-bot',
      handoffArchive: true,
    },
    {
      config: { stateDir, handoffRoot },
      env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => {
        const expectedTaskFile = path.join(handoffRoot, 'CustomProj', 'tasks', 'archive-01.md');
        const rawWhileRunning = fs.readFileSync(expectedTaskFile, 'utf8');
        observedFileStatus.push(parseTaskDocument(rawWhileRunning).meta.status);
        return { conversationId: 'conv-archive-1', stdout: '' };
      },
      sendToast: async () => {},
    },
  );

  const expectedTaskFile = path.join(handoffRoot, 'CustomProj', 'tasks', 'archive-01.md');
  assert.equal(result.taskFilePath, expectedTaskFile);
  assert.equal(observedFileStatus[0], 'running');
  assert.equal(fs.existsSync(expectedTaskFile), true);

  const finalParsed = parseTaskDocument(fs.readFileSync(expectedTaskFile, 'utf8'));
  assert.equal(finalParsed.hasFrontmatter, true);
  assert.equal(finalParsed.meta.task_id, 'archive-01');
  assert.equal(finalParsed.meta.status, 'running');
  assert.equal(finalParsed.meta.source, 'grok-bot');
  assert.equal(finalParsed.meta.workspace, workspace);
  assert.equal(finalParsed.meta.conversation_id, 'conv-archive-1');
  assert.ok(finalParsed.body.includes('Build archive feature.'));
});

test('dispatchTask routes via sendMessage when conversationId is provided', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  let newConvCalls = 0;
  let sentArgs = null;

  const result = await dispatchTask(
    {
      taskId: 'cont-01',
      title: 'Continue task',
      prompt: 'Apply the requested tweak.',
      workspace,
      conversationId: 'existing-conv-99',
      source: 'gemini',
    },
    {
      config: { stateDir, handoffRoot },
      env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => {
        newConvCalls += 1;
        return { conversationId: 'should-not-happen', stdout: '' };
      },
      sendMessage: async (opts) => {
        sentArgs = opts;
        return { stdout: '{"ok":true}' };
      },
      sendToast: async () => {},
    },
  );

  assert.equal(newConvCalls, 0);
  assert.ok(sentArgs);
  assert.equal(sentArgs.conversationId, 'existing-conv-99');
  assert.equal(sentArgs.title, 'Continue task');
  assert.ok(sentArgs.content.includes('[AGY-BRIDGE-TASK:cont-01]'));
  assert.ok(sentArgs.content.includes('Apply the requested tweak.'));
  assert.equal(result.conversationId, 'existing-conv-99');
});

test('dispatchTask records status: failed in state.json and taskFilePath frontmatter when agentapi throws', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const store = createStateStore(stateDir);
  const taskFile = path.join(handoffRoot, 'Demo-Project', 'tasks', 'fail-01.md');
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(
    taskFile,
    `---\ntask_id: fail-01\nstatus: ready\nsource: gemini\nworkspace: "${workspace.replace(/\\/g, '\\\\')}"\n---\n\nDo risky work.\n`,
    'utf8',
  );

  await assert.rejects(
    () =>
      dispatchTask(
        {
          taskId: 'fail-01',
          prompt: 'Do risky work.',
          workspace,
          taskFilePath: taskFile,
          source: 'gemini',
        },
        {
          config: { stateDir, handoffRoot },
          env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
          stateStore: store,
          ensureAgyReady: async () => ({ ready: true, launched: false }),
          newConversation: async () => {
            throw new Error('agentapi crashed with exit code 1');
          },
          sendToast: async () => {},
        },
      ),
    /agentapi crashed/,
  );

  const saved = store.getTask('fail-01');
  assert.equal(saved.status, 'failed');
  assert.match(saved.error, /agentapi crashed/);

  const parsedFile = parseTaskDocument(fs.readFileSync(taskFile, 'utf8'));
  assert.equal(parsedFile.meta.status, 'failed');
});

test('concurrent dispatchTask calls serialize on the same workspace and run concurrently across different workspaces', async (t) => {
  const { root, stateDir, handoffRoot } = makeTempDirs(t);
  const wsA = path.join(root, 'workspaces', 'RepoA');
  const wsB = path.join(root, 'workspaces', 'RepoB');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  let activeA = 0;
  let maxActiveA = 0;
  const orderA = [];

  const depsA = (label) => ({
    config: { stateDir, handoffRoot },
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
    ensureAgyReady: async () => ({ ready: true, launched: false }),
    newConversation: async () => {
      activeA += 1;
      maxActiveA = Math.max(maxActiveA, activeA);
      orderA.push(`start:${label}`);
      await new Promise((r) => setTimeout(r, 60));
      orderA.push(`end:${label}`);
      activeA -= 1;
      return { conversationId: `conv-${label}`, stdout: '' };
    },
    sendToast: async () => {},
  });

  await Promise.all([
    dispatchTask({ taskId: 'a1', prompt: 'Task A1', workspace: wsA }, depsA('a1')),
    dispatchTask({ taskId: 'a2', prompt: 'Task A2', workspace: wsA }, depsA('a2')),
  ]);

  assert.equal(maxActiveA, 1);
  assert.deepEqual(orderA, ['start:a1', 'end:a1', 'start:a2', 'end:a2']);

  // Different workspaces should be able to overlap concurrently
  let bothActive = false;
  let activeTotal = 0;
  let releaseBarrier;
  const barrier = new Promise((resolve) => {
    releaseBarrier = resolve;
  });

  const makeConcurrentDeps = (label) => ({
    config: { stateDir, handoffRoot },
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
    ensureAgyReady: async () => ({ ready: true, launched: false }),
    newConversation: async () => {
      activeTotal += 1;
      if (activeTotal === 2) {
        bothActive = true;
        releaseBarrier();
      }
      await Promise.race([barrier, new Promise((r) => setTimeout(r, 500))]);
      activeTotal -= 1;
      return { conversationId: `conv-${label}`, stdout: '' };
    },
    sendToast: async () => {},
  });

  await Promise.all([
    dispatchTask({ taskId: 'xa', prompt: 'Task XA', workspace: wsA }, makeConcurrentDeps('xa')),
    dispatchTask({ taskId: 'xb', prompt: 'Task XB', workspace: wsB }, makeConcurrentDeps('xb')),
  ]);

  assert.equal(bothActive, true);
});

test('replyTask resolves task_id via state.json and supports direct conversation_id', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const store = createStateStore(stateDir);
  store.upsertTask({
    task_id: 'reply-task-1',
    status: 'running',
    workspace,
    conversation_id: 'conv-from-state-123',
  });

  const calls = [];
  const deps = {
    config: { stateDir, handoffRoot },
    stateStore: store,
    ensureAgyReady: async () => ({ ready: true, launched: false }),
    sendMessage: async (opts) => {
      calls.push(opts);
      return { stdout: 'reply ok' };
    },
  };

  const res1 = await replyTask('reply-task-1', 'Please also update README.', deps);
  assert.equal(res1.conversationId, 'conv-from-state-123');
  assert.equal(res1.stdout, 'reply ok');
  assert.deepEqual(calls[0], {
    conversationId: 'conv-from-state-123',
    content: 'Please also update README.',
  });

  const res2 = await replyTask('direct-conv-456', 'Follow up directly.', deps);
  assert.equal(res2.conversationId, 'direct-conv-456');
  assert.deepEqual(calls[1], {
    conversationId: 'direct-conv-456',
    content: 'Follow up directly.',
  });

  store.upsertTask({ task_id: 'no-conv-task', status: 'failed', workspace });
  await assert.rejects(
    () => replyTask('no-conv-task', 'Hello', deps),
    /conversation_id/,
  );
});

test('getTaskStatus returns task details, conversation metadata, feedback excerpt, and all-tasks summary', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const store = createStateStore(stateDir);
  const feedbackPath = path.join(handoffRoot, 'Demo-Project', 'feedback', 'status-01-result.md');
  fs.mkdirSync(path.dirname(feedbackPath), { recursive: true });
  fs.writeFileSync(feedbackPath, '# Result\n\nAll tests passed.\n', 'utf8');

  store.upsertTask({
    task_id: 'status-01',
    status: 'done',
    source: 'gemini',
    workspace,
    project: 'Demo-Project',
    conversation_id: 'conv-status-1',
    feedback_path: feedbackPath,
  });
  store.upsertTask({
    task_id: 'status-02',
    status: 'running',
    source: 'grok-bot',
    workspace,
    project: 'Demo-Project',
  });

  const deps = {
    config: { stateDir, handoffRoot },
    stateStore: store,
    getConversationMetadata: async (id) => ({ conversationId: id, state: 'IDLE' }),
  };

  const single = await getTaskStatus('status-01', deps);
  assert.equal(single.found, true);
  assert.equal(single.taskId, 'status-01');
  assert.equal(single.status, 'done');
  assert.equal(single.conversationId, 'conv-status-1');
  assert.deepEqual(single.metadata, { conversationId: 'conv-status-1', state: 'IDLE' });
  assert.equal(single.feedback.exists, true);
  assert.equal(single.feedback.path, feedbackPath);
  assert.match(single.feedback.excerpt, /All tests passed/);

  const missing = await getTaskStatus('does-not-exist', deps);
  assert.equal(missing.found, false);
  assert.equal(missing.task, null);

  const runningNoFeedback = await getTaskStatus('status-02', deps);
  assert.equal(runningNoFeedback.found, true);
  assert.equal(runningNoFeedback.feedback.exists, false);

  const summary = await getTaskStatus(undefined, deps);
  assert.equal(summary.counts.total, 2);
  assert.equal(summary.counts.done, 1);
  assert.equal(summary.counts.running, 1);
  assert.equal(summary.tasks.length, 2);
});

test('dispatchTask and replyTask validate required inputs and auto-generate taskId when omitted', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const deps = {
    config: { stateDir, handoffRoot },
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
    ensureAgyReady: async () => ({ ready: true, launched: false }),
    newConversation: async () => ({ conversationId: 'conv-auto-1', stdout: '' }),
    sendToast: async () => {},
  };

  await assert.rejects(() => dispatchTask({ prompt: 'hi', workspace: '' }, deps), /workspace/i);
  await assert.rejects(() => dispatchTask({ prompt: '   ', workspace }, deps), /prompt/i);
  await assert.rejects(() => replyTask('', 'hello', deps), /task_id|conversation_id/i);
  await assert.rejects(() => replyTask('t1', '   ', deps), /message/i);

  const autoRes = await dispatchTask({ prompt: 'Auto ID task', workspace }, deps);
  assert.match(autoRes.taskId, /^demo-project-\d{14}-[0-9a-f]{6}$/);
  assert.equal(autoRes.conversationId, 'conv-auto-1');
});

test('dispatchTask with handoffArchive: true preserves existing frontmatter and body when target file already exists', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const existingTaskFile = path.join(handoffRoot, 'CustomProj', 'tasks', 'existing-01.md');
  fs.mkdirSync(path.dirname(existingTaskFile), { recursive: true });
  fs.writeFileSync(
    existingTaskFile,
    '---\ntask_id: existing-01\nstatus: draft\npriority: high\ncustom_tag: keep-me\n---\n\nExisting detailed body.\n',
    'utf8',
  );

  const result = await dispatchTask(
    {
      taskId: 'existing-01',
      prompt: 'Prompt summary passed to dispatcher',
      workspace,
      project: 'CustomProj',
      source: 'gemini',
      taskFilePath: existingTaskFile,
      handoffArchive: true,
    },
    {
      config: { stateDir, handoffRoot },
      env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => ({ conversationId: 'conv-existing-1', stdout: '' }),
      sendToast: async () => {},
    },
  );

  assert.equal(result.taskFilePath, existingTaskFile);
  const parsed = parseTaskDocument(fs.readFileSync(existingTaskFile, 'utf8'));
  assert.equal(parsed.meta.priority, 'high');
  assert.equal(parsed.meta.custom_tag, 'keep-me');
  assert.equal(parsed.meta.status, 'running');
  assert.equal(parsed.meta.conversation_id, 'conv-existing-1');
  assert.ok(parsed.body.includes('Existing detailed body.'));
  assert.ok(!parsed.body.includes('Prompt summary passed to dispatcher'));
});

test('dispatchTask with handoffArchive: true records ready hash in state.json before writing task file to disk', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const store = createStateStore(stateDir);
  const expectedTaskFile = path.join(handoffRoot, 'Demo-Project', 'tasks', 'race-01.md');
  let sawPreRegisteredInState = false;
  let sawReadyStatusAtWrite = '';

  const wrappedFs = {
    existsSync: (...args) => fs.existsSync(...args),
    readFileSync: (...args) => fs.readFileSync(...args),
    mkdirSync: (...args) => fs.mkdirSync(...args),
    statSync: (...args) => fs.statSync(...args),
    writeFileSync: (filePath, content, ...rest) => {
      if (path.resolve(filePath) === path.resolve(expectedTaskFile) && !sawPreRegisteredInState) {
        const current = store.getTask('race-01');
        sawReadyStatusAtWrite = current?.status || '';
        sawPreRegisteredInState = store.isAlreadyProcessed(filePath, sha256(content));
      }
      return fs.writeFileSync(filePath, content, ...rest);
    },
  };

  await dispatchTask(
    {
      taskId: 'race-01',
      prompt: 'Prevent watcher race.',
      workspace,
      handoffArchive: true,
    },
    {
      config: { stateDir, handoffRoot },
      env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
      stateStore: store,
      fs: wrappedFs,
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => ({ conversationId: 'conv-race-1', stdout: '' }),
      sendToast: async () => {},
    },
  );

  assert.equal(sawReadyStatusAtWrite, 'ready');
  assert.equal(sawPreRegisteredInState, true);
});

test('dispatchTask normalizes explicit relative feedbackPath and getTaskStatus strips BOM and handles feedback read errors safely', async (t) => {
  const { root, stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const store = createStateStore(stateDir);
  const relFeedback = path.join('.', 'rel-feedback-check.md');
  const expectedFeedback = path.resolve(relFeedback);

  const result = await dispatchTask(
    {
      taskId: 'fb-norm-01',
      prompt: 'Check feedback path normalization.',
      workspace,
      feedbackPath: relFeedback,
    },
    {
      config: { stateDir, handoffRoot },
      env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
      stateStore: store,
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => ({ conversationId: 'conv-fb-1', stdout: '' }),
      sendToast: async () => {},
    },
  );
  assert.equal(result.feedbackPath, expectedFeedback);

  // Use a temp feedback file under root with UTF-8 BOM
  const bomFeedback = path.join(root, 'bom-result.md');
  fs.writeFileSync(bomFeedback, '\uFEFF# BOM Header\nClean body.', 'utf8');
  store.upsertTask({
    task_id: 'fb-bom-01',
    status: 'done',
    workspace,
    feedback_path: bomFeedback,
  });

  const bomStatus = await getTaskStatus('fb-bom-01', {
    config: { stateDir, handoffRoot },
    stateStore: store,
  });
  assert.equal(bomStatus.feedback.exists, true);
  assert.equal(bomStatus.feedback.excerpt.startsWith('# BOM Header'), true);

  // Read error during readFeedbackInfo returns exists: false safely instead of throwing
  const brokenFs = {
    ...fs,
    existsSync(targetPath) {
      if (path.resolve(targetPath) === path.resolve(bomFeedback)) {
        return true;
      }
      return fs.existsSync(targetPath);
    },
    readFileSync(targetPath, encoding) {
      if (path.resolve(targetPath) === path.resolve(bomFeedback)) {
        const err = new Error('EBUSY: transient read failure');
        err.code = 'EBUSY';
        throw err;
      }
      return fs.readFileSync(targetPath, encoding);
    },
  };
  const errStatus = await getTaskStatus('fb-bom-01', {
    config: { stateDir, handoffRoot },
    stateStore: store,
    fs: brokenFs,
  });
  assert.equal(errStatus.feedback.exists, false);
  assert.equal(errStatus.feedback.path, bomFeedback);
});

test('getTaskStatus reconciles running tasks from existing feedback files (done default & blocked frontmatter) in single and all-tasks queries', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const store = createStateStore(stateDir);
  const projDir = path.join(handoffRoot, 'ReconcileProj');
  const tasksDir = path.join(projDir, 'tasks');
  const fbDir = path.join(projDir, 'feedback');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(fbDir, { recursive: true });

  const taskFileDone = path.join(tasksDir, 'rec-done.md');
  fs.writeFileSync(taskFileDone, '---\ntask_id: rec-done\nstatus: running\n---\n\nDo work.\n', 'utf8');
  const fbDone = path.join(fbDir, 'rec-done-result.md');
  fs.writeFileSync(fbDone, '# Completed\n\nAll checks passed.\n', 'utf8');

  const taskFileBlocked = path.join(tasksDir, 'rec-blocked.md');
  fs.writeFileSync(taskFileBlocked, '---\ntask_id: rec-blocked\nstatus: running\n---\n\nNeeds auth.\n', 'utf8');
  const fbBlocked = path.join(fbDir, 'rec-blocked-result.md');
  fs.writeFileSync(fbBlocked, '---\nstatus: blocked\n---\n\nManual OAuth needed.\n', 'utf8');

  const fbDone2 = path.join(fbDir, 'rec-done-2-result.md');
  fs.writeFileSync(fbDone2, '---\nstatus: done\n---\n\nFinished.\n', 'utf8');

  store.upsertTask({
    task_id: 'rec-done',
    status: 'running',
    workspace,
    file_path: taskFileDone,
    feedback_path: fbDone,
  });
  store.upsertTask({
    task_id: 'rec-blocked',
    status: 'running',
    workspace,
    file_path: taskFileBlocked,
    feedback_path: fbBlocked,
  });
  store.upsertTask({
    task_id: 'rec-done-2',
    status: 'running',
    workspace,
    feedback_path: fbDone2,
  });

  // Single-task query reconciles rec-done -> done and updates taskFile frontmatter
  const single = await getTaskStatus('rec-done', {
    config: { stateDir, handoffRoot },
    stateStore: store,
  });
  assert.equal(single.status, 'done');
  assert.equal(store.getTask('rec-done')?.status, 'done');
  assert.equal(parseTaskDocument(fs.readFileSync(taskFileDone, 'utf8')).meta.status, 'done');

  // All-tasks query reconciles rec-blocked -> blocked and rec-done-2 -> done
  const all = await getTaskStatus('', {
    config: { stateDir, handoffRoot },
    stateStore: store,
  });
  assert.equal(all.counts.running, 0);
  assert.equal(all.counts.done, 2);
  assert.equal(all.counts.blocked, 1);
  assert.equal(store.getTask('rec-blocked')?.status, 'blocked');
  assert.equal(store.getTask('rec-done-2')?.status, 'done');
  assert.equal(parseTaskDocument(fs.readFileSync(taskFileBlocked, 'utf8')).meta.status, 'blocked');
});
