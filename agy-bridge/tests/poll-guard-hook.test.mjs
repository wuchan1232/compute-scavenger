import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePollGuard } from '../scripts/agy-poll-guard-hook.mjs';

function makeTempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-poll-guard-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('allows kill/send_input and first two status polls, denies third rapid poll on same task', (t) => {
  const root = makeTempDir(t);
  const base = 1_700_000_000_000;

  // Control actions are never denied
  for (let i = 0; i < 5; i += 1) {
    const res = evaluatePollGuard(
      {
        conversationId: 'c1',
        artifactDirectoryPath: root,
        toolCall: { id: `k-${i}`, name: 'manage_task', args: { Action: 'kill', TaskId: 'c1/task-1' } },
      },
      { nowMs: base + i * 1000 },
    );
    assert.equal(res.decision, 'allow');
  }

  // First & second status poll on task-1 -> allow
  for (let i = 1; i <= 2; i += 1) {
    const res = evaluatePollGuard(
      {
        conversationId: 'c1',
        artifactDirectoryPath: root,
        toolCall: { id: `s-${i}`, name: 'manage_task', args: { Action: 'status', TaskId: 'c1/task-1' } },
      },
      { nowMs: base + i * 5000 },
    );
    assert.equal(res.decision, 'allow');
  }

  // Third rapid poll within 45s -> deny with clear stop instruction
  const denied = evaluatePollGuard(
    {
      conversationId: 'c1',
      artifactDirectoryPath: root,
      toolCall: { id: 's-3', name: 'manage_task', args: { Action: 'status', TaskId: 'c1/task-1' } },
    },
    { nowMs: base + 15_000 },
  );
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /防空转门禁/);
  assert.match(denied.reason, /停止工具调用/);

  // Poll on a DIFFERENT task -> independent bucket, allowed
  const otherTask = evaluatePollGuard(
    {
      conversationId: 'c1',
      artifactDirectoryPath: root,
      toolCall: { id: 's-other', name: 'manage_task', args: { Action: 'status', TaskId: 'c1/task-2' } },
    },
    { nowMs: base + 16_000 },
  );
  assert.equal(otherTask.decision, 'allow');

  // After 45s sliding window expires -> allowed again (recovery check)
  const recovered = evaluatePollGuard(
    {
      conversationId: 'c1',
      artifactDirectoryPath: root,
      toolCall: { id: 's-recover', name: 'manage_task', args: { Action: 'status', TaskId: 'c1/task-1' } },
    },
    { nowMs: base + 70_000 },
  );
  assert.equal(recovered.decision, 'allow');
});

test('deduplicates repeated hook invocations sharing the same toolCall.id', (t) => {
  const root = makeTempDir(t);
  const base = 1_700_000_000_000;
  for (let i = 0; i < 4; i += 1) {
    const res = evaluatePollGuard(
      {
        conversationId: 'c2',
        artifactDirectoryPath: root,
        toolCall: { id: 'same-call-id', name: 'manage_task', args: { Action: 'list' } },
      },
      { nowMs: base + i * 1000 },
    );
    assert.equal(res.decision, 'allow');
  }
});
