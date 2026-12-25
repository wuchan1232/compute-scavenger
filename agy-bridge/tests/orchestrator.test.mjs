import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dispatchTask, replyTask } from '../src/dispatcher.mjs';
import { createOrchestrator } from '../src/orchestrator.mjs';
import { renderFeedbackMarkdown } from '../src/protocol.mjs';
import { createStateStore } from '../src/state.mjs';

function makeTempEnv({ withGit = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orch-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  if (withGit) {
    execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace, windowsHide: true });
    fs.writeFileSync(path.join(workspace, 'index.js'), 'export const a = 1;\n', 'utf8');
    execFileSync('git', ['add', 'index.js'], { cwd: workspace, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, windowsHide: true });
  }

  return {
    root,
    config: {
      stateDir,
      handoffRoot,
      defaultWorkspaceRoot: root,
      codexCmd: 'codex',
      codexTimeoutMs: 5000,
      agyTimeoutMs: 60_000,
    },
    workspace,
    store: createStateStore(stateDir),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('Agy execute -> Codex read-only review (needs_revision) -> auto-fix r1 -> Codex review r2 (deliverable)', async () => {
  const env = makeTempEnv({ withGit: true });
  const codexCalls = [];
  const sentMessages = [];

  try {
    const mockCodexRunner = {
      execute: async (job) => {
        codexCalls.push(job);
        const isFirst = codexCalls.length === 1;
        const verdict = isFirst ? 'needs_revision' : 'deliverable';
        const decisionOwner = isFirst ? 'runner' : 'none';
        const md = renderFeedbackMarkdown({
          handoffId: job.handoffId,
          taskId: job.taskId,
          stage: 'review',
          round: job.round,
          status: 'done',
          verdict,
          decisionOwner,
          actualRunner: 'codex',
          actualModel: 'gpt-6.2-sol',
          mode: 'read-only',
          completed: isFirst ? '缺少边界判断' : '已验证修复完整',
          verified: 'node --test PASS',
          unverified: '无',
          artifacts: 'index.js',
          nextSteps: isFirst ? '补齐边界校验' : '可合并',
        });
        fs.mkdirSync(path.dirname(job.feedbackPath), { recursive: true });
        fs.writeFileSync(job.feedbackPath, md, 'utf8');
        return {
          conversationId: `thr_${codexCalls.length}`,
          actualRunner: 'codex',
          actualModel: 'gpt-6.2-sol',
          status: 'done',
          verdict,
          decisionOwner,
          feedbackPath: job.feedbackPath,
          feedbackMarkdown: md,
          feedback: { completed: isFirst ? '缺少边界判断' : '已验证修复完整', nextSteps: isFirst ? '补齐边界校验' : '可合并' },
        };
      },
      resume: async () => {
        throw new Error('unexpected codex resume');
      },
    };

    const deps = {
      config: env.config,
      stateStore: env.store,
      sendToast: async () => {},
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => ({ conversationId: 'conv-agy-1', stdout: 'conv-agy-1' }),
      sendMessage: async (opts) => {
        sentMessages.push(opts);
        return { stdout: 'ok' };
      },
      codexRunner: mockCodexRunner,
    };

    const orchestrator = createOrchestrator(deps);
    const dispatchRes = await dispatchTask(
      {
        taskId: 'demo-01',
        handoffId: 'demo-01',
        workspace: env.workspace,
        project: 'Demo',
        prompt: '实现功能 X',
        drafter: 'dot',
        autoReview: true,
        reviewRunner: 'codex',
        handoffArchive: true,
      },
      { ...deps, orchestrator },
    );

    assert.equal(dispatchRes.status, 'running');
    assert.equal(env.store.hasActiveWorkspaceChain(env.workspace), true);

    // Simulate Agy modifying code and writing execute feedback
    fs.writeFileSync(path.join(env.workspace, 'index.js'), 'export const a = 2;\n', 'utf8');
    fs.mkdirSync(path.dirname(dispatchRes.feedbackPath), { recursive: true });
    fs.writeFileSync(
      dispatchRes.feedbackPath,
      renderFeedbackMarkdown({
        handoffId: 'demo-01',
        taskId: 'demo-01',
        stage: 'execute',
        round: 1,
        status: 'done',
        verdict: 'deliverable',
        actualRunner: 'agy',
        actualModel: 'agy-default',
        completed: '修改了 index.js',
        verified: 'unit test ok',
      }),
      'utf8',
    );

    // Trigger reconcile -> captures diff snapshot -> launches Codex review r1 -> auto-sends fix r1 to Agy
    await orchestrator.reconcileAll();
    await orchestrator.waitIdle();

    assert.equal(codexCalls.length, 1);
    assert.equal(codexCalls[0].mode, 'read-only');
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].conversationId, 'conv-agy-1');
    assert.match(sentMessages[0].content, /IMPORTANT SCOPE GUARD/);

    const midChain = env.store.getChain('demo-01');
    assert.equal(midChain.status, 'running');
    assert.equal(midChain.fix_round, 1);
    assert.ok(midChain.diff_path && fs.existsSync(midChain.diff_path));

    // Reconcile again while fix is still running -> idempotent (no duplicate dispatch)
    await orchestrator.reconcileAll();
    assert.equal(sentMessages.length, 1);

    // Simulate Agy finishing fix r1
    fs.writeFileSync(path.join(env.workspace, 'index.js'), 'export const a = 3;\n', 'utf8');
    fs.writeFileSync(
      midChain.active_step.feedback_path,
      renderFeedbackMarkdown({
        handoffId: 'demo-01',
        taskId: midChain.active_step.task_id,
        stage: 'fix',
        round: 1,
        status: 'done',
        verdict: 'deliverable',
        actualRunner: 'agy',
        completed: '已补齐边界校验',
      }),
      'utf8',
    );

    await orchestrator.reconcileAll();
    await orchestrator.waitIdle();

    assert.equal(codexCalls.length, 2);
    const finalChain = env.store.getChain('demo-01');
    assert.equal(finalChain.status, 'done');
    assert.equal(finalChain.verdict, 'deliverable');
    assert.equal(env.store.hasActiveWorkspaceChain(env.workspace), false);
    assert.ok(fs.existsSync(finalChain.summary_path));
    const summaryText = fs.readFileSync(finalChain.summary_path, 'utf8');
    assert.match(summaryText, /verdict: deliverable/);
    assert.match(summaryText, /review \(r2\)/);
  } finally {
    env.cleanup();
  }
});

test('decision_owner=user stops auto-fix immediately even when rounds remain', async () => {
  const env = makeTempEnv();
  const sentMessages = [];

  try {
    const deps = {
      config: env.config,
      stateStore: env.store,
      sendToast: async () => {},
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => ({ conversationId: 'conv-2' }),
      sendMessage: async (opts) => {
        sentMessages.push(opts);
        return { stdout: 'ok' };
      },
      codexRunner: {
        execute: async (job) => ({
          conversationId: 'thr-user',
          actualRunner: 'codex',
          actualModel: 'gpt-6.2-sol',
          status: 'done',
          verdict: 'needs_revision',
          decisionOwner: 'user',
          feedbackPath: job.feedbackPath,
          feedbackMarkdown: '',
          feedback: { completed: '需要产品确认是否删旧接口', nextSteps: '请人类决定' },
        }),
      },
    };

    const orchestrator = createOrchestrator(deps);
    const res = await dispatchTask(
      {
        taskId: 'user-dec-1',
        workspace: env.workspace,
        project: 'Demo',
        prompt: '改接口',
        autoReview: true,
        reviewRunner: 'codex',
        maxAutoFixRounds: 2,
      },
      { ...deps, orchestrator },
    );

    fs.mkdirSync(path.dirname(res.feedbackPath), { recursive: true });
    fs.writeFileSync(res.feedbackPath, '---\nstatus: done\n---\nDone', 'utf8');

    await orchestrator.reconcileAll();
    await orchestrator.waitIdle();

    assert.equal(sentMessages.length, 0);
    const finalChain = env.store.getChain('user-dec-1');
    assert.equal(finalChain.status, 'done');
    assert.equal(finalChain.decision_owner, 'user');
    assert.match(finalChain.reason, /decision_owner=user/);
  } finally {
    env.cleanup();
  }
});

test('review_runner=external captures diff snapshot, marks needs_review, and releases workspace lock', async () => {
  const env = makeTempEnv({ withGit: true });
  try {
    const deps = {
      config: env.config,
      stateStore: env.store,
      sendToast: async () => {},
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => ({ conversationId: 'conv-ext-rev' }),
      sendMessage: async () => ({ stdout: 'ok' }),
    };

    const orchestrator = createOrchestrator(deps);
    const res = await dispatchTask(
      {
        taskId: 'ext-rev-1',
        workspace: env.workspace,
        project: 'Demo',
        prompt: '修改配置',
        reviewRunner: 'external',
        handoffArchive: true,
      },
      { ...deps, orchestrator },
    );

    fs.writeFileSync(path.join(env.workspace, 'index.js'), 'export const a = 99;\n', 'utf8');
    fs.mkdirSync(path.dirname(res.feedbackPath), { recursive: true });
    fs.writeFileSync(res.feedbackPath, '---\nstatus: done\n---\nDone', 'utf8');

    await orchestrator.reconcileAll();
    const chain = env.store.getChain('ext-rev-1');
    assert.equal(chain.status, 'done');
    assert.equal(chain.verdict, 'needs_review');
    assert.equal(env.store.hasActiveWorkspaceChain(env.workspace), false);
    assert.ok(chain.diff_path && fs.existsSync(chain.diff_path));
    assert.match(fs.readFileSync(chain.diff_path, 'utf8'), /export const a = 99;/);
  } finally {
    env.cleanup();
  }
});

test('Agy read-only step violating git snapshot is immediately blocked', async () => {
  const env = makeTempEnv({ withGit: true });
  try {
    const deps = {
      config: env.config,
      stateStore: env.store,
      sendToast: async () => {},
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => ({ conversationId: 'conv-ro' }),
    };
    const orchestrator = createOrchestrator(deps);
    const res = await dispatchTask(
      {
        taskId: 'ro-1',
        workspace: env.workspace,
        project: 'Demo',
        prompt: '只读审查代码',
        mode: 'read-only',
        handoffArchive: true,
      },
      { ...deps, orchestrator },
    );

    // Violate read-only by modifying tracked file
    fs.writeFileSync(path.join(env.workspace, 'index.js'), 'export const a = 666;\n', 'utf8');
    fs.mkdirSync(path.dirname(res.feedbackPath), { recursive: true });
    fs.writeFileSync(res.feedbackPath, '---\nstatus: done\nverdict: deliverable\n---\nLooked fine', 'utf8');

    await orchestrator.reconcileAll();
    const chain = env.store.getChain('ro-1');
    assert.equal(chain.status, 'blocked');
    assert.equal(chain.verdict, 'blocked');
    assert.match(chain.reason, /Read-only violation/);
  } finally {
    env.cleanup();
  }
});

test('Agy timeout recovery marks stalled step blocked and unlocks workspace', async () => {
  const env = makeTempEnv();
  let fakeNow = Date.parse('2026-12-07T10:00:00Z');
  try {
    const deps = {
      config: { ...env.config, agyTimeoutMs: 1000 },
      stateStore: env.store,
      sendToast: async () => {},
      ensureAgyReady: async () => ({ ready: true, launched: false }),
      newConversation: async () => ({ conversationId: 'conv-stall' }),
      getConversationMetadata: async () => ({ status: 'idle' }),
      now: () => fakeNow,
    };
    const orchestrator = createOrchestrator(deps);
    await dispatchTask(
      { taskId: 'stall-1', workspace: env.workspace, project: 'Demo', prompt: '慢任务' },
      { ...deps, orchestrator },
    );
    // Advance clock beyond agyTimeoutMs
    fakeNow += 5000;
    await orchestrator.reconcileAll();
    const chain = env.store.getChain('stall-1');
    assert.equal(chain.status, 'blocked');
    assert.match(chain.reason, /timed out/i);
    assert.equal(env.store.hasActiveWorkspaceChain(env.workspace), false);
  } finally {
    env.cleanup();
  }
});

test('runner=external writes task file without executing locally, and reply wakes codex chain', async () => {
  const env = makeTempEnv();
  try {
    const extRes = await dispatchTask(
      {
        taskId: 'ext-01',
        workspace: env.workspace,
        project: 'Demo',
        runner: 'external',
        drafter: 'dot',
        prompt: '留给外部端处理',
      },
      { config: env.config, stateStore: env.store, sendToast: async () => {} },
    );
    assert.equal(extRes.status, 'ready');
    assert.equal(extRes.runner, 'external');
    assert.ok(fs.existsSync(extRes.taskFilePath));

    let resumedPrompt = '';
    const deps = {
      config: env.config,
      stateStore: env.store,
      sendToast: async () => {},
      codexRunner: {
        execute: async (job) => ({
          conversationId: 'thr-codex-1',
          actualRunner: 'codex',
          actualModel: 'gpt-6.2-sol',
          status: 'done',
          verdict: 'deliverable',
          decisionOwner: 'none',
          feedbackPath: job.feedbackPath,
          feedbackMarkdown: '',
          feedback: {},
        }),
        resume: async (job, prompt) => {
          resumedPrompt = prompt;
          return {
            conversationId: job.conversationId,
            actualRunner: 'codex',
            actualModel: 'gpt-6.2-sol',
            status: 'done',
            verdict: 'deliverable',
            decisionOwner: 'none',
            feedbackPath: job.feedbackPath,
            feedbackMarkdown: '',
            feedback: {},
          };
        },
      },
    };
    const orchestrator = createOrchestrator(deps);
    await dispatchTask(
      {
        taskId: 'codex-01',
        workspace: env.workspace,
        project: 'Demo',
        runner: 'codex',
        autoReview: false,
        prompt: '首轮执行',
      },
      { ...deps, orchestrator },
    );
    await orchestrator.waitIdle();

    const replyRes = await replyTask('codex-01', '追加一个改动', { ...deps, orchestrator });
    assert.equal(replyRes.async, true);
    assert.equal(replyRes.runner, 'codex');
    await orchestrator.waitIdle();
    assert.equal(resumedPrompt, '追加一个改动');
  } finally {
    env.cleanup();
  }
});
