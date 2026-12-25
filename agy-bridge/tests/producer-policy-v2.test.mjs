import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { runCli } from '../src/cli.mjs';
import { createOrchestrator } from '../src/orchestrator.mjs';
import {
  CURRENT_PROTOCOL_VERSION,
  normalizeProducerModel,
  resolveParallelism,
  resolveProducerPolicy,
  validateStructuredShards,
} from '../src/producer-policy.mjs';
import { createStateStore } from '../src/state.mjs';
import { verifyExternalDelivery } from '../src/verifier.mjs';

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-policy-v2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const handoffRoot = path.join(root, 'handoff');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, workspace, handoffRoot, stateDir };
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

function makeProvenanceBlock(shards) {
  return ['```agy-provenance', JSON.stringify({ schema_version: CURRENT_PROTOCOL_VERSION, shards }, null, 2), '```'].join(
    '\n',
  );
}

test('1-3: finite model alias normalization accepts 3 allowed models, ignores body gpt-5.5 mentions, and rejects Terra/default/dot/fake aliases', () => {
  // 1. All 3 allowed models + explicit aliases normalize cleanly
  assert.equal(normalizeProducerModel('GPT-6.2 Astra'), 'gpt-6.2-astra');
  assert.equal(normalizeProducerModel('gpt-6.2-astra'), 'gpt-6.2-astra');
  assert.equal(normalizeProducerModel('6.2Astra'), 'gpt-6.2-astra');
  assert.equal(normalizeProducerModel('GPT-6.2 Sol'), 'gpt-6.2-sol');
  assert.equal(normalizeProducerModel('6.2Sol'), 'gpt-6.2-sol');
  assert.equal(normalizeProducerModel('GPT-6.1 Sol'), 'gpt-6.1-sol');
  assert.equal(normalizeProducerModel('6.1Sol'), 'gpt-6.1-sol');

  // Strict rejection of fuzzy suffixes, retired 6.3, Terra, 6.0/5.x, default, dot, empty
  for (const bad of [
    '6.2 Astra mini',
    'gpt-6.2-astra-fake',
    'GPT-6.3 Astra',
    'GPT-6.1 Terra',
    'gpt-6-astra',
    'gpt-5.5',
    'default',
    'dot',
    '',
  ]) {
    assert.equal(normalizeProducerModel(bad), '', `must reject "${bad}"`);
  }

  // 2. Body mentioning gpt-5.5 while provenance declares valid producer passes
  const bodyWithMention = [
    '## 1. 完成了什么',
    '本次对比排除了 gpt-5.5 与 GPT-6.1 Terra 的历史遗留配置，完整保留白名单路径。',
    '',
    makeProvenanceBlock([
      {
        shard_id: 'main',
        producer_model: '6.2Astra',
        fallback_used: false,
        attempts: [{ model: 'GPT-6.2 Astra', result: 'success' }],
      },
    ]),
  ].join('\n');
  const mentionRes = verifyExternalDelivery({
    kind: 'research',
    rawBody: bodyWithMention,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: bodyWithMention },
    producerPolicy: 'tier_heavy',
    protocolVersion: 2,
  });
  assert.equal(mentionRes.passed, true, mentionRes.issues.join('; '));
  assert.equal(mentionRes.stats.provenance_valid, true);

  // 3. Valid body but producer is Terra / default / dot -> rejected
  for (const forbidden of ['GPT-6.1 Terra', 'default', 'dot', '']) {
    const badReply = [
      '## 1. 完成了什么',
      '这是一份内容详尽、结构完整的调研与分析报告正文。',
      '',
      makeProvenanceBlock([
        {
          shard_id: 'main',
          producer_model: forbidden,
          fallback_used: false,
        },
      ]),
    ].join('\n');
    const res = verifyExternalDelivery({
      kind: 'research',
      rawBody: badReply,
      parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: badReply },
      producerPolicy: 'tier_heavy',
      protocolVersion: 2,
    });
    assert.equal(res.passed, false, `forbidden producer "${forbidden}" must fail`);
    assert.equal(res.stats.provenance_valid, false);
  }
});

test('4-6: rejects bare producer_model text, S10 spoofing S1, duplicate shards/blocks, while supporting --fanout and rejecting tier_auto without shards', () => {
  // 4. Only writing "producer_model" keyword in prose must fail
  const keywordOnly = '## 1. 完成了什么\n我们记录了 producer_model 与 6.2Astra 字样但没有结构化区块。';
  const r4 = verifyExternalDelivery({
    kind: 'review',
    rawBody: keywordOnly,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: keywordOnly },
    producerPolicy: 'tier_heavy',
    protocolVersion: 2,
  });
  assert.equal(r4.passed, false);
  assert.match(r4.issues.join('\n'), /agy-provenance/);

  // 5a. S10 cannot spoof S1
  const spoofMd = [
    '## 1. 完成了什么',
    '完整审查正文，包含足够长度的发现说明。',
    '',
    makeProvenanceBlock([
      { shard_id: 'S10', producer_model: 'gpt-6.2-astra', fallback_used: false },
    ]),
  ].join('\n');
  const rSpoof = verifyExternalDelivery({
    kind: 'review',
    rawBody: spoofMd,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: spoofMd },
    expectedShards: [{ id: 'S1' }],
    producerPolicy: 'tier_heavy',
    protocolVersion: 2,
  });
  assert.equal(rSpoof.passed, false);
  assert.match(rSpoof.issues.join('\n'), /缺少必需分片记录: S1/);
  assert.match(rSpoof.issues.join('\n'), /多余分片 ID: S10/);

  // 5b. Duplicate shard_id rejected
  const dupShardMd = [
    '## 1. 完成了什么',
    '完整审查正文，包含足够长度的发现说明。',
    '',
    makeProvenanceBlock([
      { shard_id: 'S1', producer_model: 'gpt-6.2-astra', fallback_used: false },
      { shard_id: 'S1', producer_model: 'gpt-6.2-astra', fallback_used: false },
    ]),
  ].join('\n');
  const rDup = verifyExternalDelivery({
    kind: 'review',
    rawBody: dupShardMd,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: dupShardMd },
    expectedShards: [{ id: 'S1' }],
    producerPolicy: 'tier_heavy',
    protocolVersion: 2,
  });
  assert.equal(rDup.passed, false);
  assert.match(rDup.issues.join('\n'), /重复的 shard_id/);

  // 5c. Duplicate agy-provenance blocks rejected
  const dupBlockMd = [
    '## 1. 完成了什么',
    '完整审查正文，包含足够长度的发现说明。',
    makeProvenanceBlock([{ shard_id: 'main', producer_model: 'gpt-6.2-astra', fallback_used: false }]),
    makeProvenanceBlock([{ shard_id: 'main', producer_model: 'gpt-6.2-sol', fallback_used: false }]),
  ].join('\n\n');
  const rDupBlock = verifyExternalDelivery({
    kind: 'review',
    rawBody: dupBlockMd,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: dupBlockMd },
    producerPolicy: 'tier_heavy',
    protocolVersion: 2,
  });
  assert.equal(rDupBlock.passed, false);
  assert.match(rDupBlock.issues.join('\n'), /只允许唯一区块/);

  // 6a. --fanout without structured shards passes when valid provenance record exists
  const fanoutReply = [
    '## 1. 完成了什么',
    '两个视角并行完成深度审查并合流结论。',
    '',
    makeProvenanceBlock([
      { shard_id: 'view-1', producer_model: 'GPT-6.2 Sol', fallback_used: false },
      { shard_id: 'view-2', producer_model: 'GPT-6.2 Sol', fallback_used: false },
    ]),
  ].join('\n');
  const rFanout = verifyExternalDelivery({
    kind: 'review',
    rawBody: fanoutReply,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: fanoutReply },
    producerPolicy: 'tier_balanced',
    fanout: 'view-1: 逻辑; view-2: 测试',
    protocolVersion: 2,
  });
  assert.equal(rFanout.passed, true, rFanout.issues.join('; '));

  // 6b. tier_auto without structured shards rejected before dispatch
  assert.throws(
    () => resolveProducerPolicy({ requestedPolicy: 'tier_auto', workerName: 'dot', shards: null }),
    /requires structured shards/,
  );

  // Unknown producer_policy rejected instead of falling back to standard
  assert.throws(
    () => resolveProducerPolicy({ requestedPolicy: 'unknown_magic_tier', workerName: 'dot' }),
    /Unsupported producer_policy/,
  );

  // Parallelism cap check
  assert.equal(resolveParallelism(''), 4);
  assert.equal(resolveParallelism('6'), 6);
  assert.throws(() => resolveParallelism('7'), /exceeds hard cap of 6/);
});

test('7: CLI rejects explicit malformed or missing-shards --shards-file before dispatch', async (t) => {
  const { root } = makeTempEnv(t);
  const badObjPath = path.join(root, 'missing-shards-key.json');
  fs.writeFileSync(badObjPath, JSON.stringify({ producer_policy: 'tier_heavy', note: 'no shards field' }), 'utf8');

  const emptyArrPath = path.join(root, 'empty-shards.json');
  fs.writeFileSync(emptyArrPath, JSON.stringify({ shards: [] }), 'utf8');

  let called = false;
  for (const file of [badObjPath, emptyArrPath, path.join(root, 'nonexistent.json')]) {
    const out = makeMemoryStream();
    const err = makeMemoryStream();
    const code = await runCli(
      ['delegate', '--kind', 'review', '--shards-file', file, '--prompt', 'test'],
      {
        delegateExternal: async () => {
          called = true;
          return {};
        },
        stdout: out.stream,
        stderr: err.stream,
      },
    );
    assert.equal(code, 1, `bad shards file ${file} must return exit code 1`);
    assert.equal(called, false, 'delegateExternal must not be called');
    assert.match(err.text(), /shards|Shards/i);
  }
});

test('8: enforces fallback order, rejects thread_limit fallback, and honors session-wide circuit breaker', () => {
  // 8a. tier_heavy skipping 6.2-astra -> 6.1-sol with fallback_used=false must fail
  const sneakyMd = [
    '## 1. 完成了什么',
    '跳过首选模型但伪造未降级的回执内容。',
    '',
    makeProvenanceBlock([
      { shard_id: 'S1', producer_model: 'gpt-6.1-sol', fallback_used: false },
    ]),
  ].join('\n');
  const rSneaky = verifyExternalDelivery({
    kind: 'research',
    rawBody: sneakyMd,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: sneakyMd },
    expectedShards: [{ id: 'S1' }],
    producerPolicy: 'tier_heavy',
    protocolVersion: 2,
  });
  assert.equal(rSneaky.passed, false);
  assert.match(rSneaky.issues.join('\n'), /fallback_used 必须为 true/);
  assert.match(rSneaky.issues.join('\n'), /缺少合法失败记录/);

  // 8b. thread_limit must NOT justify downgrading model
  const threadLimitMd = [
    '## 1. 完成了什么',
    '因为线程槽位满直接降级型号的错误做法。',
    '',
    makeProvenanceBlock([
      {
        shard_id: 'S1',
        producer_model: 'gpt-6.2-sol',
        fallback_used: true,
        attempts: [
          { model: 'gpt-6.2-astra', result: 'thread_limit_reached' },
          { model: 'gpt-6.2-sol', result: 'success' },
        ],
      },
    ]),
  ].join('\n');
  const rThreadLimit = verifyExternalDelivery({
    kind: 'research',
    rawBody: threadLimitMd,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: threadLimitMd },
    expectedShards: [{ id: 'S1' }],
    producerPolicy: 'tier_heavy',
    protocolVersion: 2,
  });
  assert.equal(rThreadLimit.passed, false);
  assert.match(rThreadLimit.issues.join('\n'), /线程槽位满/);

  // 8c. S1 records permanent unsupported for 6.2-astra -> S2 reuses session-wide circuit breaker cleanly
  const breakerMd = [
    '## 1. 完成了什么',
    'S1 触发同单熔断后，S2 直接复用同单熔断记录使用次选型号完成交付。',
    '',
    makeProvenanceBlock([
      {
        shard_id: 'S1',
        producer_model: 'gpt-6.2-sol',
        fallback_used: true,
        attempts: [
          { model: 'gpt-6.2-astra', result: 'unsupported' },
          { model: 'gpt-6.2-sol', result: 'success' },
        ],
      },
      {
        shard_id: 'S2',
        producer_model: 'gpt-6.2-sol',
        fallback_used: true,
        attempts: [{ model: 'gpt-6.2-sol', result: 'success' }],
      },
    ]),
  ].join('\n');
  const rBreaker = verifyExternalDelivery({
    kind: 'research',
    rawBody: breakerMd,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: breakerMd },
    expectedShards: [{ id: 'S1' }, { id: 'S2' }],
    producerPolicy: 'tier_heavy',
    protocolVersion: 2,
  });
  assert.equal(rBreaker.passed, true, rBreaker.issues.join('; '));
});

test('9: valid provenance JSON cannot mask broken transform JSON or empty business body', () => {
  const brokenTransform = [
    '## 1. 完成了什么',
    '以下是清洗后的结构化数据（故意损坏的 JSON）：',
    '```json',
    '{"records": [1, 2, }',
    '```',
    '',
    makeProvenanceBlock([
      { shard_id: 'main', producer_model: 'gpt-6.2-sol', fallback_used: false },
    ]),
  ].join('\n');
  const res = verifyExternalDelivery({
    kind: 'transform',
    rawBody: brokenTransform,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: brokenTransform },
    outputFormat: 'JSON',
    producerPolicy: 'tier_balanced',
    protocolVersion: 2,
  });
  assert.equal(res.passed, false);
  assert.match(res.issues.join('\n'), /JSON 解析失败/);

  // Empty business body padded only with provenance block must fail length check
  const paddedOnly = [
    'OK',
    '',
    makeProvenanceBlock([
      { shard_id: 'main', producer_model: 'gpt-6.2-astra', fallback_used: false },
    ]),
  ].join('\n');
  const resLen = verifyExternalDelivery({
    kind: 'review',
    rawBody: paddedOnly,
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: paddedOnly },
    producerPolicy: 'tier_heavy',
    protocolVersion: 2,
  });
  assert.equal(resLen.passed, false);
  assert.match(resLen.issues.join('\n'), /正文过短/);
});

test('10-12: 3-shard patch auto-bounce targets only failed S2 with frozen baseline, rejects partial R2 apply, accepts full R2 merge, and blocks tampered replies', async (t) => {
  const { workspace, handoffRoot, stateDir } = makeTempEnv(t);
  fs.writeFileSync(path.join(workspace, 'a.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'b.mjs'), 'export const b = 1;\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'c.mjs'), 'export const c = 1;\n', 'utf8');

  // Pre-dispatch shard write_set overlap across waves must be rejected
  assert.throws(
    () =>
      validateStructuredShards({
        kind: 'patch',
        producerPolicy: 'tier_auto',
        shards: [
          { id: 'S1', wave: 1, tier: 'tier_heavy', write_set: ['a.mjs'] },
          { id: 'S2', wave: 2, tier: 'tier_balanced', write_set: ['a.mjs'] },
        ],
      }),
    /overlap/i,
  );

  // Pre-dispatch empty write_set on patch shard must be rejected
  assert.throws(
    () =>
      validateStructuredShards({
        kind: 'patch',
        producerPolicy: 'tier_heavy',
        shards: [{ id: 'S1', write_set: [] }],
      }),
    /non-empty write_set/,
  );

  const cfg = { stateDir, handoffRoot, defaultWorkspaceRoot: workspace };
  const store = createStateStore(stateDir);
  const sentMails = [];
  const wakes = [];

  const orch = createOrchestrator({
    config: cfg,
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-3shard' },
    externalSettleMs: 0,
    doorbellConfig: {
      enabled: true,
      apiKey: 'am_test',
      inboxId: 'bot@agentmail.to',
      to: ['dot@example.com'],
      syncDelayMs: 0,
    },
    fetch: async (_url, init) => {
      sentMails.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => `{"message_id":"m-${sentMails.length}"}` };
    },
    sendToast: async () => {},
    agyRunner: {
      resume: async (_spec, prompt) => {
        wakes.push(prompt);
      },
    },
  });

  const shards = [
    { id: 'S1', wave: 1, tier: 'tier_heavy', write_set: ['a.mjs'] },
    { id: 'S2', wave: 1, tier: 'tier_heavy', write_set: ['b.mjs'] },
    { id: 'S3', wave: 2, tier: 'tier_balanced', write_set: ['c.mjs'] },
  ];

  const r1 = await orch.delegateExternal({
    workspace,
    project: 'MultiShard',
    kind: 'patch',
    producerPolicy: 'tier_auto',
    parallelism: 4,
    shards,
    attachments: ['a.mjs', 'b.mjs', 'c.mjs'],
    maxRounds: 3,
    prompt: '分别将 a/b/c 的常量更新为 2',
  });
  assert.equal(r1.producerPolicy, 'tier_auto');
  assert.equal(r1.protocolVersion, 2);

  // R1 reply: S1 and S3 valid, S2 has bad anchor -> auto-bounce R2 with retry_shard_ids=['S2']
  const r1Reply = [
    '---',
    `handoff_id: ${r1.handoffId}`,
    'round: 1',
    'status: done',
    'verdict: deliverable',
    'actual_runner: dot',
    '---',
    '## 1. 完成了什么',
    '### FILE_EDIT: a.mjs',
    '```search',
    'export const a = 1;',
    '```',
    '```replace',
    'export const a = 2;',
    '```',
    '### FILE_EDIT: b.mjs',
    '```search',
    'export const WRONG_B = 999;',
    '```',
    '```replace',
    'export const b = 2;',
    '```',
    '### FILE_EDIT: c.mjs',
    '```search',
    'export const c = 1;',
    '```',
    '```replace',
    'export const c = 2;',
    '```',
    '',
    makeProvenanceBlock([
      { shard_id: 'S1', producer_model: 'gpt-6.2-astra', fallback_used: false, files: ['a.mjs'] },
      { shard_id: 'S2', producer_model: 'gpt-6.2-astra', fallback_used: false, files: ['b.mjs'] },
      { shard_id: 'S3', producer_model: 'gpt-6.2-sol', fallback_used: false, files: ['c.mjs'] },
    ]),
  ].join('\n');
  fs.writeFileSync(r1.expectedReplyPath, r1Reply, 'utf8');

  const bounceChain = await orch.reconcileExternalCallback(r1.handoffId);
  assert.equal(bounceChain.external_callback.round, 2);
  assert.equal(bounceChain.external_callback.status, 'waiting');
  assert.equal(wakes.length, 0);
  const chainR2 = store.getChain(r1.handoffId);
  assert.equal(chainR2.external_callback.round, 2);
  assert.deepEqual(chainR2.external_callback.retry_shard_ids, ['S2']);
  assert.equal(chainR2.external_callback.shards.length, 3);
  const r2ReqMd = fs.readFileSync(chainR2.external_callback.request_path, 'utf8');
  assert.match(r2ReqMd, /retry_shard_ids: S2/);
  assert.match(r2ReqMd, /previous_reply_file:/);
  assert.match(r2ReqMd, /增量返工、全量写回契约/);

  // 10. If R2 only returns S2 (dropping S1 & S3), gate rejects and bounces to R3; controlled apply refuses
  const partialR2 = [
    '---',
    `handoff_id: ${r1.handoffId}`,
    'round: 2',
    'status: done',
    'verdict: deliverable',
    'actual_runner: dot',
    '---',
    '## 1. 完成了什么',
    '### FILE_EDIT: b.mjs',
    '```search',
    'export const b = 1;',
    '```',
    '```replace',
    'export const b = 2;',
    '```',
    '',
    makeProvenanceBlock([
      { shard_id: 'S2', producer_model: 'gpt-6.2-astra', fallback_used: false, files: ['b.mjs'] },
    ]),
  ].join('\n');
  fs.writeFileSync(chainR2.external_callback.expected_reply_path, partialR2, 'utf8');
  const r2After = await orch.reconcileExternalCallback(r1.handoffId);
  assert.equal(r2After.external_callback.round, 3, 'partial R2 missing S1/S3 must fail gate and bounce to round 3');

  // Even forcing --feedback-path to partial R2 must be rejected by controlled patch apply --yes
  const deniedPartialOut = makeMemoryStream();
  const deniedPartialCode = await runCli(
    ['patch', 'apply', r1.handoffId, '--yes', '--feedback-path', chainR2.external_callback.expected_reply_path],
    { config: cfg, stateStore: store, stdout: deniedPartialOut.stream, stderr: makeMemoryStream().stream },
  );
  assert.equal(deniedPartialCode, 1);
  assert.match(deniedPartialOut.text(), /受控补丁落盘被拒绝/);

  // 11. R3 merges preserved S1+S3 + fixed S2 -> passes gate -> wakes Agy
  const chainR3 = store.getChain(r1.handoffId);
  assert.equal(chainR3.external_callback.round, 3);
  const fullR3 = [
    '---',
    `handoff_id: ${r1.handoffId}`,
    'round: 3',
    'status: done',
    'verdict: deliverable',
    'actual_runner: dot',
    '---',
    '## 1. 完成了什么',
    '全量保留 S1/S3 并修复 S2。',
    '### FILE_EDIT: a.mjs',
    '```search',
    'export const a = 1;',
    '```',
    '```replace',
    'export const a = 2;',
    '```',
    '### FILE_EDIT: b.mjs',
    '```search',
    'export const b = 1;',
    '```',
    '```replace',
    'export const b = 2;',
    '```',
    '### FILE_EDIT: c.mjs',
    '```search',
    'export const c = 1;',
    '```',
    '```replace',
    'export const c = 2;',
    '```',
    '',
    makeProvenanceBlock([
      { shard_id: 'S1', producer_model: 'gpt-6.2-astra', fallback_used: false, files: ['a.mjs'] },
      { shard_id: 'S2', producer_model: 'gpt-6.2-astra', fallback_used: false, files: ['b.mjs'] },
      { shard_id: 'S3', producer_model: 'gpt-6.2-sol', fallback_used: false, files: ['c.mjs'] },
    ]),
  ].join('\n');
  fs.writeFileSync(chainR3.external_callback.expected_reply_path, fullR3, 'utf8');
  const r3Done = await orch.reconcileExternalCallback(r1.handoffId);
  assert.equal(r3Done.external_callback.round, 3);
  assert.equal(r3Done.external_callback.gate_passed, true);
  assert.equal(r3Done.external_callback.delivery_state, 'validated');
  assert.equal(wakes.length, 1);

  const validatedChain = store.getChain(r1.handoffId);
  assert.equal(validatedChain.external_callback.provenance_valid, true);
  assert.ok(validatedChain.external_callback.validated_plan_hash);

  // 12. Tampering with the accepted reply file on disk must cause patch apply --yes to reject
  fs.writeFileSync(chainR3.external_callback.expected_reply_path, `${fullR3}\n<!-- tampered -->\n`, 'utf8');
  const tamperOut = makeMemoryStream();
  const tamperCode = await runCli(
    ['patch', 'apply', r1.handoffId, '--yes', '--plan-hash', validatedChain.external_callback.validated_plan_hash],
    { config: cfg, stateStore: store, stdout: tamperOut.stream, stderr: makeMemoryStream().stream },
  );
  assert.equal(tamperCode, 1);
  assert.match(tamperOut.text(), /摘要与已验收记录不一致/);

  // Restore exact accepted reply -> controlled patch apply --yes succeeds and applies all 3 files
  fs.writeFileSync(chainR3.external_callback.expected_reply_path, fullR3, 'utf8');
  const okOut = makeMemoryStream();
  const okCode = await runCli(
    ['patch', 'apply', r1.handoffId, '--yes', '--plan-hash', validatedChain.external_callback.validated_plan_hash],
    { config: cfg, stateStore: store, stdout: okOut.stream, stderr: makeMemoryStream().stream },
  );
  assert.equal(okCode, 0, okOut.text());
  assert.equal(fs.readFileSync(path.join(workspace, 'a.mjs'), 'utf8'), 'export const a = 2;\n');
  assert.equal(fs.readFileSync(path.join(workspace, 'b.mjs'), 'utf8'), 'export const b = 2;\n');
  assert.equal(fs.readFileSync(path.join(workspace, 'c.mjs'), 'utf8'), 'export const c = 2;\n');
});

test('13-15 + worker policy isolation: blocked/user replies cannot apply, stale revision prevents duplicate bounce, legacy v1 stays compatible, and tier_* never falls back to openai-backup', async (t) => {
  const { workspace, handoffRoot, stateDir } = makeTempEnv(t);
  fs.writeFileSync(path.join(workspace, 'x.mjs'), 'export const x = 1;\n', 'utf8');

  const cfg = { stateDir, handoffRoot, defaultWorkspaceRoot: workspace };
  const store = createStateStore(stateDir);
  const wakes = [];

  const orch = createOrchestrator({
    config: cfg,
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-guard', AGY_BRIDGE_DISABLE_DOORBELL: '1' },
    externalSettleMs: 0,
    sendToast: async () => {},
    agyRunner: {
      resume: async (_spec, prompt) => {
        wakes.push(prompt);
      },
    },
  });

  // 13. Blocked or decision_owner=user reply wakes Agy (gate_skipped=true) but patch apply --yes is forbidden
  const dBlocked = await orch.delegateExternal({
    workspace,
    project: 'GuardProj',
    kind: 'patch',
    writeSet: ['x.mjs'],
    prompt: 'update x',
    includeDiff: false,
  });
  fs.writeFileSync(
    dBlocked.expectedReplyPath,
    [
      '---',
      `handoff_id: ${dBlocked.handoffId}`,
      'round: 1',
      'status: done',
      'verdict: deliverable',
      'decision_owner: user',
      'actual_runner: dot',
      '---',
      '## 1. 完成了什么',
      '涉及高风险决策需人类拍板。',
      '### FILE_EDIT: x.mjs',
      '```search',
      'export const x = 1;',
      '```',
      '```replace',
      'export const x = 999;',
      '```',
    ].join('\n'),
    'utf8',
  );
  await orch.reconcileExternalCallback(dBlocked.handoffId);
  assert.equal(wakes.length, 1);
  const blockedChain = store.getChain(dBlocked.handoffId);
  assert.equal(blockedChain.external_callback.gate_skipped, true);

  const blockedApplyOut = makeMemoryStream();
  const blockedApplyCode = await runCli(['patch', 'apply', dBlocked.handoffId, '--yes'], {
    config: cfg,
    stateStore: store,
    stdout: blockedApplyOut.stream,
    stderr: makeMemoryStream().stream,
  });
  assert.equal(blockedApplyCode, 1);
  assert.match(blockedApplyOut.text(), /gate_skipped=true/);
  assert.equal(fs.readFileSync(path.join(workspace, 'x.mjs'), 'utf8'), 'export const x = 1;\n');

  // 14. Auto-Bounce stops on revision mismatch without dispatching a duplicate round
  let bounceDoorbellCount = 0;
  const raceStore = createStateStore(stateDir);
  const realTransition = raceStore.transitionExternalCallback.bind(raceStore);
  let forceStaleOnBounce = false;
  const wrappedStore = {
    ...raceStore,
    transitionExternalCallback: (arg) => {
      if (forceStaleOnBounce && arg?.patch?.status === 'bounced') {
        return { ok: false, reason: 'revision_mismatch', chain: raceStore.getChain(arg.handoffId) };
      }
      return realTransition(arg);
    },
  };
  const raceOrch = createOrchestrator({
    config: cfg,
    stateStore: wrappedStore,
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-race' },
    externalSettleMs: 0,
    doorbellConfig: {
      enabled: true,
      apiKey: 'am_test',
      inboxId: 'bot@agentmail.to',
      to: ['dot@example.com'],
      syncDelayMs: 0,
    },
    fetch: async () => {
      bounceDoorbellCount += 1;
      return { ok: true, status: 200, text: async () => `{"message_id":"m-${bounceDoorbellCount}"}` };
    },
    sendToast: async () => {},
  });
  const dRace = await raceOrch.delegateExternal({
    workspace,
    project: 'RaceProj',
    kind: 'patch',
    writeSet: ['x.mjs'],
    prompt: 'race test',
    includeDiff: false,
  });
  assert.equal(bounceDoorbellCount, 1);
  fs.writeFileSync(
    dRace.expectedReplyPath,
    `---\nhandoff_id: ${dRace.handoffId}\nround: 1\nstatus: done\nverdict: deliverable\n---\n\n### FILE_EDIT: x.mjs\n\`\`\`search\nWRONG\n\`\`\`\n\`\`\`replace\nOK\n\`\`\`\n`,
    'utf8',
  );
  forceStaleOnBounce = true;
  const raceAfter = await raceOrch.reconcileExternalCallback(dRace.handoffId);
  assert.equal(raceAfter.external_callback.round, 1, 'stale revision must keep round 1 without bouncing');
  assert.equal(bounceDoorbellCount, 1, 'stale revision must NOT dispatch duplicate r2 doorbell');

  // 15a. Legacy v1 in-flight chain (no protocol_version, producer_policy: astra_required) continues under v1 rules
  const legacyReplyPath = path.join(handoffRoot, 'LegacyProj', 'feedback', 'legacy-1-review-r1.md');
  fs.mkdirSync(path.dirname(legacyReplyPath), { recursive: true });
  fs.writeFileSync(
    legacyReplyPath,
    '---\nhandoff_id: legacy-1\nround: 1\nstatus: done\nverdict: deliverable\nactual_runner: dot\n---\n\n## 1. 完成了什么\n分片 S1 由 6.3Astra 子代理完成全部代码审查与校验。',
    'utf8',
  );
  store.upsertChain({
    handoff_id: 'legacy-1',
    project: 'LegacyProj',
    workspace,
    status: 'done',
    verdict: 'needs_review',
    external_callback: {
      status: 'waiting',
      round: 1,
      max_rounds: 3,
      kind: 'review',
      worker: 'dot',
      producer_policy: 'astra_required',
      shards: [{ id: 'S1' }],
      expected_reply_path: legacyReplyPath,
      auto_resume: false,
    },
  });
  const legacyAfter = await orch.reconcileExternalCallback('legacy-1');
  assert.equal(legacyAfter.external_callback.gate_passed, true, (legacyAfter.external_callback.gate_issues || []).join('; '));
  assert.equal(legacyAfter.external_callback.delivery_state, 'validated');

  // 15b. Legacy astra_required input maps to tier_heavy on new dispatch; controlled tier_* NEVER falls back to openai-backup
  let backupCalled = false;
  const fallbackOrch = createOrchestrator({
    config: cfg,
    env: { BACKUP_KEY: 'sk-test' },
    doorbellConfig: {
      enabled: true,
      apiKey: 'am_test',
      inboxId: 'bot@agentmail.to',
      to: ['dot@example.com'],
      syncDelayMs: 0,
    },
    workersConfig: {
      defaultPool: 'primary',
      pools: {
        primary: { order: ['dot', 'openai-backup'] },
      },
      workers: {
        dot: { type: 'doorbell-drive', enabled: true, supportsProducerPolicy: true },
        'openai-backup': {
          type: 'openai-compat',
          enabled: true,
          baseUrl: 'https://backup.example.com/v1',
          model: 'gpt-4.1-mini',
          apiKeyEnv: 'BACKUP_KEY',
        },
      },
    },
    fetch: async (url) => {
      if (String(url).includes('backup.example.com')) {
        backupCalled = true;
      }
      // Simulate AgentMail doorbell failure
      return { ok: false, status: 503, text: async () => 'doorbell unavailable' };
    },
    sendToast: async () => {},
  });

  const mappedRes = await fallbackOrch.delegateExternal({
    workspace,
    project: 'NoFallback',
    kind: 'research',
    producerPolicy: 'astra_required',
    prompt: 'check policy mapping and no silent fallback',
    includeDiff: false,
    autoResume: false,
  });
  assert.equal(mappedRes.producerPolicy, 'tier_heavy');
  assert.equal(mappedRes.worker, 'dot');
  assert.equal(backupCalled, false, 'controlled tier_heavy task must NEVER silently fall back to openai-backup');
  assert.equal(mappedRes.doorbell.sent, false);

  // Direct targeting of openai-backup with controlled tier_heavy must throw
  await assert.rejects(
    () =>
      fallbackOrch.delegateExternal({
        workspace,
        project: 'NoDirectBypass',
        kind: 'research',
        worker: 'openai-backup',
        producerPolicy: 'tier_heavy',
        prompt: 'cannot bypass policy',
        includeDiff: false,
      }),
    /No eligible workers executed/,
  );
  assert.equal(backupCalled, false);

  // Baseline drift stops auto-bounce instead of looping
  const driftOrch = createOrchestrator({
    config: cfg,
    env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-drift', AGY_BRIDGE_DISABLE_DOORBELL: '1' },
    externalSettleMs: 0,
    sendToast: async () => {},
    agyRunner: {
      resume: async (_spec, prompt) => {
        wakes.push(prompt);
      },
    },
  });
  const dDrift = await driftOrch.delegateExternal({
    workspace,
    project: 'DriftProj',
    kind: 'patch',
    writeSet: ['x.mjs'],
    maxRounds: 3,
    prompt: 'edit x',
    includeDiff: false,
  });
  // Mutate workspace file after dispatch -> baseline drift
  fs.writeFileSync(path.join(workspace, 'x.mjs'), 'export const x = 2;\n', 'utf8');
  fs.writeFileSync(
    dDrift.expectedReplyPath,
    [
      '---',
      `handoff_id: ${dDrift.handoffId}`,
      'round: 1',
      'status: done',
      'verdict: deliverable',
      'actual_runner: dot',
      '---',
      '## 1. 完成了什么',
      '### FILE_EDIT: x.mjs',
      '```search',
      'export const x = 1;',
      '```',
      '```replace',
      'export const x = 3;',
      '```',
      '',
      makeProvenanceBlock([{ shard_id: 'main', producer_model: 'gpt-6.2-astra', fallback_used: false }]),
    ].join('\n'),
    'utf8',
  );
  const driftAfter = await driftOrch.reconcileExternalCallback(dDrift.handoffId);
  assert.equal(driftAfter.external_callback.round, 1, 'baseline drift must stop auto-bounce and hand back to Agy');
  assert.equal(driftAfter.external_callback.gate_passed, false);
  assert.match(wakes[wakes.length - 1], /基线已漂移/);
});
