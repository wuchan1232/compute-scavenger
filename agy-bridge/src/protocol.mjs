import fs from 'node:fs';
import path from 'node:path';
import { parseTaskDocument, updateFrontmatter } from './frontmatter.mjs';
import { formatExternalMetricsLine } from './stats.mjs';

export const LOCAL_RUNNERS = new Set(['agy', 'codex']);
export const ALL_RUNNERS = new Set(['agy', 'codex', 'external']);
export const VALID_MODES = new Set(['write', 'read-only']);
export const VALID_VERDICTS = new Set(['deliverable', 'needs_revision', 'needs_review', 'blocked']);
export const VALID_DECISION_OWNERS = new Set(['none', 'runner', 'user']);
export const MAX_AUTO_FIX_ROUNDS_DEFAULT = 1;
export const MAX_AUTO_FIX_ROUNDS_CAP = 2;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

function parseOptionalBoolean(value) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') {
      return true;
    }
    if (lower === 'false' || lower === '0' || lower === 'no') {
      return false;
    }
  }
  return undefined;
}

export function normalizeRunner(raw, fallback = 'agy') {
  const val = String(raw ?? '').trim().toLowerCase();
  if (!val) {
    return fallback;
  }
  return val;
}

export function isLocalRunner(runner) {
  return LOCAL_RUNNERS.has(normalizeRunner(runner, ''));
}

export function normalizeMode(raw, fallback = 'write') {
  const val = String(raw ?? '').trim().toLowerCase();
  if (!val) {
    return fallback;
  }
  if (val === 'ro' || val === 'readonly' || val === 'read_only' || val === 'read-only') {
    return 'read-only';
  }
  if (val === 'rw' || val === 'write') {
    return 'write';
  }
  return fallback;
}

export function clampMaxAutoFixRounds(raw, fallback = MAX_AUTO_FIX_ROUNDS_DEFAULT) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const num = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(num) || num < 0) {
    return fallback;
  }
  return Math.min(num, MAX_AUTO_FIX_ROUNDS_CAP);
}

/**
 * Determine the default heterogeneous review runner for a main execution runner.
 * @param {string} mainRunner
 * @param {string} [explicitReviewRunner]
 * @returns {'agy' | 'codex' | 'external'}
 */
export function resolveReviewRunner(mainRunner, explicitReviewRunner = '') {
  const explicit = normalizeRunner(explicitReviewRunner, '');
  if (explicit) {
    if (!ALL_RUNNERS.has(explicit)) {
      throw new Error(`Unsupported review_runner: "${explicit}". Expected one of: agy, codex, external.`);
    }
    return explicit;
  }
  const normalizedMain = normalizeRunner(mainRunner, 'agy');
  return normalizedMain === 'codex' ? 'agy' : 'external';
}

/**
 * Normalize v1/v2 handoff metadata into canonical v2 fields while preserving backward compatibility.
 * @param {Record<string, unknown>} [meta]
 * @param {{ taskId?: string, source?: string, hub?: boolean }} [defaults]
 */
export function normalizeHandoffMeta(meta = {}, defaults = {}) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const taskId = String(m.task_id ?? m.taskId ?? defaults.taskId ?? '').trim();
  const handoffId = String(m.handoff_id ?? m.handoffId ?? taskId).trim();
  const drafter = String(m.drafter ?? m.source ?? defaults.source ?? 'gemini').trim() || 'gemini';
  const approvedBy = String(m.approved_by ?? m.approvedBy ?? 'auto').trim() || 'auto';
  const runner = normalizeRunner(m.runner, 'agy');
  const expectedModel = String(m.expected_model ?? m.expectedModel ?? m.model ?? '').trim();
  const mode = normalizeMode(m.mode, 'write');
  const isHub = Boolean(defaults.hub);

  const explicitAutoReview = parseOptionalBoolean(m.auto_review ?? m.autoReview);
  const explicitReviewRunner = normalizeRunner(m.review_runner ?? m.reviewRunner, '');
  const autoReview =
    explicitAutoReview !== undefined
      ? explicitAutoReview
      : Boolean(explicitReviewRunner) && !isHub && mode === 'write' && isLocalRunner(runner);

  const reviewRunner = autoReview ? resolveReviewRunner(runner, explicitReviewRunner) : explicitReviewRunner;
  const reviewModel = String(m.review_model ?? m.reviewModel ?? '').trim();
  const maxAutoFixRounds = clampMaxAutoFixRounds(
    m.max_auto_fix_rounds ?? m.maxAutoFixRounds,
    MAX_AUTO_FIX_ROUNDS_DEFAULT,
  );
  const attachments = String(m.attachments ?? '').trim();

  return {
    handoff_id: handoffId,
    task_id: taskId,
    drafter,
    source: drafter,
    approved_by: approvedBy,
    runner,
    expected_model: expectedModel,
    model: expectedModel,
    mode,
    auto_review: autoReview,
    review_runner: reviewRunner,
    review_model: reviewModel,
    max_auto_fix_rounds: maxAutoFixRounds,
    attachments,
  };
}

/**
 * Parse comma- or newline-separated attachment paths relative to the target workspace.
 * @param {string | string[]} rawAttachments
 * @param {string} workspace
 * @param {{ fs?: typeof fs, allowMissing?: boolean }} [opts]
 */
export function resolveAttachments(rawAttachments, workspace, opts = {}) {
  const fsImpl = opts.fs ?? fs;
  const allowMissing = Boolean(opts.allowMissing);
  const baseDir = workspace ? path.resolve(workspace) : process.cwd();

  const rawList = Array.isArray(rawAttachments)
    ? rawAttachments
    : String(rawAttachments ?? '')
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

  const items = [];
  const missing = [];
  const seen = new Set();

  for (const raw of rawList) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) {
      continue;
    }
    const resolved = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(baseDir, trimmed);
    const key = resolved.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const exists = Boolean(fsImpl.existsSync(resolved));
    const ext = path.extname(resolved).toLowerCase();
    const isImage = IMAGE_EXTS.has(ext);
    items.push({ raw: trimmed, resolved, isImage, exists });
    if (!exists) {
      missing.push(resolved);
    }
  }

  if (missing.length > 0 && !allowMissing) {
    throw new Error(`Missing attachment(s): ${missing.join(', ')}`);
  }

  return { items, missing };
}

export function normalizeVerdict(raw, { status = 'done', stage = 'execute', external = false } = {}) {
  const normalizedStatus = String(status ?? '').trim().toLowerCase();
  if (normalizedStatus === 'blocked' || normalizedStatus === 'failed') {
    return 'blocked';
  }

  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'deliverable' || val === 'pass' || val === 'approved' || val === '可交付' || val === '通过') {
    return 'deliverable';
  }
  if (
    val === 'needs_revision' ||
    val === 'revise' ||
    val === 'changes_requested' ||
    val === '需补充' ||
    val === '需返工'
  ) {
    return 'needs_revision';
  }
  if (
    val === 'needs_review' ||
    val === 'insufficient_evidence' ||
    val === '需复核' ||
    val === '证据不足'
  ) {
    return 'needs_review';
  }
  if (val === 'blocked' || val === 'failed' || val === '阻塞') {
    return 'blocked';
  }

  // Conservative fallback: review or external worker reports without an explicit verdict never auto-pass.
  if (stage === 'review' || external) {
    return 'needs_review';
  }
  return 'deliverable';
}

export function normalizeDecisionOwner(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'user' || val === 'human') {
    return 'user';
  }
  if (val === 'runner' || val === 'agent' || val === 'executor') {
    return 'runner';
  }
  return 'none';
}

function extractMarkdownSections(body) {
  const sections = {
    completed: '',
    verified: '',
    unverified: '',
    artifacts: '',
    nextSteps: '',
  };
  const text = String(body ?? '');
  const headings = [...text.matchAll(/^##\s+(.+)$/gm)];
  if (headings.length === 0) {
    sections.completed = text.trim();
    return sections;
  }

  for (let i = 0; i < headings.length; i += 1) {
    const title = headings[i][1].trim().toLowerCase();
    const start = headings[i].index + headings[i][0].length;
    const end = i + 1 < headings.length ? headings[i + 1].index : text.length;
    const content = text.slice(start, end).trim();

    if (/完成|发现|summary|changes|findings|completed/.test(title)) {
      sections.completed = content;
    } else if (/没验证|未验证|unverified|gaps|盲区/.test(title)) {
      sections.unverified = content;
    } else if (/验证|测试|verified|verification/.test(title)) {
      sections.verified = content;
    } else if (/产物|文件|artifacts|outputs/.test(title)) {
      sections.artifacts = content;
    } else if (/决定|下一步|decision|next|open questions|blocker/.test(title)) {
      sections.nextSteps = content;
    }
  }
  return sections;
}

/**
 * Parse a Markdown feedback report (v1 free-form or v2 structured) conservatively.
 * @param {string} raw
 * @param {{ stage?: string }} [opts]
 */
export function parseFeedbackReport(raw, opts = {}) {
  const stage = String(opts.stage || 'execute').trim().toLowerCase();
  const parsed = parseTaskDocument(String(raw ?? ''));
  const meta = parsed.meta || {};
  const explicitStatus = String(meta.status || '').trim().toLowerCase();
  const status =
    explicitStatus === 'blocked' || explicitStatus === 'failed' || explicitStatus === 'done'
      ? explicitStatus
      : 'done';
  const verdict = normalizeVerdict(meta.verdict, { status, stage, external: Boolean(opts.external) });
  const decisionOwner = normalizeDecisionOwner(meta.decision_owner ?? meta.decisionOwner);
  const blockedReason = String(meta.blocked_reason ?? meta.blockedReason ?? '').trim();
  const actualRunner = String(meta.actual_runner ?? meta.actualRunner ?? '').trim();
  const actualModel = String(meta.actual_model ?? meta.actualModel ?? '').trim();
  const sections = extractMarkdownSections(parsed.body);

  return {
    status,
    verdict,
    decisionOwner,
    blockedReason,
    actualRunner,
    actualModel,
    sections,
    body: parsed.body.trim(),
    meta,
  };
}

/**
 * Render a standard v2 5-section Markdown feedback report with YAML frontmatter.
 */
export function renderFeedbackMarkdown({
  handoffId = '',
  taskId = '',
  title = '',
  stage = 'execute',
  round = 1,
  status = 'done',
  verdict = 'deliverable',
  decisionOwner = 'none',
  actualRunner = '',
  actualModel = '',
  mode = 'write',
  completed = '',
  verified = '',
  unverified = '',
  artifacts = '',
  nextSteps = '',
} = {}) {
  const frontmatter = updateFrontmatter('', {
    handoff_id: handoffId || taskId,
    task_id: taskId,
    stage,
    round: String(round),
    status,
    verdict,
    decision_owner: decisionOwner,
    actual_runner: actualRunner,
    actual_model: actualModel,
    mode,
  }).trimEnd();

  const lines = [
    frontmatter,
    '',
    `# 反馈报告：${title || taskId || handoffId}`,
    '',
    '## 1. 完成了什么 / 核心发现',
    String(completed || '（未填写）').trim(),
    '',
    '## 2. 怎么验证的（命令与结果）',
    String(verified || '（无）').trim(),
    '',
    '## 3. 哪些没验证（边界与盲区）',
    String(unverified || '（无）').trim(),
    '',
    '## 4. 产物位置',
    String(artifacts || '（无）').trim(),
    '',
    '## 5. 需要谁决定 / 下一步建议',
    String(nextSteps || '（无）').trim(),
    '',
  ];
  return lines.join('\n');
}

const VERDICT_LABELS = {
  deliverable: '✅ 可交付 / 通过 (deliverable)',
  needs_revision: '🟠 需补充 / 需返工 (needs_revision)',
  needs_review: '🟡 需复核 / 证据不足或待拍板 (needs_review)',
  blocked: '🔴 阻塞 / 失败 (blocked)',
};

const VERDICT_BADGES = {
  deliverable: '✅ 可放行',
  needs_revision: '🟠 需返工',
  needs_review: '🟡 待复核',
  blocked: '🔴 阻塞',
};

/**
 * Condense markdown text into a compact, readable excerpt for summary cards and INDEX tables.
 */
export function extractSummaryExcerpt(text, maxChars = 420) {
  const cleaned = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) {
    return '';
  }
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function toSingleLineCell(text, maxChars = 72) {
  const flat = String(text ?? '')
    .replace(/[#>*`]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '/')
    .trim();
  if (!flat) {
    return '—';
  }
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1).trimEnd()}…`;
}

export function resolveEffectiveChainVerdict(chain = {}) {
  const status = String(chain?.status || '').trim().toLowerCase();
  if (status === 'blocked' || status === 'failed') {
    return 'blocked';
  }
  const cb = chain?.external_callback || null;
  const gateFailed =
    chain?.gate_passed === false ||
    cb?.gate_passed === false ||
    cb?.delivery_state === 'rejected';
  let verdict = chain?.verdict || (status === 'done' ? 'deliverable' : 'blocked');
  if (gateFailed && verdict === 'deliverable') {
    verdict = 'needs_revision';
  }
  if (cb?.delivery_state === 'blocked') {
    return 'blocked';
  }
  return verdict;
}

/**
 * Render a consolidated 30-second executive chain summary Markdown for humans, dot, and Gemini.
 * @param {object} chain
 */
export function renderChainSummary(chain = {}) {
  const verdict = resolveEffectiveChainVerdict(chain);
  const verdictLabel = VERDICT_LABELS[verdict] || verdict;
  const frontmatter = updateFrontmatter('', {
    handoff_id: chain.handoff_id || '',
    task_id: chain.main_task_id || chain.handoff_id || '',
    status: chain.status || 'done',
    verdict,
    decision_owner: chain.decision_owner || 'none',
    ...(chain.blocked_reason ? { blocked_reason: chain.blocked_reason } : {}),
    drafter: chain.drafter || '',
    approved_by: chain.approved_by || 'auto',
    runner: chain.runner || '',
    actual_runner: chain.actual_runner || '',
    actual_model: chain.actual_model || '',
    mode: chain.mode || 'write',
    workspace: chain.workspace || '',
    ...(chain.git_head ? { git_head: chain.git_head } : {}),
    ...(chain.diff_path ? { diff_path: chain.diff_path } : {}),
    ...(chain.diff_stat ? { diff_stat: chain.diff_stat } : {}),
    updated_at: chain.updated_at || new Date().toISOString(),
  }).trimEnd();

  const steps = Array.isArray(chain.steps) ? chain.steps : [];
  const decisionOwnerLabel =
    chain.decision_owner === 'user'
      ? '需要人工拍板 (`user`)'
      : chain.decision_owner === 'runner'
        ? '执行端继续处理 (`runner`)'
        : '无需决策 (`none`)';

  const lines = [
    frontmatter,
    '',
    `# 30 秒体检卡：${chain.title || chain.handoff_id}`,
    '',
    `| 维度 | 结论 |`,
    `| :--- | :--- |`,
    `| **放行灯** | ${verdictLabel} |`,
    `| **当前状态 / 决策归属** | \`${chain.status || ''}\` · ${decisionOwnerLabel} |`,
    `| **Handoff ID** | \`${chain.handoff_id || ''}\` |`,
    `| **主执行端 / 实际模型** | \`${chain.actual_runner || chain.runner || ''}\` / \`${chain.actual_model || '(unknown)'}\` |`,
    `| **起草 / 批准 / 权限** | \`${chain.drafter || 'unknown'}\` / \`${chain.approved_by || 'auto'}\` / \`${chain.mode || 'write'}\` |`,
    `| **改动规模 / 代码基线** | ${chain.diff_stat || (chain.mode === 'read-only' ? '只读无改动' : '无追踪改动')}${chain.git_head ? ` · \`${chain.git_head}\`${chain.git_branch ? ` (${chain.git_branch})` : ''}` : ''} |`,
    `| **工作区** | \`${chain.workspace || ''}\` |`,
  ];

  if (chain.blocked_reason) {
    lines.push(`| **阻塞原因** | \`${chain.blocked_reason}\` |`);
  }
  const externalMetricsLine = chain.external_callback ? formatExternalMetricsLine(chain) : '';
  if (externalMetricsLine) {
    lines.push(`| **dot 实绩** | ${toSingleLineCell(externalMetricsLine, 140)} |`);
  }
  if (chain.diff_path) {
    lines.push(`| **差异快照** | \`${chain.diff_path}\` |`);
  }
  if (chain.reason) {
    lines.push(`| **收尾说明** | ${toSingleLineCell(chain.reason, 140)} |`);
  }

  const excerpt = String(chain.latest_excerpt || '').trim();
  if (excerpt) {
    lines.push('', '## 核心成果 / 关键发现', '', excerpt);
  }

  const verifiedSummary = String(chain.verified_summary || '').trim();
  if (verifiedSummary) {
    lines.push('', '## 已验证证据', '', verifiedSummary);
  }

  if (chain.unverified) {
    lines.push('', '## 未验证项与盲区', '', String(chain.unverified).trim());
  }

  if (chain.next_steps) {
    lines.push('', '## 待决策 / 下一步建议', '', String(chain.next_steps).trim());
  }

  lines.push('', '## 逐轮流转与明细链接', '');
  if (steps.length === 0) {
    lines.push('- （尚无步骤记录）');
  } else {
    for (const step of steps) {
      const modelInfo = step.actual_model ? ` / \`${step.actual_model}\`` : '';
      const verdictInfo = step.verdict ? ` | verdict=\`${step.verdict}\`` : '';
      const fbInfo = step.feedback_path ? ` | 报告: \`${step.feedback_path}\`` : '';
      const diffInfo = step.diff_path ? ` | diff: \`${step.diff_path}\`` : '';
      lines.push(
        `- **${step.stage} (r${step.round ?? 1})** [\`${step.status || ''}\`] runner=\`${step.actual_runner || step.runner || ''}\`${modelInfo}${verdictInfo}${fbInfo}${diffInfo}`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

const INDEX_HEADER = [
  '# 项目交接总账 (INDEX)',
  '',
  '> 由 `agy-bridge` Sidecar 结案时自动维护（最新置顶）。打开任意「体检卡」即可 30 秒掌握结果。',
  '',
  '| 时间 | 任务 | 放行灯 | 核心摘要 | 改动规模 | 体检卡 |',
  '| :--- | :--- | :---: | :--- | :--- | :--- |',
];

/**
 * Idempotently prepend or update a chain row in `<project>/INDEX.md` (newest first, capped at 100 rows).
 */
export function upsertProjectIndex(indexPath, chain = {}, { fs: fsImpl = fs, maxRows = 100 } = {}) {
  const handoffId = String(chain.handoff_id || '').trim();
  if (!indexPath || !handoffId) {
    return null;
  }

  const verdict = resolveEffectiveChainVerdict(chain);
  const badge = VERDICT_BADGES[verdict] || verdict;
  const stamp = String(chain.completed_at || chain.updated_at || new Date().toISOString())
    .replace('T', ' ')
    .slice(5, 16);
  const titleCell = toSingleLineCell(chain.title || handoffId, 44);
  const summarySource = chain.latest_excerpt || chain.next_steps || chain.reason || '';
  const summaryCell = toSingleLineCell(summarySource, 64);
  const scaleCell = toSingleLineCell(
    chain.diff_stat || (chain.mode === 'read-only' ? '只读' : '—'),
    28,
  );
  const summaryFileName = chain.summary_path
    ? path.basename(chain.summary_path)
    : `${handoffId}-summary.md`;
  const linkCell = `[${handoffId}](feedback/${summaryFileName})`;
  const newRow = `| ${stamp} | ${titleCell} | ${badge} | ${summaryCell} | ${scaleCell} | ${linkCell} |`;

  const existingRows = [];
  if (fsImpl.existsSync(indexPath)) {
    try {
      const raw = fsImpl.readFileSync(indexPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('|')) continue;
        if (trimmed.startsWith('| 时间 |') || trimmed.startsWith('| :---')) continue;
        if (trimmed.includes(`[${handoffId}](`)) continue;
        existingRows.push(trimmed);
      }
    } catch {
      // Fall back to recreating index
    }
  }

  const nextRows = [newRow, ...existingRows].slice(0, maxRows);
  const content = `${[...INDEX_HEADER, ...nextRows].join('\n')}\n`;
  fsImpl.mkdirSync(path.dirname(indexPath), { recursive: true });
  fsImpl.writeFileSync(indexPath, content, 'utf8');
  return indexPath;
}
