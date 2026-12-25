import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { runCli } from '../src/cli.mjs';
import { startBridgeDaemon } from '../src/daemon.mjs';
import { createOrchestrator } from '../src/orchestrator.mjs';
import { createStateStore } from '../src/state.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ask-dot-test-'));
}

function makeMemoryStream() {
  let out = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      out += chunk.toString();
      cb();
    },
  });
  return { stream, text: () => out };
}

function makeDoorbellConfig() {
  return {
    enabled: true,
    provider: 'agentmail',
    baseUrl: 'https://api.agentmail.to',
    apiKey: 'am_test_secret',
    inboxId: 'bot@agentmail.to',
    from: 'bot@agentmail.to',
    to: 'reviewer@example.com',
    events: ['needs_review'],
    syncDelayMs: 0,
  };
}

test('ask-dot full roundtrip: request -> doorbell -> dot reply -> auto-resume Agy idempotently', async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, 'state');
  const handoffRoot = path.join(dir, 'handoff');
  const workspace = path.join(dir, 'MyApp');
  fs.mkdirSync(workspace, { recursive: true });

  const sentMails = [];
  const resumedCalls = [];
  const toasts = [];
  let codexCalled = false;

  const mockFetch = async (_url, init) => {
    sentMails.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ message_id: `msg-${sentMails.length}`, thread_id: 'thr-1' }),
    };
  };

  const mockRunGit = async (args) => {
    if (args.includes('rev-parse') && args.includes('--is-inside-work-tree')) {
      return { code: 0, stdout: 'true\n', stderr: '' };
    }
    if (args.includes('rev-parse') && args.includes('HEAD')) {
      return { code: 0, stdout: 'abc1234\n', stderr: '' };
    }
    if (args.includes('--abbrev-ref')) {
      return { code: 0, stdout: 'main\n', stderr: '' };
    }
    if (args.includes('--shortstat')) {
      return { code: 0, stdout: ' 1 file changed, 10 insertions(+)\n', stderr: '' };
    }
    if (args.includes('diff')) {
      return { code: 0, stdout: 'diff --git a/src/app.ts b/src/app.ts\n+console.log("ok");\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };

  const orch = createOrchestrator({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot: dir },
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-origin-123' },
    fetch: mockFetch,
    doorbellConfig: makeDoorbellConfig(),
    runGit: mockRunGit,
    externalSettleMs: 0,
    sendToast: async (title, msg) => {
      toasts.push({ title, msg });
    },
    agyRunner: {
      resume: async (job, prompt) => {
        resumedCalls.push({ job, prompt });
        return { conversationId: job.conversationId };
      },
    },
    codexRunner: {
      execute: async () => {
        codexCalled = true;
        throw new Error('Codex CLI must never be called by ask-dot');
      },
    },
  });

  try {
    const res = await orch.requestExternalDot({
      workspace,
      project: 'MyApp',
      title: '审查前端性能改造',
      kind: 'review',
      prompt: '请只读审查本次性能与弹窗动画改造，重点检查竞态和清理逻辑。',
    });

    assert.equal(codexCalled, false);
    assert.equal(res.kind, 'review');
    assert.equal(res.round, 1);
    assert.equal(res.targetConversationId, 'conv-origin-123');
    assert.equal(res.autoResume, true);
    assert.equal(res.diffCaptured, true);
    assert.equal(fs.existsSync(res.requestPath), true);
    assert.equal(fs.existsSync(res.diffPath), true);
    assert.equal(fs.existsSync(res.summaryPath), true);

    // Must not lock local workspace queue
    const store = createStateStore(stateDir);
    assert.equal(store.hasActiveWorkspaceChain(workspace), false);

    // Doorbell carries metadata-only auto_execute & reply_file instructions
    assert.equal(sentMails.length, 1);
    assert.equal(sentMails[0].subject, `[Agy-Handoff] needs_review ${res.handoffId}`);
    assert.match(sentMails[0].text, /^kind: review$/m);
    assert.match(sentMails[0].text, /^auto_execute: true$/m);
    assert.match(sentMails[0].text, new RegExp(`^reply_file: MyApp/feedback/${res.handoffId}-review-r1\\.md$`, 'm'));
    assert.doesNotMatch(sentMails[0].text, /console\.log/);

    // Before dot writes reply -> reconcileAll does nothing
    await orch.reconcileAll();
    assert.equal(resumedCalls.length, 0);

    // Partial tiny write -> ignored safely
    fs.writeFileSync(res.expectedReplyPath, 'draft', 'utf8');
    await orch.reconcileAll();
    assert.equal(resumedCalls.length, 0);

    // Dot writes full structured review report -> Sidecar auto-wakes original Agy conversation
    fs.writeFileSync(
      res.expectedReplyPath,
      [
        '---',
        `handoff_id: ${res.handoffId}`,
        `task_id: ${res.handoffId}-review-r1`,
        'stage: review',
        'round: 1',
        'status: done',
        'verdict: needs_revision',
        'decision_owner: runner',
        'actual_runner: dot',
        'mode: read-only',
        '---',
        '',
        '## 1. 完成了什么 / 核心发现',
        '发现 1 处清理缺陷：弹窗卸载时未清除定时器。',
        '',
        '## 2. 怎么验证的（命令与结果）',
        '静态审查 diff 快照。',
      ].join('\n'),
      'utf8',
    );

    await orch.reconcileAll();
    assert.equal(resumedCalls.length, 1);
    assert.equal(resumedCalls[0].job.conversationId, 'conv-origin-123');
    assert.match(resumedCalls[0].prompt, new RegExp(`\\[AGY-DOT-CALLBACK:${res.handoffId}:r1\\]`));
    assert.doesNotMatch(resumedCalls[0].prompt, /\[AGY-BRIDGE-TASK:/);
    assert.match(resumedCalls[0].prompt, /needs_revision/);
    assert.match(resumedCalls[0].prompt, /弹窗卸载时未清除定时器/);

    const chainAfter = store.getChain(res.handoffId);
    assert.equal(chainAfter.external_callback.status, 'delivered');
    assert.equal(chainAfter.verdict, 'needs_revision');

    // Second reconcileAll is strictly idempotent (never double-wakes Agy)
    await orch.reconcileAll();
    assert.equal(resumedCalls.length, 1);

    // Round 2 follow-up via same handoffId increments round & fires new doorbell
    const res2 = await orch.requestExternalDot({
      handoffId: res.handoffId,
      workspace,
      project: 'MyApp',
      prompt: '已修复定时器清理问题，请复检 r2。',
    });
    assert.equal(res2.round, 2);
    assert.equal(sentMails.length, 2);
    assert.match(sentMails[1].text, /^review_round: 2$/m);
    assert.match(sentMails[1].text, new RegExp(`^reply_file: MyApp/feedback/${res.handoffId}-review-r2\\.md$`, 'm'));

    // Exceeding max_rounds (3) throws clear guard error
    await orch.requestExternalDot({
      handoffId: res.handoffId,
      workspace,
      project: 'MyApp',
      prompt: '第 3 轮复检',
    });
    await assert.rejects(
      () =>
        orch.requestExternalDot({
          handoffId: res.handoffId,
          workspace,
          project: 'MyApp',
          prompt: '第 4 轮应被拦截',
        }),
      /exceeded max_rounds/i,
    );
    assert.equal(codexCalled, false);
    assert.ok(toasts.some((t) => t.title.includes('dot 已回传')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ask-dot research mode over daemon HTTP IPC & CLI parses flags and wakes Agy with research guidance', async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, 'state');
  const handoffRoot = path.join(dir, 'handoff');
  fs.mkdirSync(handoffRoot, { recursive: true });

  const resumed = [];
  const daemon = await startBridgeDaemon({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot: dir, debounceMs: 50, pollIntervalMs: 60_000 },
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1', AGY_BRIDGE_DISABLE_DOORBELL: '1' },
    externalSettleMs: 0,
    agyRunner: {
      resume: async (job, prompt) => {
        resumed.push({ job, prompt });
        return { conversationId: job.conversationId };
      },
    },
  });

  try {
    const out = makeMemoryStream();
    const err = makeMemoryStream();
    const code = await runCli(
      [
        'ask-dot',
        '--kind',
        'research',
        '--project',
        'DemoProj',
        '--title',
        '大日志根因分析',
        '--no-diff',
        '--json',
        '--prompt',
        '请帮我对比三种长列表虚拟化方案的迁移风险。',
      ],
      {
        config: { stateDir, handoffRoot, defaultWorkspaceRoot: dir },
        env: {
          ANTIGRAVITY_CONVERSATION_ID: 'conv-research-99',
          AGY_BRIDGE_DISABLE_NOTIFY: '1',
          AGY_BRIDGE_DISABLE_DOORBELL: '1',
        },
        stdout: out.stream,
        stderr: err.stream,
      },
    );

    assert.equal(code, 0, err.text());
    const parsed = JSON.parse(out.text());
    assert.equal(parsed.kind, 'research');
    assert.equal(parsed.diffCaptured, false);
    assert.equal(parsed.targetConversationId, 'conv-research-99');

    fs.writeFileSync(
      parsed.expectedReplyPath,
      [
        '---',
        `handoff_id: ${parsed.handoffId}`,
        'stage: review',
        'round: 1',
        'status: done',
        'verdict: deliverable',
        'decision_owner: none',
        'actual_runner: dot',
        'mode: read-only',
        '---',
        '',
        '## 1. 完成了什么 / 核心发现',
        '推荐方案 B：@tanstack/react-virtual，侵入性最低且支持动态行高。',
      ].join('\n'),
      'utf8',
    );

    await daemon.orchestrator.reconcileAll();
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].job.conversationId, 'conv-research-99');
    assert.match(resumed[0].prompt, /深度调研\/分析/);
    assert.match(resumed[0].prompt, /@tanstack\/react-virtual/);
  } finally {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('external callback retries up to 3 times on transient Agy resume error then marks failed', async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, 'state');
  const handoffRoot = path.join(dir, 'handoff');

  let attempts = 0;
  const orch = createOrchestrator({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot: dir },
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-flaky', AGY_BRIDGE_DISABLE_NOTIFY: '1', AGY_BRIDGE_DISABLE_DOORBELL: '1' },
    externalSettleMs: 0,
    agyRunner: {
      resume: async () => {
        attempts += 1;
        throw new Error('temporary LS busy');
      },
    },
  });

  try {
    const res = await orch.requestExternalDot({
      project: 'RetryProj',
      kind: 'research',
      prompt: '分析缓存策略',
    });

    fs.writeFileSync(
      res.expectedReplyPath,
      '---\nverdict: deliverable\nactual_runner: dot\n---\n\n## 1. 完成了什么 / 核心发现\n建议使用 LRU 缓存并限制条目上限。',
      'utf8',
    );

    const store = createStateStore(stateDir);
    await orch.reconcileAll();
    assert.equal(store.getChain(res.handoffId).external_callback.status, 'waiting');
    await orch.reconcileAll();
    assert.equal(store.getChain(res.handoffId).external_callback.status, 'waiting');
    await orch.reconcileAll();
    assert.equal(attempts, 3);
    assert.equal(store.getChain(res.handoffId).external_callback.status, 'failed');

    // No further infinite retries after marking failed
    await orch.reconcileAll();
    assert.equal(attempts, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
