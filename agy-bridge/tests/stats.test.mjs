import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
import { syncHubWorkspaceDocs } from '../src/hub.mjs';
import { applyPatchPlan } from '../src/patch-apply.mjs';
import { buildPatchPlan } from '../src/patch-plan.mjs';
import { renderChainSummary } from '../src/protocol.mjs';
import { createStateStore, sha256 } from '../src/state.mjs';
import {
  buildReplyMetrics,
  collectGitWorkspaceStats,
  computeBridgeStats,
  estimateTokens,
  formatExternalMetricsLine,
  formatStatsTerminal,
  renderDotStatsMarkdown,
  resolveChainMetrics,
} from '../src/stats.mjs';

function makeTempDir(prefix = 'agy-bridge-stats-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBufferStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

test('estimateTokens and buildReplyMetrics compute deterministic mixed-language estimates', () => {
  assert.equal(estimateTokens(''), 0);
  const tokens = estimateTokens('你好世界 hello world const x = 1;');
  assert.ok(tokens >= 8 && tokens <= 20, `unexpected tokens=${tokens}`);

  const rm = buildReplyMetrics({
    rawText: '## 结论\n完成改造',
    requestedAt: '2026-12-13T10:00:00.000Z',
    deliveredAt: '2026-12-13T10:03:20.000Z',
  });
  assert.equal(rm.duration_sec, 200);
  assert.ok(rm.reply_bytes > 0);
  assert.ok(rm.est_output_tokens > 0);
});

test('patch-plan & patch-apply compute exact added/deleted lines and apply_metrics', async () => {
  const ws = makeTempDir('agy-stats-patch-');
  try {
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'line1\nline2\nline3\n', 'utf8');

    const md = [
      '### FILE_EDIT: src/a.js',
      '```search',
      'line2',
      '```',
      '```replace',
      'line2_updated',
      'line2_extra',
      '```',
      '',
      '### FILE_WRITE: src/b.js',
      '```js',
      'export const b = 1;',
      'export const c = 2;',
      '```',
    ].join('\n');

    const plan = buildPatchPlan({
      markdown: md,
      workspace: ws,
      writeSet: ['src/a.js', 'src/b.js'],
    });
    assert.equal(plan.ok, true);

    const applied = await applyPatchPlan({ plan });
    assert.equal(applied.ok, true);
    assert.equal(applied.metrics.files_applied, 2);
    assert.equal(applied.metrics.files_created, 1);
    assert.equal(applied.metrics.files_edited, 1);
    // a.js: replaced 1 line with 2 (+2 / -1); b.js: created 2 lines (+2 / -0)
    assert.equal(applied.metrics.lines_added, 4);
    assert.equal(applied.metrics.lines_deleted, 1);
    assert.equal(applied.metrics.net_lines, 3);
    assert.ok(applied.metrics.bytes_written > 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('resolveChainMetrics backfills historical applied patch chains from reply_file', () => {
  const dir = makeTempDir('agy-stats-backfill-');
  try {
    const replyPath = path.join(dir, 'reply-r1.md');
    fs.writeFileSync(
      replyPath,
      [
        '---',
        'handoff_id: hist-1',
        'status: done',
        'verdict: deliverable',
        '---',
        '### FILE_EDIT: src/x.ts',
        '```search',
        'oldA',
        '```',
        '```replace',
        'newA',
        'newB',
        '```',
        '### FILE_WRITE: src/y.ts',
        '```ts',
        'export const y = 1;',
        'export const z = 2;',
        'export const w = 3;',
        '```',
      ].join('\n'),
      'utf8',
    );

    const chain = {
      handoff_id: 'hist-1',
      project: 'demo',
      status: 'done',
      verdict: 'deliverable',
      external_callback: {
        kind: 'patch',
        worker: 'dot',
        round: 1,
        delivery_state: 'applied',
        expected_reply_path: replyPath,
        requested_at: '2026-12-13T10:00:00.000Z',
        delivered_at: '2026-12-13T10:05:00.000Z',
      },
    };

    const resolved = resolveChainMetrics(chain);
    assert.equal(resolved.backfilled, true);
    assert.equal(resolved.durationSec, 300);
    assert.equal(resolved.applyMetrics.files_applied, 2);
    assert.equal(resolved.applyMetrics.files_created, 1);
    assert.equal(resolved.applyMetrics.files_edited, 1);
    assert.equal(resolved.applyMetrics.lines_added, 5);
    assert.equal(resolved.applyMetrics.lines_deleted, 1);
    assert.equal(resolved.applyMetrics.estimated_from_reply, true);
    assert.ok(resolved.estOutputTokens > 0);

    const line = formatExternalMetricsLine(chain);
    assert.match(line, /2 文件/);
    assert.match(line, /\+5 \/ -1 行/);
    assert.match(line, /耗时 5m/);

    const summary = renderChainSummary(chain);
    assert.match(summary, /\*\*dot 实绩\*\*/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectGitWorkspaceStats parses numstat, ignores lockfiles, and flags suspected local heavy commits', () => {
  const fakeLog = [
    '__COMMIT__aaaaaaa1111111\t2026-12-13T12:00:00+08:00\tfeat: dot applied module',
    '120\t10\tsrc/dot-a.ts',
    '80\t5\tsrc/dot-b.ts',
    '9000\t0\tpnpm-lock.yaml',
    '',
    '__COMMIT__bbbbbbb2222222\t2026-12-13T14:00:00+08:00\tfeat: heavy local commit without dot',
    '90\t5\tsrc/local-1.ts',
    '80\t2\tsrc/local-2.ts',
    '60\t0\tsrc/local-3.ts',
  ].join('\n');

  const stats = collectGitWorkspaceStats('/fake/ws', {
    dotAppliedFiles: new Set(['src/dot-a.ts', 'src/dot-b.ts']),
    fs: { existsSync: () => true },
    execFileSync: () => fakeLog,
  });

  assert.equal(stats.available, true);
  assert.equal(stats.total_commits, 2);
  // Lockfile excluded: 5 real code files
  assert.equal(stats.total_files_touched, 5);
  assert.equal(stats.total_lines_added, 430);
  assert.equal(stats.suspected_local_heavy_commits.length, 1);
  assert.equal(stats.suspected_local_heavy_commits[0].short_hash, 'bbbbbbb');
});

test('computeBridgeStats aggregates overview, git share, alerts, and renders terminal + markdown', () => {
  const stateData = {
    chains: {
      c1: {
        handoff_id: 'proj-dot-patch-1',
        project: 'demo-app',
        workspace: '/fake/demo-app',
        status: 'done',
        verdict: 'deliverable',
        gate_passed: true,
        external_callback: {
          kind: 'patch',
          worker: 'dot',
          round: 1,
          status: 'delivered',
          delivery_state: 'applied',
          gate_passed: true,
          requested_at: '2026-12-13T10:00:00.000Z',
          delivered_at: '2026-12-13T10:04:00.000Z',
          reply_metrics: { reply_bytes: 12000, reply_chars: 10000, est_output_tokens: 3200, duration_sec: 240 },
          apply_metrics: {
            files_applied: 3,
            files_created: 1,
            files_edited: 2,
            lines_added: 300,
            lines_deleted: 20,
            net_lines: 280,
            bytes_written: 9000,
            files: [
              { path: 'src/a.ts' },
              { path: 'src/b.ts' },
              { path: 'src/c.ts' },
            ],
          },
        },
      },
      c2: {
        handoff_id: 'proj-dot-patch-unapplied',
        project: 'demo-app',
        workspace: '/fake/demo-app',
        status: 'done',
        verdict: 'deliverable',
        gate_passed: true,
        external_callback: {
          kind: 'patch',
          worker: 'dot',
          round: 2,
          status: 'delivered',
          delivery_state: 'delivered',
          gate_passed: true,
          requested_at: '2026-12-13T11:00:00.000Z',
          delivered_at: '2026-12-13T11:06:00.000Z',
          reply_metrics: { reply_bytes: 4000, reply_chars: 3000, est_output_tokens: 900, duration_sec: 360 },
        },
      },
      c3: {
        handoff_id: 'other-dot-research-1',
        project: 'other-proj',
        workspace: '',
        status: 'done',
        verdict: 'deliverable',
        gate_passed: true,
        external_callback: {
          kind: 'research',
          worker: 'dot',
          round: 1,
          status: 'delivered',
          delivery_state: 'delivered',
          gate_passed: true,
          requested_at: '2026-12-01T10:00:00.000Z',
          delivered_at: '2026-12-01T10:02:00.000Z',
          reply_metrics: { reply_bytes: 8000, reply_chars: 6000, est_output_tokens: 2100, duration_sec: 120 },
        },
      },
    },
  };

  const fakeGitLog = [
    '__COMMIT__1111111\t2026-12-13T10:30:00Z\tfeat: dot work',
    '100\t10\tsrc/a.ts',
    '100\t5\tsrc/b.ts',
    '100\t5\tsrc/c.ts',
    '100\t0\tsrc/d.ts',
  ].join('\n');

  const reportAll = computeBridgeStats({
    stateData,
    days: 'all',
    nowMs: Date.parse('2026-12-14T00:00:00.000Z'),
    fs: { existsSync: () => true },
    execFileSync: () => fakeGitLog,
  });

  assert.equal(reportAll.overview.total_delegations, 3);
  assert.equal(reportAll.overview.patch_total, 2);
  assert.equal(reportAll.overview.patch_applied, 1);
  assert.equal(reportAll.overview.patch_unapplied, 1);
  assert.equal(reportAll.overview.bounce_count, 1);
  assert.equal(reportAll.overview.total_est_output_tokens, 6200);

  const demoProj = reportAll.projects.find((p) => p.project === 'demo-app');
  assert.ok(demoProj);
  assert.equal(demoProj.file_share_pct, 75);
  assert.equal(demoProj.line_share_pct, 75);
  assert.equal(demoProj.health.level, 'red'); // because of unapplied patch
  assert.ok(demoProj.alerts.some((a) => a.includes('未落盘')));
  assert.ok(demoProj.alerts.some((a) => a.includes('多轮返工')));

  // Window filter: --days 7 excludes c3 (Dec 1)
  const report7d = computeBridgeStats({
    stateData,
    days: 7,
    nowMs: Date.parse('2026-12-14T00:00:00.000Z'),
    includeGit: false,
  });
  assert.equal(report7d.overview.total_delegations, 2);

  const terminalText = formatStatsTerminal(reportAll);
  assert.match(terminalText, /dot 外派实绩与省额体检/);
  assert.match(terminalText, /demo-app/);
  assert.match(terminalText, /代码分担 文件 75% \/ 新增行 75%/);

  const md = renderDotStatsMarkdown(reportAll, report7d, '2026-12-14T00:00:00.000Z');
  assert.match(md, /DOT-STATS\.md/);
  assert.match(md, /近 7 天/);
  assert.match(md, /异常与疑似漏派提醒/);
});

test('hub sync writes DOT-STATS.md and fills missing project/workspace in STATUS.md from chain', () => {
  const root = makeTempDir('agy-stats-hub-');
  try {
    const stateDir = path.join(root, 'state');
    const hubDir = path.join(root, 'hub');
    const wsRoot = path.join(root, 'work');
    fs.mkdirSync(wsRoot, { recursive: true });

    const store = createStateStore(stateDir);
    store.upsertTask({
      task_id: 'demo-dot-patch-1',
      status: 'done',
    });
    store.upsertChain({
      handoff_id: 'demo-dot-patch-1',
      main_task_id: 'demo-dot-patch-1',
      project: 'demo-proj',
      workspace: 'E:\\work\\demo-proj',
      conversation_id: 'conv-123',
      status: 'done',
      verdict: 'deliverable',
      external_callback: {
        kind: 'patch',
        worker: 'dot',
        round: 1,
        status: 'delivered',
        delivery_state: 'applied',
        gate_passed: true,
        requested_at: new Date().toISOString(),
        apply_metrics: {
          files_applied: 2,
          files_created: 1,
          files_edited: 1,
          lines_added: 88,
          lines_deleted: 12,
          net_lines: 76,
          bytes_written: 2400,
          files: [{ path: 'a.js' }, { path: 'b.js' }],
        },
        reply_metrics: {
          reply_bytes: 3000,
          reply_chars: 2600,
          est_output_tokens: 750,
          duration_sec: 95,
        },
      },
    });

    syncHubWorkspaceDocs({
      hubWorkspace: hubDir,
      defaultWorkspaceRoot: wsRoot,
      stateDir,
      handoffRoot: path.join(root, 'handoff'),
      store,
      includeGit: false,
    });

    const statusMd = fs.readFileSync(path.join(hubDir, 'STATUS.md'), 'utf8');
    assert.match(statusMd, /dot 省额快览（近 7 天）/);
    assert.match(statusMd, /demo-proj/);
    assert.match(statusMd, /conv-123/);

    const dotStatsMd = fs.readFileSync(path.join(hubDir, 'DOT-STATS.md'), 'utf8');
    assert.match(dotStatsMd, /\+88 \/ -12 行/);
    assert.match(dotStatsMd, /~750/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI patch apply persists apply_metrics & prints metrics line, and CLI stats outputs JSON/text', async () => {
  const root = makeTempDir('agy-stats-cli-');
  try {
    const stateDir = path.join(root, 'state');
    const hubDir = path.join(root, 'hub');
    const ws = path.join(root, 'proj');
    const feedbackDir = path.join(root, 'handoff', 'proj', 'feedback');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });
    fs.mkdirSync(feedbackDir, { recursive: true });
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'hello\n', 'utf8');

    const replyPath = path.join(feedbackDir, 'proj-dot-patch-cli-review-r1.md');
    const summaryPath = path.join(feedbackDir, 'proj-dot-patch-cli-summary.md');
    const replyContent = [
      '---',
      'handoff_id: proj-dot-patch-cli',
      'status: done',
      'verdict: deliverable',
      '---',
      '### FILE_EDIT: hello.txt',
      '```search',
      'hello',
      '```',
      '```replace',
      'hello',
      'world',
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
            files: ['hello.txt'],
          },
        ],
      }),
      '```',
    ].join('\n');
    fs.writeFileSync(replyPath, replyContent, 'utf8');

    const store = createStateStore(stateDir);
    store.upsertChain({
      handoff_id: 'proj-dot-patch-cli',
      project: 'proj',
      workspace: ws,
      summary_path: summaryPath,
      status: 'done',
      verdict: 'deliverable',
      external_callback: {
        kind: 'patch',
        worker: 'dot',
        producer_policy: 'tier_heavy',
        protocol_version: 2,
        round: 1,
        status: 'delivered',
        delivery_state: 'validated',
        reply_verdict: 'deliverable',
        gate_passed: true,
        gate_skipped: false,
        provenance_valid: true,
        delivered_sha256: sha256(replyContent),
        expected_reply_path: replyPath,
        write_set: ['hello.txt'],
        requested_at: '2026-12-13T10:00:00.000Z',
        delivered_at: '2026-12-13T10:01:30.000Z',
        reply_metrics: { reply_bytes: 400, reply_chars: 350, est_output_tokens: 120, duration_sec: 90 },
      },
    });

    const cfg = {
      stateDir,
      hubWorkspace: hubDir,
      defaultWorkspaceRoot: root,
      handoffRoot: path.join(root, 'handoff'),
    };

    const previewOut = makeBufferStream();
    const previewCode = await runCli(['patch', 'preview', 'proj-dot-patch-cli', '--json'], {
      config: cfg,
      stateStore: store,
      stdout: previewOut,
      stderr: makeBufferStream(),
    });
    assert.equal(previewCode, 0);
    const previewJson = JSON.parse(previewOut.toString());

    const applyOut = makeBufferStream();
    const applyCode = await runCli(
      ['patch', 'apply', 'proj-dot-patch-cli', '--yes', '--plan-hash', previewJson.planHash],
      {
        config: cfg,
        stateStore: store,
        stdout: applyOut,
        stderr: makeBufferStream(),
      },
    );
    assert.equal(applyCode, 0);
    assert.match(applyOut.toString(), /dot 实绩：1 文件（修改 1） \| \+1 \/ -0 行/);

    const updated = store.getChain('proj-dot-patch-cli');
    assert.equal(updated.external_callback.apply_metrics.files_applied, 1);
    assert.equal(updated.external_callback.apply_metrics.lines_added, 1);
    assert.ok(fs.existsSync(summaryPath));
    assert.match(fs.readFileSync(summaryPath, 'utf8'), /\*\*dot 实绩\*\*/);
    assert.ok(fs.existsSync(path.join(hubDir, 'DOT-STATS.md')));

    const statsOut = makeBufferStream();
    const statsCode = await runCli(['stats', '--project', 'proj', '--json'], {
      config: cfg,
      stateStore: store,
      includeGit: false,
      stdout: statsOut,
      stderr: makeBufferStream(),
    });
    assert.equal(statsCode, 0);
    const statsJson = JSON.parse(statsOut.toString());
    assert.equal(statsJson.overview.patch_applied, 1);
    assert.equal(statsJson.overview.total_lines_added, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('computeBridgeStats merges same-workspace project aliases and anchors git baseline to patch window', () => {
  const capturedArgs = [];
  const stateData = {
    chains: {
      earlyReview: {
        handoff_id: 'alias-review-1',
        project: 'My-App',
        workspace: '/fake/my app',
        status: 'done',
        verdict: 'deliverable',
        gate_passed: true,
        external_callback: {
          kind: 'review',
          worker: 'dot',
          round: 1,
          status: 'delivered',
          delivery_state: 'delivered',
          requested_at: '2026-12-08T08:00:00.000Z',
        },
      },
      laterPatch: {
        handoff_id: 'alias-patch-1',
        project: 'my app',
        workspace: '/fake/my app',
        status: 'done',
        verdict: 'deliverable',
        gate_passed: true,
        external_callback: {
          kind: 'patch',
          worker: 'dot',
          round: 1,
          status: 'delivered',
          delivery_state: 'applied',
          requested_at: '2026-12-13T16:00:00.000Z',
          apply_metrics: {
            files_applied: 2,
            files_created: 1,
            files_edited: 1,
            lines_added: 200,
            lines_deleted: 10,
            net_lines: 190,
            bytes_written: 5000,
            files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
          },
        },
      },
    },
  };

  const report = computeBridgeStats({
    stateData,
    project: 'my-app',
    days: 'all',
    fs: { existsSync: () => true },
    execFileSync: (_bin, args) => {
      capturedArgs.push(args);
      return [
        '__COMMIT__1234567\t2026-12-13T17:00:00Z\tfeat: apply dot patch',
        '200\t10\tsrc/a.ts',
        '100\t0\tsrc/b.ts',
      ].join('\n');
    },
  });

  assert.equal(report.projects.length, 1);
  assert.equal(report.projects[0].total_delegations, 2);
  assert.equal(report.projects[0].patch_applied, 1);
  assert.equal(report.projects[0].health.level, 'green');
  assert.ok(
    capturedArgs[0].some((a) => a.startsWith('--since=2026-12-13T15:00:00')),
    `expected git baseline anchored near patch start, got: ${capturedArgs[0].join(' ')}`,
  );
});
