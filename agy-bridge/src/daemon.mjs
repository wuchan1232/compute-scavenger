import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { hasAgentApiSessionEnv } from './agentapi.mjs';
import { getConfig } from './config.mjs';
import { acknowledgeTransfer } from './handoff.mjs';
import { dispatchTask, dispatchToHub, getTaskStatus, replyTask } from './dispatcher.mjs';
import { syncHubWorkspaceDocs } from './hub.mjs';
import { createOrchestrator } from './orchestrator.mjs';
import { normalizeRunner } from './protocol.mjs';
import { createStateStore } from './state.mjs';
import { createWatcher } from './watcher.mjs';
import { inspectWorkersStatus } from './workers.mjs';

const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 2000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function stripBom(text) {
  return typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
}

function assertLoopbackHost(host) {
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Refusing non-loopback daemon host: ${host}`);
  }
  return host;
}

function verifyBearerToken(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || !expectedToken) {
    return false;
  }
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    return false;
  }
  const providedBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (statusCode, message) => {
      if (settled) {
        return;
      }
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(413, `Request body exceeded ${maxBytes} bytes limit.`);
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        const parseErr = new Error(`Invalid JSON body: ${err.message}`);
        parseErr.statusCode = 400;
        reject(parseErr);
      }
    });

    req.on('error', (err) => {
      fail(400, err?.message || 'Request stream error');
    });
  });
}

function writeDaemonInfoAtomic(fsImpl, daemonFile, info) {
  const dir = path.dirname(daemonFile);
  fsImpl.mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify(info, null, 2) + '\n';
  if (typeof fsImpl.renameSync === 'function') {
    const tmpFile = path.join(dir, `.daemon-${process.pid}-${Date.now()}.tmp`);
    fsImpl.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
    fsImpl.renameSync(tmpFile, daemonFile);
  } else {
    fsImpl.writeFileSync(daemonFile, payload, { encoding: 'utf8', mode: 0o600 });
  }
}

function removeOwnDaemonInfo(fsImpl, daemonFile, token) {
  try {
    if (!fsImpl.existsSync(daemonFile)) {
      return;
    }
    const raw = stripBom(fsImpl.readFileSync(daemonFile, 'utf8'));
    const parsed = JSON.parse(raw);
    if (parsed?.token && parsed.token !== token) {
      return;
    }
  } catch {
    // Ignore parse errors; clean up corrupt metadata belonging to dead/stopping daemon.
  }
  try {
    fsImpl.unlinkSync(daemonFile);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
}

/**
 * Return the path to the loopback IPC metadata file inside stateDir.
 * @param {string} stateDir
 */
export function getDaemonInfoPath(stateDir) {
  return path.join(path.resolve(stateDir), 'daemon.json');
}

/**
 * Start the agy-bridge watcher together with a localhost-only authenticated HTTP IPC server.
 * Designed to run inside an Antigravity-managed Sidecar where ANTIGRAVITY_LS_ADDRESS and
 * ANTIGRAVITY_CSRF_TOKEN are injected.
 * @param {object} [opts]
 */
export async function startBridgeDaemon(opts = {}) {
  const env = opts.env ?? process.env;
  const cfg = opts.config ?? getConfig(env);
  const fsImpl = opts.fs ?? fs;
  const httpImpl = opts.http ?? http;
  const createWatcherFn = opts.createWatcher ?? createWatcher;
  const dispatchTaskFn = opts.dispatchTask ?? dispatchTask;
  const dispatchToHubFn =
    opts.dispatchToHub ?? (opts.dispatchTask ? dispatchTaskFn : dispatchToHub);
  const replyTaskFn = opts.replyTask ?? replyTask;
  const getTaskStatusFn = opts.getTaskStatus ?? getTaskStatus;
  const hasSessionFn = opts.hasAgentApiSessionEnv ?? hasAgentApiSessionEnv;
  const logger = opts.logger ?? ((msg) => process.stderr.write(`${msg}\n`));
  const host = assertLoopbackHost(opts.host ?? DEFAULT_HOST);
  const requestedPort = opts.port ?? 0;
  const token = opts.token || crypto.randomBytes(32).toString('hex');
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_BODY_BYTES;
  const daemonFile = getDaemonInfoPath(cfg.stateDir);
  const startedAt = new Date().toISOString();
  const hasAgentApiEnv = Boolean(hasSessionFn(env));

  fsImpl.mkdirSync(cfg.stateDir, { recursive: true });

  const stateStore = opts.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });
  const orchestrator =
    opts.orchestrator ??
    createOrchestrator({
      ...opts,
      config: cfg,
      env,
      fs: fsImpl,
      stateStore,
      logger,
    });

  const watcher = createWatcherFn({
    ...opts,
    config: cfg,
    env,
    fs: fsImpl,
    stateStore,
    orchestrator,
    logger,
  });

  await watcher.start();

  if (!opts.createWatcher && cfg.hubWorkspace) {
    try {
      syncHubWorkspaceDocs({
        hubWorkspace: cfg.hubWorkspace,
        defaultWorkspaceRoot: cfg.defaultWorkspaceRoot,
        stateDir: cfg.stateDir,
        handoffRoot: cfg.handoffRoot,
        store: opts.stateStore,
        fsImpl,
      });
    } catch (syncErr) {
      logger(`[agy-bridge] Hub workspace sync warning: ${syncErr?.message || syncErr}`);
    }
  }

  let boundPort = 0;
  const server = httpImpl.createServer(async (req, res) => {
    try {
      if (!verifyBearerToken(req.headers?.authorization, token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const url = new URL(req.url || '/', `http://${host}`);

      if (method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          host,
          port: boundPort,
          hasAgentApiEnv,
          paused: Boolean(watcher?.isPaused?.()),
          startedAt,
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/status') {
        const taskId = url.searchParams.get('taskId') || url.searchParams.get('task_id') || undefined;
        const result = await getTaskStatusFn(taskId, {
          ...opts,
          config: cfg,
          env,
          stateStore,
          orchestrator,
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'GET' && url.pathname === '/chain') {
        const handoffId =
          url.searchParams.get('handoffId') || url.searchParams.get('handoff_id') || undefined;
        const result = orchestrator.getChainStatus(handoffId);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'GET' && url.pathname === '/workers') {
        const result = inspectWorkersStatus({
          stateDir: cfg.stateDir,
          env,
          fs: fsImpl,
          workersConfig: opts.workersConfig,
          doorbellConfig: opts.doorbellConfig,
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && url.pathname === '/reconcile') {
        const results = await orchestrator.reconcileAll();
        sendJson(res, 200, { ok: true, result: { reconciled: results.length } });
        return;
      }

      if (method === 'GET' && url.pathname === '/handoff/status') {
        const jobId = url.searchParams.get('jobId') || url.searchParams.get('job_id') || '';
        const result = jobId
          ? { found: Boolean(stateStore.getJob(jobId)), job: stateStore.getJob(jobId) }
          : { total: stateStore.listJobs().length, jobs: stateStore.listJobs() };
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && url.pathname === '/handoff/ack') {
        const body = await readJsonBody(req, maxBodyBytes);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'Request body must be a JSON object.' });
          return;
        }
        const ackRes = acknowledgeTransfer(
          {
            jobId: body.jobId || body.job_id,
            conversationId: body.conversationId || body.conversation_id,
            targetEpoch: body.targetEpoch ?? body.epoch,
            forceOnDrift: Boolean(body.forceOnDrift || body.force),
          },
          { ...opts, config: cfg, env, stateStore, fs: fsImpl },
        );
        if (ackRes.ok && typeof orchestrator.flushDeferredCallbacks === 'function') {
          const flushed = await orchestrator.flushDeferredCallbacks(ackRes.job?.logical_job_id || body.jobId);
          ackRes.flushedDeferredCount = flushed.length;
        }
        sendJson(res, ackRes.ok ? 200 : 409, { ok: ackRes.ok, result: ackRes });
        return;
      }

      if (method === 'POST' && (url.pathname === '/delegate' || url.pathname === '/ask-dot')) {
        const body = await readJsonBody(req, maxBodyBytes);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'Request body must be a JSON object.' });
          return;
        }
        const delegateFn =
          typeof orchestrator.delegateExternal === 'function'
            ? orchestrator.delegateExternal
            : orchestrator.requestExternalDot;
        const result = await delegateFn(body);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && url.pathname === '/dispatch') {
        const body = await readJsonBody(req, maxBodyBytes);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'Request body must be a JSON object.' });
          return;
        }
        const runnerName = normalizeRunner(body.runner, 'agy');
        const shouldUseHub =
          runnerName !== 'external' && Boolean(body.hub || !String(body.workspace || '').trim());
        const targetDispatchFn = shouldUseHub ? dispatchToHubFn : dispatchTaskFn;
        const result = await targetDispatchFn(body, {
          ...opts,
          config: cfg,
          env,
          stateStore,
          orchestrator,
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && url.pathname === '/reply') {
        const body = await readJsonBody(req, maxBodyBytes);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'Request body must be a JSON object.' });
          return;
        }
        if (!body.target || !body.message) {
          sendJson(res, 400, { ok: false, error: 'Both target and message are required.' });
          return;
        }
        const extraOptions =
          body.options && typeof body.options === 'object' && !Array.isArray(body.options)
            ? body.options
            : {};
        const result = await replyTaskFn(body.target, body.message, {
          ...opts,
          ...extraOptions,
          config: cfg,
          env,
          stateStore,
          orchestrator,
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${url.pathname}` });
    } catch (err) {
      const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      sendJson(res, statusCode, { ok: false, error: err?.message || String(err) });
    }
  });

  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(requestedPort, host, () => {
        server.off('error', onError);
        resolve();
      });
    });

    const address = server.address();
    boundPort = typeof address === 'object' && address ? address.port : Number(requestedPort);

    writeDaemonInfoAtomic(fsImpl, daemonFile, {
      pid: process.pid,
      host,
      port: boundPort,
      token,
      startedAt,
      hasAgentApiEnv,
    });
    logger(`[agy-bridge] Daemon IPC ready at http://${host}:${boundPort} (agentapiEnv=${hasAgentApiEnv})`);
  } catch (err) {
    try {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    } catch {
      // Ignore cleanup errors on startup failure.
    }
    try {
      await watcher.stop?.();
    } catch {
      // Ignore cleanup errors on startup failure.
    }
    throw err;
  }

  let stopPromise = null;
  const stop = async () => {
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = (async () => {
      try {
        removeOwnDaemonInfo(fsImpl, daemonFile, token);
      } finally {
        server.closeIdleConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
        await watcher.stop?.();
      }
    })();
    return stopPromise;
  };

  return {
    port: boundPort,
    host,
    token,
    daemonFile,
    hasAgentApiEnv,
    orchestrator,
    watcher,
    server,
    stop,
  };
}

/**
 * Probe a running agy-bridge daemon via daemon.json + GET /health.
 * Returns null if daemon.json is missing, stale, unauthorized, or unreachable.
 * @param {string} [stateDir]
 * @param {object} [deps]
 */
export async function probeBridgeDaemon(stateDir, deps = {}) {
  const env = deps.env ?? process.env;
  const targetStateDir = stateDir || deps.config?.stateDir || getConfig(env).stateDir;
  const fsImpl = deps.fs ?? fs;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.probeTimeoutMs ?? deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  if (typeof fetchImpl !== 'function') {
    return null;
  }

  const daemonFile = getDaemonInfoPath(targetStateDir);
  if (!fsImpl.existsSync(daemonFile)) {
    return null;
  }

  let info;
  try {
    info = JSON.parse(stripBom(fsImpl.readFileSync(daemonFile, 'utf8')));
  } catch {
    return null;
  }

  const host = typeof info?.host === 'string' && info.host ? info.host : DEFAULT_HOST;
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    return null;
  }
  const port = Number(info?.port);
  const token = typeof info?.token === 'string' ? info.token : '';
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) {
    return null;
  }

  const urlHost = host === '::1' ? '[::1]' : host;
  try {
    const res = await fetchImpl(`http://${urlHost}:${port}/health`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res?.ok) {
      return null;
    }
    const health = await res.json();
    if (!health?.ok) {
      return null;
    }
    return {
      host,
      port,
      token,
      pid: health.pid ?? info.pid,
      hasAgentApiEnv: Boolean(health.hasAgentApiEnv ?? info.hasAgentApiEnv),
      health,
    };
  } catch {
    return null;
  }
}

/**
 * Verify that the Antigravity Sidecar daemon is running and reachable, or throw an actionable error.
 * Never modifies Antigravity config.json or spawns an unauthorized standalone agentapi process.
 * @param {object} [deps]
 */
export async function ensureBridgeDaemon(deps = {}) {
  const env = deps.env ?? process.env;
  const cfg = deps.config ?? getConfig(env);
  const probeFn = deps.probeBridgeDaemon ?? probeBridgeDaemon;
  const probed = await probeFn(cfg.stateDir, { ...deps, config: cfg, env });
  if (probed) {
    return probed;
  }

  const daemonFile = getDaemonInfoPath(cfg.stateDir);
  throw new Error(
    `Agy Bridge Sidecar is not running or unreachable (${daemonFile}). ` +
      'Please enable "Agy Bridge" in Antigravity Automations Dashboard (sidecar://dashboard) and ensure Antigravity is running.',
  );
}

async function postDaemonJson(daemon, routePath, payload, deps = {}) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is unavailable in this Node.js runtime.');
  }
  const urlHost = daemon.host === '::1' ? '[::1]' : daemon.host;
  const timeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const res = await fetchImpl(`http://${urlHost}:${daemon.port}${routePath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: `Bearer ${daemon.token}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }

  if (!res.ok || !parsed?.ok) {
    const errMsg = parsed?.error || `Agy Bridge daemon HTTP ${res.status} on ${routePath}`;
    const err = new Error(errMsg);
    err.status = res.status;
    throw err;
  }
  return parsed.result;
}

/**
 * Dispatch a task: prefer the running Sidecar daemon so background runners (Codex)
 * and multi-round auto-review pipelines are hosted persistently; fall back to in-process
 * execution inside an Agy session or for standalone single-step codex/external calls.
 */
export async function dispatchSmart(input, deps = {}) {
  const runnerName = normalizeRunner(input?.runner, 'agy');
  const shouldUseHub =
    runnerName !== 'external' && Boolean(input?.hub || !String(input?.workspace || '').trim());
  if (shouldUseHub && typeof deps.dispatchToHub === 'function') {
    return deps.dispatchToHub(input, deps);
  }
  if (typeof deps.dispatchTask === 'function') {
    return deps.dispatchTask(input, deps);
  }

  const env = deps.env ?? process.env;
  const cfg = deps.config ?? getConfig(env);
  const probeFn = deps.probeBridgeDaemon ?? probeBridgeDaemon;
  const probed = await probeFn(cfg.stateDir, { ...deps, config: cfg, env });
  if (probed) {
    return postDaemonJson(probed, '/dispatch', input, deps);
  }

  // Standalone single-step codex (--no-auto-review) or external drop works without Sidecar
  if (
    runnerName === 'external' ||
    (runnerName === 'codex' && input?.autoReview === false && !shouldUseHub)
  ) {
    return dispatchTask(input, { ...deps, config: cfg, env });
  }

  const hasSessionFn = deps.hasAgentApiSessionEnv ?? hasAgentApiSessionEnv;
  if (hasSessionFn(env)) {
    const fn = shouldUseHub ? dispatchToHub : dispatchTask;
    return fn(input, { ...deps, config: cfg, env });
  }
  const ensureDaemonFn = deps.ensureBridgeDaemon ?? ensureBridgeDaemon;
  const daemon = await ensureDaemonFn({ ...deps, config: cfg, env });
  return postDaemonJson(daemon, '/dispatch', input, deps);
}

/**
 * Reply to an existing task or conversation: prefer Sidecar daemon when reachable so
 * Codex resume and chain reactivation run persistently.
 */
export async function replySmart(target, message, deps = {}) {
  if (typeof deps.replyTask === 'function') {
    return deps.replyTask(target, message, deps);
  }
  const env = deps.env ?? process.env;
  const cfg = deps.config ?? getConfig(env);
  const probeFn = deps.probeBridgeDaemon ?? probeBridgeDaemon;
  const probed = await probeFn(cfg.stateDir, { ...deps, config: cfg, env });
  const optionsPayload = {};
  if (deps.autoReview === false || deps.noAutoReview === true) {
    optionsPayload.autoReview = false;
  }
  if (probed) {
    return postDaemonJson(
      probed,
      '/reply',
      { target, message, ...(Object.keys(optionsPayload).length ? { options: optionsPayload } : {}) },
      deps,
    );
  }

  const hasSessionFn = deps.hasAgentApiSessionEnv ?? hasAgentApiSessionEnv;
  if (hasSessionFn(env)) {
    return replyTask(target, message, { ...deps, config: cfg, env });
  }
  const ensureDaemonFn = deps.ensureBridgeDaemon ?? ensureBridgeDaemon;
  const daemon = await ensureDaemonFn({ ...deps, config: cfg, env });
  return postDaemonJson(
    daemon,
    '/reply',
    { target, message, ...(Object.keys(optionsPayload).length ? { options: optionsPayload } : {}) },
    deps,
  );
}

export async function delegateSmart(input, deps = {}) {
  if (typeof deps.delegateExternal === 'function') {
    return deps.delegateExternal(input, deps);
  }
  if (typeof deps.requestExternalDot === 'function') {
    return deps.requestExternalDot(input, deps);
  }
  const env = deps.env ?? process.env;
  const cfg = deps.config ?? getConfig(env);
  const enrichedInput = {
    ...input,
    conversationId:
      input?.conversationId ||
      input?.conversation_id ||
      env?.ANTIGRAVITY_CONVERSATION_ID ||
      '',
  };
  const probeFn = deps.probeBridgeDaemon ?? probeBridgeDaemon;
  const probed = await probeFn(cfg.stateDir, { ...deps, config: cfg, env });
  if (probed) {
    try {
      return await postDaemonJson(probed, '/delegate', enrichedInput, deps);
    } catch (err) {
      if (err?.status !== 404) {
        throw err;
      }
      // Running Sidecar is pre-v3 (missing /delegate route); fall back to in-process v3 delegateExternal.
    }
  }
  const orch = createOrchestrator({ ...deps, config: cfg, env });
  return orch.delegateExternal(enrichedInput);
}

export async function askDotSmart(input, deps = {}) {
  return delegateSmart(input, deps);
}

export async function getWorkersStatusSmart(deps = {}) {
  const env = deps.env ?? process.env;
  const cfg = deps.config ?? getConfig(env);
  const fsImpl = deps.fs ?? fs;
  return inspectWorkersStatus({
    stateDir: cfg.stateDir,
    env,
    fs: fsImpl,
    workersConfig: deps.workersConfig,
    doorbellConfig: deps.doorbellConfig,
  });
}

export async function getChainStatusSmart(handoffId, deps = {}) {
  const env = deps.env ?? process.env;
  const cfg = deps.config ?? getConfig(env);
  const probeFn = deps.probeBridgeDaemon ?? probeBridgeDaemon;
  const probed = await probeFn(cfg.stateDir, { ...deps, config: cfg, env });
  if (probed) {
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const urlHost = probed.host === '::1' ? '[::1]' : probed.host;
    const query = handoffId ? `?handoffId=${encodeURIComponent(handoffId)}` : '';
    const res = await fetchImpl(`http://${urlHost}:${probed.port}/chain${query}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${probed.token}` },
      signal: AbortSignal.timeout(deps.requestTimeoutMs ?? 5000),
    });
    const parsed = await res.json();
    if (res.ok && parsed?.ok) {
      return parsed.result;
    }
  }
  const orch = createOrchestrator({ ...deps, config: cfg, env });
  return orch.getChainStatus(handoffId);
}
