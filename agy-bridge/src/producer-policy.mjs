import path from 'node:path';

export const CURRENT_PROTOCOL_VERSION = 2;
export const DEFAULT_PARALLELISM = 4;
export const MAX_PARALLELISM = 6;

export const ALLOWED_PRODUCER_MODELS = Object.freeze([
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6.1-sol',
]);

const ALLOWED_PRODUCER_MODEL_SET = new Set(ALLOWED_PRODUCER_MODELS);

const PRODUCER_MODEL_ALIASES = new Map([
  // gpt-6.2-astra
  ['gpt-6.2-astra', 'gpt-6.2-astra'],
  ['gpt-6.2 astra', 'gpt-6.2-astra'],
  ['gpt 6.2 astra', 'gpt-6.2-astra'],
  ['gpt6.2-astra', 'gpt-6.2-astra'],
  ['gpt6.2 astra', 'gpt-6.2-astra'],
  ['gpt6.2astra', 'gpt-6.2-astra'],
  ['6.2-astra', 'gpt-6.2-astra'],
  ['6.2 astra', 'gpt-6.2-astra'],
  ['6.2astra', 'gpt-6.2-astra'],
  // gpt-6.2-sol
  ['gpt-6.2-sol', 'gpt-6.2-sol'],
  ['gpt-6.2 sol', 'gpt-6.2-sol'],
  ['gpt 6.2 sol', 'gpt-6.2-sol'],
  ['gpt6.2-sol', 'gpt-6.2-sol'],
  ['gpt6.2 sol', 'gpt-6.2-sol'],
  ['gpt6.2sol', 'gpt-6.2-sol'],
  ['6.2-sol', 'gpt-6.2-sol'],
  ['6.2 sol', 'gpt-6.2-sol'],
  ['6.2sol', 'gpt-6.2-sol'],
  // gpt-6.1-sol
  ['gpt-6.1-sol', 'gpt-6.1-sol'],
  ['gpt-6.1 sol', 'gpt-6.1-sol'],
  ['gpt 6.1 sol', 'gpt-6.1-sol'],
  ['gpt6.1-sol', 'gpt-6.1-sol'],
  ['gpt6.1 sol', 'gpt-6.1-sol'],
  ['gpt6.1sol', 'gpt-6.1-sol'],
  ['6.1-sol', 'gpt-6.1-sol'],
  ['6.1 sol', 'gpt-6.1-sol'],
  ['6.1sol', 'gpt-6.1-sol'],
]);

const EXTRA_KNOWN_ATTEMPT_ALIASES = new Map([
  ['gpt-6.3-astra', 'gpt-6.3-astra'],
  ['gpt-6.3 astra', 'gpt-6.3-astra'],
  ['gpt 6.3 astra', 'gpt-6.3-astra'],
  ['6.3-astra', 'gpt-6.3-astra'],
  ['6.3 astra', 'gpt-6.3-astra'],
  ['6.3astra', 'gpt-6.3-astra'],
]);

const MODEL_DISPLAY_LABELS = Object.freeze({
  'gpt-6.2-astra': 'GPT-6.2 Astra',
  'gpt-6.2-sol': 'GPT-6.2 Sol',
  'gpt-6.1-sol': 'GPT-6.1 Sol',
});

export const PRODUCER_POLICY_CHAINS = Object.freeze({
  tier_heavy: Object.freeze(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol']),
  tier_balanced: Object.freeze(['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.2-astra']),
});

export const CONTROLLED_PRODUCER_POLICIES = new Set([
  'tier_heavy',
  'tier_balanced',
  'tier_auto',
]);

const PERMANENT_FAILURE_RESULTS = new Set([
  'unsupported',
  'model_not_supported',
  'rejected',
  'unavailable',
  'circuit_open',
  'circuit_broken',
]);

const FALLBACK_ELIGIBLE_FAILURE_RESULTS = new Set([
  ...PERMANENT_FAILURE_RESULTS,
  'timeout',
  'timed_out',
  'rate_limited',
  'rate_limit',
  'provider_error',
  'error',
  'failed',
]);

const NON_FALLBACK_CAPACITY_RESULTS = new Set([
  'thread_limit',
  'agent_thread_limit',
  'thread_limit_reached',
  'slot_busy',
  'capacity_wait',
]);

const SHARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,})(.*)$/;
const PROVENANCE_INFO_RE = /^agy-provenance(?:\s|$)/i;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const PROTECTED_PATH_RE = /(?:^|\/)(?:\.git(?:\/|$)|\.env(?:\.|$))/i;

function collapseSpacesLower(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Normalize a relative file path consistently across write_set, shard checks, and patch planning.
 */
export function normalizeRelativePathKey(relPath) {
  return String(relPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

function validateRelativeWritePath(relPath) {
  const raw = String(relPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    return '路径不能为空或包含非法空字符';
  }
  if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    return `写集路径必须为工作区内相对路径: "${raw}"`;
  }
  const norm = normalizeRelativePathKey(raw);
  if (!norm) {
    return '路径不能为空';
  }
  if (norm.includes(':')) {
    return `路径包含非法冒号/ADS: "${raw}"`;
  }
  if (PROTECTED_PATH_RE.test(norm)) {
    return `禁止写入受保护路径（.git / .env）: "${raw}"`;
  }
  for (const seg of norm.split('/')) {
    if (!seg || seg === '.' || seg === '..') {
      return `路径包含非法段或穿越: "${raw}"`;
    }
    if (WINDOWS_RESERVED_BASENAME_RE.test(seg)) {
      return `路径包含 Windows 保留设备名: "${raw}"`;
    }
    if (/[<>|"?*]/.test(seg) || seg.endsWith(' ') || seg.endsWith('.')) {
      return `路径包含非法 Windows 文件名字符: "${raw}"`;
    }
  }
  return '';
}

/**
 * Strictly normalize a producer model name against the finite allowlist alias table.
 * Returns canonical ID (`gpt-6.2-astra` | `gpt-6.2-sol` | `gpt-6.1-sol`) or `""` when rejected.
 */
export function normalizeProducerModel(raw) {
  const key = collapseSpacesLower(raw);
  if (!key) {
    return '';
  }
  return PRODUCER_MODEL_ALIASES.get(key) || '';
}

/**
 * Normalize a model mentioned in `attempts` (includes allowlist + known retired models such as 6.3 Astra).
 */
export function normalizeAttemptModel(raw) {
  const key = collapseSpacesLower(raw);
  if (!key) {
    return '';
  }
  return PRODUCER_MODEL_ALIASES.get(key) || EXTRA_KNOWN_ATTEMPT_ALIASES.get(key) || '';
}

export function isAllowedProducerModel(raw) {
  const canonical = normalizeProducerModel(raw);
  return Boolean(canonical && ALLOWED_PRODUCER_MODEL_SET.has(canonical));
}

export function formatProducerModelLabel(canonicalId) {
  return MODEL_DISPLAY_LABELS[canonicalId] || String(canonicalId || '');
}

export function isControlledProducerPolicy(policy) {
  const norm = String(policy || '').trim().toLowerCase();
  return CONTROLLED_PRODUCER_POLICIES.has(norm) || norm === 'astra_required';
}

export function normalizeTierName(raw) {
  const key = collapseSpacesLower(raw);
  if (key === 'tier_heavy' || key === 'heavy') {
    return 'tier_heavy';
  }
  if (key === 'tier_balanced' || key === 'balanced') {
    return 'tier_balanced';
  }
  return '';
}

/**
 * Parse and freeze the final producer policy before entering the worker candidate loop.
 * Rejects unknown/invalid policies instead of silently falling back to `standard`.
 */
export function resolveProducerPolicy({
  requestedPolicy = '',
  workerName = '',
  workerType = '',
  shards = null,
} = {}) {
  const raw = String(requestedPolicy || '').trim();
  const key = collapseSpacesLower(raw);
  const isDotLike =
    String(workerName || '').trim().toLowerCase() === 'dot' ||
    String(workerType || '').trim().toLowerCase() === 'doorbell-drive';

  let policy = '';
  let mappedFromLegacy = '';

  if (!key) {
    policy = isDotLike ? 'tier_heavy' : 'standard';
  } else if (key === 'tier_heavy' || key === 'heavy') {
    policy = 'tier_heavy';
  } else if (key === 'tier_balanced' || key === 'balanced') {
    policy = 'tier_balanced';
  } else if (key === 'tier_auto' || key === 'auto') {
    policy = 'tier_auto';
  } else if (key === 'astra_required') {
    policy = 'tier_heavy';
    mappedFromLegacy = 'astra_required';
  } else if (key === 'standard') {
    policy = 'standard';
  } else {
    throw new Error(
      `Unsupported producer_policy "${raw}". Expected one of: tier_heavy, tier_balanced, tier_auto, standard (legacy alias: astra_required).`,
    );
  }

  if (policy === 'tier_auto' && (!Array.isArray(shards) || shards.length === 0)) {
    throw new Error(
      'producer_policy="tier_auto" requires structured shards (--shards-file) with an explicit tier (tier_heavy or tier_balanced) on every shard.',
    );
  }

  return {
    policy,
    controlled: CONTROLLED_PRODUCER_POLICIES.has(policy),
    chain: PRODUCER_POLICY_CHAINS[policy] || null,
    ...(mappedFromLegacy ? { mappedFromLegacy } : {}),
  };
}

/**
 * Determine whether a worker candidate is authorized to execute a frozen producer policy.
 * Prevents controlled dot tier_* tasks from silently falling back to generic API/CLI workers.
 */
export function isWorkerEligibleForPolicy(workerSpec, policy) {
  if (!workerSpec || typeof workerSpec !== 'object') {
    return false;
  }
  if (!isControlledProducerPolicy(policy)) {
    return true;
  }
  if (workerSpec.type !== 'doorbell-drive') {
    return false;
  }
  const name = String(workerSpec.name || '').trim().toLowerCase();
  return name === 'dot' || workerSpec.supportsProducerPolicy === true;
}

/**
 * Parse and validate requested concurrency (defaults to 4, hard-capped at 6).
 */
export function resolveParallelism(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_PARALLELISM;
  }
  const num = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(num) || String(num) !== String(raw).trim() || num < 1) {
    throw new Error(`Invalid parallelism "${raw}": expected integer between 1 and ${MAX_PARALLELISM}.`);
  }
  if (num > MAX_PARALLELISM) {
    throw new Error(`Invalid parallelism ${num}: exceeds hard cap of ${MAX_PARALLELISM} concurrent subagent slots.`);
  }
  return num;
}

/**
 * Validate and normalize structured shards before dispatch.
 * Enforces unique shard IDs, valid wave integers, tier rules, attachment references, and strict cross-wave write_set isolation for patch tasks.
 */
export function validateStructuredShards({
  shards = null,
  kind = 'review',
  producerPolicy = 'tier_heavy',
  writeSet = null,
  validAttachmentIds = null,
} = {}) {
  if (shards === null || shards === undefined) {
    if (producerPolicy === 'tier_auto') {
      throw new Error(
        'producer_policy="tier_auto" requires non-empty structured shards with explicit per-shard tier.',
      );
    }
    return {
      shards: null,
      effectiveWriteSet: Array.isArray(writeSet) ? [...writeSet] : [],
      fileToShardMap: new Map(),
      shardToFilesMap: new Map(),
    };
  }

  if (!Array.isArray(shards) || shards.length === 0) {
    throw new Error('Structured shards must be a non-empty JSON array.');
  }

  const topWriteList = Array.isArray(writeSet)
    ? writeSet.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  const topWriteNormalizedSet =
    topWriteList.length > 0
      ? new Set(topWriteList.map((p) => normalizeRelativePathKey(p).toLowerCase()))
      : null;

  const attachmentIdSet =
    validAttachmentIds instanceof Set
      ? validAttachmentIds
      : Array.isArray(validAttachmentIds) && validAttachmentIds.length > 0
        ? new Set(validAttachmentIds.map((id) => String(id || '').trim()))
        : null;

  const isPatch = String(kind || '').trim().toLowerCase() === 'patch';
  const seenIds = new Set();
  const fileToShardMap = new Map();
  const shardToFilesMap = new Map();
  const derivedWriteSetOrdered = [];
  const normalizedShards = [];

  for (let i = 0; i < shards.length; i += 1) {
    const rawShard = shards[i];
    if (!rawShard || typeof rawShard !== 'object' || Array.isArray(rawShard)) {
      throw new Error(`Shard at index ${i} must be a JSON object.`);
    }

    const shardId = String(rawShard.id ?? rawShard.shard_id ?? '').trim();
    if (!shardId || !SHARD_ID_RE.test(shardId)) {
      throw new Error(
        `Shard at index ${i} has invalid id "${shardId}" (must match ${SHARD_ID_RE}).`,
      );
    }
    const idKey = shardId.toLowerCase();
    if (seenIds.has(idKey)) {
      throw new Error(`Duplicate shard id "${shardId}" in structured shards.`);
    }
    seenIds.add(idKey);

    let wave;
    if (rawShard.wave !== undefined && rawShard.wave !== null && String(rawShard.wave).trim() !== '') {
      const parsedWave = Number(rawShard.wave);
      if (!Number.isInteger(parsedWave) || parsedWave < 1) {
        throw new Error(`Shard "${shardId}" has invalid wave "${rawShard.wave}" (must be a positive integer >= 1).`);
      }
      wave = parsedWave;
    }

    let tier = '';
    const rawTier = String(rawShard.tier ?? '').trim();
    if (rawTier) {
      tier = normalizeTierName(rawTier);
      if (!tier) {
        throw new Error(
          `Shard "${shardId}" has invalid tier "${rawTier}". Expected tier_heavy or tier_balanced.`,
        );
      }
    } else if (producerPolicy === 'tier_auto') {
      throw new Error(
        `Shard "${shardId}" is missing required tier under producer_policy="tier_auto" (expected tier_heavy or tier_balanced).`,
      );
    } else if (producerPolicy === 'tier_heavy' || producerPolicy === 'tier_balanced') {
      tier = producerPolicy;
    }

    let attachmentIds;
    const rawAttIds = rawShard.attachment_ids ?? rawShard.attachmentIds;
    if (rawAttIds !== undefined && rawAttIds !== null) {
      if (!Array.isArray(rawAttIds)) {
        throw new Error(`Shard "${shardId}" attachment_ids must be an array of strings.`);
      }
      attachmentIds = rawAttIds.map((x) => String(x || '').trim()).filter(Boolean);
      if (attachmentIdSet) {
        for (const aid of attachmentIds) {
          if (!attachmentIdSet.has(aid)) {
            throw new Error(
              `Shard "${shardId}" references unknown attachment_id "${aid}" not present in manifest.`,
            );
          }
        }
      }
    }

    const rawShardWriteSet = rawShard.write_set ?? rawShard.writeSet;
    let shardWriteSet = [];
    if (rawShardWriteSet !== undefined && rawShardWriteSet !== null) {
      if (!Array.isArray(rawShardWriteSet)) {
        throw new Error(`Shard "${shardId}" write_set must be an array of relative file paths.`);
      }
      shardWriteSet = rawShardWriteSet.map((p) => String(p || '').trim()).filter(Boolean);
    }

    if (isPatch && shardWriteSet.length === 0) {
      throw new Error(`Patch shard "${shardId}" must declare a non-empty write_set.`);
    }

    const shardFileSet = new Set();
    const cleanedWriteSet = [];
    for (const rel of shardWriteSet) {
      const pathErr = validateRelativeWritePath(rel);
      if (pathErr) {
        throw new Error(`Shard "${shardId}": ${pathErr}`);
      }
      const norm = normalizeRelativePathKey(rel);
      const lowerKey = norm.toLowerCase();
      if (topWriteNormalizedSet && !topWriteNormalizedSet.has(lowerKey)) {
        throw new Error(
          `Shard "${shardId}" write_set file "${norm}" is outside the task-level authorized write_set.`,
        );
      }
      if (shardFileSet.has(lowerKey)) {
        continue;
      }
      if (fileToShardMap.has(lowerKey)) {
        const owner = fileToShardMap.get(lowerKey);
        throw new Error(
          `Shard write_set overlap detected: file "${norm}" is claimed by both "${owner}" and "${shardId}" (each file must belong to exactly one shard across all waves).`,
        );
      }
      fileToShardMap.set(lowerKey, shardId);
      shardFileSet.add(lowerKey);
      cleanedWriteSet.push(norm);
      derivedWriteSetOrdered.push(norm);
    }
    shardToFilesMap.set(shardId, shardFileSet);

    const normalized = {
      ...rawShard,
      id: shardId,
      ...(tier ? { tier } : {}),
      ...(wave !== undefined ? { wave } : {}),
      ...(attachmentIds !== undefined ? { attachment_ids: attachmentIds } : {}),
      ...(cleanedWriteSet.length > 0 ? { write_set: cleanedWriteSet } : {}),
    };
    delete normalized.shard_id;
    delete normalized.writeSet;
    delete normalized.attachmentIds;
    normalizedShards.push(normalized);
  }

  const effectiveWriteSet =
    topWriteList.length > 0
      ? topWriteList.map((p) => normalizeRelativePathKey(p))
      : derivedWriteSetOrdered;

  return {
    shards: normalizedShards,
    effectiveWriteSet,
    fileToShardMap,
    shardToFilesMap,
  };
}

/**
 * Extract the unique machine-readable `agy-provenance` fenced block and return a stripped
 * business body so provenance JSON never leaks into transform JSON parsing, body-length checks,
 * or patch deliverable extraction.
 */
export function extractProvenanceAndStripBody(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const provenanceBlocks = [];
  const keptLines = [];

  let activeFenceLen = 0;
  let activeIsProvenance = false;
  let activeFenceLines = [];

  for (const line of lines) {
    if (activeFenceLen > 0) {
      const closeMatch = line.match(/^[ \t]*(`{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1].length >= activeFenceLen) {
        if (activeIsProvenance) {
          provenanceBlocks.push(activeFenceLines.join('\n').trim());
        } else {
          keptLines.push(line);
        }
        activeFenceLen = 0;
        activeIsProvenance = false;
        activeFenceLines = [];
      } else if (activeIsProvenance) {
        activeFenceLines.push(line);
      } else {
        keptLines.push(line);
      }
      continue;
    }

    const openMatch = line.match(FENCE_OPEN_RE);
    if (openMatch) {
      const info = openMatch[2].trim();
      activeFenceLen = openMatch[1].length;
      activeIsProvenance = PROVENANCE_INFO_RE.test(info);
      activeFenceLines = [];
      if (!activeIsProvenance) {
        keptLines.push(line);
      }
      continue;
    }

    keptLines.push(line);
  }

  const unclosedProvenance = activeFenceLen > 0 && activeIsProvenance;
  const strippedBody = keptLines.join('\n');

  if (unclosedProvenance) {
    return {
      found: true,
      validJson: false,
      duplicateBlocks: false,
      provenance: null,
      error: 'agy-provenance 溯源代码块未闭合',
      strippedBody,
    };
  }

  if (provenanceBlocks.length === 0) {
    return {
      found: false,
      validJson: false,
      duplicateBlocks: false,
      provenance: null,
      error: '',
      strippedBody,
    };
  }

  if (provenanceBlocks.length > 1) {
    return {
      found: true,
      validJson: false,
      duplicateBlocks: true,
      provenance: null,
      error: `回执包含 ${provenanceBlocks.length} 个 agy-provenance 区块（只允许唯一区块）`,
      strippedBody,
    };
  }

  try {
    const parsed = JSON.parse(provenanceBlocks[0]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        found: true,
        validJson: false,
        duplicateBlocks: false,
        provenance: null,
        error: 'agy-provenance 区块根节点必须是 JSON 对象',
        strippedBody,
      };
    }
    return {
      found: true,
      validJson: true,
      duplicateBlocks: false,
      provenance: parsed,
      error: '',
      strippedBody,
    };
  } catch (err) {
    return {
      found: true,
      validJson: false,
      duplicateBlocks: false,
      provenance: null,
      error: `agy-provenance 区块 JSON 解析失败: ${err?.message || String(err)}`,
      strippedBody,
    };
  }
}

function getExpectedChainForShard(shardSpec, taskPolicy) {
  const shardTier = normalizeTierName(shardSpec?.tier || '');
  if (shardTier && PRODUCER_POLICY_CHAINS[shardTier]) {
    return PRODUCER_POLICY_CHAINS[shardTier];
  }
  const normalizedPolicy = String(taskPolicy || '').trim().toLowerCase();
  if (normalizedPolicy === 'astra_required') {
    return PRODUCER_POLICY_CHAINS.tier_heavy;
  }
  return PRODUCER_POLICY_CHAINS[normalizedPolicy] || PRODUCER_POLICY_CHAINS.tier_heavy;
}

/**
 * Deterministically validate structured provenance declarations against policy allowlist,
 * fallback ordering, shard coverage, and per-shard write_set boundaries.
 * Note: proves declaration consistency (`provenance_valid`), not remote platform attestation.
 */
export function validateProvenanceBlock({
  provenanceInfo,
  producerPolicy = 'tier_heavy',
  expectedShards = null,
  fanout = '',
} = {}) {
  const issues = [];
  if (!provenanceInfo || !provenanceInfo.found) {
    return {
      valid: false,
      provenanceValid: false,
      issues: [
        `策略要求 producer_policy=${producerPolicy}，但回执缺少唯一机器可读 \`\`\`agy-provenance\`\`\` 溯源区块`,
      ],
      shards: [],
    };
  }

  if (!provenanceInfo.validJson || !provenanceInfo.provenance) {
    return {
      valid: false,
      provenanceValid: false,
      issues: [provenanceInfo.error || 'agy-provenance 溯源区块格式无效'],
      shards: [],
    };
  }

  const prov = provenanceInfo.provenance;
  if (Number(prov.schema_version) !== CURRENT_PROTOCOL_VERSION) {
    issues.push(
      `agy-provenance.schema_version 必须为 ${CURRENT_PROTOCOL_VERSION}（当前: ${String(prov.schema_version ?? '(missing)')}）`,
    );
  }

  if (!Array.isArray(prov.shards) || prov.shards.length === 0) {
    issues.push('agy-provenance.shards 必须为非空数组（无分片任务可使用单条 shard_id="main" 记录）');
    return {
      valid: false,
      provenanceValid: false,
      issues,
      shards: [],
    };
  }

  // Build expected shard lookup map when structured shards were supplied.
  const hasExpectedShards = Array.isArray(expectedShards) && expectedShards.length > 0;
  const expectedMap = new Map();
  if (hasExpectedShards) {
    for (const s of expectedShards) {
      const sid = typeof s === 'string' ? s.trim() : String(s?.id ?? s?.shard_id ?? '').trim();
      if (sid) {
        expectedMap.set(sid, typeof s === 'object' && s ? s : { id: sid });
      }
    }
  }

  // First pass: collect session-wide circuit-broken models from valid permanent failure attempts.
  const sessionCircuitBroken = new Set();
  for (const entry of prov.shards) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.attempts)) {
      continue;
    }
    for (const att of entry.attempts) {
      if (!att || typeof att !== 'object') {
        continue;
      }
      const attModel = normalizeAttemptModel(att.model);
      const attResult = collapseSpacesLower(att.result);
      if (attModel && PERMANENT_FAILURE_RESULTS.has(attResult)) {
        sessionCircuitBroken.add(attModel);
      }
    }
  }

  const seenShardIds = new Set();
  const normalizedRecords = [];

  for (let i = 0; i < prov.shards.length; i += 1) {
    const entry = prov.shards[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      issues.push(`agy-provenance.shards[${i}] 必须是 JSON 对象`);
      continue;
    }

    const shardId = String(entry.shard_id ?? '').trim();
    if (!shardId) {
      issues.push(`agy-provenance.shards[${i}] 缺少必填字段 shard_id`);
      continue;
    }
    if (seenShardIds.has(shardId)) {
      issues.push(`agy-provenance 中存在重复的 shard_id: "${shardId}"`);
      continue;
    }
    seenShardIds.add(shardId);

    const rawModel = String(entry.producer_model ?? '').trim();
    const canonicalModel = normalizeProducerModel(rawModel);
    if (!canonicalModel) {
      issues.push(
        `分片 "${shardId}" 的 producer_model "${rawModel || '(empty)'}" 不在生产白名单内（仅允许 ${ALLOWED_PRODUCER_MODELS.join(' / ')}）`,
      );
      continue;
    }

    if (typeof entry.fallback_used !== 'boolean') {
      issues.push(`分片 "${shardId}" 缺少布尔字段 fallback_used`);
      continue;
    }

    const expectedSpec = expectedMap.get(shardId) || null;
    const expectedChain = getExpectedChainForShard(expectedSpec, producerPolicy);
    const modelIndex = expectedChain.indexOf(canonicalModel);
    if (modelIndex === -1) {
      issues.push(`分片 "${shardId}" 的 producer_model "${canonicalModel}" 不属于策略链 ${expectedChain.join(' -> ')}`);
      continue;
    }

    const attempts = Array.isArray(entry.attempts) ? entry.attempts : [];
    const failedBeforeModel = new Map(); // canonicalModel -> Set<result>
    let capacityOnlyForModel = new Set();
    let sawFinalSuccess = false;

    for (const att of attempts) {
      if (!att || typeof att !== 'object') {
        continue;
      }
      const attModel = normalizeAttemptModel(att.model);
      const attResult = collapseSpacesLower(att.result);
      if (!attModel) {
        continue;
      }
      if (attModel === canonicalModel && (attResult === 'success' || attResult === 'ok' || attResult === 'completed')) {
        sawFinalSuccess = true;
        continue;
      }
      if (!sawFinalSuccess) {
        if (NON_FALLBACK_CAPACITY_RESULTS.has(attResult)) {
          capacityOnlyForModel.add(attModel);
        } else if (FALLBACK_ELIGIBLE_FAILURE_RESULTS.has(attResult)) {
          if (!failedBeforeModel.has(attModel)) {
            failedBeforeModel.set(attModel, new Set());
          }
          failedBeforeModel.get(attModel).add(attResult);
        }
      }
    }

    if (modelIndex === 0) {
      if (entry.fallback_used !== false) {
        issues.push(
          `分片 "${shardId}" 使用了首选模型 "${canonicalModel}"，fallback_used 必须为 false`,
        );
      }
    } else {
      if (entry.fallback_used !== true) {
        issues.push(
          `分片 "${shardId}" 跳过了首选模型 "${expectedChain[0]}" 而使用 "${canonicalModel}"，fallback_used 必须为 true`,
        );
      }
      for (let k = 0; k < modelIndex; k += 1) {
        const skippedModel = expectedChain[k];
        const hasLocalFailure = failedBeforeModel.has(skippedModel);
        const hasSessionBreaker = sessionCircuitBroken.has(skippedModel);
        if (!hasLocalFailure && !hasSessionBreaker) {
          if (capacityOnlyForModel.has(skippedModel)) {
            issues.push(
              `分片 "${shardId}" 不得因线程槽位满（thread_limit）直接降级跳过 "${skippedModel}"，应等待槽位释放后原模型补投`,
            );
          } else {
            issues.push(
              `分片 "${shardId}" 跳过了前序模型 "${skippedModel}" 直接使用 "${canonicalModel}"，缺少合法失败记录或同单熔断依据`,
            );
          }
        }
      }
    }

    if (entry.attachment_ids !== undefined && !Array.isArray(entry.attachment_ids)) {
      issues.push(`分片 "${shardId}" 的 attachment_ids 必须为数组`);
    }

    let declaredFiles = [];
    if (entry.files !== undefined) {
      if (!Array.isArray(entry.files)) {
        issues.push(`分片 "${shardId}" 的 files 必须为数组`);
      } else {
        declaredFiles = entry.files.map((f) => normalizeRelativePathKey(f)).filter(Boolean);
      }
    }

    // Prevent a shard from expanding its own write_set via self-declared provenance files.
    const expectedWriteSet = Array.isArray(expectedSpec?.write_set) ? expectedSpec.write_set : [];
    if (expectedWriteSet.length > 0 && declaredFiles.length > 0) {
      const allowedSet = new Set(expectedWriteSet.map((p) => normalizeRelativePathKey(p).toLowerCase()));
      for (const file of declaredFiles) {
        if (!allowedSet.has(file.toLowerCase())) {
          issues.push(
            `分片 "${shardId}" 在溯源记录中声明了越权文件 "${file}"（不在该分片授权 write_set 内）`,
          );
        }
      }
    }

    normalizedRecords.push({
      shard_id: shardId,
      producer_model: canonicalModel,
      fallback_used: entry.fallback_used,
      attempts,
      attachment_ids: Array.isArray(entry.attachment_ids)
        ? entry.attachment_ids.map((x) => String(x || '').trim()).filter(Boolean)
        : [],
      files: declaredFiles,
    });
  }

  // Strict shard coverage check when structured shards were declared.
  if (hasExpectedShards) {
    const missingIds = [];
    for (const expectedId of expectedMap.keys()) {
      if (!seenShardIds.has(expectedId)) {
        missingIds.push(expectedId);
      }
    }
    const unexpectedIds = [];
    for (const actualId of seenShardIds) {
      if (!expectedMap.has(actualId)) {
        unexpectedIds.push(actualId);
      }
    }
    if (missingIds.length > 0) {
      issues.push(`回执 agy-provenance 缺少必需分片记录: ${missingIds.join(', ')}`);
    }
    if (unexpectedIds.length > 0) {
      issues.push(`回执 agy-provenance 包含未声明的多余分片 ID: ${unexpectedIds.join(', ')}`);
    }
  } else if (String(fanout || '').trim() && normalizedRecords.length === 0) {
    issues.push('使用 --fanout 派单时，agy-provenance 至少需要 1 条有效生产记录');
  }

  return {
    valid: issues.length === 0,
    provenanceValid: issues.length === 0,
    issues,
    shards: normalizedRecords,
  };
}

/**
 * Format human-readable preference chain lines for request Markdown rendering.
 */
export function formatPolicyChainSummary(policy) {
  if (policy === 'tier_balanced') {
    return PRODUCER_POLICY_CHAINS.tier_balanced.map(formatProducerModelLabel).join(' -> ');
  }
  if (policy === 'tier_auto') {
    return `按分片 tier 路由（tier_heavy: ${PRODUCER_POLICY_CHAINS.tier_heavy.map(formatProducerModelLabel).join(' -> ')}；tier_balanced: ${PRODUCER_POLICY_CHAINS.tier_balanced.map(formatProducerModelLabel).join(' -> ')}）`;
  }
  if (policy === 'tier_heavy' || policy === 'astra_required') {
    return PRODUCER_POLICY_CHAINS.tier_heavy.map(formatProducerModelLabel).join(' -> ');
  }
  return 'standard';
}
