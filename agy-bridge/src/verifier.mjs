import fs from 'node:fs';
import path from 'node:path';
import {
  CURRENT_PROTOCOL_VERSION,
  extractProvenanceAndStripBody,
  isControlledProducerPolicy,
  validateProvenanceBlock,
} from './producer-policy.mjs';
import { parseTaskDocument } from './frontmatter.mjs';
import { normalizeExternalKind } from './contracts.mjs';
import { buildPatchPlan } from './patch-plan.mjs';

const FENCE_OPEN_RE = /^[ \t]*(`{3,})(.*)$/;
const FILE_EDIT_HEADING_RE = /^###\s+FILE_EDIT:\s*(.+?)\s*$/i;
const FILE_WRITE_HEADING_RE = /^###\s+FILE_WRITE:\s*(.+?)\s*$/i;
const SECTION_HEADING_RE = /^#{1,2}\s+/;

function cleanDeliverablePath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^`+/, '')
    .replace(/`+$/, '')
    .trim();
}

export function normalizeEol(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

export function countOccurrences(haystack, needle) {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) {
      break;
    }
    count += 1;
    pos = idx + 1;
  }
  return count;
}

/**
 * Parse `### FILE_EDIT: <path>` (paired search/replace fenced blocks) and
 * `### FILE_WRITE: <path>` (single fenced block) deliverables from Markdown.
 * @param {string} markdown
 */
export function parsePatchDeliverables(markdown) {
  const lines = normalizeEol(markdown).split('\n');
  const edits = [];
  const writes = [];
  const parseErrors = [];

  let activeFenceLen = 0;
  let activeFenceInfo = '';
  let activeFenceLines = [];

  let current = null; // { type: 'edit' | 'write', path, blocks: [{ info, content }] }

  const flushCurrent = () => {
    if (!current) {
      return;
    }
    if (current.type === 'edit') {
      if (current.blocks.length !== 2) {
        parseErrors.push(
          `FILE_EDIT "${current.path}" 必须且只能包含成对的 2 个代码块（search 与 replace，当前检测到 ${current.blocks.length} 个；同文件多处修改请拆为多个独立的 ### FILE_EDIT 标题）`,
        );
      } else {
        const searchBlock =
          current.blocks.find((b) => /^search\b/i.test(b.info)) || current.blocks[0];
        const replaceBlock =
          current.blocks.find((b) => /^replace\b/i.test(b.info)) ||
          (current.blocks[0] === searchBlock ? current.blocks[1] : current.blocks[0]);
        if (!searchBlock || !replaceBlock || searchBlock === replaceBlock) {
          parseErrors.push(
            `FILE_EDIT "${current.path}" 必须同时包含 search 与 replace 两个代码块`,
          );
        } else {
          edits.push({
            path: current.path,
            search: searchBlock.content,
            replace: replaceBlock.content,
          });
        }
      }
    } else if (current.type === 'write') {
      if (current.blocks.length !== 1) {
        parseErrors.push(
          `FILE_WRITE "${current.path}" 必须且只能包含 1 个文件内容代码块（当前检测到 ${current.blocks.length} 个）`,
        );
      } else {
        writes.push({
          path: current.path,
          content: current.blocks[0].content,
        });
      }
    }
    current = null;
  };

  for (const line of lines) {
    if (activeFenceLen > 0) {
      const closeMatch = line.match(/^[ \t]*(`{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1].length >= activeFenceLen) {
        if (current) {
          current.blocks.push({
            info: activeFenceInfo,
            content: activeFenceLines.join('\n'),
          });
        }
        activeFenceLen = 0;
        activeFenceInfo = '';
        activeFenceLines = [];
      } else {
        activeFenceLines.push(line);
      }
      continue;
    }

    const editMatch = line.match(FILE_EDIT_HEADING_RE);
    if (editMatch) {
      flushCurrent();
      current = {
        type: 'edit',
        path: cleanDeliverablePath(editMatch[1]),
        blocks: [],
      };
      continue;
    }

    const writeMatch = line.match(FILE_WRITE_HEADING_RE);
    if (writeMatch) {
      flushCurrent();
      current = {
        type: 'write',
        path: cleanDeliverablePath(writeMatch[1]),
        blocks: [],
      };
      continue;
    }

    if (SECTION_HEADING_RE.test(line)) {
      flushCurrent();
      continue;
    }

    const openMatch = line.match(FENCE_OPEN_RE);
    if (openMatch) {
      activeFenceLen = openMatch[1].length;
      activeFenceInfo = openMatch[2].trim();
      activeFenceLines = [];
    }
  }

  if (activeFenceLen > 0) {
    parseErrors.push('存在未闭合的代码块（Markdown 代码围栏缺少结束反引号）');
  }
  flushCurrent();

  return { edits, writes, parseErrors };
}

/**
 * Verify a deliverable relative path stays strictly inside the target workspace.
 */
export function isPathInsideWorkspace(workspace, targetPath) {
  const relRaw = String(targetPath ?? '').trim();
  if (!relRaw || relRaw.includes('\0')) {
    return false;
  }
  if (path.isAbsolute(relRaw) || /^[a-zA-Z]:/.test(relRaw) || relRaw.startsWith('/') || relRaw.startsWith('\\')) {
    return false;
  }
  const baseRoot = workspace ? path.resolve(workspace) : path.resolve('.');
  const resolved = path.resolve(baseRoot, relRaw);
  const rel = path.relative(baseRoot, resolved);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function extractJsonCandidates(markdown) {
  const lines = normalizeEol(markdown).split('\n');
  const candidates = [];
  let activeFenceLen = 0;
  let activeInfo = '';
  let activeLines = [];

  for (const line of lines) {
    if (activeFenceLen > 0) {
      const closeMatch = line.match(/^[ \t]*(`{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1].length >= activeFenceLen) {
        candidates.push({ info: activeInfo.toLowerCase(), content: activeLines.join('\n').trim() });
        activeFenceLen = 0;
        activeInfo = '';
        activeLines = [];
      } else {
        activeLines.push(line);
      }
      continue;
    }
    const openMatch = line.match(FENCE_OPEN_RE);
    if (openMatch) {
      activeFenceLen = openMatch[1].length;
      activeInfo = openMatch[2].trim();
      activeLines = [];
    }
  }

  const jsonBlocks = candidates.filter((c) => c.info === 'json' || c.info.startsWith('json '));
  if (jsonBlocks.length > 0) {
    return jsonBlocks.map((b) => b.content);
  }
  if (candidates.length > 0) {
    return candidates.map((b) => b.content);
  }
  const trimmed = String(markdown || '').trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return [trimmed];
  }
  return [];
}

/**
 * Run deterministic, zero-LLM-cost local verification on external worker outputs.
 */
export function verifyExternalDelivery({
  kind = 'review',
  rawBody = '',
  parsed = {},
  workspace = '',
  outputFormat = '',
  writeSet = null,
  baseHashes = null,
  allowOverwriteExisting = false,
  expectedShards = null,
  producerPolicy = '',
  protocolVersion = CURRENT_PROTOCOL_VERSION,
  fanout = '',
  fs: fsImpl = fs,
} = {}) {
  const normalizedKind = normalizeExternalKind(kind);
  const issues = [];
  const warnings = [];
  const stats = { kind: normalizedKind };

  const status = String(parsed?.status || '').trim().toLowerCase();
  const verdict = String(parsed?.verdict || '').trim().toLowerCase();
  const decisionOwner = String(parsed?.decisionOwner || '').trim().toLowerCase();
  const blockedReason = String(parsed?.blockedReason || parsed?.meta?.blocked_reason || '').trim();
  const isBlockedOrFailed = status === 'blocked' || status === 'failed' || verdict === 'blocked';

  if (isBlockedOrFailed || decisionOwner === 'user') {
    return {
      passed: true,
      issues: [],
      warnings: [],
      summary: blockedReason
        ? `外部端已标记阻塞（blocked_reason=${blockedReason}）或需人工决策，跳过自动格式打回`
        : '外部端已标记阻塞或需人工决策，跳过自动格式打回',
      stats: {
        ...stats,
        skipped: true,
        blocked: isBlockedOrFailed,
        provenance_valid: false,
        ...(blockedReason ? { blockedReason } : {}),
      },
    };
  }

  const rawSource = String(rawBody || parsed?.body || '');
  const provenanceInfo = extractProvenanceAndStripBody(rawSource);
  const businessRawBody = provenanceInfo.strippedBody;
  const businessBodyText = (
    parsed?.body
      ? extractProvenanceAndStripBody(String(parsed.body)).strippedBody
      : parseTaskDocument(businessRawBody).body
  ).trim();

  if (businessBodyText.length < 20) {
    issues.push('回传报告正文过短（少于 20 字符），未提供有效交付内容');
  }

  const effectiveProtocolVersion = Number.isFinite(Number(protocolVersion))
    ? Number(protocolVersion)
    : CURRENT_PROTOCOL_VERSION;
  const normalizedPolicy = String(producerPolicy || '').trim().toLowerCase();
  const controlledPolicy = isControlledProducerPolicy(normalizedPolicy);
  const shouldCheckProvenance = verdict === 'deliverable' || verdict === 'needs_review';

  if (controlledPolicy && shouldCheckProvenance) {
    if (effectiveProtocolVersion < 2) {
      // Legacy v1 compatibility for in-flight tasks created before schema_version=2.
      if (Array.isArray(expectedShards) && expectedShards.length > 0 && verdict === 'deliverable') {
        const fullText = String(rawBody || businessBodyText);
        const missingShards = [];
        for (const shard of expectedShards) {
          const sid = typeof shard === 'string' ? shard : String(shard?.id || '').trim();
          if (sid && !fullText.includes(sid)) {
            missingShards.push(sid);
          }
        }
        if (missingShards.length > 0) {
          issues.push(`回执缺少必需分片覆盖记录: ${missingShards.join(', ')}`);
        }
        if (normalizedPolicy === 'astra_required') {
          if (!/6\.3\s*astra|gpt-6\.3-astra|producer_model/i.test(fullText)) {
            issues.push('策略要求 producer_policy=astra_required，但回执未标明 6.3Astra 子代理生产来源');
          }
        }
      }
    } else {
      const provRes = validateProvenanceBlock({
        provenanceInfo,
        producerPolicy: normalizedPolicy,
        expectedShards,
        fanout,
      });
      stats.provenance_valid = provRes.provenanceValid;
      stats.provenance_shards = provRes.shards.map((s) => ({
        shard_id: s.shard_id,
        producer_model: s.producer_model,
        fallback_used: s.fallback_used,
      }));
      for (const err of provRes.issues) {
        issues.push(err);
      }
    }
  }

  if (normalizedKind === 'patch') {
    const plan = buildPatchPlan({
      markdown: businessRawBody || businessBodyText,
      workspace,
      writeSet,
      baseHashes,
      allowOverwriteExisting,
      shards: expectedShards,
      fs: fsImpl,
    });
    stats.edits = plan.stats.edits;
    stats.writes = plan.stats.writes;
    stats.files = plan.stats.files;
    stats.planHash = plan.planHash;
    if (plan.failedFiles?.length) {
      stats.failedFiles = plan.failedFiles;
    }
    if (plan.failedShardIds?.length) {
      stats.failedShardIds = plan.failedShardIds;
    }
    if (plan.unattributedFailures) {
      stats.unattributedFailures = true;
    }
    if (plan.baselineDrifted) {
      stats.baselineDrifted = true;
    }

    for (const err of plan.issues) {
      issues.push(err);
    }

    if (
      verdict === 'deliverable' &&
      plan.stats.edits === 0 &&
      plan.stats.writes === 0 &&
      plan.issues.length === 0
    ) {
      issues.push('kind=patch 且 verdict=deliverable 时，必须至少输出一个 ### FILE_EDIT 或 ### FILE_WRITE 交付块');
    }
  } else if (normalizedKind === 'transform' || (normalizedKind === 'draft' && /\bjson\b/i.test(outputFormat || ''))) {
    const expectsJson = normalizedKind === 'transform' && (!outputFormat || /\bjson\b/i.test(outputFormat))
      ? true
      : /\bjson\b/i.test(outputFormat || '');
    if (expectsJson && verdict === 'deliverable') {
      const candidates = extractJsonCandidates(businessRawBody || businessBodyText);
      if (candidates.length === 0) {
        issues.push('期望输出 JSON 结构，但未找到 ```json 代码块或 JSON 对象');
      } else {
        let validCount = 0;
        let lastErr = '';
        for (const candidate of candidates) {
          try {
            JSON.parse(candidate);
            validCount += 1;
            break;
          } catch (err) {
            lastErr = err?.message || String(err);
          }
        }
        if (validCount === 0) {
          issues.push(`JSON 解析失败: ${lastErr}`);
        }
      }
    }
  } else if (normalizedKind === 'draft') {
    if (verdict === 'deliverable' && businessBodyText.length < 40) {
      issues.push('kind=draft 交付正文过短（少于 40 字符），请直接输出完整可用成品');
    }
  }

  const passed = issues.length === 0;
  const summary = passed
    ? `自动门禁通过 (${normalizedKind}${stats.edits !== undefined ? `: ${stats.edits} edits, ${stats.writes} writes` : ''})`
    : `自动门禁未通过（${issues.length} 项问题）：${issues.join('；')}`;

  return { passed, issues, warnings, summary, stats };
}

/**
 * Decide whether failed deterministic verification should bounce back automatically without waking Agy.
 */
export function shouldAutoBounce({
  kind = 'review',
  autoBounce,
  gateResult = {},
  parsed = {},
  round = 1,
  maxRounds = 3,
} = {}) {
  if (gateResult?.passed) {
    return false;
  }
  if (gateResult?.stats?.baselineDrifted) {
    return false;
  }
  const status = String(parsed?.status || '').trim().toLowerCase();
  const verdict = String(parsed?.verdict || '').trim().toLowerCase();
  const decisionOwner = String(parsed?.decisionOwner || '').trim().toLowerCase();
  if (status === 'blocked' || status === 'failed' || verdict === 'blocked' || decisionOwner === 'user') {
    return false;
  }
  if (Number(round) >= Number(maxRounds)) {
    return false;
  }
  if (autoBounce === false) {
    return false;
  }
  if (autoBounce === true) {
    return true;
  }
  const normalizedKind = normalizeExternalKind(kind);
  return normalizedKind === 'patch' || normalizedKind === 'transform';
}
