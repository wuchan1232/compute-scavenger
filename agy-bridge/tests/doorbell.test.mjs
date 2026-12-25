import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { runCli } from '../src/cli.mjs';
import {
  buildDoorbellPayload,
  computeReviewRound,
  loadDoorbellConfig,
  notifyDoorbellIfNeeded,
} from '../src/doorbell.mjs';
import { createOrchestrator } from '../src/orchestrator.mjs';
import { createStateStore } from '../src/state.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doorbell-test-'));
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

test('buildDoorbellPayload uses Dot subject format and metadata-only body (no code/diff)', () => {
  const payload = buildDoorbellPayload(
    {
      handoff_id: 'ho-demo-001',
      project: 'DemoProject',
      status: 'needs_review',
      verdict: 'needs_review',
      original_prompt: 'SECRET CODE SNIPPET: const token = 12345;',
      summary_path: 'C:\\handoff\\Agy-Handoff\\DemoProject\\feedback\\ho-demo-001-summary.md',
      steps: [
        { stage: 'execute', round: 1 },
        { stage: 'review', round: 2 },
      ],
    },
    { handoffRoot: 'C:\\handoff\\Agy-Handoff' },
  );

  assert.equal(payload.subject, '[Agy-Handoff] needs_review ho-demo-001');
  assert.equal(payload.reviewRound, 2);
  assert.equal(payload.dedupeKey, 'ho-demo-001:r2');
  assert.match(payload.text, /^handoff_id: ho-demo-001$/m);
  assert.match(payload.text, /^review_round: 2$/m);
  assert.match(payload.text, /^project: DemoProject$/m);
  assert.match(payload.text, /^summary_file: DemoProject\/feedback\/ho-demo-001-summary\.md$/m);
  assert.doesNotMatch(payload.text, /SECRET CODE SNIPPET/);
  assert.doesNotMatch(payload.text, /diff --git/);
});

test('computeReviewRound falls back to fix_round + 1 when no internal review step ran', () => {
  assert.equal(computeReviewRound({ fix_round: 0, steps: [{ stage: 'execute', round: 1 }] }), 1);
  assert.equal(computeReviewRound({ fix_round: 1, steps: [{ stage: 'execute', round: 2 }] }), 2);
});

test('notifyDoorbellIfNeeded skips when unconfigured, disabled by env, non-matching event, or duplicate round', async () => {
  const dir = makeTempDir();
  try {
    const unconfigured = await notifyDoorbellIfNeeded(
      { handoff_id: 'ho-1', status: 'needs_review', verdict: 'needs_review' },
      { stateDir: dir, env: {} },
    );
    assert.equal(unconfigured.sent, false);
    assert.equal(unconfigured.reason, 'not_configured');

    const cfg = {
      enabled: true,
      provider: 'agentmail',
      baseUrl: 'https://api.agentmail.to',
      apiKey: 'am_test_key',
      inboxId: 'bot@agentmail.to',
      from: 'bot@agentmail.to',
      to: 'reviewer@example.com',
      events: ['needs_review'],
      syncDelayMs: 0,
    };

    const envDisabled = await notifyDoorbellIfNeeded(
      { handoff_id: 'ho-1', status: 'needs_review', verdict: 'needs_review' },
      { doorbellConfig: cfg, env: { AGY_BRIDGE_DISABLE_DOORBELL: '1' } },
    );
    assert.equal(envDisabled.sent, false);
    assert.equal(envDisabled.reason, 'disabled_by_env');

    let called = 0;
    const mockFetch = async () => {
      called += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ message_id: 'm1', thread_id: 't1' }) };
    };

    const doneEvent = await notifyDoorbellIfNeeded(
      { handoff_id: 'ho-1', status: 'done', verdict: 'deliverable' },
      { doorbellConfig: cfg, env: {}, fetchImpl: mockFetch },
    );
    assert.equal(doneEvent.sent, false);
    assert.equal(doneEvent.reason, 'event_not_matched');
    assert.equal(called, 0);

    const dupEvent = await notifyDoorbellIfNeeded(
      {
        handoff_id: 'ho-1',
        status: 'needs_review',
        verdict: 'needs_review',
        fix_round: 0,
        doorbell_notified_keys: ['ho-1:r1'],
      },
      { doorbellConfig: cfg, env: {}, fetchImpl: mockFetch },
    );
    assert.equal(dupEvent.sent, false);
    assert.equal(dupEvent.reason, 'already_notified');
    assert.equal(called, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('notifyDoorbellIfNeeded sends via AgentMail REST API and degrades gracefully on failure', async () => {
  const requests = [];
  const cfg = {
    enabled: true,
    provider: 'agentmail',
    baseUrl: 'https://api.agentmail.to',
    apiKey: 'am_secret_123',
    inboxId: 'bot@agentmail.to',
    from: 'bot@agentmail.to',
    to: 'reviewer@example.com',
    events: ['needs_review'],
    syncDelayMs: 0,
  };

  const res = await notifyDoorbellIfNeeded(
    {
      handoff_id: 'ho-2026-xyz',
      project: 'DemoProject',
      status: 'needs_review',
      verdict: 'needs_review',
      summary_path: '/handoff/DemoProject/feedback/ho-2026-xyz-summary.md',
    },
    {
      handoffRoot: '/handoff',
      doorbellConfig: cfg,
      env: {},
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ message_id: 'msg-99', thread_id: 'thr-88' }),
        };
      },
    },
  );

  assert.equal(res.sent, true);
  assert.equal(res.messageId, 'msg-99');
  assert.equal(res.dedupeKey, 'ho-2026-xyz:r1');
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    'https://api.agentmail.to/v0/inboxes/bot%40agentmail.to/messages/send',
  );
  assert.equal(requests[0].init.headers.Authorization, 'Bearer am_secret_123');
  const sentBody = JSON.parse(requests[0].init.body);
  assert.deepEqual(sentBody.to, ['reviewer@example.com']);
  assert.equal(sentBody.subject, '[Agy-Handoff] needs_review ho-2026-xyz');
  assert.match(sentBody.text, /summary_file: DemoProject\/feedback\/ho-2026-xyz-summary\.md/);

  const logs = [];
  const failed = await notifyDoorbellIfNeeded(
    { handoff_id: 'ho-fail', status: 'needs_review', verdict: 'needs_review' },
    {
      doorbellConfig: cfg,
      env: {},
      logger: (msg) => logs.push(msg),
      fetchImpl: async () => ({ ok: false, status: 502, text: async () => 'bad gateway' }),
    },
  );
  assert.equal(failed.sent, false);
  assert.match(failed.error, /HTTP 502/);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /am_secret_123/);
});

test('orchestrator finalizeChain triggers doorbell once for needs_review and persists dedupe key', async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, 'state');
  const handoffRoot = path.join(dir, 'handoff');
  const workspace = path.join(dir, 'ws');
  const feedbackDir = path.join(handoffRoot, 'Demo', 'feedback');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(feedbackDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const doorbellFile = path.join(stateDir, 'doorbell.json');
  fs.writeFileSync(
    doorbellFile,
    JSON.stringify({
      enabled: true,
      provider: 'agentmail',
      baseUrl: 'https://api.agentmail.to',
      apiKey: 'am_local_key',
      inboxId: 'bot@agentmail.to',
      from: 'bot@agentmail.to',
      to: 'reviewer@example.com',
      events: ['needs_review'],
      syncDelayMs: 0,
    }),
    'utf8',
  );

  const calls = [];
  const store = createStateStore(stateDir);
  const feedbackPath = path.join(feedbackDir, 'ho-ext-1-exec-r1.md');
  fs.writeFileSync(
    feedbackPath,
    [
      '---',
      'status: done',
      'verdict: deliverable',
      '---',
      '## Completed',
      'Implemented feature.',
      '## Changed Files',
      '- index.js',
      '## Verification',
      'Passed.',
      '## Unverified / Risks',
      'None.',
      '## Next Steps',
      'External review.',
    ].join('\n'),
    'utf8',
  );

  const step = {
    key: 'execute:r1',
    task_id: 'task-1',
    stage: 'execute',
    round: 1,
    runner: 'agy',
    actual_runner: 'agy',
    actual_model: 'agy-default',
    mode: 'write',
    status: 'running',
    feedback_path: feedbackPath,
    conversation_id: 'conv-1',
    started_at: '2026-12-07T00:00:00.000Z',
  };

  store.upsertChain({
    handoff_id: 'ho-ext-1',
    main_task_id: 'task-1',
    project: 'Demo',
    title: 'External Review Test',
    workspace,
    feedback_dir: feedbackDir,
    runner: 'agy',
    mode: 'write',
    auto_review: true,
    review_runner: 'external',
    max_auto_fix_rounds: 1,
    fix_round: 0,
    status: 'running',
    active_step: step,
    steps: [step],
    dispatched_keys: ['execute:r1'],
  });

  const loaded = loadDoorbellConfig({ stateDir, env: {} });
  assert.equal(loaded.enabled, true);

  try {
    const orchestrator = createOrchestrator({
      config: { stateDir, handoffRoot, agyTimeoutMs: 600_000, codexTimeoutMs: 600_000 },
      env: {},
      stateStore: store,
      sendToast: async () => {},
      getConversationMetadata: async () => ({ status: 'idle' }),
      fetch: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ message_id: 'm-ext-1' }),
        };
      },
    });

    await orchestrator.reconcileChain('ho-ext-1');
    const chain = store.getChain('ho-ext-1');
    assert.equal(chain.status, 'done');
    assert.equal(chain.verdict, 'needs_review');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.subject, '[Agy-Handoff] needs_review ho-ext-1');
    assert.deepEqual(chain.doorbell_notified_keys, ['ho-ext-1:r1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI mail-test sends doorbell test and never prints apiKey', async () => {
  const out = makeMemoryStream();
  const err = makeMemoryStream();
  const code = await runCli(['mail-test', 'ho-cli-test', '--json'], {
    stdout: out.stream,
    stderr: err.stream,
    env: {},
    config: { stateDir: 'unused', handoffRoot: '/handoff' },
    doorbellConfig: {
      enabled: true,
      provider: 'agentmail',
      baseUrl: 'https://api.agentmail.to',
      apiKey: 'am_never_leak_this',
      inboxId: 'bot@agentmail.to',
      from: 'bot@agentmail.to',
      to: 'reviewer@example.com',
      events: ['needs_review'],
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ message_id: 'm-cli-1', thread_id: 't-cli-1' }),
    }),
  });

  assert.equal(code, 0);
  assert.equal(err.text(), '');
  assert.doesNotMatch(out.text(), /am_never_leak_this/);
  const parsed = JSON.parse(out.text());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.subject, '[Agy-Handoff] needs_review ho-cli-test');
  assert.equal(parsed.messageId, 'm-cli-1');
});
