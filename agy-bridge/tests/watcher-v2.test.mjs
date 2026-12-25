import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStateStore } from '../src/state.mjs';
import { createWatcher } from '../src/watcher.mjs';

test('watcher ignores _drafts/, leaves runner=external untouched, and queues same-workspace tasks while a chain is active', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-watch-v2-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const wsA = path.join(root, 'projA');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(handoffRoot, '_drafts'), { recursive: true });
  fs.mkdirSync(path.join(handoffRoot, '_inbox'), { recursive: true });
  fs.mkdirSync(path.join(handoffRoot, 'ProjA', 'tasks'), { recursive: true });
  fs.mkdirSync(wsA, { recursive: true });

  try {
    // 1. Draft inside _drafts/ (even with status: ready) must NEVER trigger
    fs.writeFileSync(
      path.join(handoffRoot, '_drafts', 'draft-task.md'),
      `---\ntask_id: draft-1\nstatus: ready\nworkspace: "${wsA.replace(/\\/g, '\\\\')}"\n---\nDraft body\n`,
      'utf8',
    );
    // 2. runner: external inside _inbox/ must stay untouched in _inbox/
    const extInbox = path.join(handoffRoot, '_inbox', 'ext-note.md');
    fs.writeFileSync(
      extInbox,
      `---\ntask_id: ext-in-1\nstatus: ready\nrunner: external\nproject: ProjA\n---\nExternal only\n`,
      'utf8',
    );
    // 3. runner: external inside tasks/ must never be claimed
    fs.writeFileSync(
      path.join(handoffRoot, 'ProjA', 'tasks', 'ext-task.md'),
      `---\ntask_id: ext-2\nstatus: ready\nrunner: external\nworkspace: "${wsA.replace(/\\/g, '\\\\')}"\n---\nExternal task\n`,
      'utf8',
    );
    // 4. Two local tasks targeting the SAME workspace wsA
    fs.writeFileSync(
      path.join(handoffRoot, 'ProjA', 'tasks', '01-first.md'),
      `---\ntask_id: local-1\nstatus: ready\nrunner: agy\nworkspace: "${wsA.replace(/\\/g, '\\\\')}"\n---\nFirst local task\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(handoffRoot, 'ProjA', 'tasks', '02-second.md'),
      `---\ntask_id: local-2\nstatus: ready\nrunner: codex\nworkspace: "${wsA.replace(/\\/g, '\\\\')}"\n---\nSecond local task\n`,
      'utf8',
    );

    const store = createStateStore(stateDir);
    const dispatched = [];
    let reconcileCalls = 0;

    const watcher = createWatcher({
      config: { stateDir, handoffRoot, defaultWorkspaceRoot: root, debounceMs: 0, pollIntervalMs: 5000 },
      stateStore: store,
      orchestrator: {
        reconcileAll: async () => {
          reconcileCalls += 1;
          return [];
        },
      },
      dispatchTask: async (input) => {
        dispatched.push(input);
        store.upsertChain({
          handoff_id: input.handoffId || input.taskId,
          workspace: input.workspace,
          status: 'running',
        });
        return { taskId: input.taskId, status: 'running', conversationId: `conv-${input.taskId}` };
      },
    });

    // Scan 1: only ONE local task for wsA should be dispatched; second stays queued; external stays untouched
    await watcher.scanOnce();
    assert.equal(reconcileCalls, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].taskId, 'local-1');
    assert.equal(fs.existsSync(extInbox), true);

    // Scan 2 while local-1 chain is still running: local-2 must STILL wait
    await watcher.scanOnce();
    assert.equal(dispatched.length, 1);

    // Mark local-1 chain done -> Scan 3 picks up queued local-2
    store.upsertChain({ handoff_id: 'local-1', workspace: wsA, status: 'done' });
    await watcher.scanOnce();
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[1].taskId, 'local-2');
    assert.equal(dispatched[1].runner, 'codex');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
