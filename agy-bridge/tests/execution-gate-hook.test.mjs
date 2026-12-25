import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStateStore } from '../src/state.mjs';
import { evaluatePlanGate } from '../scripts/agy-bridge-plan-gate-hook.mjs';
import { evaluateExecutionGate } from '../scripts/agy-execution-gate-hook.mjs';

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-exec-gate-test-'));
  const stateDir = path.join(root, 'state');
  const artifactDir = path.join(root, 'artifacts');
  const workspace = path.join(root, 'repo');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'daemon.json'),
    JSON.stringify({ pid: 42424, port: 55730 }),
    'utf8',
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, artifactDir, workspace };
}

function registerDelegatedPlan(stateDir, artifactDir, workspace, conversationId) {
  const plan = [
    '### 实施计划（多模块生产）',
    '1. 新建 src/a.mjs、src/b.mjs、src/c.mjs 及 tests/a.test.mjs。',
    'external_shards:',
    '- shard-1 (--kind patch): src/a.mjs, src/b.mjs, tests/a.test.mjs',
    'local_exclusive_work: src/local-config.mjs 本地配置微调',
    'write_sets:',
    '- external: src/a.mjs, src/b.mjs, tests/a.test.mjs',
    '- local: src/local-config.mjs',
    'acceptance: node --test 全部通过',
  ].join('\n');

  const res = evaluatePlanGate(
    {
      conversationId,
      artifactDirectoryPath: artifactDir,
      workspacePaths: [workspace],
      toolCall: { name: 'exit_plan_mode', args: { plan } },
    },
    { config: { stateDir }, isPidAlive: () => true },
  );
  assert.deepEqual(res, { decision: 'allow' });
}

test('blocks writing to files owned by an active in-flight external chain write_set', (t) => {
  const { stateDir, artifactDir, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  store.upsertChain({
    handoff_id: 'demo-patch-01',
    workspace,
    status: 'done',
    external_callback: {
      status: 'waiting',
      worker: 'dot',
      kind: 'patch',
      round: 1,
      target_conversation_id: 'conv-1',
      write_set: ['src/a.mjs', 'src/b.mjs'],
    },
  });

  const denied = evaluateExecutionGate(
    {
      conversationId: 'conv-1',
      artifactDirectoryPath: artifactDir,
      workspacePaths: [workspace],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(workspace, 'src', 'a.mjs'), Target: 'x', Replacement: 'y' },
      },
    },
    { config: { stateDir }, stateStore: store, isPidAlive: () => true },
  );
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /demo-patch-01/);
  assert.match(denied.reason, /write_set 冲突/);

  // Unrelated local file is allowed to run in parallel
  const allowed = evaluateExecutionGate(
    {
      conversationId: 'conv-1',
      artifactDirectoryPath: artifactDir,
      workspacePaths: [workspace],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(workspace, 'src', 'local-config.mjs'), Target: 'x', Replacement: 'y' },
      },
    },
    { config: { stateDir }, stateStore: store, isPidAlive: () => true },
  );
  assert.deepEqual(allowed, { decision: 'allow' });
});

test('blocks hollow delegated plan when no real matching patch delegation exists in Bridge state', (t) => {
  const { stateDir, artifactDir, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  registerDelegatedPlan(stateDir, artifactDir, workspace, 'conv-hollow');

  // Local exclusive work is allowed before or during delegation
  const localRes = evaluateExecutionGate(
    {
      conversationId: 'conv-hollow',
      artifactDirectoryPath: artifactDir,
      workspacePaths: [workspace],
      toolCall: {
        name: 'write_file',
        args: { Path: path.join(workspace, 'src', 'local-config.mjs'), Content: 'export const x = 1;' },
      },
    },
    { config: { stateDir }, stateStore: store, isPidAlive: () => true },
  );
  assert.deepEqual(localRes, { decision: 'allow' });

  // Unrelated review delegation does NOT satisfy a declared patch plan
  store.upsertChain({
    handoff_id: 'demo-review-decoy',
    workspace,
    status: 'done',
    external_callback: {
      status: 'delivered',
      worker: 'dot',
      kind: 'review',
      round: 1,
      target_conversation_id: 'conv-hollow',
    },
  });

  // Attempting to locally write declared external files via apply_edits -> deny
  const blocked = evaluateExecutionGate(
    {
      conversationId: 'conv-hollow',
      artifactDirectoryPath: artifactDir,
      workspacePaths: [workspace],
      toolCall: {
        name: 'mcp_agy-fast_fast_apply_edits',
        args: {
          cwd: workspace,
          edits: [{ path: 'src/a.mjs', create: 'export const a = 1;' }],
        },
      },
    },
    { config: { stateDir }, stateStore: store, isPidAlive: () => true },
  );
  assert.equal(blocked.decision, 'deny');
  assert.match(blocked.reason, /尚无匹配该任务的真实外派记录/);

  // Once a real patch delegation is delivered, local fixup edits are allowed
  store.upsertChain({
    handoff_id: 'demo-patch-real',
    workspace,
    status: 'done',
    external_callback: {
      status: 'delivered',
      worker: 'dot',
      kind: 'patch',
      round: 1,
      target_conversation_id: 'conv-hollow',
      write_set: ['src/a.mjs', 'src/b.mjs'],
    },
  });

  const allowedAfterDelivery = evaluateExecutionGate(
    {
      conversationId: 'conv-hollow',
      artifactDirectoryPath: artifactDir,
      workspacePaths: [workspace],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(workspace, 'src', 'a.mjs'), Target: '1', Replacement: '2' },
      },
    },
    { config: { stateDir }, stateStore: store, isPidAlive: () => true },
  );
  assert.deepEqual(allowedAfterDelivery, { decision: 'allow' });
});

test('never blocks dryRun apply_edits or small edits when no delegated plan is active', (t) => {
  const { stateDir, artifactDir, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);

  assert.deepEqual(
    evaluateExecutionGate(
      {
        conversationId: 'conv-small',
        artifactDirectoryPath: artifactDir,
        workspacePaths: [workspace],
        toolCall: {
          name: 'mcp_agy-fast_fast_apply_edits',
          args: { cwd: workspace, dryRun: true, edits: [{ path: 'src/a.mjs', create: 'x' }] },
        },
      },
      { config: { stateDir }, stateStore: store, isPidAlive: () => true },
    ),
    { decision: 'allow' },
  );

  assert.deepEqual(
    evaluateExecutionGate(
      {
        conversationId: 'conv-small',
        artifactDirectoryPath: artifactDir,
        workspacePaths: [workspace],
        toolCall: {
          name: 'edit_file',
          args: { Path: path.join(workspace, 'src', 'small.mjs'), Target: 'a', Replacement: 'b' },
        },
      },
      { config: { stateDir }, stateStore: store, isPidAlive: () => true },
    ),
    { decision: 'allow' },
  );
});
