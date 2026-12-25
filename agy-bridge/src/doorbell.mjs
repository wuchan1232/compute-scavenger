import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_BASE_URL = 'https://api.agentmail.to';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SYNC_DELAY_MS = 4_000;
const DEFAULT_EVENTS = ['needs_review'];

function normalizeRecipients(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || '').trim()).filter(Boolean);
  }
  const single = String(raw || '').trim();
  if (!single) {
    return [];
  }
  return single
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeEvents(raw) {
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean);
  }
  return [...DEFAULT_EVENTS];
}

/**
 * Load AgentMail doorbell configuration from local private state directory (or injected config).
 * Never exposes apiKey in error messages.
 */
export function loadDoorbellConfig({
  stateDir = '',
  env = process.env,
  fs: fsImpl = fs,
  doorbellConfig,
} = {}) {
  if (env?.AGY_BRIDGE_DISABLE_DOORBELL === '1') {
    return { enabled: false, reason: 'disabled_by_env' };
  }

  let parsed = null;
  let configPath = '';
  if (doorbellConfig && typeof doorbellConfig === 'object') {
    parsed = doorbellConfig;
  } else {
    configPath = env?.AGY_BRIDGE_DOORBELL_CONFIG || (stateDir ? path.join(stateDir, 'doorbell.json') : '');
    if (!configPath || !fsImpl.existsSync(configPath)) {
      return { enabled: false, reason: 'not_configured', configPath };
    }
    try {
      parsed = JSON.parse(fsImpl.readFileSync(configPath, 'utf8'));
    } catch {
      return { enabled: false, reason: 'invalid_config_json', configPath };
    }
  }

  if (!parsed || parsed.enabled === false) {
    return { enabled: false, reason: 'disabled', configPath };
  }

  const provider = String(parsed.provider || 'agentmail').trim().toLowerCase();
  if (provider !== 'agentmail') {
    return { enabled: false, reason: `unsupported_provider:${provider}`, configPath };
  }

  const apiKey = String(parsed.apiKey || env?.AGY_BRIDGE_AGENTMAIL_API_KEY || '').trim();
  const inboxId = String(parsed.inboxId || '').trim();
  const from = String(parsed.from || inboxId).trim();
  const to = normalizeRecipients(parsed.to);
  const baseUrl = String(parsed.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const events = normalizeEvents(parsed.events);
  const timeoutMs =
    Number.isFinite(Number(parsed.timeoutMs)) && Number(parsed.timeoutMs) > 0
      ? Number(parsed.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const syncDelayMs =
    parsed.syncDelayMs !== undefined &&
    Number.isFinite(Number(parsed.syncDelayMs)) &&
    Number(parsed.syncDelayMs) >= 0
      ? Number(parsed.syncDelayMs)
      : DEFAULT_SYNC_DELAY_MS;

  if (!apiKey || !inboxId || to.length === 0) {
    return { enabled: false, reason: 'incomplete_config', configPath };
  }

  return {
    enabled: true,
    provider,
    baseUrl,
    apiKey,
    inboxId,
    from,
    to,
    events,
    timeoutMs,
    syncDelayMs,
    configPath,
  };
}

/**
 * Compute monotonic review round number for handoff_id + review_round deduplication.
 */
export function computeReviewRound(chain = {}) {
  const extRound = Number(chain?.external_callback?.round || 0);
  if (Number.isFinite(extRound) && extRound > 0) {
    return extRound;
  }
  const steps = Array.isArray(chain.steps) ? chain.steps : [];
  let maxReviewRound = 0;
  for (const step of steps) {
    if (String(step?.stage || '').toLowerCase() === 'review') {
      const round = Number(step?.round || 0);
      if (Number.isFinite(round) && round > maxReviewRound) {
        maxReviewRound = round;
      }
    }
  }
  if (maxReviewRound > 0) {
    return maxReviewRound;
  }
  const fixRound = Number(chain.fix_round || 0);
  return Number.isFinite(fixRound) && fixRound >= 0 ? fixRound + 1 : 1;
}

function formatSummaryRelativePath(summaryPath, handoffRoot) {
  const rawSummary = String(summaryPath || '').trim();
  if (!rawSummary) {
    return '';
  }
  const rawRoot = String(handoffRoot || '').trim();
  if (rawRoot) {
    const rel = path.relative(rawRoot, rawSummary);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return path.basename(rawSummary);
}

/**
 * Build minimal metadata-only doorbell email matching Dot's trigger specification:
 * Subject: [Agy-Handoff] needs_review <handoff_id>
 * Body: metadata only (never code, diff, or attachments).
 */
export function buildDoorbellPayload(chain = {}, { handoffRoot = '', isTest = false } = {}) {
  const handoffId = String(chain.handoff_id || '').trim() || 'unknown';
  const reviewRound = computeReviewRound(chain);
  const status = String(chain.status || 'needs_review').trim();
  const verdict = String(chain.verdict || status).trim();
  const project = String(chain.project || '').trim() || '(unknown)';
  const summaryFile = formatSummaryRelativePath(chain.summary_path, handoffRoot);

  const subject = `[Agy-Handoff] needs_review ${handoffId}`;
  const lines = [
    `handoff_id: ${handoffId}`,
    `review_round: ${reviewRound}`,
    `project: ${project}`,
    `status: ${status}`,
    `verdict: ${verdict}`,
  ];
  if (summaryFile) {
    lines.push(`summary_file: ${summaryFile}`);
  }
  const extCb = chain?.external_callback;
  if (extCb && typeof extCb === 'object') {
    const kind = String(extCb.kind || '').trim();
    const pool = String(extCb.pool || '').trim();
    const worker = String(extCb.worker || '').trim();
    const requestFile = formatSummaryRelativePath(extCb.request_path, handoffRoot);
    const diffFile = formatSummaryRelativePath(extCb.diff_path || chain.diff_path, handoffRoot);
    const replyFile = formatSummaryRelativePath(extCb.expected_reply_path, handoffRoot);
    const manifestFile = formatSummaryRelativePath(extCb.attachment_manifest_path, handoffRoot);
    const manifestSha = String(extCb.attachment_manifest_sha256 || '').trim();
    const producerPolicy = String(extCb.producer_policy || '').trim();
    const protocolVersion = extCb.protocol_version ? String(extCb.protocol_version).trim() : '';
    const maxParallelism = extCb.parallelism ? String(extCb.parallelism).trim() : '';
    if (kind) {
      lines.push(`kind: ${kind}`);
    }
    if (pool) {
      lines.push(`pool: ${pool}`);
    }
    if (worker) {
      lines.push(`worker: ${worker}`);
    }
    if (producerPolicy) {
      lines.push(`producer_policy: ${producerPolicy}`);
    }
    if (protocolVersion) {
      lines.push(`protocol_version: ${protocolVersion}`);
    }
    if (maxParallelism) {
      lines.push(`max_parallelism: ${maxParallelism}`);
    }
    if (requestFile) {
      lines.push(`request_file: ${requestFile}`);
    }
    if (manifestFile) {
      lines.push(`manifest_file: ${manifestFile}`);
    }
    if (manifestSha) {
      lines.push(`manifest_sha256: ${manifestSha}`);
    }
    if (diffFile) {
      lines.push(`diff_file: ${diffFile}`);
    }
    if (replyFile) {
      lines.push(`reply_file: ${replyFile}`);
    }
    if (extCb.auto_execute !== false) {
      lines.push('auto_execute: true');
    }
  }
  if (isTest) {
    lines.push('test: true');
  }

  return {
    handoffId,
    reviewRound,
    dedupeKey: `${handoffId}:r${reviewRound}`,
    subject,
    text: `${lines.join('\n')}\n`,
  };
}

export function shouldTriggerDoorbell(chain = {}, events = DEFAULT_EVENTS) {
  const allowed = new Set(normalizeEvents(events));
  const status = String(chain.status || '').trim().toLowerCase();
  const verdict = String(chain.verdict || '').trim().toLowerCase();
  return allowed.has(status) || allowed.has(verdict);
}

/**
 * Send a plain-text message via AgentMail REST API (zero external dependencies).
 */
export async function sendAgentMailMessage({
  baseUrl = DEFAULT_BASE_URL,
  apiKey,
  inboxId,
  to,
  subject,
  text,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const recipients = normalizeRecipients(to);
  if (!apiKey || !inboxId || recipients.length === 0) {
    throw new Error('AgentMail send requires apiKey, inboxId, and at least one recipient');
  }

  const endpoint = `${String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')}/v0/inboxes/${encodeURIComponent(inboxId)}/messages/send`;
  const init = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      to: recipients,
      subject: String(subject || ''),
      text: String(text || ''),
    }),
  };
  if (typeof AbortSignal?.timeout === 'function' && timeoutMs > 0) {
    init.signal = AbortSignal.timeout(timeoutMs);
  }

  const res = await fetchImpl(endpoint, init);
  const bodyText = typeof res.text === 'function' ? await res.text() : '';
  if (!res.ok) {
    throw new Error(`AgentMail HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
  }

  let data = {};
  try {
    data = bodyText ? JSON.parse(bodyText) : {};
  } catch {
    data = {};
  }

  return {
    messageId: String(data.message_id || data.id || ''),
    threadId: String(data.thread_id || ''),
  };
}

/**
 * Best-effort doorbell notification on finalized chains. Never throws.
 */
export async function notifyDoorbellIfNeeded(chain, opts = {}) {
  const logger = typeof opts.logger === 'function' ? opts.logger : null;
  const cfg = loadDoorbellConfig({
    stateDir: opts.stateDir,
    env: opts.env,
    fs: opts.fs,
    doorbellConfig: opts.doorbellConfig,
  });

  if (!cfg.enabled) {
    return { sent: false, skipped: true, reason: cfg.reason || 'disabled' };
  }

  if (!shouldTriggerDoorbell(chain, cfg.events)) {
    return { sent: false, skipped: true, reason: 'event_not_matched' };
  }

  const payload = buildDoorbellPayload(chain, { handoffRoot: opts.handoffRoot });
  const existingKeys = Array.isArray(chain?.doorbell_notified_keys) ? chain.doorbell_notified_keys : [];
  if (existingKeys.includes(payload.dedupeKey)) {
    return {
      sent: false,
      skipped: true,
      reason: 'already_notified',
      dedupeKey: payload.dedupeKey,
    };
  }

  try {
    if (cfg.syncDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, cfg.syncDelayMs));
    }
    const sent = await sendAgentMailMessage({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      inboxId: cfg.inboxId,
      to: cfg.to,
      subject: payload.subject,
      text: payload.text,
      fetchImpl: opts.fetchImpl ?? fetch,
      timeoutMs: cfg.timeoutMs,
    });
    return {
      sent: true,
      dedupeKey: payload.dedupeKey,
      reviewRound: payload.reviewRound,
      subject: payload.subject,
      from: cfg.from,
      to: cfg.to,
      messageId: sent.messageId,
      threadId: sent.threadId,
    };
  } catch (err) {
    const message = err?.message || String(err);
    if (logger) {
      logger(`[agy-bridge] doorbell send failed for ${payload.handoffId}: ${message}`);
    }
    return {
      sent: false,
      skipped: false,
      dedupeKey: payload.dedupeKey,
      error: message,
    };
  }
}

/**
 * Send a one-off test doorbell email to verify AgentMail -> Gmail -> Dot trigger end-to-end.
 */
export async function sendDoorbellTest({
  handoffId = '',
  project = '_test',
  stateDir = '',
  handoffRoot = '',
  env = process.env,
  fs: fsImpl = fs,
  fetchImpl = fetch,
  doorbellConfig,
} = {}) {
  const cfg = loadDoorbellConfig({ stateDir, env, fs: fsImpl, doorbellConfig });
  if (!cfg.enabled) {
    throw new Error(`Doorbell is not enabled (${cfg.reason || 'disabled'})`);
  }

  const resolvedId =
    String(handoffId || '').trim() ||
    `test-doorbell-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
  const payload = buildDoorbellPayload(
    {
      handoff_id: resolvedId,
      project,
      status: 'needs_review',
      verdict: 'needs_review',
      summary_path: path.join(handoffRoot || '.', project, 'feedback', `${resolvedId}-summary.md`),
      steps: [{ stage: 'review', round: 1 }],
    },
    { handoffRoot, isTest: true },
  );

  const sent = await sendAgentMailMessage({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    inboxId: cfg.inboxId,
    to: cfg.to,
    subject: payload.subject,
    text: payload.text,
    fetchImpl,
    timeoutMs: cfg.timeoutMs,
  });

  return {
    ok: true,
    provider: cfg.provider,
    from: cfg.from,
    to: cfg.to,
    subject: payload.subject,
    text: payload.text,
    handoffId: resolvedId,
    dedupeKey: payload.dedupeKey,
    messageId: sent.messageId,
    threadId: sent.threadId,
  };
}
