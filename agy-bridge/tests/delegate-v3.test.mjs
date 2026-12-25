import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { parseCliArgs, runCli } from '../src/cli.mjs';
import {
  buildExternalRequestMarkdown,
  normalizeExternalKind,
  packAttachmentSlices,
  parseAttachmentSliceSpec,
} from '../src/contracts.mjs';
import { startBridgeDaemon } from '../src/daemon.mjs';
import { createOrchestrator } from '../src/orchestrator.mjs';
import { createStateStore } from '../src/state.mjs';
import {
  isPathInsideWorkspace,
  parsePatchDeliverables,
  verifyExternalDelivery,
} from '../src/verifier.mjs';
import { inspectWorkersStatus } from '../src/workers.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-delegate-v3-'));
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

test('packAttachmentSlices handles line ranges, Windows drive paths, binary skip, and truncation', () => {
  const dir = makeTempDir();
  try {
    const srcDir = path.join(dir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const appPath = path.join(srcDir, 'app.mjs');
    fs.writeFileSync(appPath, ['line1', 'line2', 'line3', 'line4', 'line5'].join('\n'), 'utf8');
    const bigPath = path.join(srcDir, 'big.txt');
    fs.writeFileSync(bigPath, 'A'.repeat(200), 'utf8');
    const imgPath = path.join(srcDir, 'preview.png');
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));

    // Ensure Windows-style drive spec does not split on drive colon
    const winSpec = parseAttachmentSliceSpec('C:\\workspace\\demo\\src\\app.mjs:10-20');
    assert.equal(winSpec.fileSpec, 'C:\\workspace\\demo\\src\\app.mjs');
    assert.equal(winSpec.startLine, 10);
    assert.equal(winSpec.endLine, 20);

    const packed = packAttachmentSlices(
      'src/app.mjs:2-4, src/preview.png, src/big.txt',
      dir,
      { maxFileChars: 50, maxTotalChars: 120 },
    );

    assert.equal(packed.items.length, 3);
    assert.equal(packed.inlinedCount, 2);
    assert.match(packed.inlinedMarkdown, /line2\nline3\nline4/);
    assert.doesNotMatch(packed.inlinedMarkdown, /line1/);
    assert.doesNotMatch(packed.inlinedMarkdown, /line5/);
    assert.equal(packed.items[1].isBinary, true);
    assert.equal(packed.items[1].inlined, false);
    assert.equal(packed.items[2].truncated, true);
    assert.match(packed.inlinedMarkdown, /已截断/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('contracts render 5 kinds with acceptance, constraints, and output contract', () => {
  assert.equal(normalizeExternalKind('code'), 'patch');
  assert.equal(normalizeExternalKind('copy'), 'draft');
  assert.equal(normalizeExternalKind('json'), 'review');
  assert.equal(normalizeExternalKind('clean'), 'transform');

  const patchReq = buildExternalRequestMarkdown({
    handoffId: 'h-1',
    title: '实现工具函数',
    project: 'Demo',
    workspace: 'C:\\workspace\\Demo',
    kind: 'patch',
    round: 1,
    pool: 'primary',
    worker: 'dot',
    prompt: '新增 helper 函数',
    acceptance: '1. 导出 formatPrice\n2. 通过单测',
    constraints: '不引入第三方库',
    verifyCmd: 'node --test tests/helper.test.mjs',
    replyPath: 'G:\\handoff\\Demo\\feedback\\h-1-review-r1.md',
    handoffRoot: 'G:\\handoff',
  });
  assert.match(patchReq, /### FILE_EDIT:/);
  assert.match(patchReq, /### FILE_WRITE:/);
  assert.match(patchReq, /## 验收标准（Acceptance Criteria）/);
  assert.match(patchReq, /导出 formatPrice/);
  assert.match(patchReq, /## 硬约束与不做清单（Non-Goals）/);
  assert.match(patchReq, /不引入第三方库/);
  assert.match(patchReq, /node --test tests\/helper\.test\.mjs/);
  assert.doesNotMatch(patchReq, /严禁另开 Work/);
  assert.match(patchReq, /producer_policy: tier_heavy/);
  assert.match(patchReq, /GPT-6\.2 Astra/);
  assert.match(patchReq, /agy-provenance/);
  assert.match(patchReq, /严禁.*codex/i);

  const draftReq = buildExternalRequestMarkdown({
    handoffId: 'h-2',
    project: 'Demo',
    kind: 'draft',
    prompt: '撰写小红书脚本',
    replyPath: 'G:\\handoff\\Demo\\feedback\\h-2-review-r1.md',
    handoffRoot: 'G:\\handoff',
  });
  assert.match(draftReq, /直接交付完整可用的成品正文/);

  const transformReq = buildExternalRequestMarkdown({
    handoffId: 'h-3',
    project: 'Demo',
    kind: 'transform',
    prompt: '清洗列表为 JSON',
    replyPath: 'G:\\handoff\\Demo\\feedback\\h-3-review-r1.md',
    handoffRoot: 'G:\\handoff',
  });
  assert.match(transformReq, /严格可机解析的结构化数据块/);
});

test('verifier checks CRLF FILE_EDIT anchors, traversal, duplicate matches, and transform JSON', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'mod.mjs'),
      'export function a() {\r\n  return 1;\r\n}\r\n\r\nexport function dup() {\r\n  return 0;\r\n}\r\nexport function dup2() {\r\n  return 0;\r\n}\r\n',
      'utf8',
    );

    assert.equal(isPathInsideWorkspace(dir, 'src/mod.mjs'), true);
    assert.equal(isPathInsideWorkspace(dir, '../outside.txt'), false);
    assert.equal(isPathInsideWorkspace(dir, 'C:\\Windows\\system32\\x.txt'), false);

    // Valid FILE_EDIT with CRLF normalization + FILE_WRITE
    const validMd = [
      '### FILE_EDIT: src/mod.mjs',
      '```search',
      'export function a() {',
      '  return 1;',
      '}',
      '```',
      '```replace',
      'export function a() {',
      '  return 42;',
      '}',
      '```',
      '### FILE_WRITE: src/new.mjs',
      '```js',
      'export const ok = true;',
      '```',
    ].join('\n');
    const parsedOk = parsePatchDeliverables(validMd);
    assert.equal(parsedOk.parseErrors.length, 0);
    assert.equal(parsedOk.edits.length, 1);
    assert.equal(parsedOk.writes.length, 1);
    const gateOk = verifyExternalDelivery({
      kind: 'patch',
      rawBody: validMd,
      parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: validMd },
      workspace: dir,
    });
    assert.equal(gateOk.passed, true);

    // Path traversal + missing anchor + ambiguous duplicate match
    const badMd = [
      '### FILE_EDIT: ../escape.mjs',
      '```search',
      'foo',
      '```',
      '```replace',
      'bar',
      '```',
      '### FILE_EDIT: src/mod.mjs',
      '```search',
      '  return 0;',
      '```',
      '```replace',
      '  return 9;',
      '```',
      '### FILE_EDIT: src/mod.mjs',
      '```search',
      'nonexistent line',
      '```',
      '```replace',
      'x',
      '```',
    ].join('\n');
    const gateBad = verifyExternalDelivery({
      kind: 'patch',
      rawBody: badMd,
      parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: badMd },
      workspace: dir,
    });
    assert.equal(gateBad.passed, false);
    assert.equal(gateBad.issues.length, 3);
    assert.match(gateBad.issues[0], /越界/);
    assert.match(gateBad.issues[1], /匹配了 2 处/);
    assert.match(gateBad.issues[2], /未找到精确匹配/);

    // Transform JSON verification
    const goodJson = '```json\n{"items": [1, 2]}\n```';
    const badJson = '```json\n{"items": [1, }\n```';
    assert.equal(
      verifyExternalDelivery({
        kind: 'transform',
        rawBody: goodJson,
        parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: goodJson },
        outputFormat: 'JSON',
      }).passed,
      true,
    );
    const jsonFail = verifyExternalDelivery({
      kind: 'transform',
      rawBody: badJson,
      parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: badJson },
      outputFormat: 'JSON',
    });
    assert.equal(jsonFail.passed, false);
    assert.match(jsonFail.issues[0], /JSON 解析失败/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-bounce retries failed patch anchor without waking Agy, then resumes Agy on round 2 pass', async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, 'state');
  const handoffRoot = path.join(dir, 'handoff');
  const workspace = path.join(dir, 'MyApp');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');

  const resumed = [];
  const sentMails = [];
  let codexCalled = false;

  const orch = createOrchestrator({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot: dir },
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-bounce-1' },
    externalSettleMs: 0,
    doorbellConfig: {
      enabled: true,
      provider: 'agentmail',
      apiKey: 'am_test',
      inboxId: 'bot@agentmail.to',
      to: 'reviewer@example.com',
      events: ['needs_review'],
      syncDelayMs: 0,
    },
    fetch: async (_url, init) => {
      sentMails.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => JSON.stringify({ message_id: `m-${sentMails.length}` }) };
    },
    sendToast: async () => {},
    agyRunner: {
      resume: async (job, prompt) => {
        resumed.push({ job, prompt });
        return { conversationId: job.conversationId };
      },
    },
    codexRunner: {
      execute: async () => {
        codexCalled = true;
        throw new Error('Codex must not be called');
      },
    },
  });

  try {
    const r1 = await orch.delegateExternal({
      workspace,
      project: 'MyApp',
      kind: 'patch',
      attachments: 'src/calc.mjs',
      maxRounds: 3,
      prompt: '新增 sub 减法函数',
    });
    assert.equal(r1.round, 1);
    assert.equal(r1.inlinedAttachments, 1);
    assert.equal(sentMails.length, 1);

    // Round 1 reply has wrong search block -> auto-bounce to round 2 without waking Agy
    fs.writeFileSync(
      r1.expectedReplyPath,
      [
        '---',
        `handoff_id: ${r1.handoffId}`,
        'stage: execute',
        'round: 1',
        'status: done',
        'verdict: deliverable',
        'decision_owner: none',
        'actual_runner: dot',
        'mode: read-only',
        '---',
        '',
        '## 1. 完成了什么',
        '### FILE_EDIT: src/calc.mjs',
        '```search',
        'export const wrongName = () => 0;',
        '```',
        '```replace',
        'export const sub = (a, b) => a - b;',
        '```',
      ].join('\n'),
      'utf8',
    );

    await orch.reconcileAll();
    assert.equal(resumed.length, 0, 'Agy must NOT be woken on auto-bounced round 1');
    assert.equal(sentMails.length, 2, 'Round 2 bounce doorbell must fire automatically');

    const store = createStateStore(stateDir);
    const midChain = store.getChain(r1.handoffId);
    assert.equal(midChain.external_callback.status, 'waiting');
    assert.equal(midChain.external_callback.round, 2);

    const r2Request = fs.readFileSync(midChain.external_callback.request_path, 'utf8');
    assert.match(r2Request, /第 1 轮自动门禁未通过/);
    assert.match(r2Request, /未找到精确匹配/);

    // Round 2 reply has exact anchor -> gate passes -> wakes Agy once
    fs.writeFileSync(
      midChain.external_callback.expected_reply_path,
      [
        '---',
        `handoff_id: ${r1.handoffId}`,
        'stage: execute',
        'round: 2',
        'status: done',
        'verdict: deliverable',
        'decision_owner: none',
        'actual_runner: dot',
        'mode: read-only',
        '---',
        '',
        '## 1. 完成了什么',
        '### FILE_EDIT: src/calc.mjs',
        '```search',
        'export const add = (a, b) => a + b;',
        '```',
        '```replace',
        'export const add = (a, b) => a + b;',
        'export const sub = (a, b) => a - b;',
        '```',
        '',
        '```agy-provenance',
        JSON.stringify({
          schema_version: 2,
          shards: [
            {
              shard_id: 'main',
              producer_model: 'gpt-6.2-astra',
              fallback_used: false,
              attempts: [{ model: 'gpt-6.2-astra', result: 'success' }],
              attachment_ids: ['A001'],
              files: ['src/calc.mjs'],
            },
          ],
        }),
        '```',
      ].join('\n'),
      'utf8',
    );

    await orch.reconcileAll();
    assert.equal(resumed.length, 1);
    assert.match(resumed[0].prompt, /\[AGY-DOT-CALLBACK:/);
    assert.match(resumed[0].prompt, /自动门禁通过/);
    assert.equal(codexCalled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-bounce stops at maxRounds and hands failed gate back to Agy', async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, 'state');
  const handoffRoot = path.join(dir, 'handoff');
  const workspace = path.join(dir, 'MyApp');
  fs.mkdirSync(workspace, { recursive: true });

  const resumed = [];
  const orch = createOrchestrator({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot: dir },
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-cap-1', AGY_BRIDGE_DISABLE_DOORBELL: '1' },
    externalSettleMs: 0,
    sendToast: async () => {},
    agyRunner: {
      resume: async (job, prompt) => {
        resumed.push({ job, prompt });
        return { conversationId: job.conversationId };
      },
    },
  });

  try {
    const r1 = await orch.delegateExternal({
      workspace,
      project: 'MyApp',
      kind: 'patch',
      maxRounds: 1,
      prompt: '新增函数',
    });

    fs.writeFileSync(
      r1.expectedReplyPath,
      '---\nverdict: deliverable\nactual_runner: dot\n---\n\n## 1. 完成了什么\n无代码块纯文字回复。',
      'utf8',
    );
    await orch.reconcileAll();
    assert.equal(resumed.length, 1);
    assert.match(resumed[0].prompt, /自动门禁未通过/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pluggable workers: openai-compat sync execution, automatic 429 fallback, cli-exec, and secret redaction', async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, 'state');
  const handoffRoot = path.join(dir, 'handoff');
  const workspace = path.join(dir, 'MyApp');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'raw-data-123', 'utf8');

  const workersConfig = {
    defaultPool: 'api-pool',
    pools: {
      'api-pool': {
        description: '主备 API 降级链',
        order: ['api-primary', 'api-backup'],
      },
      'cli-pool': {
        order: ['custom-cli'],
      },
    },
    workers: {
      'api-primary': {
        type: 'openai-compat',
        enabled: true,
        baseUrl: 'https://primary.example.com/v1',
        model: 'model-a',
        apiKeyEnv: 'TEST_PRIMARY_KEY',
      },
      'api-backup': {
        type: 'openai-compat',
        enabled: true,
        baseUrl: 'https://backup.example.com/v1',
        model: 'model-b',
        apiKeyEnv: 'TEST_BACKUP_KEY',
      },
      'custom-cli': {
        type: 'cli-exec',
        enabled: true,
        command: 'my-worker',
        args: ['--in', '{{request_file}}'],
        model: 'cli-v1',
      },
    },
  };

  const resumed = [];
  let codexCalled = false;
  const calls = [];

  const mockFetch = async (url) => {
    calls.push(url);
    if (url.startsWith('https://primary.example.com')) {
      return { ok: false, status: 429, text: async () => 'rate limit exceeded' };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          model: 'model-b-2026',
          choices: [
            {
              message: {
                content: [
                  '## 1. 完成了什么 / 核心发现',
                  '```json',
                  '{"normalized": "data-123"}',
                  '```',
                ].join('\n'),
              },
            },
          ],
        }),
    };
  };

  const orch = createOrchestrator({
    config: { stateDir, handoffRoot, defaultWorkspaceRoot: dir },
    env: {
      ANTIGRAVITY_CONVERSATION_ID: 'conv-pool-1',
      TEST_PRIMARY_KEY: 'sk-super-secret-primary-999',
      TEST_BACKUP_KEY: 'sk-super-secret-backup-888',
      AGY_BRIDGE_DISABLE_DOORBELL: '1',
    },
    workersConfig,
    fetch: mockFetch,
    runCommand: async () => ({
      code: 0,
      stdout: '## 1. 完成了什么 / 核心发现\n这是由 cli-exec 生成的完整内容，长度足够通过草稿门禁检查。',
      stderr: '',
    }),
    sendToast: async () => {},
    agyRunner: {
      resume: async (job, prompt) => {
        resumed.push({ job, prompt });
        return { conversationId: job.conversationId };
      },
    },
    codexRunner: {
      execute: async () => {
        codexCalled = true;
        throw new Error('Codex must never be called');
      },
    },
  });

  try {
    // 1. Secret redaction check
    const statusText = JSON.stringify(
      inspectWorkersStatus({
        stateDir,
        env: { TEST_PRIMARY_KEY: 'sk-super-secret-primary-999', TEST_BACKUP_KEY: 'sk-super-secret-backup-888' },
        workersConfig,
      }),
    );
    assert.doesNotMatch(statusText, /sk-super-secret/);
    assert.match(statusText, /"hasApiKey":true/);

    // 2. Fallback from api-primary (429) -> api-backup (200) + JSON gate + Agy resume
    const res = await orch.delegateExternal({
      workspace,
      project: 'MyApp',
      kind: 'transform',
      pool: 'api-pool',
      attachments: 'note.txt',
      outputFormat: 'JSON',
      prompt: '提取数据为 JSON',
    });

    assert.equal(calls.length, 2);
    assert.equal(res.mode, 'sync');
    assert.equal(res.worker, 'api-backup');
    assert.equal(res.actualModel, 'model-b-2026');
    assert.equal(res.gatePassed, true);
    assert.equal(res.attemptedWorkers.length, 1);
    assert.equal(res.attemptedWorkers[0].worker, 'api-primary');
    assert.equal(resumed.length, 1);
    assert.match(resumed[0].prompt, /\[AGY-WORKER-CALLBACK:/);
    assert.match(resumed[0].prompt, /"normalized": "data-123"/);

    // 3. cli-exec pool
    const cliRes = await orch.delegateExternal({
      workspace,
      project: 'MyApp',
      kind: 'draft',
      pool: 'cli-pool',
      prompt: '生成草稿',
    });
    assert.equal(cliRes.mode, 'sync');
    assert.equal(cliRes.worker, 'custom-cli');
    assert.equal(cliRes.gatePassed, true);
    assert.equal(resumed.length, 2);
    assert.equal(codexCalled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI workers init/list/test and daemon /delegate & /workers routes work cleanly', async () => {
  const dir = makeTempDir();
  const stateDir = path.join(dir, 'state');
  const handoffRoot = path.join(dir, 'handoff');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });

  const cfg = { stateDir, handoffRoot, defaultWorkspaceRoot: dir, debounceMs: 50, pollIntervalMs: 60_000 };
  const daemon = await startBridgeDaemon({
    config: cfg,
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1', AGY_BRIDGE_DISABLE_DOORBELL: '1' },
  });

  try {
    // 1. workers init creates template without overwriting on second run
    const out1 = makeMemoryStream();
    const err1 = makeMemoryStream();
    const code1 = await runCli(['workers', 'init'], { config: cfg, stdout: out1.stream, stderr: err1.stream });
    assert.equal(code1, 0, err1.text());
    const workersFile = path.join(stateDir, 'workers.json');
    assert.equal(fs.existsSync(workersFile), true);
    const written = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
    assert.equal(Boolean(written.workers.codex), false);
    assert.equal(written.workers.dot.type, 'doorbell-drive');

    // 2. workers list --json
    const out2 = makeMemoryStream();
    const err2 = makeMemoryStream();
    const code2 = await runCli(['workers', 'list', '--json'], { config: cfg, stdout: out2.stream, stderr: err2.stream });
    assert.equal(code2, 0, err2.text());
    const listJson = JSON.parse(out2.text());
    assert.equal(listJson.defaultPool, 'primary');
    assert.ok(listJson.workers.some((w) => w.name === 'dot'));

    // 3. CLI delegate over daemon HTTP /delegate
    const out3 = makeMemoryStream();
    const err3 = makeMemoryStream();
    const code3 = await runCli(
      [
        'delegate',
        '--kind',
        'draft',
        '--project',
        'DemoDraft',
        '--acceptance',
        '包含3个分段标题',
        '--constraints',
        '不超过800字',
        '--json',
        '--prompt',
        '写一份版本发布公告',
      ],
      {
        config: cfg,
        env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-cli-delegate', AGY_BRIDGE_DISABLE_DOORBELL: '1' },
        stdout: out3.stream,
        stderr: err3.stream,
      },
    );
    assert.equal(code3, 0, err3.text());
    const delRes = JSON.parse(out3.text());
    assert.equal(delRes.kind, 'draft');
    assert.equal(delRes.worker, 'dot');
    const reqMd = fs.readFileSync(delRes.requestPath, 'utf8');
    assert.match(reqMd, /包含3个分段标题/);
    assert.match(reqMd, /不超过800字/);

    // 4. Daemon GET /workers route
    const httpRes = await fetch(`http://127.0.0.1:${daemon.port}/workers`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    assert.equal(httpRes.status, 200);
    const body = await httpRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.result.defaultPool, 'primary');
  } finally {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fanout option renders tiered parallel guidance and parses via CLI', () => {
  const reqMd = buildExternalRequestMarkdown({
    handoffId: 'h-fanout',
    project: 'Demo',
    kind: 'review',
    prompt: '批量并行审查多个 PR',
    fanout: '子任务1: 核心逻辑\n子任务2: 单元测试',
    replyPath: 'G:\\handoff\\Demo\\feedback\\h-fanout-review-r1.md',
    handoffRoot: 'G:\\handoff',
  });
  assert.match(reqMd, /## 并发执行建议（分档扇出分片）/);
  assert.match(reqMd, /子任务1: 核心逻辑/);
  assert.match(reqMd, /子任务2: 单元测试/);

  const parsed = parseCliArgs([
    'delegate',
    '--kind',
    'review',
    '--fanout',
    '按 PR 分片并发',
    '--prompt',
    '批量审查',
  ]);
  assert.equal(parsed.fanout, '按 PR 分片并发');
});
