import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  dispatchSmart,
  ensureBridgeDaemon,
  getDaemonInfoPath,
  probeBridgeDaemon,
  replySmart,
  startBridgeDaemon,
} from '../src/daemon.mjs';
import { createStateStore } from '../src/state.mjs';

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-daemon-test-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const workspace = path.join(root, 'workspaces', 'DemoApp');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, handoffRoot, workspace };
}

function makeFakeWatcher() {
  let started = 0;
  let stopped = 0;
  return {
    watcher: {
      async start() {
        started += 1;
      },
      async stop() {
        stopped += 1;
      },
      isPaused() {
        return false;
      },
    },
    counts: () => ({ started, stopped }),
  };
}

test('startBridgeDaemon binds 127.0.0.1, writes daemon.json, enforces auth & 413 limits, and stops idempotently', async (t) => {
  const { stateDir, handoffRoot } = makeTempEnv(t);
  const { watcher, counts } = makeFakeWatcher();
  const dispatches = [];
  const replies = [];

  const daemon = await startBridgeDaemon({
    config: { stateDir, handoffRoot },
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
    maxBodyBytes: 128,
    createWatcher: () => watcher,
    dispatchTask: async (input) => {
      dispatches.push(input);
      return { taskId: 'd-1', status: 'running', conversationId: 'conv-d-1' };
    },
    replyTask: async (target, message) => {
      replies.push({ target, message });
      return { conversationId: target, stdout: 'ok' };
    },
    logger: () => {},
  });

  t.after(async () => {
    await daemon.stop();
  });

  assert.equal(daemon.host, '127.0.0.1');
  assert.ok(daemon.port > 0);
  assert.match(daemon.token, /^[0-9a-f]{64}$/);
  assert.equal(counts().started, 1);

  const daemonFile = getDaemonInfoPath(stateDir);
  assert.equal(fs.existsSync(daemonFile), true);
  const written = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
  assert.equal(written.host, '127.0.0.1');
  assert.equal(written.port, daemon.port);
  assert.equal(written.pid, process.pid);
  assert.equal(written.token, daemon.token);

  const baseUrl = `http://127.0.0.1:${daemon.port}`;

  // Unauthorized access rejected with 401 on /health, /dispatch, /reply
  for (const [method, endpoint, body] of [
    ['GET', '/health', undefined],
    ['POST', '/dispatch', JSON.stringify({ prompt: 'hi', workspace: 'x' })],
    ['POST', '/reply', JSON.stringify({ target: 't1', message: 'hi' })],
  ]) {
    const noAuth = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body,
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers: {
        Authorization: 'Bearer deadbeef',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body,
    });
    assert.equal(badAuth.status, 401);
  }

  // Request exceeding maxBodyBytes returns 413
  const bigRes = await fetch(`${baseUrl}/dispatch`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prompt: 'x'.repeat(256) }),
  });
  assert.equal(bigRes.status, 413);

  // Idempotent stop cleans daemon.json and stops watcher once
  await daemon.stop();
  await daemon.stop();
  assert.equal(fs.existsSync(daemonFile), false);
  assert.equal(counts().stopped, 1);
  assert.equal(dispatches.length, 0);
  assert.equal(replies.length, 0);
});

test('probeBridgeDaemon and ensureBridgeDaemon handle running, missing, corrupt, and unreachable daemons', async (t) => {
  const { stateDir, handoffRoot } = makeTempEnv(t);
  const cfg = { stateDir, handoffRoot };

  // 1. Missing daemon.json
  assert.equal(await probeBridgeDaemon(stateDir), null);
  await assert.rejects(
    ensureBridgeDaemon({ config: cfg }),
    (err) => {
      assert.match(err.message, /sidecar:\/\/dashboard/i);
      return true;
    },
  );

  // 2. Corrupt daemon.json
  fs.writeFileSync(getDaemonInfoPath(stateDir), '{bad json', 'utf8');
  assert.equal(await probeBridgeDaemon(stateDir), null);

  // 3. Stale/wrong port daemon.json
  fs.writeFileSync(
    getDaemonInfoPath(stateDir),
    JSON.stringify({ host: '127.0.0.1', port: 1, token: 'abc' }),
    'utf8',
  );
  assert.equal(await probeBridgeDaemon(stateDir, { probeTimeoutMs: 500 }), null);

  // 4. Live daemon
  const { watcher } = makeFakeWatcher();
  const daemon = await startBridgeDaemon({
    config: cfg,
    env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:5555', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
    createWatcher: () => watcher,
    logger: () => {},
  });
  t.after(async () => daemon.stop());

  const probed = await probeBridgeDaemon(stateDir);
  assert.ok(probed);
  assert.equal(probed.port, daemon.port);
  assert.equal(probed.hasAgentApiEnv, true);
  assert.equal(probed.health.ok, true);

  const ensured = await ensureBridgeDaemon({ config: cfg });
  assert.equal(ensured.port, daemon.port);
});

test('dispatchSmart and replySmart proxy over HTTP IPC outside session and execute in-process inside session or with injected deps', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const cfg = { stateDir, handoffRoot };
  const store = createStateStore(stateDir);

  // Start Sidecar daemon accepting IPC calls
  const { watcher } = makeFakeWatcher();
  const daemonCalls = [];
  const daemon = await startBridgeDaemon({
    config: cfg,
    createWatcher: () => watcher,
    dispatchTask: async (input) => {
      daemonCalls.push({ op: 'dispatch', input });
      return { taskId: 'ipc-1', status: 'running', conversationId: 'conv-ipc-1' };
    },
    replyTask: async (target, message) => {
      daemonCalls.push({ op: 'reply', target, message });
      return { conversationId: target, stdout: 'replied-via-ipc' };
    },
    logger: () => {},
  });
  t.after(async () => daemon.stop());

  // 1. External caller (no ANTIGRAVITY_LS_ADDRESS / CSRF_TOKEN) proxies over loopback HTTP IPC
  const externalEnv = { AGY_BRIDGE_DISABLE_NOTIFY: '1' };
  const ipcDispatchRes = await dispatchSmart(
    { workspace, prompt: 'Run smoke tests', title: 'Smoke' },
    { config: cfg, env: externalEnv },
  );
  assert.equal(ipcDispatchRes.taskId, 'ipc-1');
  assert.equal(ipcDispatchRes.conversationId, 'conv-ipc-1');

  const ipcReplyRes = await replySmart('conv-ipc-1', 'Status?', {
    config: cfg,
    env: externalEnv,
  });
  assert.equal(ipcReplyRes.stdout, 'replied-via-ipc');
  assert.equal(daemonCalls.length, 2);

  // 2a. Even inside an Antigravity session, prefer running Sidecar daemon when reachable so background pipelines persist
  const sessionEnv = {
    ANTIGRAVITY_LS_ADDRESS: 'localhost:61111',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-session-token',
    AGY_BRIDGE_DISABLE_NOTIFY: '1',
  };
  const preferDaemonRes = await dispatchSmart(
    { taskId: 'session-via-daemon', workspace, prompt: 'Hosted task' },
    { config: cfg, env: sessionEnv },
  );
  assert.equal(preferDaemonRes.taskId, 'ipc-1');
  assert.equal(daemonCalls.length, 3);

  // Also verify /reconcile and /chain endpoints
  const reconcileResp = await fetch(`http://127.0.0.1:${daemon.port}/reconcile`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(reconcileResp.status, 200);
  const chainResp = await fetch(`http://127.0.0.1:${daemon.port}/chain`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  assert.equal(chainResp.status, 200);

  // 2b. When Sidecar daemon is stopped, inside Antigravity session falls back to in-process execution
  await daemon.stop();
  let inProcessNewConv = 0;
  let inProcessSendMsg = 0;
  const directDispatchRes = await dispatchSmart(
    { taskId: 'direct-1', workspace, prompt: 'Direct task' },
    {
      config: cfg,
      env: sessionEnv,
      stateStore: store,
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => {
        inProcessNewConv += 1;
        return { conversationId: 'conv-direct-1', stdout: '{"conversationId":"conv-direct-1"}' };
      },
      sendToast: async () => {},
    },
  );
  assert.equal(directDispatchRes.taskId, 'direct-1');
  assert.equal(directDispatchRes.conversationId, 'conv-direct-1');
  assert.equal(inProcessNewConv, 1);

  const directReplyRes = await replySmart('direct-1', 'Follow up', {
    config: cfg,
    env: sessionEnv,
    stateStore: store,
    ensureAgyReady: async () => ({ ready: true, launched: false }),
    sendMessage: async ({ conversationId }) => {
      inProcessSendMsg += 1;
      return { stdout: `sent:${conversationId}` };
    },
  });
  assert.equal(directReplyRes.conversationId, 'conv-direct-1');
  assert.equal(inProcessSendMsg, 1);
  assert.equal(daemonCalls.length, 3);

  // 3. Explicit deps.dispatchTask / deps.replyTask bypasses both env check and HTTP IPC
  let injectedDispatch = 0;
  let injectedReply = 0;
  const inj1 = await dispatchSmart(
    { workspace, prompt: 'Mocked' },
    {
      config: cfg,
      env: externalEnv,
      dispatchTask: async () => {
        injectedDispatch += 1;
        return { taskId: 'inj-1', status: 'running', conversationId: 'c-inj' };
      },
    },
  );
  const inj2 = await replySmart('inj-1', 'Mock reply', {
    config: cfg,
    env: externalEnv,
    replyTask: async () => {
      injectedReply += 1;
      return { conversationId: 'c-inj', stdout: 'inj-ok' };
    },
  });
  assert.equal(inj1.taskId, 'inj-1');
  assert.equal(inj2.stdout, 'inj-ok');
  assert.equal(injectedDispatch, 1);
  assert.equal(injectedReply, 1);
  assert.equal(daemonCalls.length, 3);
});
