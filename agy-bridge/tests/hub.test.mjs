import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfig } from '../src/config.mjs';
import { dispatchSmart, startBridgeDaemon } from '../src/daemon.mjs';
import { dispatchToHub } from '../src/dispatcher.mjs';
import {
  readHubState,
  resetHubConversationId,
  scanWorkspaceProjects,
  setHubConversationId,
  syncHubWorkspaceDocs,
} from '../src/hub.mjs';
import { createStateStore } from '../src/state.mjs';
import { createWatcher } from '../src/watcher.mjs';

function makeTempHubEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-hub-test-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const defaultWorkspaceRoot = path.join(root, 'work');
  const hubWorkspace = path.join(defaultWorkspaceRoot, '任务发派区');
  const projA = path.join(defaultWorkspaceRoot, 'AlphaApp');
  const projB = path.join(defaultWorkspaceRoot, 'BetaTool');
  const hiddenDir = path.join(defaultWorkspaceRoot, '.hidden');
  const legacyInboxDir = path.join(defaultWorkspaceRoot, '_inbox-tasks');
  const sharedBaseDir = path.join(defaultWorkspaceRoot, '_shared');
  const agyDataDir = path.join(defaultWorkspaceRoot, '_agy-data');

  for (const d of [stateDir, handoffRoot, projA, projB, hiddenDir, legacyInboxDir, sharedBaseDir, agyDataDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(
    path.join(projA, 'package.json'),
    JSON.stringify({ name: 'alpha-app', description: 'Main video analytics tool' }),
    'utf8',
  );
  fs.writeFileSync(path.join(projB, 'README.md'), '# BetaTool Helper\nCLI helper.', 'utf8');
  fs.writeFileSync(path.join(projB, 'AGENTS.md'), '# Beta rules\n', 'utf8');

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, handoffRoot, defaultWorkspaceRoot, hubWorkspace, projA, projB };
}

test('syncHubWorkspaceDocs creates Hub files, discovers projects, preserves CONTEXT.md, and refreshes snapshots', (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot, hubWorkspace } = makeTempHubEnv(t);
  const store = createStateStore(stateDir);
  store.upsertTask({
    task_id: 'demo-task-1',
    status: 'done',
    workspace: path.join(defaultWorkspaceRoot, 'AlphaApp'),
    project: 'AlphaApp',
    conversation_id: 'conv-alpha-1',
  });

  const first = syncHubWorkspaceDocs({
    hubWorkspace,
    defaultWorkspaceRoot,
    stateDir,
    handoffRoot,
    store,
  });

  assert.equal(fs.existsSync(path.join(hubWorkspace, 'AGENTS.md')), true);
  assert.equal(fs.existsSync(path.join(hubWorkspace, 'GEMINI.md')), true);
  assert.equal(fs.existsSync(path.join(hubWorkspace, 'CONTEXT.md')), true);
  assert.equal(fs.existsSync(path.join(hubWorkspace, 'PROJECTS.md')), true);
  assert.equal(fs.existsSync(path.join(hubWorkspace, 'STATUS.md')), true);

  assert.deepEqual(
    first.projects.map((p) => p.name),
    ['AlphaApp', 'BetaTool'],
  );

  const projectsMd = fs.readFileSync(path.join(hubWorkspace, 'PROJECTS.md'), 'utf8');
  assert.ok(projectsMd.includes('Main video analytics tool'));
  assert.ok(projectsMd.includes('BetaTool Helper'));
  assert.equal(projectsMd.includes('任务发派区'), false);
  assert.equal(projectsMd.includes('_inbox-tasks'), false);

  const statusMd = fs.readFileSync(path.join(hubWorkspace, 'STATUS.md'), 'utf8');
  assert.ok(statusMd.includes('demo-task-1'));

  // Edit CONTEXT.md and pin a Hub conversation ID -> next sync must preserve CONTEXT.md
  const customContext = '# My Custom Hub Memo\nAlways check BetaTool first.\n';
  fs.writeFileSync(path.join(hubWorkspace, 'CONTEXT.md'), customContext, 'utf8');
  setHubConversationId(stateDir, 'hub-conv-99', { hubWorkspace });

  const projC = path.join(defaultWorkspaceRoot, 'GammaService');
  fs.mkdirSync(projC, { recursive: true });
  syncHubWorkspaceDocs({ hubWorkspace, defaultWorkspaceRoot, stateDir, handoffRoot, store });

  assert.equal(fs.readFileSync(path.join(hubWorkspace, 'CONTEXT.md'), 'utf8'), customContext);
  const updatedProjectsMd = fs.readFileSync(path.join(hubWorkspace, 'PROJECTS.md'), 'utf8');
  assert.ok(updatedProjectsMd.includes('GammaService'));
  const updatedStatusMd = fs.readFileSync(path.join(hubWorkspace, 'STATUS.md'), 'utf8');
  assert.ok(updatedStatusMd.includes('hub-conv-99'));

  resetHubConversationId(stateDir, { hubWorkspace });
  assert.equal(readHubState(stateDir).conversationId, '');
  assert.equal(scanWorkspaceProjects(defaultWorkspaceRoot, hubWorkspace).length, 3);
});

test('dispatchToHub opens & pins Hub conversation, reuses it via sendMessage, and falls back to newConversation when stale', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot, hubWorkspace } = makeTempHubEnv(t);
  const store = createStateStore(stateDir);
  const newConvCalls = [];
  const sendMsgCalls = [];
  let failStaleSend = false;

  const baseDeps = {
    config: { stateDir, handoffRoot, defaultWorkspaceRoot, hubWorkspace },
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
    stateStore: store,
    ensureAgyReady: async () => ({ ready: true, launched: false }),
    newConversation: async (opts) => {
      newConvCalls.push(opts);
      return { conversationId: `hub-conv-${newConvCalls.length}`, stdout: '' };
    },
    sendMessage: async (opts) => {
      sendMsgCalls.push(opts);
      if (failStaleSend) {
        throw new Error('Conversation archived or not found');
      }
      return { stdout: 'sent ok' };
    },
    sendToast: async () => {},
    logger: () => {},
  };

  // 1. First triage creates a new Hub chat and pins it in hub.json
  const r1 = await dispatchToHub({ prompt: '请排查 AlphaApp 视频导出问题', source: 'gemini' }, baseDeps);
  assert.equal(r1.hubRouted, true);
  assert.equal(r1.conversationId, 'hub-conv-1');
  assert.equal(newConvCalls.length, 1);
  assert.equal(sendMsgCalls.length, 0);
  assert.match(newConvCalls[0].prompt, /AlphaApp/);
  assert.match(newConvCalls[0].prompt, /BetaTool/);
  assert.equal(readHubState(stateDir).conversationId, 'hub-conv-1');

  // 2. Second triage reuses hub-conv-1 via sendMessage
  const r2 = await dispatchToHub({ prompt: '顺便给 BetaTool 加个单测', source: 'grok-bot' }, baseDeps);
  assert.equal(r2.conversationId, 'hub-conv-1');
  assert.equal(newConvCalls.length, 1);
  assert.equal(sendMsgCalls.length, 1);
  assert.equal(sendMsgCalls[0].conversationId, 'hub-conv-1');

  // 3. Stale sendMessage failure rotates gracefully to a new Hub conversation
  failStaleSend = true;
  const r3 = await dispatchToHub({ prompt: '第三次调度任务' }, baseDeps);
  assert.equal(r3.conversationId, 'hub-conv-2');
  assert.equal(newConvCalls.length, 2);
  assert.equal(sendMsgCalls.length, 2);
  assert.equal(readHubState(stateDir).conversationId, 'hub-conv-2');
});

test('watcher routes unrouted _inbox tasks through dispatchToHub while explicit workspaces bypass Hub', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot, hubWorkspace, projA } = makeTempHubEnv(t);
  const inboxDir = path.join(handoffRoot, '_inbox');
  fs.mkdirSync(inboxDir, { recursive: true });

  fs.writeFileSync(path.join(inboxDir, 'unrouted.md'), '帮我优化下音频降噪。\n', 'utf8');
  fs.writeFileSync(path.join(inboxDir, 'explicit.md'), `---\nworkspace: ${projA}\n---\n\nFix AlphaApp lint.\n`, 'utf8');
  fs.writeFileSync(path.join(inboxDir, 'cloud-note.gdoc'), '{"doc_id":"gdoc-1"}', 'utf8');

  const directCalls = [];
  const hubCalls = [];
  const watcher = createWatcher({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot, hubWorkspace },
    resolveGdocToMarkdown: async () => {
      throw new Error('401 auth required');
    },
    dispatchTask: async (input) => {
      directCalls.push(input);
      return { taskId: input.taskId, status: 'running', conversationId: 'conv-direct', feedbackPath: '' };
    },
    dispatchToHub: async (input) => {
      hubCalls.push(input);
      return { taskId: input.taskId, status: 'running', conversationId: 'conv-hub', feedbackPath: '' };
    },
  });

  const results = await watcher.scanOnce();
  assert.equal(results.length, 3);
  assert.equal(directCalls.length, 1);
  assert.equal(directCalls[0].workspace, path.resolve(projA));
  assert.equal(hubCalls.length, 2);
  assert.ok(hubCalls.every((c) => c.workspace === path.resolve(hubWorkspace) && c.hub === true));
});

test('daemon HTTP IPC and dispatchSmart route omitted workspace or hub:true through dispatchToHub', async (t) => {
  const { stateDir, handoffRoot, defaultWorkspaceRoot, hubWorkspace } = makeTempHubEnv(t);
  const cfg = {
    ...getConfig({ AGY_BRIDGE_DISABLE_NOTIFY: '1' }),
    stateDir,
    handoffRoot,
    defaultWorkspaceRoot,
    hubWorkspace,
  };

  const hubCalls = [];
  const workerCalls = [];
  const daemon = await startBridgeDaemon({
    config: cfg,
    createWatcher: () => ({ start: async () => {}, stop: async () => {}, isPaused: () => false }),
    dispatchTask: async (input) => {
      workerCalls.push(input);
      return { taskId: 'w-1', status: 'running', conversationId: 'c-w' };
    },
    dispatchToHub: async (input) => {
      hubCalls.push(input);
      return { taskId: 'h-1', status: 'running', conversationId: 'c-h', hubRouted: true };
    },
    logger: () => {},
  });
  t.after(async () => daemon.stop());

  const res = await dispatchSmart(
    { prompt: '请判断放哪并执行', source: 'grok-bot' },
    { config: cfg, env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' } },
  );
  assert.equal(res.hubRouted, true);
  assert.equal(hubCalls.length, 1);
  assert.equal(workerCalls.length, 0);
});
