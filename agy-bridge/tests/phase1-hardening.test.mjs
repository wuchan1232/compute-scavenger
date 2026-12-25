import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareDriveAttachmentBundle } from '../src/attachments.mjs';
import { parseCliArgs, runCli } from '../src/cli.mjs';
import { buildDoorbellPayload } from '../src/doorbell.mjs';
import { createOrchestrator } from '../src/orchestrator.mjs';
import { applyPatchPlan } from '../src/patch-apply.mjs';
import { buildPatchPlan } from '../src/patch-plan.mjs';
import { createStateStore, sha256Buffer } from '../src/state.mjs';
import { countOccurrences, verifyExternalDelivery } from '../src/verifier.mjs';

function makeTempDir(t, prefix = 'agy-p1-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTempEnv(t) {
  const root = makeTempDir(t, 'agy-p1-env-');
  const workspace = path.join(root, 'workspace');
  const handoffRoot = path.join(root, 'handoff');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, workspace, handoffRoot, stateDir };
}

test('Drive attachment bundle snapshots 5x32KB files completely without 80k truncation and preserves strict line slices', (t) => {
  const { workspace, handoffRoot } = makeTempEnv(t);
  const feedbackDir = path.join(handoffRoot, 'Demo', 'feedback');
  fs.mkdirSync(feedbackDir, { recursive: true });

  const attachPaths = [];
  for (let i = 1; i <= 5; i += 1) {
    const file = path.join(workspace, `part-${i}.txt`);
    const body = `HEAD_${i}\n${'x'.repeat(32_500)}\nTAIL_${i}\n`;
    fs.writeFileSync(file, body, 'utf8');
    attachPaths.push(`part-${i}.txt`);
  }

  // Also test strict line-range slice (must never leak lines outside range)
  const sliceSrc = path.join(workspace, 'secret-check.txt');
  fs.writeFileSync(sliceSrc, 'L1_OUTSIDE\nL2_INSIDE\nL3_INSIDE\nL4_OUTSIDE\n', 'utf8');
  attachPaths.push('secret-check.txt:2-3');

  const bundle = prepareDriveAttachmentBundle({
    rawAttachments: attachPaths,
    workspace,
    feedbackDir,
    handoffId: 'h-big',
    round: 1,
    handoffRoot,
  });

  assert.equal(bundle.files.length, 6);
  assert.ok(bundle.totalBytes > 160_000);
  assert.ok(fs.existsSync(bundle.manifestPath));

  // Verify 5th 32KB file survived intact with matching sha256 and tail marker
  const fifth = bundle.files[4];
  const fifthAbs = path.join(bundle.bundleDir, fifth.path);
  const fifthBuf = fs.readFileSync(fifthAbs);
  assert.equal(fifthBuf.length, fifth.bytes);
  assert.equal(sha256Buffer(fifthBuf), fifth.sha256);
  assert.match(fifthBuf.toString('utf8'), /TAIL_5/);

  // Verify slice strictly contains only L2-L3
  const sliced = bundle.files[5];
  const slicedText = fs.readFileSync(path.join(bundle.bundleDir, sliced.path), 'utf8');
  assert.equal(slicedText, 'L2_INSIDE\nL3_INSIDE');
  assert.doesNotMatch(slicedText, /L1_OUTSIDE|L4_OUTSIDE/);
});

test('parseCliArgs accumulates repeated --attach and --write-set flags without overwriting', () => {
  const parsed = parseCliArgs([
    'delegate',
    '--attach',
    'a.mjs',
    '--attach',
    'b.mjs:1-10',
    '--write-set',
    'a.mjs',
    '--write-set',
    'c.mjs,d.mjs',
    '--transport',
    'drive',
    '--producer-policy',
    'astra_required',
    'do work',
  ]);
  assert.deepEqual(parsed.attachmentsList, ['a.mjs', 'b.mjs:1-10']);
  assert.equal(parsed.attachments, 'a.mjs,b.mjs:1-10');
  assert.deepEqual(parsed.writeSet, ['a.mjs', 'c.mjs', 'd.mjs']);
  assert.equal(parsed.transport, 'drive');
  assert.equal(parsed.producerPolicy, 'astra_required');
});

test('buildDoorbellPayload includes manifest_file, manifest_sha256, and producer_policy metadata only', () => {
  const payload = buildDoorbellPayload(
    {
      handoff_id: 'h-meta',
      project: 'Demo',
      status: 'done',
      verdict: 'needs_review',
      external_callback: {
        kind: 'patch',
        pool: 'primary',
        worker: 'dot',
        producer_policy: 'astra_required',
        request_path: 'G:\\Handoff\\Demo\\feedback\\h-meta-request-r1.md',
        expected_reply_path: 'G:\\Handoff\\Demo\\feedback\\h-meta-review-r1.md',
        attachment_manifest_path: 'G:\\Handoff\\Demo\\feedback\\h-meta-r1\\manifest.json',
        attachment_manifest_sha256: 'deadbeef1234',
      },
    },
    { handoffRoot: 'G:\\Handoff' },
  );
  assert.match(payload.text, /manifest_file: Demo\/feedback\/h-meta-r1\/manifest\.json/);
  assert.match(payload.text, /manifest_sha256: deadbeef1234/);
  assert.match(payload.text, /producer_policy: astra_required/);
});

test('verifier and patch-plan reject all P0 malformed/unsafe patch patterns and overlapping matches', (t) => {
  const ws = makeTempDir(t, 'agy-patch-sec-');
  fs.writeFileSync(path.join(ws, 'dup.txt'), 'aaa\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'app.js'), 'line1\nline2\nline3\nline4\n', 'utf8');

  // Overlapping match bug fixed: 'aa' occurs twice in 'aaa'
  assert.equal(countOccurrences('aaa', 'aa'), 2);

  // 1. Missing workspace must fail
  const noWs = verifyExternalDelivery({
    kind: 'patch',
    rawBody: '### FILE_EDIT: app.js\n```search\nline1\n```\n```replace\nX\n```\n',
    parsed: { status: 'done', verdict: 'deliverable', decisionOwner: 'none', body: 'patch body text here...' },
    workspace: '',
  });
  assert.equal(noWs.passed, false);

  // 2. Overlapping FILE_EDIT on same file must fail
  const overlapMd = [
    '### FILE_EDIT: app.js',
    '```search',
    'line1\nline2',
    '```',
    '```replace',
    'A\nB',
    '```',
    '### FILE_EDIT: app.js',
    '```search',
    'line2\nline3',
    '```',
    '```replace',
    'C\nD',
    '```',
  ].join('\n');
  const overlapPlan = buildPatchPlan({ markdown: overlapMd, workspace: ws });
  assert.equal(overlapPlan.ok, false);
  assert.match(overlapPlan.issues.join('\n'), /重叠/);

  // 3. Mixing FILE_EDIT + FILE_WRITE on same file must fail
  const mixMd = [
    '### FILE_EDIT: app.js',
    '```search',
    'line1',
    '```',
    '```replace',
    'X',
    '```',
    '### FILE_WRITE: app.js',
    '```js',
    'new content',
    '```',
  ].join('\n');
  assert.equal(buildPatchPlan({ markdown: mixMd, workspace: ws }).ok, false);

  // 4. Duplicate FILE_WRITE on same file must fail
  const dupWriteMd = [
    '### FILE_WRITE: fresh.js',
    '```js',
    'a',
    '```',
    '### FILE_WRITE: fresh.js',
    '```js',
    'b',
    '```',
  ].join('\n');
  assert.equal(buildPatchPlan({ markdown: dupWriteMd, workspace: ws }).ok, false);

  // 5. Multiple search/replace pairs under one FILE_EDIT heading must fail (no silent drop)
  const multiPairMd = [
    '### FILE_EDIT: app.js',
    '```search',
    'line1',
    '```',
    '```replace',
    'X',
    '```',
    '```search',
    'line4',
    '```',
    '```replace',
    'Y',
    '```',
  ].join('\n');
  assert.equal(buildPatchPlan({ markdown: multiPairMd, workspace: ws }).ok, false);

  // 6. FILE_WRITE overwriting existing file denied by default
  const overwriteMd = '### FILE_WRITE: app.js\n```js\nclobber\n```\n';
  assert.equal(buildPatchPlan({ markdown: overwriteMd, workspace: ws }).ok, false);

  // 7. write_set enforcement & protected/Windows reserved paths rejected
  const validEdit = '### FILE_EDIT: app.js\n```search\nline1\n```\n```replace\nX\n```\n';
  assert.equal(buildPatchPlan({ markdown: validEdit, workspace: ws, writeSet: ['other.js'] }).ok, false);
  assert.equal(buildPatchPlan({ markdown: '### FILE_WRITE: .git/config\n```\nx\n```\n', workspace: ws }).ok, false);
  assert.equal(buildPatchPlan({ markdown: '### FILE_WRITE: CON.txt\n```\nx\n```\n', workspace: ws }).ok, false);
});

test('applyPatchPlan preserves UTF-8 BOM & CRLF, rejects baseline drift, and rolls back safely on mid-flight error', async (t) => {
  const { workspace, stateDir } = makeTempEnv(t);
  const store = createStateStore(stateDir);
  const bomFile = path.join(workspace, 'win.txt');
  const bomOrig = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('alpha\r\nbeta\r\ngamma\r\n', 'utf8')]);
  fs.writeFileSync(bomFile, bomOrig);

  const md = [
    '### FILE_EDIT: win.txt',
    '```search',
    'beta',
    '```',
    '```replace',
    'BETA_UPDATED',
    '```',
    '### FILE_WRITE: created.txt',
    '```txt',
    'hello new file',
    '```',
  ].join('\n');

  const plan = buildPatchPlan({ markdown: md, workspace, writeSet: ['win.txt', 'created.txt'] });
  assert.equal(plan.ok, true);
  assert.ok(plan.planHash);

  // Mid-flight failure on 2nd file triggers safe rollback of 1st file
  let writeCount = 0;
  const failedApply = await applyPatchPlan({
    plan,
    expectedPlanHash: plan.planHash,
    store,
    handoffId: 'h-rb',
    afterEachWrite: () => {
      writeCount += 1;
      if (writeCount === 1) {
        throw new Error('simulated disk error on second file');
      }
    },
  });
  assert.equal(failedApply.ok, false);
  assert.equal(failedApply.rolledBack.length, 1);
  // First file restored byte-for-byte
  assert.equal(fs.existsSync(path.join(workspace, 'created.txt')), false);

  // Clean apply preserves BOM + CRLF
  const okApply = await applyPatchPlan({
    plan,
    expectedPlanHash: plan.planHash,
    store,
    handoffId: 'h-ok',
  });
  assert.equal(okApply.ok, true);
  assert.equal(okApply.appliedCount, 2);
  const appliedBuf = fs.readFileSync(bomFile);
  assert.deepEqual(appliedBuf.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  assert.equal(appliedBuf.subarray(3).toString('utf8'), 'alpha\r\nBETA_UPDATED\r\ngamma\r\n');
  assert.match(fs.readFileSync(path.join(workspace, 'created.txt'), 'utf8'), /hello new file/);

  // Re-applying stale plan detects baseline drift and refuses
  const driftRes = await applyPatchPlan({ plan, expectedPlanHash: plan.planHash, store });
  assert.equal(driftRes.ok, false);
  assert.match(driftRes.error, /基线漂移|已存在/);
});

test('orchestrator blocks false-green on blocked/invalid replies, prevents concurrent double-wake, and protects r2 waiting from r1 completion', async (t) => {
  const { workspace, handoffRoot, stateDir } = makeTempEnv(t);
  fs.writeFileSync(path.join(workspace, 'a.js'), 'const a = 1;\n', 'utf8');

  const cfg = { stateDir, handoffRoot, defaultWorkspaceRoot: workspace };
  const doorbellConfig = {
    enabled: true,
    apiKey: 'am_test',
    inboxId: 'bot@agentmail.to',
    to: ['dot@example.com'],
    settleDelayMs: 0,
  };
  const fakeFetch = async () => ({ ok: true, status: 200, text: async () => '{"message_id":"m1"}' });

  // Case A: blocked status with deliverable verdict must never claim validated patch
  const wakePromptsA = [];
  const orchA = createOrchestrator({
    config: cfg,
    doorbellConfig,
    externalSettleMs: 0,
    fetch: fakeFetch,
    sendToast: async () => {},
    agyRunner: {
      resume: async (_spec, prompt) => {
        wakePromptsA.push(prompt);
      },
    },
  });

  const dA = await orchA.delegateExternal({
    workspace,
    project: 'P1',
    kind: 'patch',
    prompt: 'edit a.js',
    conversationId: 'conv-a',
    maxRounds: 1,
    includeDiff: false,
  });

  fs.writeFileSync(
    dA.expectedReplyPath,
    '---\nhandoff_id: ' + dA.handoffId + '\nround: 1\nstatus: blocked\nverdict: deliverable\nactual_runner: dot\n---\n\n## 1. 完成了什么\n缺少必需附件，阻塞。',
    'utf8',
  );

  // Concurrent double orchestrator check: both call reconcileExternalCallback simultaneously -> only 1 wake!
  const orchA2 = createOrchestrator({
    config: cfg,
    doorbellConfig,
    externalSettleMs: 0,
    fetch: fakeFetch,
    sendToast: async () => {},
    agyRunner: {
      resume: async (_spec, prompt) => {
        wakePromptsA.push(prompt);
      },
    },
  });
  await Promise.all([
    orchA.reconcileExternalCallback(dA.handoffId),
    orchA2.reconcileExternalCallback(dA.handoffId),
  ]);
  assert.equal(wakePromptsA.length, 1);
  assert.doesNotMatch(wakePromptsA[0], /通过本地门禁干跑/);
  assert.match(wakePromptsA[0], /阻塞或失败/);

  const store = createStateStore(stateDir);
  const chainA = store.getChain(dA.handoffId);
  assert.equal(chainA.verdict, 'blocked');
  const summaryA = fs.readFileSync(chainA.summary_path, 'utf8');
  assert.doesNotMatch(summaryA, /可交付/);

  // Case B: wrong handoff_id at maxRounds=1 -> gate_passed=false, summary must not show green deliverable
  const dB = await orchA.delegateExternal({
    workspace,
    project: 'P1',
    kind: 'patch',
    prompt: 'edit a.js',
    conversationId: 'conv-b',
    maxRounds: 1,
    includeDiff: false,
  });
  fs.writeFileSync(
    dB.expectedReplyPath,
    '---\nhandoff_id: WRONG-ID\nround: 9\nstatus: done\nverdict: deliverable\nactual_runner: dot\n---\n\n## 1. 完成了什么\n没有任何补丁代码块。',
    'utf8',
  );
  await orchA.reconcileExternalCallback(dB.handoffId);
  const chainB = store.getChain(dB.handoffId);
  assert.equal(chainB.external_callback.gate_passed, false);
  assert.equal(chainB.verdict, 'needs_revision');
  assert.doesNotMatch(fs.readFileSync(chainB.summary_path, 'utf8'), /🟢/);

  // Case C: r1 async resume starts r2 before r1 finishes -> r2 waiting must NOT be clobbered by r1 delivered
  let orchC;
  orchC = createOrchestrator({
    config: cfg,
    doorbellConfig,
    externalSettleMs: 0,
    fetch: fakeFetch,
    sendToast: async () => {},
    agyRunner: {
      resume: async () => {
        // Simulate Agy immediately issuing round 2 while r1 resume is still awaiting
        await orchC.delegateExternal({
          handoffId: dC.handoffId,
          workspace,
          project: 'P1',
          kind: 'review',
          prompt: 'round 2 follow-up',
          conversationId: 'conv-c',
          includeDiff: false,
        });
      },
    },
  });
  const dC = await orchC.delegateExternal({
    workspace,
    project: 'P1',
    kind: 'review',
    prompt: 'round 1 review',
    conversationId: 'conv-c',
    includeDiff: false,
  });
  fs.writeFileSync(
    dC.expectedReplyPath,
    `---\nhandoff_id: ${dC.handoffId}\nround: 1\nstatus: done\nverdict: needs_revision\nactual_runner: dot\n---\n\n## 1. 完成了什么\n发现 1 个问题。`,
    'utf8',
  );
  await orchC.reconcileExternalCallback(dC.handoffId);
  const chainC = store.getChain(dC.handoffId);
  assert.equal(chainC.external_callback.round, 2);
  assert.equal(chainC.external_callback.status, 'waiting');
});

test('CLI patch preview/apply/verify end-to-end and doorbell failure non-zero exit code', async (t) => {
  const { workspace, handoffRoot, stateDir } = makeTempEnv(t);
  fs.writeFileSync(path.join(workspace, 'calc.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');

  const cfg = { stateDir, handoffRoot, defaultWorkspaceRoot: workspace };
  const store = createStateStore(stateDir);
  const orch = createOrchestrator({
    config: cfg,
    doorbellConfig: { enabled: false },
    externalSettleMs: 0,
    sendToast: async () => {},
  });

  const d = await orch.delegateExternal({
    workspace,
    project: 'Calc',
    kind: 'patch',
    prompt: 'fix add',
    writeSet: ['calc.mjs'],
    verifyCmd: 'node -e "import(\'./calc.mjs\').then(m => { if (m.add(2,3)!==5) process.exit(1); })"',
    includeDiff: false,
    autoResume: false,
  });

  fs.writeFileSync(
    d.expectedReplyPath,
    [
      '---',
      `handoff_id: ${d.handoffId}`,
      'round: 1',
      'status: done',
      'verdict: deliverable',
      'actual_runner: dot',
      '---',
      '',
      '### FILE_EDIT: calc.mjs',
      '```search',
      'export const add = (a, b) => a - b;',
      '```',
      '```replace',
      'export const add = (a, b) => a + b;',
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
            files: ['calc.mjs'],
          },
        ],
      }),
      '```',
    ].join('\n'),
    'utf8',
  );

  // Sidecar must reconcile & validate the callback before controlled patch apply --yes is allowed
  await orch.reconcileExternalCallback(d.handoffId);

  // 1. preview --json -> extract planHash
  let out1 = '';
  const rc1 = await runCli(['patch', 'preview', d.handoffId, '--json'], {
    config: cfg,
    stateStore: store,
    stdout: { write: (s) => { out1 += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(rc1, 0);
  const preview = JSON.parse(out1);
  assert.equal(preview.ok, true);
  assert.ok(preview.planHash);

  // 2. apply --yes --plan-hash
  let out2 = '';
  const rc2 = await runCli(['patch', 'apply', d.handoffId, '--yes', '--plan-hash', preview.planHash], {
    config: cfg,
    stateStore: store,
    stdout: { write: (s) => { out2 += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(rc2, 0);
  assert.match(fs.readFileSync(path.join(workspace, 'calc.mjs'), 'utf8'), /a \+ b/);
  assert.equal(store.getChain(d.handoffId).external_callback.delivery_state, 'applied');

  // 3. verify executes trusted local verify_cmd and transitions delivery_state to verified
  const rc3 = await runCli(['patch', 'verify', d.handoffId], {
    config: cfg,
    stateStore: store,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(rc3, 0);
  assert.equal(store.getChain(d.handoffId).external_callback.delivery_state, 'verified');

  // 4. Doorbell failure returns non-zero CLI exit code
  const rcFail = await runCli(['delegate', 'hello'], {
    delegateExternal: async () => ({
      handoffId: 'h-fail',
      project: 'P',
      kind: 'review',
      mode: 'async',
      round: 1,
      maxRounds: 3,
      requestPath: 'r.md',
      expectedReplyPath: 'reply.md',
      doorbell: { sent: false, skipped: false, error: 'HTTP 500' },
    }),
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(rcFail, 1);
});

test('request template forbids prompting humans directly and spec_ambiguous blocked/conservative replies wake Agy without auto-bounce', async (t) => {
  const { workspace, handoffRoot, stateDir } = makeTempEnv(t);
  fs.writeFileSync(path.join(workspace, 'calc.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');

  const cfg = { stateDir, handoffRoot, defaultWorkspaceRoot: workspace };
  const doorbellConfig = {
    enabled: true,
    apiKey: 'am_test',
    inboxId: 'bot@agentmail.to',
    to: ['dot@example.com'],
    syncDelayMs: 0,
  };

  let doorbellCalls = 0;
  const fakeFetch = async () => {
    doorbellCalls += 1;
    return { ok: true, status: 200, text: async () => `{"message_id":"m-${doorbellCalls}"}` };
  };

  const wakePrompts = [];
  const orch = createOrchestrator({
    config: cfg,
    doorbellConfig,
    externalSettleMs: 0,
    fetch: fakeFetch,
    sendToast: async () => {},
    agyRunner: {
      resume: async (spec, prompt) => {
        wakePrompts.push({ convId: spec.conversationId, prompt });
      },
    },
  });

  // Case 1: spec_ambiguous + status: blocked + decision_owner: runner must skip auto-bounce and wake Agy
  const d1 = await orch.delegateExternal({
    workspace,
    project: 'SpecCheck',
    kind: 'patch',
    prompt: 'Implement tool call wrapper',
    writeSet: ['calc.mjs'],
    autoBounce: true,
    maxRounds: 3,
    conversationId: 'conv-spec-1',
    includeDiff: false,
  });

  const reqMd = fs.readFileSync(d1.requestPath, 'utf8');
  assert.match(reqMd, /唯一对接方/);
  assert.match(reqMd, /严禁 `dot` 绕过 `reply_file` 在聊天端直接向人类发消息提问/);
  assert.match(reqMd, /blocked_reason: spec_ambiguous/);
  assert.match(reqMd, /decision_owner: runner/);
  assert.match(reqMd, /decision_owner: user/);

  assert.equal(doorbellCalls, 1);
  fs.writeFileSync(
    d1.expectedReplyPath,
    [
      '---',
      `handoff_id: ${d1.handoffId}`,
      'round: 1',
      'status: blocked',
      'verdict: blocked',
      'blocked_reason: spec_ambiguous',
      'decision_owner: runner',
      'actual_runner: dot',
      'mode: read-only',
      '---',
      '',
      '## 1. 完成了什么 / 核心发现',
      '契约未指定必填参数 mode 的取值规则，无法确定实现行为。',
      '',
      '## 5. 需要谁决定 / 下一步建议',
      '请 Agy 补充 mode 字段允许值并重派。',
    ].join('\n'),
    'utf8',
  );

  await orch.reconcileExternalCallback(d1.handoffId);
  assert.equal(doorbellCalls, 1, 'spec_ambiguous blocked reply must NOT trigger auto-bounce r2 doorbell');
  assert.equal(wakePrompts.length, 1);
  assert.equal(wakePrompts[0].convId, 'conv-spec-1');
  assert.match(wakePrompts[0].prompt, /Blocked Reason\*\*: `spec_ambiguous`/);
  assert.match(wakePrompts[0].prompt, /agy-bridge delegate --handoff-id/);

  const store = createStateStore(stateDir);
  const chain1 = store.getChain(d1.handoffId);
  assert.equal(chain1.status, 'blocked');
  assert.equal(chain1.verdict, 'blocked');
  assert.equal(chain1.decision_owner, 'runner');
  assert.equal(chain1.blocked_reason, 'spec_ambiguous');
  assert.equal(chain1.external_callback.round, 1);
  assert.equal(chain1.external_callback.delivery_state, 'blocked');
  assert.equal(chain1.external_callback.wake_status, 'sent');
  const summary1 = fs.readFileSync(chain1.summary_path, 'utf8');
  assert.match(summary1, /blocked_reason: spec_ambiguous/);
  assert.match(summary1, /执行端继续处理 \(`runner`\)/);

  // Case 2: verdict: blocked even if status accidentally left as done must still skip auto-bounce and wake Agy
  const d2 = await orch.delegateExternal({
    workspace,
    project: 'SpecCheck',
    kind: 'patch',
    prompt: 'Implement another wrapper',
    writeSet: ['calc.mjs'],
    autoBounce: true,
    maxRounds: 3,
    conversationId: 'conv-spec-2',
    includeDiff: false,
  });
  const callsBeforeD2Reply = doorbellCalls;
  fs.writeFileSync(
    d2.expectedReplyPath,
    [
      '---',
      `handoff_id: ${d2.handoffId}`,
      'round: 1',
      'status: done',
      'verdict: blocked',
      'blocked_reason: spec_ambiguous',
      'decision_owner: runner',
      'actual_runner: dot',
      'mode: read-only',
      '---',
      '',
      '## 1. 完成了什么 / 核心发现',
      '缺少接口契约细节，暂停输出补丁。',
    ].join('\n'),
    'utf8',
  );
  await orch.reconcileExternalCallback(d2.handoffId);
  assert.equal(doorbellCalls, callsBeforeD2Reply, 'verdict=blocked must NOT trigger auto-bounce');
  assert.equal(wakePrompts.length, 2);
  const chain2 = store.getChain(d2.handoffId);
  assert.equal(chain2.status, 'blocked');
  assert.equal(chain2.verdict, 'blocked');
  assert.equal(chain2.blocked_reason, 'spec_ambiguous');

  // Case 3: conservative delivery (status: done, verdict: needs_review, decision_owner: runner) passes gate and wakes Agy
  const d3 = await orch.delegateExternal({
    workspace,
    project: 'SpecCheck',
    kind: 'patch',
    prompt: 'Fix add conservatively',
    writeSet: ['calc.mjs'],
    autoBounce: true,
    maxRounds: 3,
    conversationId: 'conv-spec-3',
    includeDiff: false,
  });
  const callsBeforeD3Reply = doorbellCalls;
  fs.writeFileSync(
    d3.expectedReplyPath,
    [
      '---',
      `handoff_id: ${d3.handoffId}`,
      'round: 1',
      'status: done',
      'verdict: needs_review',
      'decision_owner: runner',
      'actual_runner: dot',
      'mode: read-only',
      '---',
      '',
      '## 1. 完成了什么 / 核心发现',
      '按保守安全口径完成主体修复，待 Agy 确认边界。',
      '',
      '### FILE_EDIT: calc.mjs',
      '```search',
      'export const add = (a, b) => a - b;',
      '```',
      '```replace',
      'export const add = (a, b) => a + b;',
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
            files: ['calc.mjs'],
          },
        ],
      }),
      '```',
    ].join('\n'),
    'utf8',
  );
  await orch.reconcileExternalCallback(d3.handoffId);
  assert.equal(doorbellCalls, callsBeforeD3Reply, 'valid conservative delivery must NOT trigger auto-bounce');
  assert.equal(wakePrompts.length, 3);
  assert.match(wakePrompts[2].prompt, /保守口径完成了主体交付/);
  const chain3 = store.getChain(d3.handoffId);
  assert.equal(chain3.status, 'done');
  assert.equal(chain3.verdict, 'needs_review');
  assert.equal(chain3.decision_owner, 'runner');
  assert.equal(chain3.external_callback.delivery_state, 'validated');
  assert.equal(chain3.external_callback.wake_status, 'sent');
});
