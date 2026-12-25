import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeHandoffMeta,
  resolveReviewRunner,
  resolveAttachments,
  parseFeedbackReport,
  renderFeedbackMarkdown,
  renderChainSummary,
  upsertProjectIndex,
} from '../src/protocol.mjs';
import { buildStructuredPrompt } from '../src/dispatcher.mjs';

test('normalizeHandoffMeta preserves v1 compatibility and clamps max_auto_fix_rounds to 2', () => {
  const v1 = normalizeHandoffMeta(
    {
      task_id: 'legacy-01',
      source: 'gemini',
      model: 'pro',
    },
    { taskId: 'fallback-id' },
  );
  assert.equal(v1.handoff_id, 'legacy-01');
  assert.equal(v1.drafter, 'gemini');
  assert.equal(v1.expected_model, 'pro');
  assert.equal(v1.runner, 'agy');
  assert.equal(v1.mode, 'write');
  assert.equal(v1.auto_review, false);
  assert.equal(v1.review_runner, '');
  assert.equal(v1.max_auto_fix_rounds, 1);

  const explicitOn = normalizeHandoffMeta({
    task_id: 't1b',
    runner: 'agy',
    auto_review: true,
  });
  assert.equal(explicitOn.auto_review, true);
  assert.equal(explicitOn.review_runner, 'external');

  const explicitCodex = normalizeHandoffMeta({
    task_id: 't1c',
    runner: 'agy',
    review_runner: 'codex',
  });
  assert.equal(explicitCodex.auto_review, true);
  assert.equal(explicitCodex.review_runner, 'codex');

  const clamped = normalizeHandoffMeta({
    task_id: 't2',
    runner: 'codex',
    auto_review: true,
    max_auto_fix_rounds: '99',
  });
  assert.equal(clamped.review_runner, 'agy');
  assert.equal(clamped.max_auto_fix_rounds, 2);

  const implicitExternal = normalizeHandoffMeta({
    task_id: 't2b',
    runner: 'agy',
    review_runner: 'external',
  });
  assert.equal(implicitExternal.auto_review, true);
  assert.equal(implicitExternal.review_runner, 'external');

  const ro = normalizeHandoffMeta({ task_id: 't3', mode: 'read-only' });
  assert.equal(ro.mode, 'read-only');
  assert.equal(ro.auto_review, false);

  const hub = normalizeHandoffMeta({ task_id: 't4' }, { hub: true });
  assert.equal(hub.auto_review, false);
});

test('resolveReviewRunner picks external (dot) by default for agy and validates explicit runners', () => {
  assert.equal(resolveReviewRunner('agy'), 'external');
  assert.equal(resolveReviewRunner('codex'), 'agy');
  assert.equal(resolveReviewRunner('agy', 'codex'), 'codex');
  assert.equal(resolveReviewRunner('agy', 'external'), 'external');
  assert.throws(() => resolveReviewRunner('agy', 'claude'), /Unsupported review_runner/);
});

test('resolveAttachments resolves relative to workspace, detects images, and rejects missing by default', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-attach-'));
  try {
    const imgPath = path.join(tmpDir, 'mock.png');
    const docPath = path.join(tmpDir, 'notes.md');
    fs.writeFileSync(imgPath, 'png', 'utf8');
    fs.writeFileSync(docPath, '# hi', 'utf8');

    const ok = resolveAttachments('mock.png, notes.md', tmpDir);
    assert.equal(ok.items.length, 2);
    assert.equal(ok.items[0].isImage, true);
    assert.equal(ok.items[0].resolved, imgPath);
    assert.equal(ok.items[1].isImage, false);
    assert.equal(ok.missing.length, 0);

    assert.throws(() => resolveAttachments('missing.txt', tmpDir), /Missing attachment/);

    const allowed = resolveAttachments('missing.txt', tmpDir, { allowMissing: true });
    assert.equal(allowed.missing.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseFeedbackReport conservatively falls back to needs_review for review without verdict', () => {
  const reviewWithoutVerdict = [
    '---',
    'status: done',
    'actual_runner: agy',
    '---',
    '## 1. 完成了什么',
    '检查了三个文件',
    '## 3. 哪些没验证',
    '未跑线上接口',
  ].join('\n');

  const parsed = parseFeedbackReport(reviewWithoutVerdict, { stage: 'review' });
  assert.equal(parsed.status, 'done');
  assert.equal(parsed.verdict, 'needs_review');
  assert.equal(parsed.sections.unverified, '未跑线上接口');

  const rendered = renderFeedbackMarkdown({
    handoffId: 'h-1',
    taskId: 'h-1-review-r1',
    title: '复核',
    stage: 'review',
    round: 1,
    status: 'done',
    verdict: 'needs_revision',
    decisionOwner: 'runner',
    actualRunner: 'codex',
    actualModel: 'gpt-6.2-sol',
    mode: 'read-only',
    completed: '发现空指针风险',
    verified: 'node --test PASS',
    unverified: '无',
    artifacts: 'src/a.mjs',
    nextSteps: '补充判空',
  });
  const roundTrip = parseFeedbackReport(rendered, { stage: 'review' });
  assert.equal(roundTrip.verdict, 'needs_revision');
  assert.equal(roundTrip.decisionOwner, 'runner');
  assert.equal(roundTrip.actualModel, 'gpt-6.2-sol');
});

test('renderChainSummary renders git_head, diff_path, and timeline', () => {
  const md = renderChainSummary({
    handoff_id: 'h-9',
    title: '重构任务',
    status: 'done',
    verdict: 'deliverable',
    drafter: 'dot',
    approved_by: 'auto',
    runner: 'agy',
    actual_runner: 'agy',
    actual_model: 'agy-default',
    workspace: 'C:\\workspace\\demo',
    git_head: 'abc1234',
    git_branch: 'main',
    diff_path: 'G:\\Agy-Handoff\\demo\\feedback\\h-9-diff-r1.patch',
    steps: [
      { stage: 'execute', round: 1, status: 'done', actual_runner: 'agy', actual_model: 'agy-default' },
      { stage: 'review', round: 1, status: 'done', actual_runner: 'codex', actual_model: 'gpt-6.2-sol', verdict: 'deliverable' },
    ],
  });
  assert.match(md, /git_head: abc1234/);
  assert.match(md, /h-9-diff-r1\.patch/);
  assert.match(md, /review \(r1\)/);
  assert.match(md, /# 30 秒体检卡：重构任务/);
  assert.match(md, /✅ 可交付/);
});

test('upsertProjectIndex prepends newest entry and updates existing handoff_id idempotently', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-index-test-'));
  try {
    const indexPath = path.join(dir, 'INDEX.md');
    upsertProjectIndex(indexPath, {
      handoff_id: 'ho-01',
      title: '首单任务',
      status: 'done',
      verdict: 'needs_revision',
      diff_stat: '3 files changed, 40 insertions(+)',
      latest_excerpt: '修复核心边界并补单测',
      completed_at: '2026-12-07T10:00:00.000Z',
    });
    upsertProjectIndex(indexPath, {
      handoff_id: 'ho-02',
      title: '二单任务',
      status: 'done',
      verdict: 'deliverable',
      mode: 'read-only',
      latest_excerpt: '交叉验收全部通过',
      completed_at: '2026-12-07T11:00:00.000Z',
    });
    // Update ho-01 verdict to deliverable -> should deduplicate and move to top
    upsertProjectIndex(indexPath, {
      handoff_id: 'ho-01',
      title: '首单任务',
      status: 'done',
      verdict: 'deliverable',
      diff_stat: '4 files changed, 55 insertions(+)',
      latest_excerpt: '全部缺陷已闭环',
      completed_at: '2026-12-07T12:00:00.000Z',
    });

    const content = fs.readFileSync(indexPath, 'utf8');
    const dataRows = content
      .split(/\r?\n/)
      .filter((line) => line.startsWith('| ') && !line.startsWith('| 时间 |') && !line.startsWith('| :---'));
    assert.equal(dataRows.length, 2);
    assert.match(dataRows[0], /\[ho-01\]\(feedback\/ho-01-summary\.md\)/);
    assert.match(dataRows[0], /✅ 可放行/);
    assert.match(dataRows[0], /4 files changed/);
    assert.match(dataRows[1], /\[ho-02\]\(feedback\/ho-02-summary\.md\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildStructuredPrompt clarifies Sidecar auto-archiving for read-only codex runner', () => {
  const prompt = buildStructuredPrompt({
    taskId: 't-ro-1',
    handoffId: 'ho-ro-1',
    workspace: 'C:\\workspace\\sample',
    feedbackPath: 'G:\\Agy-Handoff\\sample\\feedback\\t-ro-1-result.md',
    body: 'Inspect auth module',
    mode: 'read-only',
    runner: 'codex',
  });
  assert.match(prompt, /Sidecar will automatically write your structured JSON output/);
  assert.doesNotMatch(prompt, /The ONLY file you may write is the Feedback Path/);
});
