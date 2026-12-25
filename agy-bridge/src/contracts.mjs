import fs from 'node:fs';
import path from 'node:path';
import { updateFrontmatter } from './frontmatter.mjs';
import {
  ALLOWED_PRODUCER_MODELS,
  CURRENT_PROTOCOL_VERSION,
  DEFAULT_PARALLELISM,
  MAX_PARALLELISM,
  formatPolicyChainSummary,
  formatProducerModelLabel,
  isControlledProducerPolicy,
  resolveProducerPolicy,
} from './producer-policy.mjs';

export const EXTERNAL_KINDS = new Set(['review', 'research', 'draft', 'patch', 'transform']);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico']);
const BINARY_EXTS = new Set([
  ...IMAGE_EXTS,
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.mp3',
  '.wav',
  '.flac',
  '.ogg',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.glb',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.db',
  '.sqlite',
  '.psd',
  '.pptx',
  '.docx',
  '.xlsx',
]);

const DEFAULT_MAX_FILE_CHARS = 24_000;
const DEFAULT_MAX_TOTAL_CHARS = 80_000;
const SLICE_SUFFIX_RE = /^(.*?):(\d+)-(\d+)$/;

/**
 * Normalize an external delegation kind into one of the 5 canonical roles.
 * @param {string} [raw]
 * @returns {'review' | 'research' | 'draft' | 'patch' | 'transform'}
 */
export function normalizeExternalKind(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'research' || val === 'analysis' || val === 'plan' || val === 'investigate') {
    return 'research';
  }
  if (
    val === 'draft' ||
    val === 'write' ||
    val === 'doc' ||
    val === 'content' ||
    val === 'copy' ||
    val === 'script' ||
    val === 'outline'
  ) {
    return 'draft';
  }
  if (
    val === 'patch' ||
    val === 'code' ||
    val === 'fix' ||
    val === 'impl' ||
    val === 'implement' ||
    val === 'test' ||
    val === 'refactor'
  ) {
    return 'patch';
  }
  if (
    val === 'transform' ||
    val === 'data' ||
    val === 'clean' ||
    val === 'convert' ||
    val === 'batch' ||
    val === 'extract'
  ) {
    return 'transform';
  }
  return 'review';
}

export function getExternalKindLabel(kind) {
  switch (normalizeExternalKind(kind)) {
    case 'research':
      return '只读深度调研 / 方案分析';
    case 'draft':
      return '受控内容 / 文档成品撰写';
    case 'patch':
      return '受控代码 / 测试补丁生产';
    case 'transform':
      return '结构化数据清洗与批量转换';
    case 'review':
    default:
      return '只读交叉代码审查';
  }
}

/**
 * Default deterministic output contract per delegation kind.
 * Prevents fragile line-numbered unified diffs and forces machine-verifiable deliverables.
 */
export function getDefaultOutputContract(kind) {
  switch (normalizeExternalKind(kind)) {
    case 'patch':
      return [
        '严禁输出带脆弱行号的 unified diff（`@@ -a,b +c,d @@`）；必须严格使用以下两种无歧义交付块：',
        '1. **修改已有文件**：使用 `### FILE_EDIT: <相对workspace路径>`，紧跟成对的 ```` ```search ```` 与 ```` ```replace ```` 代码块（`search` 必须是目标文件中连续精确匹配的原文，含足够前后上下文确保全局唯一）：',
        '```markdown',
        '### FILE_EDIT: src/example.mjs',
        '````search',
        'const oldLine = 1;',
        '````',
        '````replace',
        'const newLine = 2;',
        '````',
        '```',
        '2. **新建或整文件替换**：使用 `### FILE_WRITE: <相对workspace路径>`，紧跟单个代码块放完整文件内容。',
        '3. 所有路径必须为目标 `workspace` 内的相对路径，禁止路径穿越（`..`）或绝对路径。',
      ].join('\n');
    case 'draft':
      return [
        '1. **直接交付完整可用的成品正文**（除非任务要求大纲，否则禁止只写空泛框架或占位符）。',
        '2. 严格遵守「硬约束」中的禁用词、篇幅与风格范例；如有分节/分镜要求，按指定结构完整输出。',
      ].join('\n');
    case 'transform':
      return [
        '1. 输出严格可机解析的结构化数据块（如带字段定义的 ```` ```json ```` 代码块或规整 Markdown 表格）。',
        '2. 不要在结构化代码块内部夹带注释、省略号（`...`）或未闭合结构。',
      ].join('\n');
    case 'research':
      return '给出带明确结论、依据来源（文件/行数/数据对比）、风险边界与可执行建议的结构化报告。';
    case 'review':
    default:
      return '按严重程度逐条列出可核实缺陷（含文件路径、触发条件、修复方向），严格区分已验证事实与未验证盲区。';
  }
}

/**
 * Parse `path/to/file.mjs:10-80` without breaking Windows drive letters like `E:\foo\bar.mjs`.
 * @param {string} raw
 */
export function parseAttachmentSliceSpec(raw) {
  const trimmed = String(raw ?? '').trim();
  const match = trimmed.match(SLICE_SUFFIX_RE);
  if (!match) {
    return { raw: trimmed, fileSpec: trimmed, startLine: null, endLine: null };
  }
  const fileSpec = match[1].trim();
  const start = Math.max(1, Number.parseInt(match[2], 10));
  const end = Math.max(start, Number.parseInt(match[3], 10));
  return {
    raw: trimmed,
    fileSpec,
    startLine: start,
    endLine: end,
  };
}

function getFenceForText(text) {
  const str = String(text ?? '');
  if (str.includes('````')) return '`````';
  if (str.includes('```')) return '````';
  return '```';
}

function getLangFromPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  switch (ext) {
    case '.mjs':
    case '.cjs':
    case '.js':
      return 'javascript';
    case '.ts':
    case '.tsx':
      return 'typescript';
    case '.jsx':
      return 'jsx';
    case '.json':
      return 'json';
    case '.md':
      return 'markdown';
    case '.py':
      return 'python';
    case '.ps1':
      return 'powershell';
    case '.sh':
      return 'bash';
    case '.yaml':
    case '.yml':
      return 'yaml';
    case '.html':
      return 'html';
    case '.css':
      return 'css';
    default:
      return '';
  }
}

/**
 * Resolve attachment paths and inline bounded UTF-8 text slices so remote/cloud workers
 * (such as dot) have exact source context without reading local disks blindly.
 * @param {string | string[]} rawAttachments
 * @param {string} workspace
 * @param {object} [opts]
 */
export function packAttachmentSlices(rawAttachments, workspace, opts = {}) {
  const fsImpl = opts.fs ?? fs;
  const allowMissing = Boolean(opts.allowMissing);
  const inline = opts.inline !== false;
  const maxFileChars =
    Number.isFinite(Number(opts.maxFileChars)) && Number(opts.maxFileChars) > 0
      ? Number(opts.maxFileChars)
      : DEFAULT_MAX_FILE_CHARS;
  const maxTotalChars =
    Number.isFinite(Number(opts.maxTotalChars)) && Number(opts.maxTotalChars) > 0
      ? Number(opts.maxTotalChars)
      : DEFAULT_MAX_TOTAL_CHARS;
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
  const inlineBlocks = [];
  let totalChars = 0;
  let inlinedCount = 0;

  for (const entry of rawList) {
    const spec = parseAttachmentSliceSpec(entry);
    if (!spec.fileSpec) {
      continue;
    }
    const resolved = path.isAbsolute(spec.fileSpec)
      ? path.resolve(spec.fileSpec)
      : path.resolve(baseDir, spec.fileSpec);
    const dedupeKey = `${resolved.toLowerCase()}#${spec.startLine ?? ''}-${spec.endLine ?? ''}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    const exists = Boolean(fsImpl.existsSync(resolved));
    const ext = path.extname(resolved).toLowerCase();
    const isImage = IMAGE_EXTS.has(ext);
    const isBinaryExt = BINARY_EXTS.has(ext);
    const relFromWorkspace = workspace ? path.relative(baseDir, resolved).replace(/\\/g, '/') : '';
    const displayPath =
      relFromWorkspace && !relFromWorkspace.startsWith('..') && !path.isAbsolute(relFromWorkspace)
        ? relFromWorkspace
        : resolved;

    const item = {
      raw: spec.raw,
      fileSpec: spec.fileSpec,
      resolved,
      displayPath,
      startLine: spec.startLine,
      endLine: spec.endLine,
      isImage,
      isBinary: isBinaryExt,
      exists,
      inlined: false,
      truncated: false,
    };
    items.push(item);

    if (!exists) {
      missing.push(resolved);
      continue;
    }

    if (!inline || isBinaryExt) {
      continue;
    }

    if (typeof fsImpl.statSync === 'function') {
      try {
        const st = fsImpl.statSync(resolved);
        if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
          item.isDirectory = true;
          continue;
        }
      } catch {
        // Ignore stat issues and try readFileSync
      }
    }

    if (totalChars >= maxTotalChars) {
      item.skippedReason = 'total_budget_exhausted';
      continue;
    }

    let rawText = '';
    try {
      rawText = String(fsImpl.readFileSync(resolved, 'utf8') ?? '').replace(/^\uFEFF/, '');
    } catch (err) {
      item.skippedReason = err?.message || 'read_failed';
      continue;
    }

    if (rawText.includes('\u0000')) {
      item.isBinary = true;
      item.skippedReason = 'binary_nul_byte';
      continue;
    }

    let selectedText = rawText;
    let rangeNote = '';
    if (spec.startLine !== null && spec.endLine !== null) {
      const lines = rawText.split(/\r?\n/);
      const actualEnd = Math.min(spec.endLine, lines.length);
      selectedText = lines.slice(spec.startLine - 1, actualEnd).join('\n');
      rangeNote = ` (L${spec.startLine}-${actualEnd} of ${lines.length})`;
    }

    const remaining = Math.min(maxFileChars, maxTotalChars - totalChars);
    if (selectedText.length > remaining) {
      selectedText = `${selectedText.slice(0, Math.max(0, remaining)).trimEnd()}\n... [已截断，原始长度 ${selectedText.length} chars]`;
      item.truncated = true;
    }

    item.inlined = true;
    totalChars += selectedText.length;
    inlinedCount += 1;

    const fence = getFenceForText(selectedText);
    const lang = getLangFromPath(resolved);
    inlineBlocks.push(
      [
        `### 附件切片：\`${displayPath}\`${rangeNote}`,
        `${fence}${lang}`,
        selectedText,
        fence,
      ].join('\n'),
    );
  }

  if (missing.length > 0 && !allowMissing) {
    throw new Error(`Missing attachment(s): ${missing.join(', ')}`);
  }

  return {
    items,
    missing,
    inlinedMarkdown: inlineBlocks.join('\n\n'),
    inlinedCount,
    totalChars,
  };
}

function formatRelativeToRoot(targetPath, rootDir) {
  const rawTarget = String(targetPath || '').trim();
  if (!rawTarget) {
    return '';
  }
  const rawRoot = String(rootDir || '').trim();
  if (rawRoot) {
    const rel = path.relative(rawRoot, rawTarget);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return path.basename(rawTarget);
}

/**
 * Build a contracted, self-contained request Markdown document for external workers.
 */
export function buildExternalRequestMarkdown({
  handoffId,
  title,
  project,
  workspace = '',
  kind = 'review',
  round = 1,
  pool = 'primary',
  worker = 'dot',
  transport = 'inline',
  producerPolicy = '',
  parallelism = DEFAULT_PARALLELISM,
  protocolVersion = CURRENT_PROTOCOL_VERSION,
  prompt = '',
  acceptance = '',
  constraints = '',
  outputFormat = '',
  verifyCmd = '',
  fanout = '',
  shards = null,
  retryShardIds = null,
  previousReplyPath = '',
  previousReplySha256 = '',
  writeSet = null,
  diffPath = '',
  replyPath = '',
  handoffRoot = '',
  attachments = [],
  attachmentBundle = null,
  inlinedContext = '',
  conversationId = '',
} = {}) {
  const normalizedKind = normalizeExternalKind(kind);
  const replyRel = formatRelativeToRoot(replyPath, handoffRoot);
  const diffRel = formatRelativeToRoot(diffPath, handoffRoot);
  const prevReplyRel = previousReplyPath ? formatRelativeToRoot(previousReplyPath, handoffRoot) : '';
  const taskTypeLabel = getExternalKindLabel(normalizedKind);
  const replyStage = normalizedKind === 'review' ? 'review' : 'execute';
  const defaultVerdict = normalizedKind === 'review' ? 'deliverable | needs_revision | needs_review' : 'deliverable';
  let effectiveProducerPolicy = '';
  try {
    effectiveProducerPolicy = resolveProducerPolicy({
      requestedPolicy: producerPolicy,
      workerName: worker || 'dot',
      workerType: String(worker || 'dot').toLowerCase() === 'dot' ? 'doorbell-drive' : '',
      shards,
    }).policy;
  } catch {
    effectiveProducerPolicy =
      String(producerPolicy || '').trim() ||
      (String(worker || 'dot').toLowerCase() === 'dot' ? 'tier_heavy' : 'standard');
  }
  const controlledPolicy = isControlledProducerPolicy(effectiveProducerPolicy);
  const effectiveParallelism =
    Number.isInteger(Number(parallelism)) && Number(parallelism) >= 1
      ? Math.min(Number(parallelism), MAX_PARALLELISM)
      : DEFAULT_PARALLELISM;
  const retryIdsList = Array.isArray(retryShardIds)
    ? retryShardIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  const writeSetList = Array.isArray(writeSet)
    ? writeSet.map((s) => String(s || '').trim()).filter(Boolean)
    : typeof writeSet === 'string' && writeSet.trim()
      ? writeSet
          .split(/[\r\n,]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  const frontmatter = updateFrontmatter('', {
    handoff_id: handoffId,
    title: title || handoffId,
    kind: normalizedKind,
    round: String(round),
    protocol_version: String(protocolVersion || CURRENT_PROTOCOL_VERSION),
    mode: 'read-only',
    target_pool: pool || 'primary',
    target_worker: worker || 'dot',
    target_runner: worker || 'dot',
    transport: transport || 'inline',
    producer_policy: effectiveProducerPolicy,
    ...(controlledPolicy ? { max_parallelism: String(effectiveParallelism) } : {}),
    auto_execute: 'true',
    project,
    ...(attachmentBundle?.manifestRel ? { manifest_file: attachmentBundle.manifestRel } : {}),
    ...(attachmentBundle?.manifestSha256 ? { manifest_sha256: attachmentBundle.manifestSha256 } : {}),
    ...(attachmentBundle?.bundleRel ? { attachments_dir: `${attachmentBundle.bundleRel}/attachments` } : {}),
    ...(prevReplyRel ? { previous_reply_file: prevReplyRel } : {}),
    ...(previousReplySha256 ? { previous_reply_sha256: previousReplySha256 } : {}),
    ...(retryIdsList.length > 0 ? { retry_shard_ids: retryIdsList.join(',') } : {}),
    ...(diffRel ? { diff_file: diffRel } : {}),
    ...(verifyCmd ? { verify_cmd: verifyCmd } : {}),
    reply_file: replyRel,
  }).trimEnd();

  const policyChainText = formatPolicyChainSummary(effectiveProducerPolicy);
  const lines = [
    frontmatter,
    '',
    `# 外派任务请求（第 ${round} 轮 · ${taskTypeLabel}）`,
    '',
    `- **Handoff ID**: \`${handoffId}\``,
    `- **项目**: \`${project}\``,
    `- **任务类型**: \`${normalizedKind}\` | **传输模式**: \`${transport || 'inline'}\` | **生产者策略**: \`${effectiveProducerPolicy}\`${controlledPolicy ? `（${policyChainText}）` : ''}`,
    ...(controlledPolicy
      ? [`- **并发上限**: 请求/默认 \`${effectiveParallelism}\` 路，平台硬顶 \`${MAX_PARALLELISM}\` 路（实际并发 = \`min(请求值, 策略上限, 当前可用槽位)\`）`]
      : []),
    `- **目标算力池 / Worker**: \`${pool || 'primary'}\` / \`${worker || 'dot'}\``,
    ...(diffRel ? [`- **Diff 快照**: \`${diffRel}\``] : []),
    ...(attachmentBundle?.manifestRel
      ? [
          `- **独立附件清单（机器正本）**: \`${attachmentBundle.manifestRel}\`（\`sha256=${attachmentBundle.manifestSha256}\`）`,
          `- **独立附件目录**: \`${attachmentBundle.bundleRel}/attachments\`（共 ${attachmentBundle.files.length} 个文件，总计 ${attachmentBundle.totalBytes} bytes，无截断完整快照）`,
        ]
      : []),
    ...(prevReplyRel
      ? [
          `- **上一轮回执基准**: \`${prevReplyRel}\`${previousReplySha256 ? `（\`sha256=${previousReplySha256}\`）` : ''}`,
        ]
      : []),
    ...(retryIdsList.length > 0
      ? [`- **本轮定点重跑分片（retry_shard_ids）**: ${retryIdsList.map((id) => `\`${id}\``).join(', ')}`]
      : []),
    ...(verifyCmd ? [`- **本地验证命令（由 Agy 落盘后实测）**: \`${verifyCmd}\``] : []),
    `- **回传目标文件（必填）**: \`${replyRel}\``,
  ];

  if (attachmentBundle?.files?.length) {
    lines.push(
      '',
      '## 独立附件清单索引（Drive 原始完整文件，严禁跳过或猜测未读文件）',
      '',
      '| ID | Drive 相对路径 | 来源 | 行范围 | 字节数 | SHA-256 (前16位) | 必需 |',
      '| :--- | :--- | :--- | :--- | ---: | :--- | :---: |',
    );
    for (const f of attachmentBundle.files) {
      lines.push(
        `| \`${f.id}\` | \`${f.drive_rel}\` | \`${f.source}\` | ${f.range || '全文'} | ${f.bytes} | \`${String(f.sha256 || '').slice(0, 16)}\` | ${f.required === false ? '否' : '是'} |`,
      );
    }
  } else if (attachments.length) {
    lines.push(
      '- **随附参考路径**:',
      ...attachments.map((a) => {
        const range = a.startLine ? ` (L${a.startLine}-${a.endLine})` : '';
        const statusTags = [
          !a.exists ? 'missing' : '',
          a.inlined ? 'inlined' : '',
          a.truncated ? 'truncated' : '',
          a.isBinary ? 'binary' : '',
        ]
          .filter(Boolean)
          .join(', ');
        return `  - \`${a.displayPath || a.resolved}\`${range}${statusTags ? ` [${statusTags}]` : ''}`;
      }),
    );
  }

  if (writeSetList.length > 0) {
    lines.push(
      '',
      '## 授权写入集合（write_set，严禁改动列表外任何文件）',
      '',
      ...writeSetList.map((p) => `- \`${p}\``),
    );
  }

  lines.push('', '## 任务说明与上下文', '', String(prompt || '').trim());

  if (String(acceptance || '').trim()) {
    lines.push('', '## 验收标准（Acceptance Criteria）', '', String(acceptance).trim());
  }

  if (String(constraints || '').trim()) {
    lines.push('', '## 硬约束与不做清单（Non-Goals）', '', String(constraints).trim());
  }

  if (Array.isArray(shards) && shards.length > 0) {
    lines.push(
      '',
      '## 结构化分片清单（分档并发生产契约）',
      '',
      '```json',
      JSON.stringify(
        {
          producer_policy: effectiveProducerPolicy,
          max_parallelism: effectiveParallelism,
          ...(retryIdsList.length > 0 ? { retry_shard_ids: retryIdsList } : {}),
          shards,
        },
        null,
        2,
      ),
      '```',
    );
  } else if (String(fanout || '').trim()) {
    lines.push('', '## 并发执行建议（分档扇出分片）', '', String(fanout).trim());
  }

  if (retryIdsList.length > 0 && prevReplyRel) {
    lines.push(
      '',
      '## 增量返工、全量写回契约（严禁丢失首轮已通过分片）',
      '',
      `- 上一轮完整回执路径：\`${prevReplyRel}\`${previousReplySha256 ? `（校验摘要 \`sha256=${previousReplySha256}\`）` : ''}`,
      `- 本轮仅需重跑失败分片：${retryIdsList.map((id) => `\`${id}\``).join(', ')}。`,
      '- **全量合并写回铁律**：其余已在上一轮通过的分片**必须原样保留其全部交付块与 `agy-provenance` 记录**，与本轮修复后的失败分片一并合并写入本轮新的 `reply_file`。严禁只回传失败分片导致本地 `patch apply` 丢片。',
    );
  }

  const effectiveContract = String(outputFormat || '').trim() || getDefaultOutputContract(normalizedKind);
  lines.push('', '## 交付格式契约（Output Contract）', '', effectiveContract);

  if (String(inlinedContext || '').trim()) {
    lines.push('', '## 随附上下文切片（Context Pack）', '', String(inlinedContext).trim());
  }

  const allowedModelsDisplay = ALLOWED_PRODUCER_MODELS.map(formatProducerModelLabel).join(' / ');
  const roleLayerRules = controlledPolicy
    ? [
        `1. **强制主/子代理分层与模型白名单（\`producer_policy: ${effectiveProducerPolicy}\`）**：`,
        '   - **`dot` 主代理**仅担任「拆单调度、附件完整性核验、并发波次编排、写回前预检与合流器」；**严禁 `dot` 主代理代写实质代码、补丁、测试、深度审查或调研正文**。',
        `   - **生产子代理白名单**：仅允许 **${allowedModelsDisplay}**（\`${ALLOWED_PRODUCER_MODELS.join('`, `')}\`）。本单偏好链：**${policyChainText}**。**严禁**使用 \`GPT-6.1 Terra\`、6.0 / 5.x / \`Luna\`、不指定模型（默认子代理）或静默降级。`,
        `   - **有界并发与波次调度**：单波默认并发 \`${DEFAULT_PARALLELISM}\` 路、硬顶 \`${MAX_PARALLELISM}\` 路，实际并发取 \`min(请求值, 策略上限, 当前可用槽位)\`；分片含正整数 \`wave\` 时按波次顺序推进；子代理完成后及时回收槽位，并控制整单总等待时间。`,
        '   - **错误分类解耦与同单熔断**：',
        '     - 模型永久不支持/拒启：本单立即熔断该型号并按链切换下一白名单型号，后续分片复用同单熔断记录，无需重复试错；',
        '     - 超时 / 供应商限流：有限退避重试（最多 2 次）后仍失败再切链；',
        '     - **`agent thread limit reached`（线程槽位满）**：仅等待在途子代理释放槽位后用**原模型补投**，**绝不消耗模型降级次数**；',
        '     - 附件缺失或摘要不符：短暂有界重查后仍缺失则返回 `status: blocked` + `blocked_reason: input_incomplete`；',
        '     - 白名单模型链全部耗尽：返回 `status: blocked` + `blocked_reason: producer_unavailable`。',
        '   - **写回前云端预检（与本地门禁同语义）**：仅在持有完整对应源码时，写回前核验 `CRLF/LF` 换行归一、`FILE_EDIT` 锚点全局唯一（含重叠匹配计数）、同文件编辑区间不重叠、不混用 `FILE_EDIT`/`FILE_WRITE`、路径在授权 `write_set` 内、业务 JSON 严格可 `JSON.parse`；若仅持有截断切片，标明未验证交本地裁定。',
        '   - **隔离红线**：多路 `patch` 必须遵守单文件归属单分片（跨波次亦互斥）；全程严禁直接修改本地工作区代码或触发本机 `codex` CLI。',
      ]
    : [
        `1. **优先并发扇出执行**：遇到多模块、多文件或多维度任务时，鼓励并发调起白名单子代理（${allowedModelsDisplay}）并行处理并汇总；全程严禁直接修改本地工作区代码或触发本机 \`codex\` CLI。`,
      ];

  const provenanceRequirement = controlledPolicy
    ? [
        '4. 严格对照上方的「验收标准」「硬约束」「授权写入集合」与「交付格式契约」输出完整交付物；无需重跑本地耗时构建。**回执末尾必须且只能包含一个机器可读 ```` ```agy-provenance ```` 区块**（禁止重复区块、禁止重复 `shard_id`，无分片任务使用单条 `shard_id: "main"`，字段顺序与降级依据须真实一致）：',
        '',
        '````markdown',
        '```agy-provenance',
        '{',
        `  "schema_version": ${CURRENT_PROTOCOL_VERSION},`,
        '  "shards": [',
        '    {',
        '      "shard_id": "S1",',
        '      "producer_model": "gpt-6.2-astra",',
        '      "fallback_used": false,',
        '      "attempts": [{"model": "gpt-6.2-astra", "result": "success"}],',
        '      "attachment_ids": ["A001"],',
        '      "files": ["src/example.mjs"]',
        '    }',
        '  ]',
        '}',
        '```',
        '````',
      ]
    : [
        '4. 严格对照上方的「验收标准」「硬约束」「授权写入集合」与「交付格式契约」输出完整交付物；无需重跑本地耗时构建。回执中须简明列出每个分片的 `shard_id`、`producer_model`、消费的附件 ID 与未验证盲区。',
      ];

  lines.push(
    '',
    '## 执行与回传要求（写回后本地 Agy 将自动机检并唤醒继续工作）',
    '',
    ...roleLayerRules,
    '2. **唯一对接方铁律（严禁向人类弹窗请示）**：`Agy` 是所有 `[Agy-Handoff]` 外派任务的唯一对接方。**严禁 `dot` 绕过 `reply_file` 在聊天端直接向人类发消息提问、索要确认或弹出选项按钮**；所有成果、缺口、阻塞原因与待确认项都必须写入下方指定的 `reply_file`，由 Sidecar 自动唤醒 `Agy` 处理。',
    '3. **契约缺口 / 规格不明（`spec_ambiguous`）处理规则**：',
    '   - **可按保守安全口径先完成主体交付**：直接输出完整交付物写入 `reply_file`（`status: done`、`verdict: needs_review`、`decision_owner: runner`），在报告中明确列出缺口、保守假设与建议，唤醒 `Agy` 自行补齐或收尾；',
    '   - **确实卡死无法继续**：直接写入 `reply_file`（`status: blocked`、`verdict: blocked`、`blocked_reason: spec_ambiguous`、`decision_owner: runner`），逐条列明缺失字段、待确认项与所需补充文件，由 Sidecar 自动唤醒 `Agy` 补充契约并发起下一轮重派；',
    '   - **人工拍板边界**：仅当涉及不可逆操作、费用、账号/凭据授权或业务产品拍板等必须人工决定的事项时，才允许在 `reply_file` 中标 `decision_owner: user` 交回 `Agy`，由 `Agy` 统一向用户请示。',
    ...provenanceRequirement,
    `5. 完成后将结构化 Markdown 报告写入 \`${replyRel}\`，顶部附标准 frontmatter：`,
    '',
    '```yaml',
    '---',
    `handoff_id: ${handoffId}`,
    `task_id: ${handoffId}-review-r${round}`,
    `stage: ${replyStage}`,
    `round: ${round}`,
    'status: done                 # done | blocked',
    `verdict: ${defaultVerdict}   # 阻塞时写 blocked`,
    'decision_owner: none         # none | runner（Agy 可自行补齐/重派）| user（仅限不可逆/费用/授权）',
    '# blocked_reason: spec_ambiguous  # 仅 status: blocked 时必填（input_incomplete | producer_unavailable | spec_ambiguous）',
    `actual_runner: ${worker || 'dot'}`,
    'mode: read-only',
    '---',
    '```',
    '',
    '正文建议保留 5 节：`## 1. 完成了什么 / 核心发现`、`## 2. 怎么验证的（命令与结果）`、`## 3. 哪些没验证（边界与盲区）`、`## 4. 产物位置`、`## 5. 需要谁决定 / 下一步建议`。',
    '写回完成后，本地 Sidecar 会自动执行确定性溯源、格式、写集、基线与锚点机检；通过后立即唤醒原 Antigravity 会话安全落盘并实测。',
    '',
  );

  return lines.join('\n');
}
