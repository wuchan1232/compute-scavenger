import fs from 'node:fs';
import path from 'node:path';
import { createStateStore } from './state.mjs';
import { computeBridgeStats, formatNumber, renderDotStatsMarkdown } from './stats.mjs';

function stripBom(text) {
  return typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
}

function normalizePathKey(p) {
  return p ? path.resolve(p).toLowerCase() : '';
}

function writeFileAtomic(fsImpl, targetPath, content) {
  const dir = path.dirname(targetPath);
  fsImpl.mkdirSync(dir, { recursive: true });
  if (typeof fsImpl.renameSync === 'function') {
    const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`);
    fsImpl.writeFileSync(tmpPath, content, 'utf8');
    fsImpl.renameSync(tmpPath, targetPath);
    return;
  }
  fsImpl.writeFileSync(targetPath, content, 'utf8');
}

function writeIfMissing(fsImpl, targetPath, content) {
  if (!fsImpl.existsSync(targetPath)) {
    fsImpl.writeFileSync(targetPath, content, 'utf8');
  }
}

function buildHubAgentGuide(hubWorkspace, defaultWorkspaceRoot, handoffRoot) {
  return [
    '# 任务发派区（Agy Bridge Dispatch Hub）',
    '',
    '你是负责统一思考、项目匹配与任务派发的**总控调度会话**。',
    '',
    '## 核心边界',
    '- **只思考与拆解派单，不直接修改其他业务项目源码**，以保持本中枢上下文轻量、长期可用。',
    `- **禁止向发派区自身（\`${hubWorkspace}\`）再次 \`dispatch\`**，避免无限自循环。`,
    '',
    '## 每次接到新任务时的标准流程',
    `1. 读取本目录下的 [CONTEXT.md](./CONTEXT.md)（长期备忘与路由约定）、[PROJECTS.md](./PROJECTS.md)（\`${defaultWorkspaceRoot}\` 现有项目列表）和 [STATUS.md](./STATUS.md)（任务账本快照）。`,
    '2. 若任务附带 Google Doc（`_inbox/*.gdoc`），先使用 `gdrive readonly search` 与 `gdocs readonly pull` 拉取完整内容，查看 YAML frontmatter 是否已指定 `workspace` 或 `project`。',
    `3. 思考判断目标归属：匹配 \`${defaultWorkspaceRoot}\` 下已有项目目录；若属全新独立项目，可先新建目录并补记到 \`CONTEXT.md\`。`,
    '4. 使用以下 CLI（或 `agy_dispatch` MCP 工具）派发给下游独立工作会话执行：',
    '   ```cmd',
    '   agy-bridge dispatch -w "<目标项目绝对路径>" --handoff --source "<来源>" -t "<任务标题>" --prompt "<清晰需求与上下文>"',
    '   ```',
    `5. **写回本轮发派回执**：向本次任务提示词给定的 \`Feedback Path\`（位于 \`${handoffRoot}\`）写入简短 Markdown（\`status: done\`），列明决策依据、目标工作区、下游 \`task_id\` 与 \`conversationId\`；如有长期跨项目信息变化，顺手更新 \`CONTEXT.md\`。`,
    '',
  ].join('\n');
}

function buildDefaultContextMarkdown(hubWorkspace, defaultWorkspaceRoot, handoffRoot) {
  return [
    '# 任务发派区全局备忘录（CONTEXT.md）',
    '',
    '> 此文件由人、Grok Bot、Gemini 或发派区会话共同维护，`agy-bridge` 不会覆盖已有内容。',
    '> 你可以在这里注明当前正在主攻的项目、别名映射（例如某个中文名对应哪个目录）、特殊规则与交接备注。',
    '',
    '## 工作区基准路径',
    `- **发派区目录**：\`${hubWorkspace}\``,
    `- **本地项目根目录**：\`${defaultWorkspaceRoot}\``,
    `- **云盘交接根目录**：\`${handoffRoot}\``,
    '',
    '## 项目路由与别名补充',
    '- （按需补充：例如 `DemoApp -> C:\\workspace\\demo-app`）',
    '',
    '## 当前重点与待办备忘',
    '- 无。',
    '',
  ].join('\n');
}

function extractProjectSummary(projectDir, fsImpl) {
  const pkgPath = path.join(projectDir, 'package.json');
  if (fsImpl.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(stripBom(fsImpl.readFileSync(pkgPath, 'utf8')));
      if (typeof pkg?.description === 'string' && pkg.description.trim()) {
        const cleanDesc = pkg.description
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleanDesc) {
          return cleanDesc.slice(0, 120);
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  for (const docName of ['README.md', 'AGENTS.md', 'GEMINI.md']) {
    const docPath = path.join(projectDir, docName);
    if (!fsImpl.existsSync(docPath)) {
      continue;
    }
    try {
      const raw = stripBom(fsImpl.readFileSync(docPath, 'utf8'));
      const line = raw
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/^#+\s*/, ''))
        .find((l) => l && !l.startsWith('---') && !l.startsWith('>') && !l.startsWith('<') && !l.startsWith('!['))
        ?.replace(/\s+/g, ' ');
      if (line) {
        return line.slice(0, 120);
      }
    } catch {
      // Ignore unreadable docs
    }
  }
  return '';
}

/**
 * Return the path to the Dispatch Hub state file (`hub.json`) inside stateDir.
 * @param {string} stateDir
 */
export function getHubInfoPath(stateDir) {
  return path.join(path.resolve(stateDir), 'hub.json');
}

/**
 * Read active Dispatch Hub metadata (`conversationId`, `hubWorkspace`, `updatedAt`).
 * @param {string} stateDir
 * @param {object} [fsImpl]
 */
export function readHubState(stateDir, fsImpl = fs) {
  const hubFile = getHubInfoPath(stateDir);
  if (!fsImpl.existsSync(hubFile)) {
    return { conversationId: '', hubWorkspace: '', updatedAt: '' };
  }
  try {
    const parsed = JSON.parse(stripBom(fsImpl.readFileSync(hubFile, 'utf8')));
    return {
      conversationId: typeof parsed?.conversationId === 'string' ? parsed.conversationId.trim() : '',
      hubWorkspace: typeof parsed?.hubWorkspace === 'string' ? parsed.hubWorkspace.trim() : '',
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return { conversationId: '', hubWorkspace: '', updatedAt: '' };
  }
}

/**
 * Persist Dispatch Hub metadata atomically into `hub.json`.
 * @param {string} stateDir
 * @param {object} patch
 * @param {object} [fsImpl]
 */
export function saveHubState(stateDir, patch = {}, fsImpl = fs) {
  const current = readHubState(stateDir, fsImpl);
  const next = {
    conversationId:
      typeof patch.conversationId === 'string' ? patch.conversationId.trim() : current.conversationId,
    hubWorkspace:
      typeof patch.hubWorkspace === 'string' ? patch.hubWorkspace.trim() : current.hubWorkspace,
    updatedAt: patch.updatedAt || new Date().toISOString(),
  };
  writeFileAtomic(fsImpl, getHubInfoPath(stateDir), JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * Pin an existing Antigravity conversation ID as the Dispatch Hub chat.
 * @param {string} stateDir
 * @param {string} conversationId
 * @param {object} [opts]
 */
export function setHubConversationId(stateDir, conversationId, opts = {}) {
  const trimmed = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!trimmed) {
    throw new Error('setHubConversationId requires a non-empty conversationId');
  }
  const fsImpl = opts.fs ?? fs;
  return saveHubState(
    stateDir,
    {
      conversationId: trimmed,
      ...(opts.hubWorkspace ? { hubWorkspace: opts.hubWorkspace } : {}),
    },
    fsImpl,
  );
}

/**
 * Clear the pinned Dispatch Hub conversation ID so the next Hub dispatch starts a fresh chat.
 * @param {string} stateDir
 * @param {object} [opts]
 */
export function resetHubConversationId(stateDir, opts = {}) {
  const fsImpl = opts.fs ?? fs;
  return saveHubState(
    stateDir,
    {
      conversationId: '',
      ...(opts.hubWorkspace ? { hubWorkspace: opts.hubWorkspace } : {}),
    },
    fsImpl,
  );
}

/**
 * Discover existing project directories under defaultWorkspaceRoot, excluding the Dispatch Hub itself.
 * @param {string} defaultWorkspaceRoot
 * @param {string} [hubWorkspace]
 * @param {object} [fsImpl]
 */
export function scanWorkspaceProjects(defaultWorkspaceRoot, hubWorkspace = '', fsImpl = fs) {
  if (!defaultWorkspaceRoot || !fsImpl.existsSync(defaultWorkspaceRoot)) {
    return [];
  }
  const rootPath = path.resolve(defaultWorkspaceRoot);
  const hubKey = normalizePathKey(hubWorkspace);
  let entries;
  try {
    entries = fsImpl.readdirSync(rootPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const projects = [];
  for (const entry of entries) {
    if (!entry?.name || entry.name.startsWith('.') || entry.name.startsWith('_') || entry.name === 'node_modules') {
      continue;
    }
    const dirPath = path.join(rootPath, entry.name);
    if (hubKey && normalizePathKey(dirPath) === hubKey) {
      continue;
    }
    let isDir = Boolean(entry.isDirectory?.());
    let updatedAt = '';
    try {
      const st = fsImpl.statSync(dirPath);
      if (!isDir) {
        isDir = st.isDirectory();
      }
      updatedAt = st.mtime ? st.mtime.toISOString() : '';
    } catch {
      continue;
    }
    if (!isDir) {
      continue;
    }
    projects.push({
      name: entry.name,
      path: dirPath,
      hasGit: fsImpl.existsSync(path.join(dirPath, '.git')),
      hasAgents: fsImpl.existsSync(path.join(dirPath, 'AGENTS.md')),
      hasGemini: fsImpl.existsSync(path.join(dirPath, 'GEMINI.md')),
      summary: extractProjectSummary(dirPath, fsImpl),
      updatedAt,
    });
  }

  projects.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  return projects;
}

function renderProjectsMarkdown(projects, defaultWorkspaceRoot, syncedAt) {
  const lines = [
    '# 本地项目索引（PROJECTS.md）',
    '',
    `> 自动扫描根目录：\`${defaultWorkspaceRoot}\`（更新时间：\`${syncedAt}\`，共 ${projects.length} 个项目）`,
    '',
    '| 项目目录 | 绝对路径 | 标识 | 简介摘要 |',
    '| :--- | :--- | :--- | :--- |',
  ];
  if (projects.length === 0) {
    lines.push('| （暂无项目） | - | - | 可在根目录下直接新建子目录 |');
  } else {
    for (const p of projects) {
      const tags = [
        p.hasGit ? 'git' : '',
        p.hasAgents ? 'AGENTS' : '',
        p.hasGemini ? 'GEMINI' : '',
      ]
        .filter(Boolean)
        .join(', ') || '-';
      const safeSummary = (p.summary || '-').replace(/\|/g, '\\|');
      lines.push(`| ${p.name} | \`${p.path}\` | ${tags} | ${safeSummary} |`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function renderStatusMarkdown(hubState, stateData, syncedAt, report7d = null) {
  const chains = stateData?.chains || {};
  const tasks = Object.values(stateData?.tasks || {}).sort((a, b) =>
    String(b?.updated_at || '').localeCompare(String(a?.updated_at || '')),
  );
  const counts = { total: tasks.length, running: 0, done: 0, blocked: 0, failed: 0 };
  for (const t of tasks) {
    if (Object.hasOwn(counts, t.status)) {
      counts[t.status] += 1;
    }
  }

  const ov7 = report7d?.overview;
  const dotQuickLine = ov7
    ? `- **dot 省额快览（近 7 天）**：外派 ${ov7.total_delegations} 单（patch 落盘 ${ov7.patch_applied}/${ov7.patch_total}） | 落盘 ${ov7.total_files_applied} 文件次（+${formatNumber(ov7.total_lines_added)} / -${formatNumber(ov7.total_lines_deleted)} 行） | 估算省出 ~${formatNumber(ov7.total_est_output_tokens)} tokens（详情见 \`DOT-STATS.md\`）`
    : '';

  const lines = [
    '# 发派区与任务状态快照（STATUS.md）',
    '',
    `> 自动刷新时间：\`${syncedAt}\``,
    '',
    '## 中枢会话状态',
    `- **固定中枢 Conversation ID**：${hubState.conversationId ? `\`${hubState.conversationId}\`` : '（尚未创建，将在下次任务拉起时自动生成并固定）'}`,
    `- **任务统计**：总计 ${counts.total} | 运行中 ${counts.running} | 已完成 ${counts.done} | 阻塞 ${counts.blocked} | 失败 ${counts.failed}`,
    ...(dotQuickLine ? [dotQuickLine] : []),
    '',
    '## 最近任务（最多显示 15 条）',
    '| Task ID | 状态 | 项目 | 工作区 | 会话 ID |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];

  const recent = tasks.slice(0, 15);
  if (recent.length === 0) {
    lines.push('| （暂无任务） | - | - | - | - |');
  } else {
    for (const t of recent) {
      const chainFallback = chains[t.task_id] || null;
      const projectVal = t.project || chainFallback?.project || '-';
      const workspaceVal = t.workspace || chainFallback?.workspace || '-';
      const convVal =
        t.conversation_id ||
        chainFallback?.conversation_id ||
        chainFallback?.external_callback?.target_conversation_id ||
        '-';
      lines.push(
        `| \`${t.task_id || '-'}\` | \`${t.status || '-'}\` | ${projectVal} | \`${workspaceVal}\` | \`${convVal}\` |`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Initialize missing Hub templates (AGENTS.md, GEMINI.md, CONTEXT.md) and refresh
 * PROJECTS.md, STATUS.md, and DOT-STATS.md inside the Dispatch Hub workspace.
 * @param {{ hubWorkspace: string, defaultWorkspaceRoot: string, stateDir: string, handoffRoot: string, store?: object, fsImpl?: object, includeGit?: boolean }} opts
 */
export function syncHubWorkspaceDocs({
  hubWorkspace,
  defaultWorkspaceRoot,
  stateDir,
  handoffRoot,
  store,
  fsImpl = fs,
  includeGit = fsImpl === fs,
}) {
  const resolvedHub = path.resolve(hubWorkspace);
  const resolvedRoot = path.resolve(defaultWorkspaceRoot);
  fsImpl.mkdirSync(resolvedHub, { recursive: true });

  const guide = buildHubAgentGuide(resolvedHub, resolvedRoot, handoffRoot);
  writeIfMissing(fsImpl, path.join(resolvedHub, 'AGENTS.md'), guide);
  writeIfMissing(fsImpl, path.join(resolvedHub, 'GEMINI.md'), guide);
  writeIfMissing(
    fsImpl,
    path.join(resolvedHub, 'CONTEXT.md'),
    buildDefaultContextMarkdown(resolvedHub, resolvedRoot, handoffRoot),
  );

  const syncedAt = new Date().toISOString();
  const projects = scanWorkspaceProjects(resolvedRoot, resolvedHub, fsImpl);
  const hubState = readHubState(stateDir, fsImpl);
  const activeStore = store ?? createStateStore(stateDir);
  const stateData = activeStore.load();

  const reportAll = computeBridgeStats({
    stateData,
    days: 'all',
    limit: 20,
    includeGit,
    fs: fsImpl,
  });
  const report7d = computeBridgeStats({
    stateData,
    days: 7,
    limit: 10,
    includeGit: false,
    fs: fsImpl,
  });

  writeFileAtomic(
    fsImpl,
    path.join(resolvedHub, 'PROJECTS.md'),
    renderProjectsMarkdown(projects, resolvedRoot, syncedAt),
  );
  writeFileAtomic(
    fsImpl,
    path.join(resolvedHub, 'STATUS.md'),
    renderStatusMarkdown(hubState, stateData, syncedAt, report7d),
  );
  writeFileAtomic(
    fsImpl,
    path.join(resolvedHub, 'DOT-STATS.md'),
    renderDotStatsMarkdown(reportAll, report7d, syncedAt),
  );

  return {
    hubWorkspace: resolvedHub,
    projects,
    hubState,
    syncedAt,
    dotStats: reportAll.overview,
  };
}

/**
 * Wrap an unrouted request body with Dispatch Hub triage instructions and known project names.
 */
export function buildHubTriageBody({
  body,
  projects = [],
  hubWorkspace,
  defaultWorkspaceRoot,
  taskOriginNote = '',
}) {
  const projectListText =
    projects.length > 0
      ? projects.map((p) => `- ${p.name} (\`${p.path}\`)`).join('\n')
      : '- （当前未发现子目录，请按需在根目录下新建）';

  return [
    '你当前处于**任务发派区（Dispatch Hub）**，请先完成思考分析再把实际执行工作派发到具体项目：',
    `1. 先阅读本工作区 \`${hubWorkspace}\\CONTEXT.md\`、\`PROJECTS.md\` 与 \`STATUS.md\`。`,
    taskOriginNote ? `2. 任务来源说明：${taskOriginNote}` : '2. 根据下方任务内容判断归属项目与拆解方案。',
    '3. 当前根目录可用项目列表：',
    projectListText,
    `4. 决定好目标项目目录后（若不存在可在 \`${defaultWorkspaceRoot}\` 下新建，**禁止派发回 \`${hubWorkspace}\`**），调用以下命令或 \`agy_dispatch\` MCP 另起干净的独立会话执行：`,
    '   `agy-bridge dispatch -w "<目标项目绝对路径>" --handoff -t "<标题>" --prompt "<完整任务说明>"`',
    '5. 若长远路由或项目说明有补充，请顺手更新 `CONTEXT.md`；最后务必向本次 `Feedback Path` 写入发派报告（`status: done`，附选定目录、下游 `task_id` 与 `conversationId`）。',
    '',
    '--- 待分拣任务内容 ---',
    String(body ?? '').trim(),
  ].join('\n');
}
