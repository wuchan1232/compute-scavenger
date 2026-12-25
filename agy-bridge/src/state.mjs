import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.mjs';

const DEFAULT_LOCK_TTL_MS = 15 * 60 * 1000;
const DEFAULT_LOCK_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 25;
const CORRUPT_LOCK_GRACE_MS = 2000;
const RECLAIM_LOCK_TTL_MS = 5000;
const STATE_LOCK_TTL_MS = 10_000;
const STATE_LOCK_TIMEOUT_MS = 10_000;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const PROCESSED_STATUSES = new Set(['ready', 'received', 'running', 'reviewing', 'done']);
const ACTIVE_CHAIN_STATUSES = new Set(['received', 'running', 'reviewing']);

const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));

/**
 * Compute lowercase hexadecimal SHA-256 digest of a UTF-8 string.
 * @param {string} content
 * @returns {string}
 */
export function sha256(content) {
  return crypto.createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex');
}

/**
 * Compute lowercase hexadecimal SHA-256 digest of raw bytes (Buffer/Uint8Array/string).
 * @param {Buffer | Uint8Array | string} data
 * @returns {string}
 */
export function sha256Buffer(data) {
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    return crypto.createHash('sha256').update(data).digest('hex');
  }
  return crypto.createHash('sha256').update(String(data ?? ''), 'utf8').digest('hex');
}

function normalizeWorkspace(workspace) {
  if (!workspace || typeof workspace !== 'string' || !workspace.trim()) {
    throw new Error('Workspace path is required');
  }
  return path.resolve(workspace.trim());
}

function normalizeFilePath(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return '';
  }
  return path.resolve(filePath).toLowerCase();
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function parseExpiresAt(expiresAt) {
  if (typeof expiresAt === 'number' && Number.isFinite(expiresAt)) {
    return expiresAt;
  }
  if (typeof expiresAt === 'string') {
    const parsed = Date.parse(expiresAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepSync(ms) {
  if (ms > 0) {
    Atomics.wait(SLEEP_SAB, 0, 0, ms);
  }
}

function retryTransientSync(fn, maxAttempts = 8, initialDelayMs = 5) {
  let delayMs = initialDelayMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt >= maxAttempts) {
        throw err;
      }
      sleepSync(delayMs);
      delayMs = Math.min(delayMs * 2, 100);
    }
  }
}

function inspectLockFile(lockFile, now, fsImpl = fs) {
  let raw;
  try {
    raw = fsImpl.readFileSync(lockFile, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, stale: false, lockId: undefined };
    }
    if (TRANSIENT_FS_CODES.has(err?.code)) {
      return { exists: true, stale: false, lockId: undefined };
    }
    throw err;
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    // Another process may have just opened the file with 'wx' and not finished writing yet.
    try {
      const stat = fsImpl.statSync(lockFile);
      if (now - stat.mtimeMs < CORRUPT_LOCK_GRACE_MS) {
        return { exists: true, stale: false, lockId: undefined };
      }
      return { exists: true, stale: true, lockId: undefined };
    } catch {
      return { exists: false, stale: false, lockId: undefined };
    }
  }

  if (!data || typeof data !== 'object') {
    return { exists: true, stale: true, lockId: undefined };
  }
  if (!isPidAlive(data.pid)) {
    return { exists: true, stale: true, lockId: data.lockId };
  }
  if (now >= parseExpiresAt(data.expiresAt)) {
    return { exists: true, stale: true, lockId: data.lockId };
  }
  return { exists: true, stale: false, lockId: data.lockId };
}

function tryCreateLockFileSync(lockFile, payload, fsImpl = fs) {
  let fd;
  try {
    fd = retryTransientSync(() => fsImpl.openSync(lockFile, 'wx'), 4, 5);
  } catch (err) {
    if (err?.code === 'EEXIST' || TRANSIENT_FS_CODES.has(err?.code)) {
      return false;
    }
    throw err;
  }

  try {
    fsImpl.writeSync(fd, JSON.stringify(payload, null, 2), 0, 'utf8');
  } finally {
    fsImpl.closeSync(fd);
  }
  return true;
}

function removeFileBestEffort(filePath, fsImpl = fs) {
  try {
    fsImpl.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors on already-removed temp/lock files.
  }
}

function moveAsideAndDelete(targetPath, fsImpl = fs) {
  const stalePath = `${targetPath}.stale.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fsImpl.renameSync(targetPath, stalePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || TRANSIENT_FS_CODES.has(err?.code)) {
      return false;
    }
    throw err;
  }
  removeFileBestEffort(stalePath, fsImpl);
  return true;
}

/**
 * Safely reclaim a stale lock using a short-lived `.reclaim` mutex file so two
 * concurrent waiters cannot both observe staleness and delete a newly acquired lock.
 */
function reclaimStaleLock(lockFile, observedLockId, fsImpl = fs) {
  const reclaimFile = `${lockFile}.reclaim`;
  const now = Date.now();
  const reclaimPayload = {
    lockId: crypto.randomUUID(),
    pid: process.pid,
    acquiredAt: now,
    expiresAt: now + RECLAIM_LOCK_TTL_MS,
  };

  if (!tryCreateLockFileSync(reclaimFile, reclaimPayload, fsImpl)) {
    const reclaimStatus = inspectLockFile(reclaimFile, Date.now(), fsImpl);
    if (reclaimStatus.exists && reclaimStatus.stale) {
      moveAsideAndDelete(reclaimFile, fsImpl);
    }
    return false;
  }

  try {
    const current = inspectLockFile(lockFile, Date.now(), fsImpl);
    if (!current.exists || !current.stale) {
      return false;
    }
    if (
      observedLockId !== undefined &&
      current.lockId !== undefined &&
      current.lockId !== observedLockId
    ) {
      return false;
    }
    return moveAsideAndDelete(lockFile, fsImpl);
  } finally {
    removeFileBestEffort(reclaimFile, fsImpl);
  }
}

function releaseLockHandle(lockHandle, fsImpl = fs) {
  if (!lockHandle || !lockHandle.lockFile) {
    return false;
  }
  let raw;
  try {
    raw = fsImpl.readFileSync(lockHandle.lockFile, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT' || TRANSIENT_FS_CODES.has(err?.code)) {
      return false;
    }
    throw err;
  }

  if (lockHandle.lockId) {
    try {
      const data = JSON.parse(raw);
      if (data?.lockId && data.lockId !== lockHandle.lockId) {
        return false;
      }
    } catch {
      // Corrupt file still owned by handle attempt; fall through to unlink.
    }
  }

  try {
    retryTransientSync(() => fsImpl.unlinkSync(lockHandle.lockFile));
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT' || TRANSIENT_FS_CODES.has(err?.code)) {
      return false;
    }
    throw err;
  }
}

/**
 * Create a persistent state.json store and per-workspace lock manager.
 * @param {string} [stateDir]
 * @param {{ fs?: typeof fs }} [deps]
 */
export function createStateStore(stateDir = getConfig().stateDir, deps = {}) {
  const fsImpl = deps?.fs ?? fs;
  const resolvedStateDir = path.resolve(stateDir || getConfig().stateDir);
  const stateFile = path.join(resolvedStateDir, 'state.json');
  const locksDir = path.join(resolvedStateDir, 'locks');
  const stateLockFile = path.join(locksDir, '_state.lock');

  function loadUnsafe() {
    let raw;
    try {
      raw = retryTransientSync(() => fsImpl.readFileSync(stateFile, 'utf8'));
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { version: 3, tasks: {}, files: {}, chains: {}, jobs: {} };
      }
      throw err;
    }
    const parsed = JSON.parse(raw);
    return {
      version: parsed?.version ?? 3,
      tasks: parsed?.tasks && typeof parsed.tasks === 'object' ? parsed.tasks : {},
      files: parsed?.files && typeof parsed.files === 'object' ? parsed.files : {},
      chains: parsed?.chains && typeof parsed.chains === 'object' ? parsed.chains : {},
      jobs: parsed?.jobs && typeof parsed.jobs === 'object' ? parsed.jobs : {},
    };
  }

  function saveUnsafe(state) {
    fsImpl.mkdirSync(resolvedStateDir, { recursive: true });
    const normalized = {
      version: Math.max(3, Number(state?.version || 3)),
      tasks: state?.tasks && typeof state.tasks === 'object' ? state.tasks : {},
      files: state?.files && typeof state.files === 'object' ? state.files : {},
      chains: state?.chains && typeof state.chains === 'object' ? state.chains : {},
      jobs: state?.jobs && typeof state.jobs === 'object' ? state.jobs : {},
    };
    const tmpFile = path.join(resolvedStateDir, `state.json.tmp.${process.pid}`);
    try {
      fsImpl.writeFileSync(tmpFile, JSON.stringify(normalized, null, 2), 'utf8');
      retryTransientSync(() => fsImpl.renameSync(tmpFile, stateFile));
    } catch (err) {
      removeFileBestEffort(tmpFile, fsImpl);
      throw err;
    }
  }

  function withStateLockSync(fn) {
    fsImpl.mkdirSync(locksDir, { recursive: true });
    const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
    let backoffMs = 5;

    while (true) {
      const now = Date.now();
      const lockData = {
        lockId: crypto.randomUUID(),
        pid: process.pid,
        acquiredAt: now,
        expiresAt: now + STATE_LOCK_TTL_MS,
      };
      if (tryCreateLockFileSync(stateLockFile, lockData, fsImpl)) {
        const handle = { ...lockData, lockFile: stateLockFile };
        try {
          return fn();
        } finally {
          releaseLockHandle(handle, fsImpl);
        }
      }

      const status = inspectLockFile(stateLockFile, Date.now(), fsImpl);
      if (status.stale && reclaimStaleLock(stateLockFile, status.lockId, fsImpl)) {
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for state lock: ${stateLockFile}`);
      }
      sleepSync(Math.min(backoffMs, remaining));
      backoffMs = Math.min(backoffMs * 2, 50);
    }
  }

  function load() {
    return loadUnsafe();
  }

  function save(state) {
    return withStateLockSync(() => saveUnsafe(state));
  }

  function getTask(taskId) {
    const state = loadUnsafe();
    return state.tasks[taskId] ?? null;
  }

  function upsertTask(record) {
    if (!record || typeof record !== 'object') {
      throw new Error('upsertTask requires a record object');
    }
    const taskId = record.task_id ?? record.taskId;
    if (!taskId) {
      throw new Error('upsertTask requires record.task_id');
    }

    return withStateLockSync(() => {
      const state = loadUnsafe();
      const nowIso = new Date().toISOString();
      const existing = state.tasks[taskId] ?? {};
      const merged = {
        ...existing,
        ...record,
        task_id: taskId,
        created_at: existing.created_at ?? record.created_at ?? nowIso,
        updated_at: nowIso,
      };
      state.tasks[taskId] = merged;

      if (merged.file_path) {
        state.files[normalizeFilePath(merged.file_path)] = {
          task_id: taskId,
          file_path: merged.file_path,
          sha256: merged.sha256 ?? '',
          status: merged.status ?? '',
          updated_at: nowIso,
        };
      }

      saveUnsafe(state);
      return merged;
    });
  }

  function isAlreadyProcessed(filePath, contentHash) {
    if (!filePath || !contentHash) {
      return false;
    }
    const normPath = normalizeFilePath(filePath);
    const state = loadUnsafe();
    const fileEntry = state.files[normPath];
    if (fileEntry) {
      return PROCESSED_STATUSES.has(fileEntry.status) && fileEntry.sha256 === contentHash;
    }

    for (const task of Object.values(state.tasks)) {
      if (task?.file_path && normalizeFilePath(task.file_path) === normPath) {
        if (PROCESSED_STATUSES.has(task.status) && task.sha256 === contentHash) {
          return true;
        }
      }
    }
    return false;
  }

  async function acquireWorkspaceLock(workspace, ownerMeta = {}, opts = {}) {
    const ttlMs = opts.ttlMs ?? DEFAULT_LOCK_TTL_MS;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

    const normalizedWs = normalizeWorkspace(workspace);
    const lockKey = sha256(normalizedWs.toLowerCase()).slice(0, 16);
    const lockFile = path.join(locksDir, `${lockKey}.lock`);
    const deadline = Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Infinity;

    fsImpl.mkdirSync(locksDir, { recursive: true });

    while (true) {
      const now = Date.now();
      const lockData = {
        lockId: crypto.randomUUID(),
        pid: process.pid,
        workspace: normalizedWs,
        owner: ownerMeta ?? {},
        acquiredAt: now,
        expiresAt: now + ttlMs,
      };
      if (tryCreateLockFileSync(lockFile, lockData, fsImpl)) {
        return { ...lockData, lockFile };
      }

      const status = inspectLockFile(lockFile, Date.now(), fsImpl);
      if (status.stale && reclaimStaleLock(lockFile, status.lockId, fsImpl)) {
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for workspace lock: ${normalizedWs}`);
      }
      await sleep(Math.min(pollIntervalMs, remaining));
    }
  }

  function releaseWorkspaceLock(lockHandle) {
    return releaseLockHandle(lockHandle, fsImpl);
  }

  async function withWorkspaceLock(workspace, ownerMeta, fn, opts = {}) {
    const handle = await acquireWorkspaceLock(workspace, ownerMeta, opts);
    try {
      return await fn(handle);
    } finally {
      releaseWorkspaceLock(handle);
    }
  }

  function getChain(handoffId) {
    const state = loadUnsafe();
    return state.chains[handoffId] ?? null;
  }

  function listChains() {
    const state = loadUnsafe();
    return Object.values(state.chains || {}).sort((a, b) =>
      String(b?.updated_at || '').localeCompare(String(a?.updated_at || '')),
    );
  }

  function upsertChain(record) {
    if (!record || typeof record !== 'object') {
      throw new Error('upsertChain requires a record object');
    }
    const handoffId = record.handoff_id ?? record.handoffId;
    if (!handoffId) {
      throw new Error('upsertChain requires record.handoff_id');
    }

    return withStateLockSync(() => {
      const state = loadUnsafe();
      const nowIso = new Date().toISOString();
      const existing = state.chains[handoffId] ?? {};
      const merged = {
        ...existing,
        ...record,
        handoff_id: handoffId,
        created_at: existing.created_at ?? record.created_at ?? nowIso,
        updated_at: nowIso,
      };
      state.chains[handoffId] = merged;
      saveUnsafe(state);
      return merged;
    });
  }

  /**
   * Conditionally transition a chain's external_callback state under the state file lock.
   * Prevents stale async callback completions from overwriting newer rounds or double-claiming.
   */
  function transitionExternalCallback({
    handoffId,
    expectedRound,
    expectedStatuses,
    expectedRevision,
    patch = {},
    chainPatch = {},
  } = {}) {
    if (!handoffId) {
      throw new Error('transitionExternalCallback requires handoffId');
    }
    const allowedStatuses = Array.isArray(expectedStatuses)
      ? new Set(expectedStatuses)
      : expectedStatuses
        ? new Set([expectedStatuses])
        : null;

    return withStateLockSync(() => {
      const state = loadUnsafe();
      const existing = state.chains[handoffId] ?? null;
      if (!existing || !existing.external_callback) {
        return { ok: false, reason: 'missing_callback', chain: existing };
      }
      const cb = existing.external_callback;
      if (expectedRound !== undefined && Number(cb.round || 0) !== Number(expectedRound)) {
        return { ok: false, reason: 'round_mismatch', chain: existing };
      }
      if (allowedStatuses && !allowedStatuses.has(cb.status)) {
        return { ok: false, reason: 'status_mismatch', chain: existing };
      }
      const currentRev = Number(cb.revision || 0);
      if (expectedRevision !== undefined && currentRev !== Number(expectedRevision)) {
        return { ok: false, reason: 'revision_mismatch', chain: existing };
      }

      const nowIso = new Date().toISOString();
      const nextRevision = currentRev + 1;
      const nextCb = {
        ...cb,
        ...patch,
        revision: nextRevision,
      };
      const merged = {
        ...existing,
        ...chainPatch,
        handoff_id: handoffId,
        external_callback: nextCb,
        updated_at: nowIso,
      };
      state.chains[handoffId] = merged;
      saveUnsafe(state);
      return { ok: true, reason: 'updated', chain: merged, revision: nextRevision };
    });
  }

  function getActiveWorkspaceChains(workspace, excludeHandoffId = '') {
    if (!workspace) {
      return [];
    }
    const normWs = normalizeFilePath(workspace);
    const state = loadUnsafe();
    const active = [];
    for (const chain of Object.values(state.chains || {})) {
      if (!chain || !ACTIVE_CHAIN_STATUSES.has(chain.status)) {
        continue;
      }
      if (excludeHandoffId && chain.handoff_id === excludeHandoffId) {
        continue;
      }
      if (chain.workspace && normalizeFilePath(chain.workspace) === normWs) {
        active.push(chain);
      }
    }
    return active;
  }

  function hasActiveWorkspaceChain(workspace, excludeHandoffId = '') {
    return getActiveWorkspaceChains(workspace, excludeHandoffId).length > 0;
  }

  function getJob(jobId) {
    if (!jobId) {
      return null;
    }
    const state = loadUnsafe();
    return state.jobs[jobId] ?? null;
  }

  function listJobs() {
    const state = loadUnsafe();
    return Object.values(state.jobs || {}).sort((a, b) =>
      String(b?.updated_at || '').localeCompare(String(a?.updated_at || '')),
    );
  }

  function findJobByConversation(conversationId) {
    const target = String(conversationId || '').trim();
    if (!target) {
      return null;
    }
    const jobs = listJobs();
    for (const job of jobs) {
      if (!job) {
        continue;
      }
      if (job.current_conversation_id === target) {
        return { job, role: 'current' };
      }
      if (job.pending_owner?.conversation_id === target) {
        return { job, role: 'pending' };
      }
      if (Array.isArray(job.previous_conversations) && job.previous_conversations.includes(target)) {
        return { job, role: 'retired' };
      }
    }
    return null;
  }

  function upsertJob(record) {
    if (!record || typeof record !== 'object') {
      throw new Error('upsertJob requires a record object');
    }
    const jobId = record.logical_job_id ?? record.job_id ?? record.jobId;
    if (!jobId) {
      throw new Error('upsertJob requires logical_job_id');
    }
    return withStateLockSync(() => {
      const state = loadUnsafe();
      const nowIso = new Date().toISOString();
      const existing = state.jobs[jobId] ?? {};
      const merged = {
        owner_epoch: 1,
        status: 'active',
        chain_ids: [],
        previous_conversations: [],
        pending_callbacks: [],
        checkpoints: [],
        ...existing,
        ...record,
        logical_job_id: jobId,
        created_at: existing.created_at ?? record.created_at ?? nowIso,
        updated_at: nowIso,
      };
      state.jobs[jobId] = merged;
      saveUnsafe(state);
      return merged;
    });
  }

  function transitionJob({
    jobId,
    expectedEpoch,
    expectedStatuses,
    patch = {},
  } = {}) {
    if (!jobId) {
      throw new Error('transitionJob requires jobId');
    }
    const allowedStatuses = Array.isArray(expectedStatuses)
      ? new Set(expectedStatuses)
      : expectedStatuses
        ? new Set([expectedStatuses])
        : null;

    return withStateLockSync(() => {
      const state = loadUnsafe();
      const existing = state.jobs[jobId] ?? null;
      if (!existing) {
        return { ok: false, reason: 'missing_job', job: null };
      }
      const curEpoch = Number(existing.owner_epoch || 1);
      if (expectedEpoch !== undefined && curEpoch !== Number(expectedEpoch)) {
        return { ok: false, reason: 'epoch_mismatch', job: existing };
      }
      if (allowedStatuses && !allowedStatuses.has(existing.status)) {
        return { ok: false, reason: 'status_mismatch', job: existing };
      }
      const nowIso = new Date().toISOString();
      const merged = {
        ...existing,
        ...patch,
        logical_job_id: jobId,
        updated_at: nowIso,
      };
      state.jobs[jobId] = merged;
      saveUnsafe(state);
      return { ok: true, reason: 'updated', job: merged };
    });
  }

  function enqueuePendingCallback(jobId, entry = {}) {
    if (!jobId || !entry.handoff_id) {
      return { ok: false, reason: 'invalid_args', job: null };
    }
    return withStateLockSync(() => {
      const state = loadUnsafe();
      const existing = state.jobs[jobId] ?? null;
      if (!existing) {
        return { ok: false, reason: 'missing_job', job: null };
      }
      const queue = Array.isArray(existing.pending_callbacks) ? [...existing.pending_callbacks] : [];
      const dedupeKey = `${entry.handoff_id}:r${Number(entry.round || 1)}:${entry.event_id || ''}`;
      if (!queue.some((q) => q.dedupe_key === dedupeKey)) {
        queue.push({
          ...entry,
          dedupe_key: dedupeKey,
          queued_at: entry.queued_at || new Date().toISOString(),
        });
      }
      const merged = {
        ...existing,
        pending_callbacks: queue,
        updated_at: new Date().toISOString(),
      };
      state.jobs[jobId] = merged;
      saveUnsafe(state);
      return { ok: true, job: merged, queuedCount: queue.length };
    });
  }

  function drainPendingCallbacks(jobId, expectedEpoch) {
    if (!jobId) {
      return { ok: false, reason: 'missing_job_id', callbacks: [], job: null };
    }
    return withStateLockSync(() => {
      const state = loadUnsafe();
      const existing = state.jobs[jobId] ?? null;
      if (!existing) {
        return { ok: false, reason: 'missing_job', callbacks: [], job: null };
      }
      if (expectedEpoch !== undefined && Number(existing.owner_epoch || 1) !== Number(expectedEpoch)) {
        return { ok: false, reason: 'epoch_mismatch', callbacks: [], job: existing };
      }
      const callbacks = Array.isArray(existing.pending_callbacks) ? [...existing.pending_callbacks] : [];
      if (callbacks.length === 0) {
        return { ok: true, callbacks: [], job: existing };
      }
      const merged = {
        ...existing,
        pending_callbacks: [],
        updated_at: new Date().toISOString(),
      };
      state.jobs[jobId] = merged;
      saveUnsafe(state);
      return { ok: true, callbacks, job: merged };
    });
  }

  /**
   * Atomically migrate job ownership to a new conversation upon ACK, bumping owner_epoch
   * and re-routing all associated active chains' callback targets under the single state lock.
   */
  function transferJobOwnership({
    jobId,
    newConversationId,
    targetEpoch,
    baselineVerified = true,
  } = {}) {
    if (!jobId || !newConversationId) {
      throw new Error('transferJobOwnership requires jobId and newConversationId');
    }
    return withStateLockSync(() => {
      const state = loadUnsafe();
      const existing = state.jobs[jobId] ?? null;
      if (!existing) {
        return { ok: false, reason: 'missing_job', job: null, reroutedChains: [] };
      }
      const curEpoch = Number(existing.owner_epoch || 1);
      const expectedNext = curEpoch + 1;
      if (targetEpoch !== undefined && Number(targetEpoch) !== expectedNext) {
        return { ok: false, reason: 'epoch_mismatch', job: existing, reroutedChains: [] };
      }
      if (existing.status !== 'transferring' && existing.status !== 'checkpointing') {
        return { ok: false, reason: 'status_mismatch', job: existing, reroutedChains: [] };
      }
      if (
        existing.pending_owner?.conversation_id &&
        existing.pending_owner.conversation_id !== newConversationId
      ) {
        return { ok: false, reason: 'conversation_mismatch', job: existing, reroutedChains: [] };
      }

      const nowIso = new Date().toISOString();
      const prevConvs = Array.isArray(existing.previous_conversations)
        ? [...existing.previous_conversations]
        : [];
      if (existing.current_conversation_id && !prevConvs.includes(existing.current_conversation_id)) {
        prevConvs.push(existing.current_conversation_id);
      }

      const nextJob = {
        ...existing,
        owner_epoch: expectedNext,
        current_conversation_id: newConversationId,
        previous_conversations: prevConvs,
        status: 'active',
        pending_owner: null,
        last_ack: {
          conversation_id: newConversationId,
          epoch: expectedNext,
          baseline_verified: Boolean(baselineVerified),
          acked_at: nowIso,
        },
        updated_at: nowIso,
      };
      state.jobs[jobId] = nextJob;

      // Re-route all chains associated with this logical job or old conversation
      const reroutedChains = [];
      const linkedChainIds = new Set(Array.isArray(existing.chain_ids) ? existing.chain_ids : []);
      for (const chain of Object.values(state.chains || {})) {
        if (!chain || !chain.external_callback) {
          continue;
        }
        const cb = chain.external_callback;
        const belongsToJob =
          chain.logical_job_id === jobId ||
          linkedChainIds.has(chain.handoff_id) ||
          (existing.current_conversation_id &&
            cb.target_conversation_id === existing.current_conversation_id);
        if (!belongsToJob) {
          continue;
        }
        if (cb.status === 'waiting' || cb.status === 'waiting_transfer' || cb.status === 'received') {
          state.chains[chain.handoff_id] = {
            ...chain,
            logical_job_id: jobId,
            external_callback: {
              ...cb,
              target_conversation_id: newConversationId,
              owner_epoch: expectedNext,
              rerouted_at: nowIso,
            },
            updated_at: nowIso,
          };
          reroutedChains.push(chain.handoff_id);
        }
      }

      saveUnsafe(state);
      return {
        ok: true,
        reason: 'transferred',
        job: nextJob,
        reroutedChains,
        pendingCallbacks: Array.isArray(nextJob.pending_callbacks) ? [...nextJob.pending_callbacks] : [],
      };
    });
  }

  return {
    load,
    save,
    getTask,
    upsertTask,
    getChain,
    listChains,
    upsertChain,
    transitionExternalCallback,
    getActiveWorkspaceChains,
    hasActiveWorkspaceChain,
    getJob,
    listJobs,
    findJobByConversation,
    upsertJob,
    transitionJob,
    enqueuePendingCallback,
    drainPendingCallbacks,
    transferJobOwnership,
    isAlreadyProcessed,
    acquireWorkspaceLock,
    releaseWorkspaceLock,
    withWorkspaceLock,
  };
}
