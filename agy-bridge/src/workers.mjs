import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadDoorbellConfig } from './doorbell.mjs';
import { parseTaskDocument, updateFrontmatter } from './frontmatter.mjs';

const DEFAULT_HTTP_TIMEOUT_MS = 90_000;
const DEFAULT_CLI_TIMEOUT_MS = 120_000;
const WORKER_TYPES = new Set(['doorbell-drive', 'openai-compat', 'cli-exec']);

function stripBom(text) {
  return typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
}

export function getWorkersConfigPath({ stateDir = '', env = process.env } = {}) {
  if (env?.AGY_BRIDGE_WORKERS_CONFIG) {
    return path.resolve(env.AGY_BRIDGE_WORKERS_CONFIG);
  }
  return stateDir ? path.join(path.resolve(stateDir), 'workers.json') : '';
}

export function getDefaultWorkersConfig() {
  return {
    defaultPool: 'primary',
    pools: {
      primary: {
        description: '主力外部算力池（优先使用 dot + 免费多路 6.2Astra/6.2Sol/6.1Sol 分档并发算力；受控策略任务仅在白名单内降级）',
        order: ['dot'],
      },
    },
    workers: {
      dot: {
        type: 'doorbell-drive',
        enabled: true,
        supportsProducerPolicy: true,
        label: 'dot (Gmail doorbell + Google Drive + 6.2Astra/6.2Sol/6.1Sol tiered parallel pool)',
      },
    },
  };
}

export function getWorkersTemplateConfig() {
  return {
    defaultPool: 'primary',
    pools: {
      primary: {
        description: '主力外部算力池（dot + 免费多路 6.2Astra/6.2Sol/6.1Sol 分档并发优先；仅非受控 standard 任务按 order 降级到备用 Worker）',
        order: ['dot', 'openai-backup'],
      },
      fast: {
        description: '直连低成本 API 池（示例，启用对应 worker 后可用 --pool fast 调用）',
        order: ['openai-backup'],
      },
    },
    workers: {
      dot: {
        type: 'doorbell-drive',
        enabled: true,
        supportsProducerPolicy: true,
        label: 'dot (Gmail doorbell + Google Drive + 6.2Astra/6.2Sol/6.1Sol tiered parallel pool)',
      },
      'openai-backup': {
        type: 'openai-compat',
        enabled: false,
        label: 'OpenAI-compatible Backup API',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4.1-mini',
        apiKeyEnv: 'OPENAI_API_KEY',
        timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
      },
      'cli-backup': {
        type: 'cli-exec',
        enabled: false,
        label: 'Custom External CLI Backup',
        command: '',
        args: ['{{request_file}}'],
        stdin: false,
        timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
      },
    },
  };
}

function normalizeWorkersMap(rawWorkers = {}) {
  const out = {};
  for (const [name, spec] of Object.entries(rawWorkers || {})) {
    if (!name || !spec || typeof spec !== 'object') {
      continue;
    }
    const type = String(spec.type || '').trim().toLowerCase();
    out[name] = {
      ...spec,
      name,
      type: WORKER_TYPES.has(type) ? type : type || 'doorbell-drive',
      enabled: spec.enabled !== false,
    };
  }
  return out;
}

/**
 * Load pluggable worker pool configuration from workers.json (never exposes secrets).
 */
export function loadWorkersConfig({
  stateDir = '',
  env = process.env,
  fs: fsImpl = fs,
  workersConfig,
} = {}) {
  const defaults = getDefaultWorkersConfig();
  let configPath = '';
  let raw = null;
  let source = 'default';

  if (workersConfig && typeof workersConfig === 'object') {
    raw = workersConfig;
    source = 'injected';
  } else {
    configPath = getWorkersConfigPath({ stateDir, env });
    if (configPath && fsImpl.existsSync(configPath)) {
      try {
        raw = JSON.parse(stripBom(fsImpl.readFileSync(configPath, 'utf8')));
        source = 'file';
      } catch (err) {
        return {
          ...defaults,
          configPath,
          source: 'invalid_json',
          error: err?.message || String(err),
          workers: normalizeWorkersMap(defaults.workers),
        };
      }
    }
  }

  if (!raw || typeof raw !== 'object') {
    return {
      ...defaults,
      configPath,
      source,
      workers: normalizeWorkersMap(defaults.workers),
    };
  }

  const mergedWorkers = normalizeWorkersMap({
    ...defaults.workers,
    ...(raw.workers && typeof raw.workers === 'object' ? raw.workers : {}),
  });
  const mergedPools = {
    ...defaults.pools,
    ...(raw.pools && typeof raw.pools === 'object' ? raw.pools : {}),
  };
  const defaultPool = String(raw.defaultPool || defaults.defaultPool).trim() || 'primary';

  return {
    configPath,
    source,
    defaultPool,
    pools: mergedPools,
    workers: mergedWorkers,
  };
}

/**
 * Initialize ~/.gemini/agy-bridge/workers.json safely without overwriting existing config unless force=true.
 */
export function initWorkersConfigFile({
  stateDir = '',
  env = process.env,
  fs: fsImpl = fs,
  force = false,
} = {}) {
  const configPath = getWorkersConfigPath({ stateDir, env });
  if (!configPath) {
    throw new Error('Cannot resolve workers.json path without stateDir.');
  }
  const existed = Boolean(fsImpl.existsSync(configPath));
  if (existed && !force) {
    return {
      created: false,
      overwritten: false,
      configPath,
      config: loadWorkersConfig({ stateDir, env, fs: fsImpl }),
    };
  }

  fsImpl.mkdirSync(path.dirname(configPath), { recursive: true });
  const template = getWorkersTemplateConfig();
  fsImpl.writeFileSync(configPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
  return {
    created: !existed,
    overwritten: existed && force,
    configPath,
    config: loadWorkersConfig({ stateDir, env, fs: fsImpl }),
  };
}

/**
 * Resolve ordered candidate workers for a target pool or explicit worker override.
 */
export function resolvePoolCandidates(config, { pool = '', worker = '' } = {}) {
  const workers = config?.workers || {};
  const explicitWorker = String(worker || '').trim();
  if (explicitWorker) {
    const spec = workers[explicitWorker];
    if (!spec) {
      throw new Error(`Unknown worker "${explicitWorker}" in workers config.`);
    }
    if (!spec.enabled) {
      throw new Error(`Worker "${explicitWorker}" is disabled in workers config.`);
    }
    return [spec];
  }

  const poolName = String(pool || config?.defaultPool || 'primary').trim() || 'primary';
  const poolDef = config?.pools?.[poolName];
  if (pool && !poolDef) {
    throw new Error(`Unknown worker pool "${poolName}" in workers config.`);
  }

  const order = Array.isArray(poolDef?.order)
    ? poolDef.order
    : Object.keys(workers);

  const candidates = [];
  const seen = new Set();
  for (const name of order) {
    const trimmed = String(name || '').trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    const spec = workers[trimmed];
    if (spec && spec.enabled !== false) {
      candidates.push(spec);
    }
  }

  if (candidates.length === 0) {
    throw new Error(`No enabled workers resolved for pool "${poolName}".`);
  }
  return candidates;
}

function resolveOpenAiApiKey(spec, env = process.env) {
  const direct = String(spec?.apiKey || '').trim();
  if (direct) {
    return direct;
  }
  const envName = String(spec?.apiKeyEnv || 'OPENAI_API_KEY').trim();
  return envName ? String(env?.[envName] || '').trim() : '';
}

/**
 * Inspect worker pool readiness with all secrets redacted.
 */
export function inspectWorkersStatus({
  stateDir = '',
  env = process.env,
  fs: fsImpl = fs,
  workersConfig,
  doorbellConfig,
} = {}) {
  const cfg = loadWorkersConfig({ stateDir, env, fs: fsImpl, workersConfig });
  const doorbell = loadDoorbellConfig({ stateDir, env, fs: fsImpl, doorbellConfig });

  const workerSummaries = [];
  for (const [name, spec] of Object.entries(cfg.workers)) {
    if (!WORKER_TYPES.has(spec.type)) {
      workerSummaries.push({
        name,
        type: spec.type,
        enabled: Boolean(spec.enabled),
        ready: false,
        detail: `unsupported_type:${spec.type}`,
      });
      continue;
    }

    if (spec.type === 'doorbell-drive') {
      workerSummaries.push({
        name,
        type: spec.type,
        label: spec.label || name,
        enabled: Boolean(spec.enabled),
        ready: Boolean(spec.enabled && doorbell.enabled),
        detail: !spec.enabled
          ? 'disabled'
          : doorbell.enabled
            ? `doorbell -> ${(doorbell.to || []).join(', ')}`
            : `doorbell:${doorbell.reason || 'not_configured'}`,
      });
    } else if (spec.type === 'openai-compat') {
      const apiKey = resolveOpenAiApiKey(spec, env);
      const hasUrl = Boolean(String(spec.baseUrl || '').trim());
      const hasModel = Boolean(String(spec.model || '').trim());
      const ready = Boolean(spec.enabled && apiKey && hasUrl && hasModel);
      workerSummaries.push({
        name,
        type: spec.type,
        label: spec.label || name,
        enabled: Boolean(spec.enabled),
        baseUrl: String(spec.baseUrl || '').trim(),
        model: String(spec.model || '').trim(),
        apiKeyEnv: String(spec.apiKeyEnv || ''),
        hasApiKey: Boolean(apiKey),
        ready,
        detail: !spec.enabled
          ? 'disabled'
          : !hasUrl || !hasModel
            ? 'missing_baseUrl_or_model'
            : !apiKey
              ? `missing_api_key(${spec.apiKeyEnv || 'OPENAI_API_KEY'})`
              : `${spec.model} @ ${spec.baseUrl}`,
      });
    } else if (spec.type === 'cli-exec') {
      const cmd = String(spec.command || '').trim();
      workerSummaries.push({
        name,
        type: spec.type,
        label: spec.label || name,
        enabled: Boolean(spec.enabled),
        command: cmd,
        ready: Boolean(spec.enabled && cmd),
        detail: !spec.enabled ? 'disabled' : cmd ? `cmd: ${cmd}` : 'missing_command',
      });
    }
  }

  return {
    configPath: cfg.configPath,
    source: cfg.source,
    ...(cfg.error ? { error: cfg.error } : {}),
    defaultPool: cfg.defaultPool,
    pools: cfg.pools,
    workers: workerSummaries,
  };
}

function defaultRunCliExec(command, args, { cwd, stdinText, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: cwd || undefined,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.kill();
            } catch {
              // Ignore kill failures
            }
            reject(new Error(`cli-exec timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 0, stdout, stderr });
    });

    if (stdinText) {
      child.stdin?.write(stdinText);
    }
    child.stdin?.end();
  });
}

function ensureReplyFrontmatter(rawText, { handoffId, round, kind, actualWorker, actualModel }) {
  const text = stripBom(String(rawText ?? '')).trim();
  const parsed = parseTaskDocument(text);
  const stage = kind === 'review' ? 'review' : 'execute';
  const patch = {
    ...(parsed.meta.handoff_id ? {} : { handoff_id: handoffId }),
    ...(parsed.meta.task_id ? {} : { task_id: `${handoffId}-review-r${round}` }),
    ...(parsed.meta.stage ? {} : { stage }),
    ...(parsed.meta.round ? {} : { round: String(round) }),
    ...(parsed.meta.status ? {} : { status: 'done' }),
    ...(parsed.meta.verdict ? {} : { verdict: kind === 'review' ? 'needs_review' : 'deliverable' }),
    ...(parsed.meta.decision_owner ? {} : { decision_owner: 'none' }),
    actual_runner: parsed.meta.actual_runner || actualWorker,
    ...(actualModel && !parsed.meta.actual_model ? { actual_model: actualModel } : {}),
    ...(parsed.meta.mode ? {} : { mode: 'read-only' }),
  };
  return `${updateFrontmatter(text, patch).trimEnd()}\n`;
}

/**
 * Execute a synchronous direct worker adapter (`openai-compat` or `cli-exec`).
 */
export async function executeDirectWorker(workerSpec, ctx, deps = {}) {
  const env = deps.env ?? process.env;
  const fsImpl = deps.fs ?? fs;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const runCommandFn = deps.runCommand ?? defaultRunCliExec;

  if (!workerSpec || !WORKER_TYPES.has(workerSpec.type)) {
    throw new Error(`Unsupported direct worker type: "${workerSpec?.type || ''}"`);
  }

  if (workerSpec.type === 'doorbell-drive') {
    throw new Error('doorbell-drive is asynchronous and cannot be invoked via executeDirectWorker');
  }

  if (workerSpec.type === 'openai-compat') {
    if (typeof fetchImpl !== 'function') {
      throw new Error('Global fetch is unavailable for openai-compat worker');
    }
    const apiKey = resolveOpenAiApiKey(workerSpec, env);
    if (!apiKey) {
      throw new Error(
        `Worker "${workerSpec.name}" missing API key (expected env "${workerSpec.apiKeyEnv || 'OPENAI_API_KEY'}")`,
      );
    }
    const baseUrl = String(workerSpec.baseUrl || '').trim().replace(/\/+$/, '');
    const model = String(workerSpec.model || '').trim();
    if (!baseUrl || !model) {
      throw new Error(`Worker "${workerSpec.name}" requires both baseUrl and model`);
    }

    const endpoint = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : `${baseUrl}/chat/completions`;
    const timeoutMs =
      Number.isFinite(Number(workerSpec.timeoutMs)) && Number(workerSpec.timeoutMs) > 0
        ? Number(workerSpec.timeoutMs)
        : DEFAULT_HTTP_TIMEOUT_MS;

    const systemPrompt = [
      'You are an external high-throughput execution/review worker inside the agy-bridge workflow.',
      'Strictly follow all Acceptance Criteria, Hard Constraints, and Output Contract in the prompt.',
      'Never fabricate verification results. Return complete, ready-to-use Markdown with standard YAML frontmatter.',
    ].join(' ');

    const payload = {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: String(ctx.requestMarkdown || '') },
      ],
      ...(Number.isFinite(Number(workerSpec.temperature))
        ? { temperature: Number(workerSpec.temperature) }
        : {}),
      ...(Number.isFinite(Number(workerSpec.maxTokens))
        ? { max_tokens: Number(workerSpec.maxTokens) }
        : {}),
    };

    const init = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(workerSpec.headers && typeof workerSpec.headers === 'object' ? workerSpec.headers : {}),
      },
      body: JSON.stringify(payload),
    };
    if (typeof AbortSignal?.timeout === 'function' && timeoutMs > 0) {
      init.signal = AbortSignal.timeout(timeoutMs);
    }

    const res = await fetchImpl(endpoint, init);
    const bodyText = typeof res.text === 'function' ? await res.text() : '';
    if (!res.ok) {
      throw new Error(`Worker "${workerSpec.name}" HTTP ${res.status}: ${bodyText.slice(0, 240)}`);
    }

    let data;
    try {
      data = JSON.parse(bodyText);
    } catch (err) {
      throw new Error(`Worker "${workerSpec.name}" returned invalid JSON: ${err?.message || String(err)}`);
    }

    const rawContent = data?.choices?.[0]?.message?.content;
    const textContent = Array.isArray(rawContent)
      ? rawContent.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('')
      : String(rawContent || '');
    if (!textContent.trim()) {
      throw new Error(`Worker "${workerSpec.name}" returned empty message content`);
    }

    const actualModel = String(data?.model || model).trim();
    const content = ensureReplyFrontmatter(textContent, {
      handoffId: ctx.handoffId,
      round: ctx.round,
      kind: ctx.kind,
      actualWorker: workerSpec.name,
      actualModel,
    });
    return {
      ok: true,
      content,
      actualWorker: workerSpec.name,
      actualModel,
    };
  }

  // cli-exec
  const command = String(workerSpec.command || '').trim();
  if (!command) {
    throw new Error(`Worker "${workerSpec.name}" missing command`);
  }

  const replacements = new Map([
    ['{{request_file}}', String(ctx.requestPath || '')],
    ['{{reply_file}}', String(ctx.replyPath || '')],
    ['{{workspace}}', String(ctx.workspace || '')],
    ['{{handoff_id}}', String(ctx.handoffId || '')],
    ['{{kind}}', String(ctx.kind || '')],
    ['{{round}}', String(ctx.round || 1)],
  ]);
  const rawArgs = Array.isArray(workerSpec.args) ? workerSpec.args : [];
  const args = rawArgs.map((arg) => {
    let val = String(arg ?? '');
    for (const [token, rep] of replacements.entries()) {
      val = val.split(token).join(rep);
    }
    return val;
  });

  const timeoutMs =
    Number.isFinite(Number(workerSpec.timeoutMs)) && Number(workerSpec.timeoutMs) > 0
      ? Number(workerSpec.timeoutMs)
      : DEFAULT_CLI_TIMEOUT_MS;

  const execRes = await runCommandFn(command, args, {
    cwd: ctx.workspace || undefined,
    stdinText: workerSpec.stdin ? String(ctx.requestMarkdown || '') : '',
    timeoutMs,
  });

  if (execRes.code !== 0) {
    const errOut = String(execRes.stderr || execRes.stdout || '').trim().slice(0, 300);
    throw new Error(`Worker "${workerSpec.name}" exited with code ${execRes.code}${errOut ? `: ${errOut}` : ''}`);
  }

  let outputText = '';
  if (ctx.replyPath && fsImpl.existsSync(ctx.replyPath)) {
    outputText = stripBom(fsImpl.readFileSync(ctx.replyPath, 'utf8')).trim();
  }
  if (!outputText) {
    outputText = stripBom(String(execRes.stdout || '')).trim();
  }
  if (!outputText) {
    throw new Error(`Worker "${workerSpec.name}" produced neither reply_file nor stdout`);
  }

  const content = ensureReplyFrontmatter(outputText, {
    handoffId: ctx.handoffId,
    round: ctx.round,
    kind: ctx.kind,
    actualWorker: workerSpec.name,
    actualModel: String(workerSpec.model || 'cli'),
  });
  return {
    ok: true,
    content,
    actualWorker: workerSpec.name,
    actualModel: String(workerSpec.model || 'cli'),
  };
}
