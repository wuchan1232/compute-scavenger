import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256, createStateStore } from '../src/state.mjs';

const STATE_MODULE_URL = pathToFileURL(fileURLToPath(new URL('../src/state.mjs', import.meta.url))).href;

function runNodeWorker(script, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Worker exited with code ${code}: ${stderr || stdout}`));
      }
    });
  });
}

function makeTempStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-state-test-'));
}

test('sha256 computes standard lowercase hex digest', () => {
  assert.equal(
    sha256('hello\r\nworld'),
    '4739e65e5ea45fcd394e1ca6dc39e603f59fb6cf3f4f31fc7b6a1f6c4715be8e'
  );
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('upsertTask persists task fields to disk across store instances', (t) => {
  const stateDir = makeTempStateDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const store1 = createStateStore(stateDir);
  assert.equal(store1.getTask('missing'), null);

  const hash = sha256('task content');
  store1.upsertTask({
    task_id: 'demo-05',
    status: 'running',
    sha256: hash,
    conversation_id: 'conv-uuid-123',
    feedback_path: 'C:\\handoff\\Agy-Handoff\\Demo-Project\\feedback\\demo-05-result.md',
    file_path: 'C:\\handoff\\Agy-Handoff\\Demo-Project\\tasks\\05.md',
  });

  // Reload using a brand new store instance
  const store2 = createStateStore(stateDir);
  const loaded = store2.getTask('demo-05');
  assert.ok(loaded);
  assert.equal(loaded.task_id, 'demo-05');
  assert.equal(loaded.status, 'running');
  assert.equal(loaded.sha256, hash);
  assert.equal(loaded.conversation_id, 'conv-uuid-123');
  assert.equal(
    loaded.feedback_path,
    'C:\\handoff\\Agy-Handoff\\Demo-Project\\feedback\\demo-05-result.md'
  );

  // Merge update preserves earlier fields
  store2.upsertTask({ task_id: 'demo-05', status: 'done' });
  const store3 = createStateStore(stateDir);
  const updated = store3.getTask('demo-05');
  assert.equal(updated.status, 'done');
  assert.equal(updated.conversation_id, 'conv-uuid-123');
  assert.equal(updated.sha256, hash);
});

test('isAlreadyProcessed returns true for ready/running/done matching hash and false on change or non-processed status', (t) => {
  const stateDir = makeTempStateDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const store = createStateStore(stateDir);
  const filePath = 'C:\\handoff\\Agy-Handoff\\Demo\\tasks\\01.md';
  const hash1 = sha256('v1');
  const hash2 = sha256('v2');

  assert.equal(store.isAlreadyProcessed(filePath, hash1), false);

  for (const status of ['ready', 'running', 'done']) {
    store.upsertTask({
      task_id: `t-${status}`,
      file_path: filePath,
      sha256: hash1,
      status,
    });
    assert.equal(store.isAlreadyProcessed(filePath, hash1), true);
    // Case/slash normalized lookup on Windows
    assert.equal(
      store.isAlreadyProcessed('c:/handoff/Agy-Handoff/demo/tasks/01.md', hash1),
      true
    );
    // Content hash changed
    assert.equal(store.isAlreadyProcessed(filePath, hash2), false);
  }

  for (const status of ['draft', 'failed']) {
    store.upsertTask({
      task_id: `t-${status}`,
      file_path: filePath,
      sha256: hash1,
      status,
    });
    assert.equal(store.isAlreadyProcessed(filePath, hash1), false);
  }
});

test('withWorkspaceLock serializes same workspace and allows different workspaces concurrently', async (t) => {
  const stateDir = makeTempStateDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const store = createStateStore(stateDir);
  const wsA1 = 'C:\\workspace\\ProjectA';
  const wsA2 = 'c:/workspace/projecta/';
  const wsB = 'C:\\workspace\\ProjectB';

  const events = [];
  await Promise.all([
    store.withWorkspaceLock(wsA1, { source: 'grok-bot' }, async () => {
      events.push('start-1');
      await new Promise((r) => setTimeout(r, 80));
      events.push('end-1');
    }),
    (async () => {
      // Small delay so op1 wins the initial lock deterministically
      await new Promise((r) => setTimeout(r, 15));
      await store.withWorkspaceLock(wsA2, { source: 'watcher' }, async () => {
        events.push('start-2');
        await new Promise((r) => setTimeout(r, 20));
        events.push('end-2');
      });
    })(),
  ]);

  assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2']);

  // Different workspaces run concurrently
  let active = 0;
  let maxActive = 0;
  await Promise.all([
    store.withWorkspaceLock(wsA1, { source: 'a' }, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 80));
      active -= 1;
    }),
    store.withWorkspaceLock(wsB, { source: 'b' }, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 80));
      active -= 1;
    }),
  ]);
  assert.equal(maxActive, 2);

  // Lock is released even when fn throws
  await assert.rejects(
    () =>
      store.withWorkspaceLock(wsA1, { source: 'err' }, async () => {
        throw new Error('boom');
      }),
    /boom/
  );
  const lockHandle = await store.acquireWorkspaceLock(wsA1, { source: 'after-err' });
  assert.ok(lockHandle);
  store.releaseWorkspaceLock(lockHandle);
});

test('acquireWorkspaceLock reclaims stale locks with dead PID or expired TTL', async (t) => {
  const stateDir = makeTempStateDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const store = createStateStore(stateDir);
  const workspace = 'C:\\workspace\\StaleProject';
  const locksDir = path.join(stateDir, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });

  const normalized = path.resolve(workspace).toLowerCase();
  const lockFile = path.join(locksDir, `${sha256(normalized).slice(0, 16)}.lock`);

  // Case 1: Dead PID with future expiration
  fs.writeFileSync(
    lockFile,
    JSON.stringify({
      lockId: 'dead-lock-1',
      pid: 99999999,
      workspace: normalized,
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    }),
    'utf8'
  );

  const handle1 = await store.acquireWorkspaceLock(
    workspace,
    { source: 'reclaim-dead' },
    { timeoutMs: 1000 }
  );
  assert.equal(handle1.pid, process.pid);
  store.releaseWorkspaceLock(handle1);

  // Case 2: Live PID (current process) but expired expiresAt
  fs.writeFileSync(
    lockFile,
    JSON.stringify({
      lockId: 'expired-lock-2',
      pid: process.pid,
      workspace: normalized,
      acquiredAt: Date.now() - 100_000,
      expiresAt: Date.now() - 1000,
    }),
    'utf8'
  );

  const handle2 = await store.acquireWorkspaceLock(
    workspace,
    { source: 'reclaim-expired' },
    { timeoutMs: 1000 }
  );
  assert.equal(handle2.pid, process.pid);
  assert.notEqual(handle2.lockId, 'expired-lock-2');

  // Timeout when active lock is held by a live PID
  await assert.rejects(
    () => store.acquireWorkspaceLock(workspace, { source: 'waiter' }, { timeoutMs: 80, pollIntervalMs: 15 }),
    /Timed out waiting for workspace lock/
  );

  // Stale handle with mismatched lockId cannot release active lock
  assert.equal(store.releaseWorkspaceLock({ lockFile, lockId: 'wrong-id' }), false);
  assert.equal(fs.existsSync(lockFile), true);

  assert.equal(store.releaseWorkspaceLock(handle2), true);
  assert.equal(fs.existsSync(lockFile), false);
});

test('concurrent waiters reclaiming the same stale lock maintain strict mutual exclusion', async (t) => {
  const stateDir = makeTempStateDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const store = createStateStore(stateDir);
  const workspace = 'C:\\workspace\\ContendedStale';
  const locksDir = path.join(stateDir, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });

  const normalized = path.resolve(workspace).toLowerCase();
  const lockFile = path.join(locksDir, `${sha256(normalized).slice(0, 16)}.lock`);

  // Part 1: 6 concurrent in-process waiters racing on a dead-PID stale lock
  fs.writeFileSync(
    lockFile,
    JSON.stringify({
      lockId: 'stale-dead-race',
      pid: 99999999,
      workspace: normalized,
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    }),
    'utf8'
  );

  let active = 0;
  let maxActive = 0;
  const completed = [];
  await Promise.all(
    Array.from({ length: 6 }, (_, idx) =>
      store.withWorkspaceLock(
        workspace,
        { worker: idx },
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 20));
          completed.push(idx);
          active -= 1;
        },
        { pollIntervalMs: 5, timeoutMs: 5000 }
      )
    )
  );
  assert.equal(maxActive, 1);
  assert.equal(completed.length, 6);
  assert.equal(fs.existsSync(`${lockFile}.reclaim`), false);

  // Part 2: 4 concurrent OS processes racing on an expired stale lock
  fs.writeFileSync(
    lockFile,
    JSON.stringify({
      lockId: 'stale-expired-multiprocess',
      pid: process.pid,
      workspace: normalized,
      acquiredAt: Date.now() - 120_000,
      expiresAt: Date.now() - 1000,
    }),
    'utf8'
  );

  const traceFile = path.join(stateDir, 'lock-trace.log');
  const workerScript = `
    import fs from 'node:fs';
    import { createStateStore } from ${JSON.stringify(STATE_MODULE_URL)};
    const store = createStateStore(process.env.TEST_STATE_DIR);
    const id = process.env.WORKER_ID;
    await store.withWorkspaceLock(
      process.env.TEST_WORKSPACE,
      { worker: id },
      async () => {
        fs.appendFileSync(process.env.TEST_TRACE_FILE, 'enter:' + id + '\\n');
        await new Promise((r) => setTimeout(r, 25));
        fs.appendFileSync(process.env.TEST_TRACE_FILE, 'exit:' + id + '\\n');
      },
      { pollIntervalMs: 5, timeoutMs: 10000 }
    );
  `;

  await Promise.all(
    Array.from({ length: 4 }, (_, idx) =>
      runNodeWorker(workerScript, {
        TEST_STATE_DIR: stateDir,
        TEST_WORKSPACE: workspace,
        TEST_TRACE_FILE: traceFile,
        WORKER_ID: String(idx),
      })
    )
  );

  const lines = fs.readFileSync(traceFile, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 8);
  for (let i = 0; i < lines.length; i += 2) {
    const enterMatch = /^enter:(\d+)$/.exec(lines[i]);
    const exitMatch = /^exit:(\d+)$/.exec(lines[i + 1]);
    assert.ok(enterMatch, `Expected enter line at ${i}, got ${lines[i]}`);
    assert.ok(exitMatch, `Expected exit line at ${i + 1}, got ${lines[i + 1]}`);
    assert.equal(enterMatch[1], exitMatch[1], 'Critical sections overlapped');
  }
  assert.equal(fs.existsSync(lockFile), false);
  assert.equal(fs.existsSync(`${lockFile}.reclaim`), false);
});

test('concurrent multi-process upsertTask across different workspaces preserves all tasks without lost updates', async (t) => {
  const stateDir = makeTempStateDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const workerCount = 6;
  const tasksPerWorker = 5;
  const workerScript = `
    import { createStateStore, sha256 } from ${JSON.stringify(STATE_MODULE_URL)};
    const store = createStateStore(process.env.TEST_STATE_DIR);
    const procId = process.env.WORKER_ID;
    const count = Number(process.env.TASKS_COUNT);
    for (let i = 0; i < count; i += 1) {
      const taskId = 'task-p' + procId + '-t' + i;
      store.upsertTask({
        task_id: taskId,
        workspace: 'C:\\\\workspace\\\\ws-' + procId,
        status: 'running',
        sha256: sha256(taskId),
        file_path: 'G:\\\\handoff\\\\ws-' + procId + '\\\\tasks\\\\' + i + '.md',
      });
    }
  `;

  await Promise.all(
    Array.from({ length: workerCount }, (_, procId) =>
      runNodeWorker(workerScript, {
        TEST_STATE_DIR: stateDir,
        WORKER_ID: String(procId),
        TASKS_COUNT: String(tasksPerWorker),
      })
    )
  );

  const store = createStateStore(stateDir);
  const state = store.load();
  assert.equal(Object.keys(state.tasks).length, workerCount * tasksPerWorker);

  for (let p = 0; p < workerCount; p += 1) {
    for (let i = 0; i < tasksPerWorker; i += 1) {
      const taskId = `task-p${p}-t${i}`;
      const record = store.getTask(taskId);
      assert.ok(record, `Missing task ${taskId} due to lost update`);
      assert.equal(record.workspace, `C:\\workspace\\ws-${p}`);
      assert.equal(record.status, 'running');
      assert.equal(record.sha256, sha256(taskId));
    }
  }

  assert.equal(fs.existsSync(path.join(stateDir, 'locks', '_state.lock')), false);
});

test('acquireWorkspaceLock retries transient EBUSY/EACCES/EPERM on openSync and treats persistent transient errors as contended', async (t) => {
  const stateDir = makeTempStateDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const workspace = 'C:\\workspace\\TransientOpen';

  // Case 1: Transient EBUSY on first 2 openSync calls succeeds on 3rd attempt
  let openAttempts = 0;
  const recoveringFs = {
    ...fs,
    openSync(filePath, flags, mode) {
      if (String(filePath).endsWith('.lock') && flags === 'wx') {
        openAttempts += 1;
        if (openAttempts <= 2) {
          const err = new Error('EBUSY: transient lock open contention');
          err.code = openAttempts === 1 ? 'EBUSY' : 'EACCES';
          throw err;
        }
      }
      return fs.openSync(filePath, flags, mode);
    },
  };

  const store1 = createStateStore(stateDir, { fs: recoveringFs });
  const handle = await store1.acquireWorkspaceLock(workspace, { source: 'transient' }, { timeoutMs: 1000 });
  assert.ok(handle);
  assert.equal(openAttempts, 3);
  assert.equal(store1.releaseWorkspaceLock(handle), true);

  // Case 2: Persistent EPERM on openSync is treated as contended (times out cleanly instead of throwing immediately)
  let persistentAttempts = 0;
  const persistentFs = {
    ...fs,
    openSync(filePath, flags, mode) {
      if (String(filePath).endsWith('.lock') && flags === 'wx') {
        persistentAttempts += 1;
        const err = new Error('EPERM: transient lock file held');
        err.code = 'EPERM';
        throw err;
      }
      return fs.openSync(filePath, flags, mode);
    },
  };

  const store2 = createStateStore(stateDir, { fs: persistentFs });
  await assert.rejects(
    () => store2.acquireWorkspaceLock(workspace, { source: 'contended' }, { timeoutMs: 80, pollIntervalMs: 15 }),
    /Timed out waiting for workspace lock/
  );
  assert.ok(persistentAttempts >= 4);
});

test('withWorkspaceLock retries transient unlinkSync errors on release and returns false without masking return/error on persistent EBUSY', async (t) => {
  const stateDir = makeTempStateDir();
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const workspace = 'C:\\workspace\\TransientRelease';

  // Case 1: Transient EBUSY twice on unlinkSync then succeeds on 3rd attempt
  let transientUnlinkCalls = 0;
  const retryingFs = {
    ...fs,
    unlinkSync(filePath) {
      if (String(filePath).endsWith('.lock')) {
        transientUnlinkCalls += 1;
        if (transientUnlinkCalls <= 2) {
          const err = new Error('EBUSY: file locked during release');
          err.code = 'EBUSY';
          throw err;
        }
      }
      return fs.unlinkSync(filePath);
    },
  };

  const store1 = createStateStore(stateDir, { fs: retryingFs });
  const handle1 = await store1.acquireWorkspaceLock(workspace, { source: 'retry-release' });
  assert.equal(store1.releaseWorkspaceLock(handle1), true);
  assert.equal(transientUnlinkCalls, 3);
  assert.equal(fs.existsSync(handle1.lockFile), false);

  // Case 2: Persistent EBUSY on unlinkSync never throws out of withWorkspaceLock finally block
  const persistentUnlinkFs = {
    ...fs,
    unlinkSync(filePath) {
      if (String(filePath).endsWith('.lock')) {
        const err = new Error('EBUSY: persistent lock during release');
        err.code = 'EBUSY';
        throw err;
      }
      return fs.unlinkSync(filePath);
    },
  };

  const store2 = createStateStore(stateDir, { fs: persistentUnlinkFs });
  const result = await store2.withWorkspaceLock(workspace, { source: 'keep-result' }, async (h) => {
    assert.ok(h.lockFile);
    return 'caller-value';
  });
  assert.equal(result, 'caller-value');

  // Caller's own error is preserved instead of being masked by release EBUSY
  const locksDir = path.join(stateDir, 'locks');
  for (const f of fs.readdirSync(locksDir)) {
    fs.unlinkSync(path.join(locksDir, f));
  }
  await assert.rejects(
    () =>
      store2.withWorkspaceLock(workspace, { source: 'preserve-err' }, async () => {
        throw new Error('original-caller-error');
      }),
    /original-caller-error/
  );
});
