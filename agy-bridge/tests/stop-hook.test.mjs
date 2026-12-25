import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTaskDocument, updateFrontmatter } from '../src/frontmatter.mjs';
import { createStateStore } from '../src/state.mjs';
import {
  extractBridgeTaskId,
  processStopHookPayload,
} from '../scripts/agy-bridge-stop-hook.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STOP_HOOK_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'agy-bridge-stop-hook.mjs');

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-stop-hook-test-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const workspace = path.join(root, 'workspaces', 'DemoProject');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, handoffRoot, workspace };
}

test('normal non-bridge session does nothing, writes no files, updates no state, and returns {}', async (t) => {
  const { root, stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const transcriptPath = path.join(root, 'transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Please fix the typo in README.md' }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'Note: bridge tasks use [AGY-BRIDGE-TASK:fake-doc-example] as a marker.',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'Check template [AGY-BRIDGE-TASK:<task_id>] in docs.',
      }),
    ].join('\n'),
    'utf8',
  );

  let toastCalls = 0;
  const result = await processStopHookPayload(
    {
      conversationId: 'conv-manual-1',
      lastUserInput: 'Please fix the typo in README.md',
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      workspacePaths: [workspace],
    },
    {
      config: { stateDir, handoffRoot },
      stateStore: store,
      sendToast: async () => {
        toastCalls += 1;
      },
    },
  );

  assert.deepEqual(result, {});
  assert.equal(toastCalls, 0);
  assert.deepEqual(store.load().tasks, {});
  assert.deepEqual(fs.readdirSync(handoffRoot), []);
});

test('bridge session with existing feedback updates state to done, syncs task frontmatter, and sends completion toast', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const taskId = 'demo-01';
  const project = 'DemoProject';
  const taskFilePath = path.join(handoffRoot, project, 'tasks', `${taskId}.md`);
  const feedbackPath = path.join(handoffRoot, project, 'feedback', `${taskId}-result.md`);

  fs.mkdirSync(path.dirname(taskFilePath), { recursive: true });
  fs.mkdirSync(path.dirname(feedbackPath), { recursive: true });

  const initialTaskMd = updateFrontmatter('Body instructions stay intact.\r\n', {
    task_id: taskId,
    status: 'running',
    workspace,
    project,
    feedback_path: feedbackPath,
  }).replace(/\n/g, '\r\n');
  fs.writeFileSync(taskFilePath, initialTaskMd, 'utf8');
  fs.writeFileSync(feedbackPath, '# Result\n\nAll tests passed (12/12).\n', 'utf8');

  store.upsertTask({
    task_id: taskId,
    status: 'running',
    workspace,
    project,
    conversation_id: 'conv-bridge-01',
    file_path: taskFilePath,
    feedback_path: feedbackPath,
  });

  const toasts = [];
  const result = await processStopHookPayload(
    {
      conversationId: 'conv-bridge-01',
      lastUserInput: `[AGY-BRIDGE-TASK:${taskId}]\nTarget Workspace: ${workspace}`,
      terminationReason: 'NO_TOOL_CALL',
    },
    {
      config: { stateDir, handoffRoot },
      stateStore: store,
      sendToast: async (title, message) => {
        toasts.push({ title, message });
      },
    },
  );

  assert.deepEqual(result, {});
  const updatedTask = store.getTask(taskId);
  assert.equal(updatedTask.status, 'done');

  const updatedMd = fs.readFileSync(taskFilePath, 'utf8');
  const parsed = parseTaskDocument(updatedMd);
  assert.equal(parsed.meta.status, 'done');
  assert.ok(parsed.body.includes('Body instructions stay intact.'));
  assert.equal(toasts.length, 1);
  assert.ok(toasts[0].title.includes(taskId));

  // Second Stop invocation on the same already-done task should be a no-op
  const secondResult = await processStopHookPayload(
    {
      conversationId: 'conv-bridge-01',
      lastUserInput: `[AGY-BRIDGE-TASK:${taskId}]\nTarget Workspace: ${workspace}`,
      terminationReason: 'NO_TOOL_CALL',
    },
    {
      config: { stateDir, handoffRoot },
      stateStore: store,
      sendToast: async (title, message) => {
        toasts.push({ title, message });
      },
    },
  );
  assert.deepEqual(secondResult, {});
  assert.equal(store.getTask(taskId).status, 'done');
  assert.equal(toasts.length, 1);
});

test('bridge session missing feedback writes minimal fallback feedback with terminationReason, sets status blocked, and sends toast', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const taskId = 'demo-02';
  const project = 'DemoProject';
  const taskFilePath = path.join(handoffRoot, project, 'tasks', `${taskId}.md`);
  const feedbackPath = path.join(handoffRoot, project, 'feedback', `${taskId}-result.md`);

  fs.mkdirSync(path.dirname(taskFilePath), { recursive: true });
  fs.writeFileSync(
    taskFilePath,
    updateFrontmatter('Run migration.\n', {
      task_id: taskId,
      status: 'running',
      workspace,
      project,
      feedback_path: feedbackPath,
    }),
    'utf8',
  );

  store.upsertTask({
    task_id: taskId,
    status: 'running',
    workspace,
    project,
    conversation_id: 'conv-bridge-02',
    file_path: taskFilePath,
    feedback_path: feedbackPath,
  });

  const toasts = [];
  const result = await processStopHookPayload(
    {
      conversationId: 'conv-bridge-02',
      lastUserInput: `[AGY-BRIDGE-TASK:${taskId}]\nTarget Workspace: ${workspace}`,
      terminationReason: 'MAX_INVOCATIONS',
      error: 'Invocation cap reached',
    },
    {
      config: { stateDir, handoffRoot },
      stateStore: store,
      sendToast: async (title, message) => {
        toasts.push({ title, message });
      },
    },
  );

  assert.deepEqual(result, {});
  assert.equal(fs.existsSync(feedbackPath), true);
  const feedbackText = fs.readFileSync(feedbackPath, 'utf8');
  assert.ok(feedbackText.includes(taskId));
  assert.ok(feedbackText.includes('MAX_INVOCATIONS'));
  assert.ok(feedbackText.includes('Invocation cap reached'));
  assert.ok(feedbackText.toLowerCase().includes('blocked'));

  const updatedTask = store.getTask(taskId);
  assert.equal(updatedTask.status, 'blocked');

  const parsedMd = parseTaskDocument(fs.readFileSync(taskFilePath, 'utf8'));
  assert.equal(parsedMd.meta.status, 'blocked');

  assert.equal(toasts.length, 1);
  assert.ok(toasts[0].title.includes(taskId));

  // Second Stop invocation on the same already-blocked task should be a no-op
  const secondResult = await processStopHookPayload(
    {
      conversationId: 'conv-bridge-02',
      lastUserInput: `[AGY-BRIDGE-TASK:${taskId}]\nTarget Workspace: ${workspace}`,
      terminationReason: 'NO_TOOL_CALL',
    },
    {
      config: { stateDir, handoffRoot },
      stateStore: store,
      sendToast: async (title, message) => {
        toasts.push({ title, message });
      },
    },
  );
  assert.deepEqual(secondResult, {});
  assert.equal(store.getTask(taskId).status, 'blocked');
  assert.equal(toasts.length, 1);
});

test('extracts taskId from transcriptPath first few KB when lastUserInput is empty without reading entire huge transcript', async (t) => {
  const { root, stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const taskId = 'demo-03-transcript';
  const feedbackPath = path.join(handoffRoot, 'DemoProject', 'feedback', `${taskId}-result.md`);
  const transcriptPath = path.join(root, 'huge-transcript.jsonl');

  const line0 = JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    content: `[AGY-BRIDGE-TASK:${taskId}]\nTarget Workspace: ${workspace}`,
  });
  const fillerLine = JSON.stringify({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    content: 'x'.repeat(2048),
  });
  // Write ~200 KB transcript to verify bounded prefix read works
  const lines = [line0, ...Array.from({ length: 100 }, () => fillerLine)];
  fs.writeFileSync(transcriptPath, lines.join('\n'), 'utf8');

  store.upsertTask({
    task_id: taskId,
    status: 'running',
    workspace,
    project: 'DemoProject',
    conversation_id: 'conv-bridge-03',
    feedback_path: feedbackPath,
  });

  // Verify extractBridgeTaskId works directly and never calls readFileSync on huge files when openSync exists
  let readFileCalled = false;
  const trackedFs = {
    existsSync: fs.existsSync,
    openSync: fs.openSync,
    readSync: fs.readSync,
    closeSync: fs.closeSync,
    readFileSync: () => {
      readFileCalled = true;
      throw new Error('Should not read entire transcript with readFileSync');
    },
  };
  assert.equal(extractBridgeTaskId({ lastUserInput: '', transcriptPath }, trackedFs), taskId);
  assert.equal(readFileCalled, false);

  const toasts = [];
  const res = await processStopHookPayload(
    {
      conversationId: 'conv-bridge-03',
      lastUserInput: '',
      transcriptPath,
      terminationReason: 'ERROR',
    },
    {
      config: { stateDir, handoffRoot },
      stateStore: store,
      sendToast: async (title, message) => {
        toasts.push({ title, message });
      },
    },
  );

  assert.deepEqual(res, {});
  assert.equal(store.getTask(taskId).status, 'blocked');
  assert.equal(fs.existsSync(feedbackPath), true);
  assert.equal(toasts.length, 1);
});

test('CLI entrypoint handles non-bridge and malformed stdin safely and prints {}', () => {
  const normalRes = spawnSync(process.execPath, [STOP_HOOK_SCRIPT], {
    input: JSON.stringify({ lastUserInput: 'regular chat', terminationReason: 'NO_TOOL_CALL' }),
    encoding: 'utf8',
    env: { ...process.env, AGY_BRIDGE_DISABLE_NOTIFY: '1' },
  });
  assert.equal(normalRes.status, 0);
  assert.deepEqual(JSON.parse(normalRes.stdout.trim()), {});

  const badJsonRes = spawnSync(process.execPath, [STOP_HOOK_SCRIPT], {
    input: '{not valid json',
    encoding: 'utf8',
    env: { ...process.env, AGY_BRIDGE_DISABLE_NOTIFY: '1' },
  });
  assert.equal(badJsonRes.status, 0);
  assert.deepEqual(JSON.parse(badJsonRes.stdout.trim()), {});
});

test('processStopHookPayload never reads or overwrites .gdoc file_path when syncing task status', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const taskId = 'gdoc-guard-01';
  const gdocFile = path.join(handoffRoot, '_inbox', 'doc-task.gdoc');
  const feedbackPath = path.join(handoffRoot, '_inbox-tasks', 'feedback', `${taskId}-result.md`);
  fs.mkdirSync(path.dirname(gdocFile), { recursive: true });
  fs.mkdirSync(path.dirname(feedbackPath), { recursive: true });
  fs.writeFileSync(gdocFile, '{"url":"https://docs.google.com/guard"}', 'utf8');
  fs.writeFileSync(feedbackPath, '# Done\nCompleted safely.\n', 'utf8');

  store.upsertTask({
    task_id: taskId,
    status: 'running',
    workspace,
    project: '_inbox-tasks',
    file_path: gdocFile,
    feedback_path: feedbackPath,
  });

  const guardedFs = {
    ...fs,
    readFileSync(targetPath, ...args) {
      if (/\.gdoc$/i.test(String(targetPath))) {
        throw new Error(`FORBIDDEN readFileSync on .gdoc: ${targetPath}`);
      }
      return fs.readFileSync(targetPath, ...args);
    },
    writeFileSync(targetPath, ...args) {
      if (/\.gdoc$/i.test(String(targetPath))) {
        throw new Error(`FORBIDDEN writeFileSync on .gdoc: ${targetPath}`);
      }
      return fs.writeFileSync(targetPath, ...args);
    },
  };

  const res = await processStopHookPayload(
    {
      conversationId: 'conv-gdoc-guard',
      lastUserInput: `[AGY-BRIDGE-TASK:${taskId}]`,
      terminationReason: 'NO_TOOL_CALL',
    },
    {
      config: { stateDir, handoffRoot },
      stateStore: store,
      fs: guardedFs,
      sendToast: async () => {},
    },
  );

  assert.deepEqual(res, {});
  assert.equal(store.getTask(taskId).status, 'done');
  assert.equal(fs.readFileSync(gdocFile, 'utf8'), '{"url":"https://docs.google.com/guard"}');
});
