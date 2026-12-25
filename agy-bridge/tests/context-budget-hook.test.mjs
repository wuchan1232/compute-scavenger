import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateContextBudget,
  readLastPlannerUsage,
} from '../scripts/context-budget-hook.mjs';

function makeTempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-context-budget-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeTranscript(filePath, entries) {
  fs.writeFileSync(
    filePath,
    entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8',
  );
}

test('fires during autonomous loops (invocationNum > 0) with model-visible directive and UI markdown', (t) => {
  const root = makeTempDir(t);
  const transcriptPath = path.join(root, 'transcript.jsonl');
  const nowMs = Date.parse('2026-12-13T06:00:00Z');
  writeTranscript(transcriptPath, [
    {
      type: 'PLANNER_RESPONSE',
      input_tokens: 23_000,
      cache_read_tokens: 180_000,
      created_at: '2026-12-13T05:59:00Z',
    },
  ]);

  const res = evaluateContextBudget(
    {
      conversationId: 'conv-auto-1',
      invocationNum: 15,
      transcriptPath,
      artifactDirectoryPath: root,
    },
    { nowMs },
  );

  assert.deepEqual(Object.keys(res), ['injectSteps']);
  assert.equal(res.injectSteps.length, 1);
  assert.match(res.injectSteps[0].systemMessage.systemMessage, /CONTEXT_BUDGET:CRITICAL 203k/);
  assert.match(res.injectSteps[0].systemMessage.metadata.user_markdown, /203k tokens/);
});

test('context < 100k returns {}', (t) => {
  const root = makeTempDir(t);
  const transcriptPath = path.join(root, 'transcript.jsonl');
  const nowMs = Date.parse('2026-12-13T06:00:00Z');
  writeTranscript(transcriptPath, [
    {
      type: 'PLANNER_RESPONSE',
      input_tokens: 15_000,
      cache_read_tokens: 75_000,
      created_at: '2026-12-13T05:00:00Z',
    },
  ]);

  const res = evaluateContextBudget(
    {
      conversationId: 'conv-2',
      invocationNum: 0,
      transcriptPath,
      artifactDirectoryPath: root,
    },
    { nowMs },
  );
  assert.deepEqual(res, {});
});

test('160k -> 180k -> 200k progressive tiers fire once per tier and deduplicate within tier', (t) => {
  const root = makeTempDir(t);
  const transcriptPath = path.join(root, 'transcript.jsonl');
  const nowMs = Date.parse('2026-12-13T06:00:00Z');

  // 162k -> warn_160k
  writeTranscript(transcriptPath, [
    { type: 'PLANNER_RESPONSE', input_tokens: 12_000, cache_read_tokens: 150_000, created_at: '2026-12-13T05:59:00Z' },
  ]);
  const r1 = evaluateContextBudget(
    { conversationId: 'conv-tier', invocationNum: 3, transcriptPath, artifactDirectoryPath: root },
    { nowMs },
  );
  assert.match(r1.injectSteps[0].systemMessage.systemMessage, /CONTEXT_BUDGET:WARN 162k/);

  // 172k -> same tier, delta < 30k -> deduplicated
  writeTranscript(transcriptPath, [
    { type: 'PLANNER_RESPONSE', input_tokens: 12_000, cache_read_tokens: 160_000, created_at: '2026-12-13T05:59:30Z' },
  ]);
  assert.deepEqual(
    evaluateContextBudget(
      { conversationId: 'conv-tier', invocationNum: 4, transcriptPath, artifactDirectoryPath: root },
      { nowMs: nowMs + 30_000 },
    ),
    {},
  );

  // 184k -> upgrades to converge_180k
  writeTranscript(transcriptPath, [
    { type: 'PLANNER_RESPONSE', input_tokens: 14_000, cache_read_tokens: 170_000, created_at: '2026-12-13T06:00:30Z' },
  ]);
  const r3 = evaluateContextBudget(
    { conversationId: 'conv-tier', invocationNum: 8, transcriptPath, artifactDirectoryPath: root },
    { nowMs: nowMs + 90_000 },
  );
  assert.match(r3.injectSteps[0].systemMessage.systemMessage, /CONTEXT_BUDGET:CONVERGE 184k/);

  // 205k -> upgrades to critical_200k
  writeTranscript(transcriptPath, [
    { type: 'PLANNER_RESPONSE', input_tokens: 15_000, cache_read_tokens: 190_000, created_at: '2026-12-13T06:01:30Z' },
  ]);
  const r4 = evaluateContextBudget(
    { conversationId: 'conv-tier', invocationNum: 12, transcriptPath, artifactDirectoryPath: root },
    { nowMs: nowMs + 150_000 },
  );
  assert.match(r4.injectSteps[0].systemMessage.systemMessage, /CONTEXT_BUDGET:CRITICAL 205k/);
});

test('110k + 12 min idle triggers idle_cold_100k and respects 10 min cooldown', (t) => {
  const root = makeTempDir(t);
  const transcriptPath = path.join(root, 'transcript.jsonl');
  const createdAt = Date.parse('2026-12-13T06:00:00Z');
  writeTranscript(transcriptPath, [
    {
      type: 'PLANNER_RESPONSE',
      input_tokens: 10_000,
      cache_read_tokens: 100_000,
      created_at: '2026-12-13T06:00:00Z',
    },
  ]);

  const r1 = evaluateContextBudget(
    { conversationId: 'conv-5', invocationNum: 0, transcriptPath, artifactDirectoryPath: root },
    { nowMs: createdAt + 12 * 60_000 },
  );
  assert.equal(r1.injectSteps?.length, 1);
  assert.match(r1.injectSteps[0].systemMessage.systemMessage, /IDLE_COLD 110k/);

  const r2 = evaluateContextBudget(
    { conversationId: 'conv-5', invocationNum: 1, transcriptPath, artifactDirectoryPath: root },
    { nowMs: createdAt + 15 * 60_000 },
  );
  assert.deepEqual(r2, {});

  const r3 = evaluateContextBudget(
    { conversationId: 'conv-5', invocationNum: 2, transcriptPath, artifactDirectoryPath: root },
    { nowMs: createdAt + 23 * 60_000 },
  );
  assert.equal(r3.injectSteps?.length, 1);
});

test('progressive tail window finds PLANNER_RESPONSE even behind >160 KB of tool output', (t) => {
  const root = makeTempDir(t);
  const transcriptPath = path.join(root, 'huge-tail.jsonl');
  const lines = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 15_000,
      cache_read_tokens: 175_000,
      created_at: '2026-12-13T06:10:00Z',
    }),
  ];
  // Push >160 KB of tool output after the latest PLANNER_RESPONSE (exceeds old 128 KB window)
  const bigToolLine = JSON.stringify({ type: 'GENERIC', content: 'y'.repeat(4096) });
  for (let i = 0; i < 45; i += 1) {
    lines.push(bigToolLine);
  }
  fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');

  assert.ok(fs.statSync(transcriptPath).size > 160 * 1024);
  const usage = readLastPlannerUsage(transcriptPath);
  assert.ok(usage);
  assert.equal(usage.contextTokens, 190_000);
});

test('usage observation failure preserves prior state instead of clearing warning bucket', (t) => {
  const root = makeTempDir(t);
  const transcriptPath = path.join(root, 'conv-preserve.jsonl');
  const nowMs = Date.parse('2026-12-13T06:00:00Z');
  writeTranscript(transcriptPath, [
    { type: 'PLANNER_RESPONSE', input_tokens: 10_000, cache_read_tokens: 155_000, created_at: '2026-12-13T05:59:00Z' },
  ]);
  const r1 = evaluateContextBudget(
    { conversationId: 'conv-preserve', invocationNum: 1, transcriptPath, artifactDirectoryPath: root },
    { nowMs },
  );
  assert.equal(r1.injectSteps?.length, 1);

  // Missing transcript -> returns {} without clearing state
  const rMissing = evaluateContextBudget(
    { conversationId: 'conv-preserve', invocationNum: 2, transcriptPath: path.join(root, 'nope.jsonl'), artifactDirectoryPath: root },
    { nowMs: nowMs + 10_000 },
  );
  assert.deepEqual(rMissing, {});

  // Same 165k usage -> still deduplicated because prior state was preserved
  const r2 = evaluateContextBudget(
    { conversationId: 'conv-preserve', invocationNum: 3, transcriptPath, artifactDirectoryPath: root },
    { nowMs: nowMs + 20_000 },
  );
  assert.deepEqual(r2, {});
});
