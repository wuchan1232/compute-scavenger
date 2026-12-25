import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStateStore } from '../src/state.mjs';
import {
  acknowledgeTransfer,
  assertJobOwnerEpoch,
  createCheckpoint,
  createOrAttachLogicalJob,
  initiateTransfer,
  resolveCallbackTarget,
} from '../src/handoff.mjs';
import { createOrchestrator } from '../src/orchestrator.mjs';
import { buildPatchPlan } from '../src/patch-plan.mjs';
import { applyPatchPlan } from '../src/patch-apply.mjs';
import { processStopHookPayload } from '../scripts/agy-bridge-stop-hook.mjs';
import { runCli } from '../src/cli.mjs';

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-phase2-handoff-test-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, handoffRoot, workspace };
}

function makeFakeGit(head = 'aaaa1111bbbb2222', branch = 'main', statusOut = ' M src/a.mjs\n') {
  return (args) => {
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { status: 0, stdout: `${head}\n`, stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
      return { status: 0, stdout: `${branch}\n`, stderr: '' };
    }
    if (args[0] === 'status') {
      return { status: 0, stdout: statusOut, stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unsupported' };
  };
}

test('Structured Handoff writes 8-section HANDOFF.md, preserves old owner on transfer failure, and rejects stale epoch patch apply', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const cfg = { stateDir, handoffRoot };

  const targetFile = path.join(workspace, 'demo.txt');
  fs.writeFileSync(targetFile, 'hello world\n', 'utf8');

  const cp = createCheckpoint(
    {
      jobId: 'job-demo-1',
      conversationId: 'conv-old-1',
      workspace,
      project: 'demo',
      title: 'Demo Migration',
      stage: 'phase-1-complete',
      goal: 'Complete migration safely',
      completedEvidence: '140/140 unit tests passed',
      decisions: 'Use atomic epoch ownership transfer',
      nextSteps: 'Run Phase 2 verification',
    },
    { config: cfg, stateStore: store, runGit: makeFakeGit() },
  );

  assert.equal(cp.job.status, 'checkpointing');
  assert.equal(cp.job.owner_epoch, 1);
  assert.equal(fs.existsSync(cp.handoffFile), true);
  assert.equal(fs.existsSync(cp.checkpointFile), true);

  const md = fs.readFileSync(cp.handoffFile, 'utf8');
  for (const heading of [
    '## 1. 原始目标与用户硬约束',
    '## 2. 已完成阶段及真实验证证据',
    '## 3. 当前工作区、分支、HEAD、未提交改动',
    '## 4. 已确定的架构决策及原因',
    '## 5. 正在进行的外派及写入集合',
    '## 6. 尚未解决的问题与失败尝试',
    '## 7. 下一步具体动作与验收标准',
    '## 8. 禁止重复执行或覆盖的操作',
  ]) {
    assert.ok(md.includes(heading), `Missing heading: ${heading}`);
  }

  // Simulate newConversation failure -> old session MUST retain active ownership & epoch 1
  const failedTransfer = await initiateTransfer(
    { jobId: 'job-demo-1', expectedEpoch: 1 },
    {
      config: cfg,
      stateStore: store,
      agyRunner: {
        startHandoffContinuation: async () => {
          throw new Error('language_server temporarily unavailable');
        },
      },
    },
  );
  assert.equal(failedTransfer.ok, false);
  assert.equal(failedTransfer.preservedOwner, 'conv-old-1');
  assert.equal(failedTransfer.preservedEpoch, 1);
  assert.equal(store.getJob('job-demo-1').status, 'active');

  // Now transfer succeeds -> status becomes transferring, owner still epoch 1 until ACK
  const started = await initiateTransfer(
    { jobId: 'job-demo-1', expectedEpoch: 1 },
    {
      config: cfg,
      stateStore: store,
      agyRunner: {
        startHandoffContinuation: async () => ({ conversationId: 'conv-new-2', stdout: '' }),
      },
    },
  );
  assert.equal(started.ok, true);
  assert.equal(started.newConversationId, 'conv-new-2');
  assert.equal(started.targetEpoch, 2);
  assert.equal(store.getJob('job-demo-1').owner_epoch, 1);
  assert.equal(store.getJob('job-demo-1').status, 'transferring');

  // Baseline drift blocks ACK unless --force is passed
  const driftedAck = acknowledgeTransfer(
    { jobId: 'job-demo-1', conversationId: 'conv-new-2', targetEpoch: 2 },
    { config: cfg, stateStore: store, runGit: makeFakeGit('cccc9999dddd8888') },
  );
  assert.equal(driftedAck.ok, false);
  assert.equal(driftedAck.reason, 'baseline_drifted');
  assert.equal(store.getJob('job-demo-1').owner_epoch, 1);

  // Matching baseline -> atomic ACK bumps epoch to 2 and retires conv-old-1
  const ack = acknowledgeTransfer(
    { jobId: 'job-demo-1', conversationId: 'conv-new-2', targetEpoch: 2 },
    { config: cfg, stateStore: store, runGit: makeFakeGit() },
  );
  assert.equal(ack.ok, true);
  assert.equal(ack.ownerEpoch, 2);
  assert.equal(ack.conversationId, 'conv-new-2');
  assert.equal(assertJobOwnerEpoch(store, 'job-demo-1', 1).ok, false);
  assert.equal(assertJobOwnerEpoch(store, 'job-demo-1', 2).ok, true);

  // Late patch apply from retired old session (epoch=1) MUST be rejected
  const plan = buildPatchPlan({
    markdown: '### FILE_EDIT: demo.txt\n```text\nhello world\n```\n```text\nhello epoch2\n```\n',
    workspace,
  });
  assert.equal(plan.ok, true);
  const staleApply = await applyPatchPlan({
    plan,
    store,
    jobId: 'job-demo-1',
    expectedEpoch: 1,
  });
  assert.equal(staleApply.ok, false);
  assert.equal(staleApply.reason, 'stale_owner_epoch');
  assert.equal(fs.readFileSync(targetFile, 'utf8'), 'hello world\n');

  // New owner (epoch=2) applies cleanly
  const validApply = await applyPatchPlan({
    plan,
    store,
    jobId: 'job-demo-1',
    expectedEpoch: 2,
  });
  assert.equal(validApply.ok, true);
  assert.equal(fs.readFileSync(targetFile, 'utf8'), 'hello epoch2\n');
});

test('Callbacks arriving during checkpointing/transferring are deferred and dynamically delivered ONLY to new owner after ACK', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const cfg = { stateDir, handoffRoot };

  createOrAttachLogicalJob(
    { jobId: 'job-cb-1', conversationId: 'conv-old', workspace, project: 'demo' },
    { config: cfg, stateStore: store },
  );

  const resumedCalls = [];
  const orchestrator = createOrchestrator({
    config: cfg,
    stateStore: store,
    externalSettleMs: 0,
    sendToast: async () => {},
    agyRunner: {
      resume: async (job, prompt) => {
        resumedCalls.push({ conversationId: job.conversationId, prompt });
        return { conversationId: job.conversationId, status: 'running' };
      },
    },
  });

  const replyPath = path.join(handoffRoot, 'demo', 'feedback', 'chain-cb-1-review-r1.md');
  fs.mkdirSync(path.dirname(replyPath), { recursive: true });
  store.upsertChain({
    handoff_id: 'chain-cb-1',
    logical_job_id: 'job-cb-1',
    project: 'demo',
    workspace,
    status: 'done',
    external_callback: {
      status: 'waiting',
      worker: 'dot',
      kind: 'research',
      round: 1,
      revision: 1,
      target_conversation_id: 'conv-old',
      expected_reply_path: replyPath,
      auto_resume: true,
    },
  });

  // Enter checkpointing (transfer window opens)
  createCheckpoint(
    { jobId: 'job-cb-1', conversationId: 'conv-old', workspace, project: 'demo' },
    { config: cfg, stateStore: store, runGit: makeFakeGit() },
  );

  assert.equal(resolveCallbackTarget(store, store.getChain('chain-cb-1')).action, 'defer');

  // External reply arrives while old session is checkpointing/transferring
  fs.writeFileSync(
    replyPath,
    '---\nhandoff_id: chain-cb-1\nround: 1\nverdict: approved\n---\n\n# Research Complete\nAll checks verified.\n',
    'utf8',
  );

  await orchestrator.reconcileExternalCallback('chain-cb-1');

  // Old conversation MUST NOT be woken; callback is deferred in waiting_transfer
  assert.equal(resumedCalls.length, 0);
  const deferredChain = store.getChain('chain-cb-1');
  assert.equal(deferredChain.external_callback.status, 'waiting_transfer');
  assert.equal(deferredChain.external_callback.wake_status, 'deferred');
  assert.equal(store.getJob('job-cb-1').pending_callbacks.length, 1);

  // Transfer & ACK to new conversation
  await initiateTransfer(
    { jobId: 'job-cb-1', expectedEpoch: 1 },
    {
      config: cfg,
      stateStore: store,
      agyRunner: { startHandoffContinuation: async () => ({ conversationId: 'conv-new', stdout: '' }) },
    },
  );
  const ack = acknowledgeTransfer(
    { jobId: 'job-cb-1', conversationId: 'conv-new', targetEpoch: 2 },
    { config: cfg, stateStore: store, runGit: makeFakeGit() },
  );
  assert.equal(ack.ok, true);
  assert.deepEqual(ack.reroutedChains, ['chain-cb-1']);

  // Flush deferred callbacks -> delivered ONCE to conv-new
  const flushed = await orchestrator.flushDeferredCallbacks('job-cb-1');
  assert.equal(flushed.length, 1);
  assert.equal(resumedCalls.length, 1);
  assert.equal(resumedCalls[0].conversationId, 'conv-new');
  assert.equal(store.getChain('chain-cb-1').external_callback.status, 'delivered');

  // Idempotent second flush must NOT double-wake
  const flushedAgain = await orchestrator.flushDeferredCallbacks('job-cb-1');
  assert.equal(flushedAgain.length, 0);
  assert.equal(resumedCalls.length, 1);
});

test('Stop Hook recognizes checkpointing and transferred sessions without fabricating blocked fallback feedback', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const cfg = { stateDir, handoffRoot };
  const feedbackPath = path.join(handoffRoot, 'demo', 'feedback', 'task-ho-1-result.md');

  store.upsertTask({
    task_id: 'task-ho-1',
    status: 'running',
    project: 'demo',
    workspace,
    conversation_id: 'conv-retiring',
    feedback_path: feedbackPath,
  });

  createCheckpoint(
    { jobId: 'job-stop-1', conversationId: 'conv-retiring', workspace, project: 'demo' },
    { config: cfg, stateStore: store, runGit: makeFakeGit() },
  );

  let toastCount = 0;
  const res = await processStopHookPayload(
    {
      conversationId: 'conv-retiring',
      lastUserInput: '[AGY-BRIDGE-TASK:task-ho-1]',
      terminationReason: 'NO_TOOL_CALL',
    },
    {
      config: cfg,
      stateStore: store,
      skipDaemonWake: true,
      sendToast: async () => {
        toastCount += 1;
      },
    },
  );

  assert.deepEqual(res, {});
  assert.equal(fs.existsSync(feedbackPath), false, 'Must not write fallback blocked feedback');
  assert.equal(toastCount, 0);
  assert.equal(store.getTask('task-ho-1').status, 'checkpointing');
});

test('CLI handoff init -> checkpoint -> ack -> status end-to-end flow', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const cfg = { stateDir, handoffRoot };

  const run = async (args) => {
    let out = '';
    let err = '';
    const code = await runCli(args, {
      config: cfg,
      stateStore: store,
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
    });
    return { code, out, err };
  };

  const init = await run([
    'handoff', 'init', 'job-cli-1',
    '--workspace', workspace,
    '--conversation-id', 'conv-a',
    '--goal', 'CLI test',
    '--json',
  ]);
  assert.equal(init.code, 0, init.err);
  assert.equal(JSON.parse(init.out).logical_job_id, 'job-cli-1');

  const cp = await run([
    'handoff', 'checkpoint', 'job-cli-1',
    '--conversation-id', 'conv-a',
    '--stage', 'step-2',
    '--evidence', 'all green',
    '--json',
  ]);
  assert.equal(cp.code, 0, cp.err);
  assert.equal(JSON.parse(cp.out).job.status, 'checkpointing');

  const ack = await run([
    'handoff', 'ack', 'job-cli-1',
    '--conversation-id', 'conv-b',
    '--epoch', '2',
    '--json',
  ]);
  assert.equal(ack.code, 0, ack.err);
  assert.equal(JSON.parse(ack.out).ownerEpoch, 2);

  const st = await run(['handoff', 'status', 'job-cli-1', '--json']);
  assert.equal(st.code, 0, st.err);
  assert.equal(JSON.parse(st.out).job.current_conversation_id, 'conv-b');
});
