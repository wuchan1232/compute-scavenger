import { execFileSync as defaultExecFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parsePatchDeliverables } from './verifier.mjs';

const IGNORED_GIT_PATH_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|node_modules\/|dist\/|build\/|\.next\/|__pycache__\/|.*\.min\.(?:js|css|mjs|cjs)|.*\.map)$/i;

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g;

/**
 * Lightweight deterministic token estimator for mixed CJK + code/English text.
 * Always presented as an estimate, never billed token ground truth.
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text = '') {
  const s = String(text ?? '');
  if (!s) {
    return 0;
  }
  const cjkMatches = s.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, s.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount * 0.7 + otherCount * 0.25));
}

/**
 * Format duration in seconds into a compact Chinese-friendly label.
 * @param {number|null|undefined} sec
 * @returns {string}
 */
export function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) {
    return '-';
  }
  const rounded = Math.round(sec);
  if (rounded < 60) {
    return `${rounded}s`;
  }
  const mins = Math.floor(rounded / 60);
  const remSec = rounded % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

/**
 * Format integer with thousands separators.
 * @param {number} n
 * @returns {string}
 */
export function formatNumber(n) {
  if (!Number.isFinite(n)) {
    return '0';
  }
  return Math.round(n).toLocaleString('en-US');
}

function normalizeRelFile(filePath) {
  return String(filePath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

function parseIsoMs(iso) {
  if (!iso) {
    return null;
  }
  const ms = Date.parse(String(iso));
  return Number.isFinite(ms) ? ms : null;
}

function computeDurationSec(startIso, endIso) {
  const start = parseIsoMs(startIso);
  const end = parseIsoMs(endIso);
  if (start === null || end === null || end < start) {
    return null;
  }
  const sec = (end - start) / 1000;
  // Ignore absurd clock skew (> 7 days)
  if (sec > 7 * 86400) {
    return null;
  }
  return Math.round(sec);
}

/**
 * Compute reply_metrics from raw reply markdown and request/delivery timestamps.
 * @param {{ rawText?: string, requestedAt?: string, deliveredAt?: string }} opts
 */
export function buildReplyMetrics({ rawText = '', requestedAt = '', deliveredAt = '' } = {}) {
  const text = String(rawText ?? '');
  const bytes = Buffer.byteLength(text, 'utf8');
  const durationSec = computeDurationSec(requestedAt, deliveredAt);
  return {
    reply_bytes: bytes,
    reply_chars: text.length,
    est_output_tokens: estimateTokens(text),
    ...(durationSec !== null ? { duration_sec: durationSec } : {}),
  };
}

function countNonEmptyLines(text = '') {
  const norm = String(text ?? '').replace(/\r\n/g, '\n');
  if (!norm) {
    return 0;
  }
  const lines = norm.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.length;
}

/**
 * Backfill apply_metrics / reply_metrics for historical chains that predate metric persistence.
 * Pure read-only: never mutates state.json.
 * @param {object} chain
 * @param {{ fs?: object }} [deps]
 */
export function resolveChainMetrics(chain = {}, deps = {}) {
  const fsImpl = deps.fs ?? fs;
  const cb = chain?.external_callback || {};
  const kind = String(cb.kind || 'review').trim().toLowerCase();
  const isApplied = cb.delivery_state === 'applied';

  let replyMetrics = cb.reply_metrics && typeof cb.reply_metrics === 'object' ? { ...cb.reply_metrics } : null;
  let applyMetrics = cb.apply_metrics && typeof cb.apply_metrics === 'object' ? { ...cb.apply_metrics } : null;
  let rawReplyText = null;
  let backfilled = false;

  const tryReadReply = () => {
    if (rawReplyText !== null) {
      return rawReplyText;
    }
    const replyPath = String(cb.expected_reply_path || '').trim();
    if (!replyPath) {
      rawReplyText = '';
      return rawReplyText;
    }
    try {
      if (fsImpl.existsSync(replyPath)) {
        rawReplyText = String(fsImpl.readFileSync(replyPath, 'utf8') ?? '');
      } else {
        rawReplyText = '';
      }
    } catch {
      rawReplyText = '';
    }
    return rawReplyText;
  };

  if (!replyMetrics) {
    const raw = tryReadReply();
    const durationSec = computeDurationSec(
      cb.requested_at || chain.created_at,
      cb.delivered_at || chain.completed_at || chain.updated_at,
    );
    if (raw) {
      replyMetrics = buildReplyMetrics({
        rawText: raw,
        requestedAt: cb.requested_at || chain.created_at,
        deliveredAt: cb.delivered_at || chain.completed_at || chain.updated_at,
      });
      backfilled = true;
    } else if (durationSec !== null) {
      replyMetrics = {
        reply_bytes: 0,
        reply_chars: 0,
        est_output_tokens: 0,
        duration_sec: durationSec,
      };
      backfilled = true;
    }
  } else if (!Number.isFinite(replyMetrics.duration_sec)) {
    const durationSec = computeDurationSec(
      cb.requested_at || chain.created_at,
      cb.delivered_at || chain.completed_at || chain.updated_at,
    );
    if (durationSec !== null) {
      replyMetrics.duration_sec = durationSec;
    }
  }

  if (!applyMetrics && kind === 'patch' && isApplied) {
    const raw = tryReadReply();
    if (raw) {
      const parsed = parsePatchDeliverables(raw);
      const fileMap = new Map();
      let linesAdded = 0;
      let linesDeleted = 0;
      let bytesWritten = 0;

      for (const edit of parsed.edits) {
        const rel = normalizeRelFile(edit.path);
        const key = rel.toLowerCase();
        const delL = countNonEmptyLines(edit.search);
        const addL = countNonEmptyLines(edit.replace);
        const bytes = Buffer.byteLength(edit.replace || '', 'utf8');
        linesAdded += addL;
        linesDeleted += delL;
        bytesWritten += bytes;
        const prev = fileMap.get(key) || {
          path: rel,
          kind: 'edit',
          existed: true,
          added_lines: 0,
          deleted_lines: 0,
          delta_lines: 0,
          bytes_written: 0,
        };
        prev.added_lines += addL;
        prev.deleted_lines += delL;
        prev.delta_lines = prev.added_lines - prev.deleted_lines;
        prev.bytes_written += bytes;
        fileMap.set(key, prev);
      }

      for (const write of parsed.writes) {
        const rel = normalizeRelFile(write.path);
        const key = rel.toLowerCase();
        if (fileMap.has(key)) {
          continue;
        }
        const addL = countNonEmptyLines(write.content);
        const bytes = Buffer.byteLength(write.content || '', 'utf8');
        linesAdded += addL;
        bytesWritten += bytes;
        fileMap.set(key, {
          path: rel,
          kind: 'write',
          existed: false,
          added_lines: addL,
          deleted_lines: 0,
          delta_lines: addL,
          bytes_written: bytes,
        });
      }

      if (fileMap.size > 0) {
        const files = [...fileMap.values()];
        const filesCreated = files.filter((f) => f.kind === 'write' && !f.existed).length;
        const filesEdited = files.length - filesCreated;
        applyMetrics = {
          files_applied: files.length,
          files_created: filesCreated,
          files_edited: filesEdited,
          edit_blocks: parsed.edits.length + parsed.writes.length,
          lines_added: linesAdded,
          lines_deleted: linesDeleted,
          net_lines: linesAdded - linesDeleted,
          bytes_written: bytesWritten,
          files,
          estimated_from_reply: true,
        };
        backfilled = true;
      }
    }

    // Fallback when reply file was pruned: derive file list from write_set
    if (!applyMetrics && Array.isArray(cb.write_set) && cb.write_set.length > 0) {
      const files = cb.write_set.map((p) => ({
        path: normalizeRelFile(p),
        kind: 'unknown',
        existed: true,
        added_lines: 0,
        deleted_lines: 0,
        delta_lines: 0,
        bytes_written: 0,
      }));
      applyMetrics = {
        files_applied: files.length,
        files_created: 0,
        files_edited: files.length,
        edit_blocks: 0,
        lines_added: 0,
        lines_deleted: 0,
        net_lines: 0,
        bytes_written: 0,
        files,
        estimated_from_write_set: true,
      };
      backfilled = true;
    }
  }

  const estOutputTokens =
    Number(replyMetrics?.est_output_tokens || 0) ||
    Number(applyMetrics?.est_output_tokens || 0) ||
    (applyMetrics?.bytes_written ? Math.ceil(applyMetrics.bytes_written / 3.5) : 0);

  const durationSec = Number.isFinite(replyMetrics?.duration_sec)
    ? replyMetrics.duration_sec
    : computeDurationSec(
        cb.requested_at || chain.created_at,
        cb.delivered_at || cb.applied_at || chain.completed_at || chain.updated_at,
      );

  return {
    applyMetrics,
    replyMetrics,
    estOutputTokens,
    durationSec,
    backfilled,
  };
}

/**
 * Format a compact single-line summary of external worker delivery metrics
 * suitable for CLI patch-apply output, 30-second summary cards, and tables.
 * @param {object} chain
 * @param {{ fs?: object }} [deps]
 * @returns {string}
 */
export function formatExternalMetricsLine(chain = {}, deps = {}) {
  const cb = chain?.external_callback;
  if (!cb) {
    return '';
  }
  const { applyMetrics, replyMetrics, estOutputTokens, durationSec } = resolveChainMetrics(chain, deps);
  const parts = [];

  if (applyMetrics && applyMetrics.files_applied > 0) {
    const breakdown = [];
    if (applyMetrics.files_created > 0) {
      breakdown.push(`新建 ${applyMetrics.files_created}`);
    }
    if (applyMetrics.files_edited > 0) {
      breakdown.push(`修改 ${applyMetrics.files_edited}`);
    }
    const detail = breakdown.length ? `（${breakdown.join(' / ')}）` : '';
    parts.push(`${applyMetrics.files_applied} 文件${detail}`);
    if (applyMetrics.lines_added > 0 || applyMetrics.lines_deleted > 0) {
      const approx = applyMetrics.estimated_from_reply ? '~' : '';
      parts.push(`${approx}+${formatNumber(applyMetrics.lines_added)} / -${formatNumber(applyMetrics.lines_deleted)} 行`);
    }
  } else if (replyMetrics && replyMetrics.reply_bytes > 0) {
    const kb = (replyMetrics.reply_bytes / 1024).toFixed(1);
    parts.push(`回执 ${kb} KB（${formatNumber(replyMetrics.reply_chars)} 字）`);
  }

  if (estOutputTokens > 0) {
    parts.push(`估算省出 ~${formatNumber(estOutputTokens)} tokens`);
  }
  if (durationSec !== null) {
    parts.push(`耗时 ${formatDuration(durationSec)}`);
  }

  return parts.join(' | ');
}

function isIgnoredGitPath(relPath) {
  return IGNORED_GIT_PATH_RE.test(normalizeRelFile(relPath));
}

/**
 * Inspect git history for a workspace within the target window/ref range.
 * Silently returns `{ available: false }` if not a git repo or git fails.
 * @param {string} workspace
 * @param {{ sinceIso?: string, sinceRef?: string, dotAppliedFiles?: Set<string>, execFileSync?: Function, fs?: object }} [opts]
 */
export function collectGitWorkspaceStats(workspace, opts = {}) {
  const fsImpl = opts.fs ?? fs;
  const execImpl = opts.execFileSync ?? defaultExecFileSync;
  if (!workspace || !fsImpl.existsSync(workspace)) {
    return { available: false, reason: 'workspace_missing' };
  }

  const args = [
    '-C',
    workspace,
    'log',
    '--no-merges',
    '--numstat',
    '--format=__COMMIT__%H%x09%aI%x09%s',
  ];
  if (opts.sinceRef) {
    args.push(`${opts.sinceRef}..HEAD`);
  } else if (opts.sinceIso) {
    args.push(`--since=${opts.sinceIso}`);
  }

  let stdout = '';
  try {
    stdout = String(
      execImpl('git', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
        windowsHide: true,
      }) ?? '',
    );
  } catch (err) {
    return { available: false, reason: err?.message || 'git_failed' };
  }

  const commits = [];
  let current = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) {
      continue;
    }
    if (rawLine.startsWith('__COMMIT__')) {
      const [hash, dateIso, ...subjectParts] = rawLine.slice('__COMMIT__'.length).split('\t');
      current = {
        hash: String(hash || '').trim(),
        short_hash: String(hash || '').trim().slice(0, 7),
        date: String(dateIso || '').trim(),
        subject: subjectParts.join('\t').trim(),
        files: [],
        lines_added: 0,
        lines_deleted: 0,
      };
      commits.push(current);
      continue;
    }
    if (!current) {
      continue;
    }
    const parts = rawLine.split('\t');
    if (parts.length < 3) {
      continue;
    }
    const [addRaw, delRaw, ...fileParts] = parts;
    const rawFile = fileParts.join('\t').trim();
    // Handle git rename syntax like `a/{old => new}/b` or `old => new`
    const fileNorm = normalizeRelFile(
      rawFile.replace(/\{[^{}]*?=>\s*([^{}]*?)\}/g, '$1').replace(/^.*=>\s*/, ''),
    );
    if (!fileNorm || isIgnoredGitPath(fileNorm)) {
      continue;
    }
    const added = addRaw === '-' ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deleted = delRaw === '-' ? 0 : Number.parseInt(delRaw, 10) || 0;
    current.files.push(fileNorm);
    current.lines_added += added;
    current.lines_deleted += deleted;
  }

  const uniqueFiles = new Set();
  let totalLinesAdded = 0;
  let totalLinesDeleted = 0;
  const dotFilesLower = new Set(
    [...(opts.dotAppliedFiles || [])].map((f) => normalizeRelFile(f).toLowerCase()).filter(Boolean),
  );
  const suspectedLocalHeavyCommits = [];

  for (const commit of commits) {
    totalLinesAdded += commit.lines_added;
    totalLinesDeleted += commit.lines_deleted;
    for (const f of commit.files) {
      uniqueFiles.add(f.toLowerCase());
    }

    if (commit.files.length >= 3 && commit.lines_added >= 150) {
      const overlapCount = commit.files.filter((f) => dotFilesLower.has(f.toLowerCase())).length;
      const overlapRatio = commit.files.length > 0 ? overlapCount / commit.files.length : 0;
      if (overlapRatio < 0.3) {
        suspectedLocalHeavyCommits.push({
          short_hash: commit.short_hash,
          date: commit.date.slice(0, 10),
          files: commit.files.length,
          lines_added: commit.lines_added,
          lines_deleted: commit.lines_deleted,
          subject: commit.subject,
        });
      }
    }
  }

  return {
    available: true,
    total_commits: commits.length,
    total_files_touched: uniqueFiles.size,
    total_lines_added: totalLinesAdded,
    total_lines_deleted: totalLinesDeleted,
    suspected_local_heavy_commits: suspectedLocalHeavyCommits,
  };
}

function normalizeProjectGroupKey(projectName, workspace) {
  const ws = String(workspace || '').trim();
  if (ws) {
    return `ws:${path.resolve(ws).toLowerCase()}`;
  }
  const slug = String(projectName || '_unscoped')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  return `name:${slug || 'unscoped'}`;
}

function classifyProjectHealth(proj) {
  const hasPatch = proj.patch_total > 0;
  const hasUnapplied = proj.patch_unapplied > 0;
  const heavyLocalCount = proj.git?.suspected_local_heavy_commits?.length || 0;
  const lineShare = proj.line_share_pct;

  if (hasUnapplied || (hasPatch && (heavyLocalCount >= 2 || (lineShare !== null && lineShare < 25)))) {
    return { level: 'red', badge: '🔴 需关注', summary: '存在未落盘或主力代码未外派到位' };
  }
  if (!hasPatch && heavyLocalCount >= 2) {
    return { level: 'yellow', badge: '🟡 仅脑力外派', summary: '同期有多次本地大提交未走 dot patch' };
  }
  if (
    (hasPatch && lineShare !== null && lineShare < 50) ||
    proj.bounce_count > 0 ||
    proj.blocked_count > 0 ||
    heavyLocalCount === 1
  ) {
    return { level: 'yellow', badge: '🟡 待优化', summary: '分担率偏中或存在返工/疑漏派' };
  }
  if (hasPatch && proj.patch_applied > 0) {
    return { level: 'green', badge: '🟢 省到位', summary: '主力代码由 dot 落盘且无积压' };
  }
  return { level: 'blue', badge: '🔵 脑力分流', summary: '以调研/评审/起草外派为主' };
}

/**
 * Parse `--days` option (`7`, `30`, `all`, or positive number).
 * @param {string|number|undefined} raw
 * @returns {{ days: number|null, label: string }}
 */
export function normalizeWindowOption(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text || text === 'all' || text === '0') {
    return { days: null, label: '全部历史' };
  }
  const n = Number.parseInt(text, 10);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid --days value: "${raw}" (expected positive integer or "all")`);
  }
  return { days: n, label: `近 ${n} 天` };
}

/**
 * Aggregate delegation & quota-saving statistics from state.json + workspace git baselines.
 * @param {{
 *   stateData: object,
 *   project?: string,
 *   days?: string|number,
 *   since?: string,
 *   limit?: number,
 *   includeGit?: boolean,
 *   nowMs?: number,
 *   fs?: object,
 *   execFileSync?: Function,
 * }} opts
 */
export function computeBridgeStats({
  stateData = {},
  project = '',
  days = 'all',
  since = '',
  limit = 15,
  includeGit = true,
  nowMs = Date.now(),
  fs: fsImpl = fs,
  execFileSync: execImpl = defaultExecFileSync,
} = {}) {
  const windowOpt = normalizeWindowOption(days);
  const sinceRaw = String(since || '').trim();
  const isSinceIso = Boolean(sinceRaw && /^\d{4}-\d{2}-\d{2}/.test(sinceRaw));
  const sinceRef = sinceRaw && !isSinceIso ? sinceRaw : '';

  let cutoffMs = null;
  let sinceIso = '';
  if (isSinceIso) {
    const parsed = parseIsoMs(sinceRaw);
    if (parsed !== null) {
      cutoffMs = parsed;
      sinceIso = new Date(parsed).toISOString();
    }
  } else if (windowOpt.days !== null) {
    cutoffMs = nowMs - windowOpt.days * 86400 * 1000;
    sinceIso = new Date(cutoffMs).toISOString();
  }

  const projectFilter = String(project || '').trim().toLowerCase();
  const projectFilterSlug = projectFilter.replace(/[\s_-]+/g, '');
  const allChains = Object.values(stateData?.chains || {});
  const externalChains = allChains
    .filter((c) => c && c.external_callback && typeof c.external_callback === 'object')
    .filter((c) => {
      if (projectFilter) {
        const pName = String(c.project || '').trim().toLowerCase();
        const pSlug = pName.replace(/[\s_-]+/g, '');
        const wsBase = c.workspace ? path.basename(String(c.workspace)).toLowerCase() : '';
        const wsSlug = wsBase.replace(/[\s_-]+/g, '');
        if (
          pName !== projectFilter &&
          wsBase !== projectFilter &&
          pSlug !== projectFilterSlug &&
          wsSlug !== projectFilterSlug &&
          !pName.includes(projectFilter)
        ) {
          return false;
        }
      }
      if (cutoffMs !== null) {
        const ts =
          parseIsoMs(c.external_callback.requested_at) ??
          parseIsoMs(c.created_at) ??
          parseIsoMs(c.updated_at);
        if (ts !== null && ts < cutoffMs) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) =>
      String(b.external_callback?.requested_at || b.created_at || '').localeCompare(
        String(a.external_callback?.requested_at || a.created_at || ''),
      ),
    );

  const byKind = { patch: 0, review: 0, research: 0, draft: 0, transform: 0, other: 0 };
  let firstPassCount = 0;
  let patchTotal = 0;
  let patchApplied = 0;
  let patchUnapplied = 0;
  let bounceCount = 0;
  let blockedCount = 0;
  let waitingCount = 0;
  let totalFilesApplied = 0;
  let totalFilesCreated = 0;
  let totalFilesEdited = 0;
  let totalLinesAdded = 0;
  let totalLinesDeleted = 0;
  let totalEstOutputTokens = 0;
  let totalDurationSec = 0;
  let durationSamples = 0;

  const projectMap = new Map();
  const chainItems = [];

  for (const chain of externalChains) {
    const cb = chain.external_callback;
    const kind = String(cb.kind || 'review').trim().toLowerCase();
    if (Object.hasOwn(byKind, kind)) {
      byKind[kind] += 1;
    } else {
      byKind.other += 1;
    }

    const round = Number(cb.round || 1);
    const isBlocked = chain.status === 'blocked' || chain.verdict === 'blocked';
    const isWaiting = cb.status === 'waiting' || cb.status === 'claimed';
    const isDelivered =
      cb.status === 'delivered' || cb.status === 'received' || cb.delivery_state === 'applied';
    const isApplied = cb.delivery_state === 'applied';
    const isFirstPass = round === 1 && Boolean(cb.gate_passed ?? chain.gate_passed) && !isBlocked && isDelivered;

    if (isFirstPass) {
      firstPassCount += 1;
    }
    if (round > 1) {
      bounceCount += 1;
    }
    if (isBlocked) {
      blockedCount += 1;
    }
    if (isWaiting) {
      waitingCount += 1;
    }

    const resolved = resolveChainMetrics(chain, { fs: fsImpl });
    const am = resolved.applyMetrics;
    const rm = resolved.replyMetrics;

    if (kind === 'patch') {
      patchTotal += 1;
      if (isApplied) {
        patchApplied += 1;
      } else if (isDelivered && !isBlocked && !isWaiting) {
        patchUnapplied += 1;
      }
    }

    const filesApplied = Number(am?.files_applied || 0);
    const filesCreated = Number(am?.files_created || 0);
    const filesEdited = Number(am?.files_edited || 0);
    const linesAdded = Number(am?.lines_added || 0);
    const linesDeleted = Number(am?.lines_deleted || 0);
    const estTokens = Number(resolved.estOutputTokens || 0);

    totalFilesApplied += filesApplied;
    totalFilesCreated += filesCreated;
    totalFilesEdited += filesEdited;
    totalLinesAdded += linesAdded;
    totalLinesDeleted += linesDeleted;
    totalEstOutputTokens += estTokens;

    if (resolved.durationSec !== null) {
      totalDurationSec += resolved.durationSec;
      durationSamples += 1;
    }

    const projName = String(chain.project || (chain.workspace ? path.basename(chain.workspace) : '_unscoped')).trim();
    const projKey = normalizeProjectGroupKey(projName, chain.workspace);
    let pAcc = projectMap.get(projKey);
    if (!pAcc) {
      pAcc = {
        project: projName,
        workspace: String(chain.workspace || '').trim(),
        total_delegations: 0,
        by_kind: { patch: 0, review: 0, research: 0, draft: 0, transform: 0, other: 0 },
        patch_total: 0,
        patch_applied: 0,
        patch_unapplied: 0,
        bounce_count: 0,
        blocked_count: 0,
        waiting_count: 0,
        files_applied_sum: 0,
        unique_applied_files: new Set(),
        lines_added: 0,
        lines_deleted: 0,
        est_output_tokens: 0,
        earliest_ts_ms: null,
        earliest_patch_ts_ms: null,
        unapplied_handoffs: [],
        bounced_handoffs: [],
        blocked_handoffs: [],
      };
      projectMap.set(projKey, pAcc);
    }
    if (!pAcc.workspace && chain.workspace) {
      pAcc.workspace = String(chain.workspace).trim();
    }
    pAcc.total_delegations += 1;
    if (Object.hasOwn(pAcc.by_kind, kind)) {
      pAcc.by_kind[kind] += 1;
    } else {
      pAcc.by_kind.other += 1;
    }
    if (kind === 'patch') {
      pAcc.patch_total += 1;
      if (isApplied) {
        pAcc.patch_applied += 1;
      } else if (isDelivered && !isBlocked && !isWaiting) {
        pAcc.patch_unapplied += 1;
        pAcc.unapplied_handoffs.push(chain.handoff_id);
      }
    }
    if (round > 1) {
      pAcc.bounce_count += 1;
      pAcc.bounced_handoffs.push(`${chain.handoff_id}(r${round})`);
    }
    if (isBlocked) {
      pAcc.blocked_count += 1;
      pAcc.blocked_handoffs.push(
        `${chain.handoff_id}(${chain.blocked_reason || cb.blocked_reason || 'blocked'})`,
      );
    }
    if (isWaiting) {
      pAcc.waiting_count += 1;
    }
    pAcc.files_applied_sum += filesApplied;
    pAcc.lines_added += linesAdded;
    pAcc.lines_deleted += linesDeleted;
    pAcc.est_output_tokens += estTokens;

    if (isApplied) {
      const appliedList = Array.isArray(am?.files) && am.files.length > 0
        ? am.files.map((f) => f.path)
        : Array.isArray(cb.write_set)
          ? cb.write_set
          : [];
      for (const f of appliedList) {
        const norm = normalizeRelFile(f).toLowerCase();
        if (norm) {
          pAcc.unique_applied_files.add(norm);
        }
      }
    }

    const reqMs = parseIsoMs(cb.requested_at || chain.created_at);
    if (reqMs !== null && (pAcc.earliest_ts_ms === null || reqMs < pAcc.earliest_ts_ms)) {
      pAcc.earliest_ts_ms = reqMs;
    }
    if (kind === 'patch' && reqMs !== null && (pAcc.earliest_patch_ts_ms === null || reqMs < pAcc.earliest_patch_ts_ms)) {
      pAcc.earliest_patch_ts_ms = reqMs;
    }

    chainItems.push({
      handoff_id: chain.handoff_id,
      project: projName,
      workspace: chain.workspace || '',
      kind,
      worker: cb.worker || 'dot',
      round,
      status: chain.status || cb.status || '-',
      verdict: chain.verdict || cb.reply_verdict || '-',
      delivery_state: cb.delivery_state || '-',
      gate_passed: Boolean(cb.gate_passed ?? chain.gate_passed),
      blocked_reason: chain.blocked_reason || cb.blocked_reason || '',
      requested_at: cb.requested_at || chain.created_at || '',
      delivered_at: cb.delivered_at || '',
      applied_at: cb.applied_at || '',
      duration_sec: resolved.durationSec,
      files_applied: filesApplied,
      files_created: filesCreated,
      files_edited: filesEdited,
      lines_added: linesAdded,
      lines_deleted: linesDeleted,
      reply_bytes: Number(rm?.reply_bytes || 0),
      est_output_tokens: estTokens,
      estimated_from_reply: Boolean(am?.estimated_from_reply),
      metrics_line: formatExternalMetricsLine(chain, { fs: fsImpl }),
    });
  }

  const projects = [];
  for (const pAcc of projectMap.values()) {
    let git = { available: false, reason: includeGit ? 'no_workspace' : 'disabled' };
    if (includeGit && pAcc.workspace) {
      const baselineStartMs = pAcc.earliest_patch_ts_ms ?? pAcc.earliest_ts_ms;
      const effectiveSinceIso =
        sinceIso ||
        (baselineStartMs !== null
          ? new Date(baselineStartMs - 3600 * 1000).toISOString()
          : '');
      git = collectGitWorkspaceStats(pAcc.workspace, {
        sinceIso: sinceRef ? '' : effectiveSinceIso,
        sinceRef,
        dotAppliedFiles: pAcc.unique_applied_files,
        fs: fsImpl,
        execFileSync: execImpl,
      });
    }

    const uniqueDotFiles = pAcc.unique_applied_files.size;
    let fileSharePct = null;
    let lineSharePct = null;
    let includesUncommitted = false;

    if (git.available && (git.total_files_touched > 0 || uniqueDotFiles > 0)) {
      const denomFiles = Math.max(git.total_files_touched, uniqueDotFiles);
      if (uniqueDotFiles > git.total_files_touched) {
        includesUncommitted = true;
      }
      fileSharePct = denomFiles > 0 ? Math.min(100, Math.round((uniqueDotFiles / denomFiles) * 100)) : null;

      const denomLines = Math.max(git.total_lines_added, pAcc.lines_added);
      if (pAcc.lines_added > git.total_lines_added) {
        includesUncommitted = true;
      }
      lineSharePct = denomLines > 0 ? Math.min(100, Math.round((pAcc.lines_added / denomLines) * 100)) : null;
    }

    const alerts = [];
    if (pAcc.unapplied_handoffs.length > 0) {
      alerts.push(`有 ${pAcc.unapplied_handoffs.length} 单已交付但未落盘：${pAcc.unapplied_handoffs.join(', ')}`);
    }
    if (pAcc.bounced_handoffs.length > 0) {
      alerts.push(`存在多轮返工（${pAcc.bounced_handoffs.length} 单）：${pAcc.bounced_handoffs.join(', ')}`);
    }
    if (pAcc.blocked_handoffs.length > 0) {
      alerts.push(`存在阻塞单（${pAcc.blocked_handoffs.length} 单）：${pAcc.blocked_handoffs.join(', ')}`);
    }
    if (git.available && git.suspected_local_heavy_commits.length > 0) {
      const sample = git.suspected_local_heavy_commits
        .slice(0, 3)
        .map((c) => `${c.short_hash}(${c.files}文件/+${c.lines_added}行 "${c.subject.slice(0, 36)}")`)
        .join('；');
      alerts.push(`同期发现 ${git.suspected_local_heavy_commits.length} 个疑似本地硬扛大提交：${sample}`);
    }

    const projSummary = {
      project: pAcc.project,
      workspace: pAcc.workspace,
      total_delegations: pAcc.total_delegations,
      by_kind: pAcc.by_kind,
      patch_total: pAcc.patch_total,
      patch_applied: pAcc.patch_applied,
      patch_unapplied: pAcc.patch_unapplied,
      bounce_count: pAcc.bounce_count,
      blocked_count: pAcc.blocked_count,
      waiting_count: pAcc.waiting_count,
      unique_applied_files: uniqueDotFiles,
      files_applied_sum: pAcc.files_applied_sum,
      lines_added: pAcc.lines_added,
      lines_deleted: pAcc.lines_deleted,
      est_output_tokens: pAcc.est_output_tokens,
      file_share_pct: fileSharePct,
      line_share_pct: lineSharePct,
      includes_uncommitted: includesUncommitted,
      git,
      alerts,
    };
    projSummary.health = classifyProjectHealth(projSummary);
    projects.push(projSummary);
  }

  projects.sort((a, b) => b.total_delegations - a.total_delegations);

  const completedCount = externalChains.length - waitingCount;
  const overview = {
    total_delegations: externalChains.length,
    completed_delegations: completedCount,
    waiting_delegations: waitingCount,
    by_kind: byKind,
    first_pass_count: firstPassCount,
    first_pass_rate_pct: completedCount > 0 ? Math.round((firstPassCount / completedCount) * 100) : 0,
    patch_total: patchTotal,
    patch_applied: patchApplied,
    patch_unapplied: patchUnapplied,
    patch_apply_rate_pct: patchTotal > 0 ? Math.round((patchApplied / patchTotal) * 100) : 0,
    bounce_count: bounceCount,
    blocked_count: blockedCount,
    total_files_applied: totalFilesApplied,
    total_files_created: totalFilesCreated,
    total_files_edited: totalFilesEdited,
    total_lines_added: totalLinesAdded,
    total_lines_deleted: totalLinesDeleted,
    total_est_output_tokens: totalEstOutputTokens,
    total_duration_sec: totalDurationSec,
    avg_duration_sec: durationSamples > 0 ? Math.round(totalDurationSec / durationSamples) : null,
  };

  const maxItems = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 15;

  return {
    generated_at: new Date(nowMs).toISOString(),
    filter: {
      project: project || '',
      days: windowOpt.days,
      window_label: sinceRaw ? `自 ${sinceRaw}` : windowOpt.label,
      since: sinceRaw,
    },
    overview,
    projects,
    chains: chainItems.slice(0, maxItems),
    total_chains_matched: chainItems.length,
  };
}

/**
 * Format stats report as concise human-readable terminal output.
 * @param {object} report
 * @returns {string}
 */
export function formatStatsTerminal(report) {
  const ov = report.overview;
  const lines = [
    `=== dot 外派实绩与省额体检（${report.filter.window_label}${report.filter.project ? ` | 项目: ${report.filter.project}` : ''}）===`,
    '',
    `[总览]`,
    `  外派总单数: ${ov.total_delegations}（patch ${ov.by_kind.patch} | review ${ov.by_kind.review} | research ${ov.by_kind.research} | draft ${ov.by_kind.draft}${ov.by_kind.transform ? ` | transform ${ov.by_kind.transform}` : ''}）`,
    `  一次通过率: ${ov.first_pass_rate_pct}%（${ov.first_pass_count}/${ov.completed_delegations}） | 返工(>r1): ${ov.bounce_count} | 阻塞: ${ov.blocked_count}${ov.waiting_delegations ? ` | 在途: ${ov.waiting_delegations}` : ''}`,
    `  补丁落盘率: ${ov.patch_total > 0 ? `${ov.patch_apply_rate_pct}%（${ov.patch_applied}/${ov.patch_total}，未落盘 ${ov.patch_unapplied}）` : '暂无 patch 单'}`,
    `  累计落盘量: ${ov.total_files_applied} 文件次（新建 ${ov.total_files_created} / 修改 ${ov.total_files_edited}） | +${formatNumber(ov.total_lines_added)} / -${formatNumber(ov.total_lines_deleted)} 行`,
    `  估算省出量: ~${formatNumber(ov.total_est_output_tokens)} output tokens（按回执体量估算，非官方账单） | 平均耗时: ${formatDuration(ov.avg_duration_sec)}`,
  ];

  lines.push('', `[分项目“省到位”体检]`);
  if (report.projects.length === 0) {
    lines.push('  （当前筛选窗口内无外部外派记录）');
  } else {
    for (const p of report.projects) {
      const shareText =
        p.file_share_pct !== null || p.line_share_pct !== null
          ? `代码分担 文件 ${p.file_share_pct ?? '-'}% / 新增行 ${p.line_share_pct ?? '-'}%${p.includes_uncommitted ? '（含未提交落盘）' : ''}`
          : p.git?.available
            ? '同期无 Git 代码基线'
            : '无 Git 基线';
      const gitText = p.git?.available
        ? `同期 Git: ${p.git.total_commits} 次提交 / ${p.git.total_files_touched} 文件 / +${formatNumber(p.git.total_lines_added)} 行`
        : '';
      lines.push(
        `  - ${p.project} ${p.health.badge}：${p.total_delegations} 单（patch 落盘 ${p.patch_applied}/${p.patch_total}），落盘 ${p.unique_applied_files} 独立文件 / +${formatNumber(p.lines_added)} -${formatNumber(p.lines_deleted)} 行，估算 ~${formatNumber(p.est_output_tokens)} tokens`,
      );
      lines.push(`      ${shareText}${gitText ? ` | ${gitText}` : ''}`);
      for (const alert of p.alerts) {
        lines.push(`      ⚠ ${alert}`);
      }
    }
  }

  lines.push('', `[最近外派明细（显示 ${report.chains.length}/${report.total_chains_matched} 条）]`);
  if (report.chains.length === 0) {
    lines.push('  （无记录）');
  } else {
    for (const c of report.chains) {
      const dateTag = c.requested_at ? c.requested_at.slice(0, 16).replace('T', ' ') : '-';
      const stateTag =
        c.kind === 'patch' ? `${c.delivery_state}/${c.verdict}` : `${c.status}/${c.verdict}`;
      const metricsText = c.metrics_line || '-';
      lines.push(
        `  - ${dateTag} | ${c.project} | ${c.kind} r${c.round} | ${stateTag} | ${metricsText} | ${c.handoff_id}`,
      );
    }
  }

  return lines.join('\n');
}

/**
 * Render Markdown dashboard for Dispatch Hub (`DOT-STATS.md`).
 * @param {object} reportAll
 * @param {object} report7d
 * @param {string} syncedAt
 * @returns {string}
 */
export function renderDotStatsMarkdown(reportAll, report7d, syncedAt) {
  const ov7 = report7d.overview;
  const ovAll = reportAll.overview;

  const lines = [
    '# dot 外派实绩与省额看板（DOT-STATS.md）',
    '',
    `> 自动刷新时间：\`${syncedAt}\`（由 \`agy-bridge\` 在外派回调、补丁落盘与 \`hub-sync\` 时自动更新；估算 Token 按回执字符量换算，仅作省额参考）`,
    '',
    '## 一眼看省额',
    '',
    '| 统计窗口 | 外派总单数 | 补丁落盘率 | 一次通过率 | 落盘代码量 | 估算省出 Token | 平均耗时 | 返工 / 阻塞 |',
    '| :--- | :---: | :---: | :---: | :--- | :---: | :---: | :---: |',
    `| **近 7 天** | ${ov7.total_delegations}（patch ${ov7.by_kind.patch} / 脑力 ${ov7.total_delegations - ov7.by_kind.patch}） | ${ov7.patch_total > 0 ? `${ov7.patch_apply_rate_pct}% (${ov7.patch_applied}/${ov7.patch_total})` : '-'} | ${ov7.first_pass_rate_pct}% | ${ov7.total_files_applied} 文件次 · +${formatNumber(ov7.total_lines_added)} / -${formatNumber(ov7.total_lines_deleted)} 行 | ~${formatNumber(ov7.total_est_output_tokens)} | ${formatDuration(ov7.avg_duration_sec)} | ${ov7.bounce_count} / ${ov7.blocked_count} |`,
    `| **累计全量** | ${ovAll.total_delegations}（patch ${ovAll.by_kind.patch} / 脑力 ${ovAll.total_delegations - ovAll.by_kind.patch}） | ${ovAll.patch_total > 0 ? `${ovAll.patch_apply_rate_pct}% (${ovAll.patch_applied}/${ovAll.patch_total})` : '-'} | ${ovAll.first_pass_rate_pct}% | ${ovAll.total_files_applied} 文件次 · +${formatNumber(ovAll.total_lines_added)} / -${formatNumber(ovAll.total_lines_deleted)} 行 | ~${formatNumber(ovAll.total_est_output_tokens)} | ${formatDuration(ovAll.avg_duration_sec)} | ${ovAll.bounce_count} / ${ovAll.blocked_count} |`,
    '',
    '## 分项目“省到位”体检（累计）',
    '',
    '| 项目 | 健康灯 | 外派单数 (patch 落盘) | dot 独立落盘文件 / 代码行 | 同期 Git 总改动 | 代码分担率 (文件 / 新增行) | 估算省出 Token |',
    '| :--- | :---: | :---: | :--- | :--- | :---: | :---: |',
  ];

  if (reportAll.projects.length === 0) {
    lines.push('| （暂无外派记录） | - | - | - | - | - | - |');
  } else {
    for (const p of reportAll.projects) {
      const gitCell = p.git?.available
        ? `${p.git.total_commits} commits / ${p.git.total_files_touched} 文件 / +${formatNumber(p.git.total_lines_added)} 行`
        : '-';
      const shareCell =
        p.file_share_pct !== null || p.line_share_pct !== null
          ? `${p.file_share_pct ?? '-'}% / ${p.line_share_pct ?? '-'}%${p.includes_uncommitted ? '*' : ''}`
          : '-';
      const dotCodeCell =
        p.unique_applied_files > 0 || p.lines_added > 0
          ? `${p.unique_applied_files} 文件 · +${formatNumber(p.lines_added)} / -${formatNumber(p.lines_deleted)} 行`
          : '纯脑力外派';
      lines.push(
        `| ${p.project} | ${p.health.badge} | ${p.total_delegations} (${p.patch_applied}/${p.patch_total}) | ${dotCodeCell} | ${gitCell} | ${shareCell} | ~${formatNumber(p.est_output_tokens)} |`,
      );
    }
  }

  const allAlerts = [];
  for (const p of reportAll.projects) {
    for (const a of p.alerts) {
      allAlerts.push(`- **${p.project}**：${a}`);
    }
  }
  if (allAlerts.length > 0) {
    lines.push('', '## 异常与疑似漏派提醒', '', ...allAlerts);
  }

  lines.push(
    '',
    '## 最近外派明细（最多显示 20 条）',
    '',
    '| 时间 (UTC) | 项目 | 工种 | 轮次 | 状态 / 落盘 | 实绩与省额 | Handoff ID |',
    '| :--- | :--- | :---: | :---: | :---: | :--- | :--- |',
  );

  const recent = reportAll.chains.slice(0, 20);
  if (recent.length === 0) {
    lines.push('| - | - | - | - | - | - | - |');
  } else {
    for (const c of recent) {
      const dateTag = c.requested_at ? c.requested_at.slice(0, 16).replace('T', ' ') : '-';
      const stateTag =
        c.kind === 'patch'
          ? `\`${c.delivery_state}\` / \`${c.verdict}\``
          : `\`${c.status}\` / \`${c.verdict}\``;
      const metricsSafe = (c.metrics_line || '-').replace(/\|/g, '·');
      lines.push(
        `| ${dateTag} | ${c.project} | \`${c.kind}\` | r${c.round} | ${stateTag} | ${metricsSafe} | \`${c.handoff_id}\` |`,
      );
    }
  }

  lines.push(
    '',
    '> 命令行随时按项目/时间窗对账：`agy-bridge stats --days 7` / `agy-bridge stats -p <项目名> --since <commit或日期> --json`',
    '',
  );

  return lines.join('\n');
}
