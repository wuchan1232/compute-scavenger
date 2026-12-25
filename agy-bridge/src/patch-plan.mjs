import fs from 'node:fs';
import path from 'node:path';
import { extractProvenanceAndStripBody, normalizeRelativePathKey } from './producer-policy.mjs';
import { sha256Buffer } from './state.mjs';
import {
  countOccurrences,
  isPathInsideWorkspace,
  normalizeEol,
  parsePatchDeliverables,
} from './verifier.mjs';

const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const PROTECTED_PATH_RE = /(?:^|\/)(?:\.git(?:\/|$)|\.env(?:\.|$))/i;

function normalizeRelKey(relPath) {
  return normalizeRelativePathKey(relPath);
}

function buildShardWriteMap(shards) {
  const fileToShard = new Map();
  if (!Array.isArray(shards) || shards.length === 0) {
    return fileToShard;
  }
  for (const shard of shards) {
    if (!shard || typeof shard !== 'object') {
      continue;
    }
    const sid = String(shard.id ?? shard.shard_id ?? '').trim();
    const list = Array.isArray(shard.write_set)
      ? shard.write_set
      : Array.isArray(shard.writeSet)
        ? shard.writeSet
        : [];
    if (!sid || list.length === 0) {
      continue;
    }
    for (const rel of list) {
      const key = normalizeRelKey(rel).toLowerCase();
      if (key && !fileToShard.has(key)) {
        fileToShard.set(key, sid);
      }
    }
  }
  return fileToShard;
}

function normalizeWriteSet(writeSet) {
  if (!writeSet) {
    return null;
  }
  const list = Array.isArray(writeSet)
    ? writeSet
    : String(writeSet)
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  if (list.length === 0) {
    return null;
  }
  return new Set(list.map((p) => normalizeRelKey(p).toLowerCase()));
}

function checkWindowsAndProtectedPath(relPath) {
  const norm = normalizeRelKey(relPath);
  if (!norm) {
    return '目标路径不能为空';
  }
  if (norm.includes(':')) {
    return `路径包含非法冒号/ADS: "${relPath}"`;
  }
  if (PROTECTED_PATH_RE.test(norm)) {
    return `禁止修改受保护路径（.git / .env）: "${relPath}"`;
  }
  const segments = norm.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return `路径包含非法段: "${relPath}"`;
    }
    if (WINDOWS_RESERVED_BASENAME_RE.test(seg)) {
      return `路径包含 Windows 保留设备名: "${relPath}"`;
    }
    if (/[<>|"?*]/.test(seg) || seg.endsWith(' ') || seg.endsWith('.')) {
      return `路径包含非法 Windows 文件名字符: "${relPath}"`;
    }
  }
  return '';
}

function checkRealpathInsideWorkspace(resolvedWs, targetAbs, fsImpl) {
  if (typeof fsImpl.realpathSync !== 'function') {
    return '';
  }
  let realWs;
  try {
    realWs = fsImpl.realpathSync(resolvedWs);
  } catch {
    realWs = resolvedWs;
  }

  // Walk up to the deepest existing ancestor to detect symlink/junction escape even for new files.
  let probe = targetAbs;
  while (probe && !fsImpl.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      break;
    }
    probe = parent;
  }
  if (!probe || !fsImpl.existsSync(probe)) {
    return '';
  }
  try {
    const realProbe = fsImpl.realpathSync(probe);
    const rel = path.relative(realWs, realProbe);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return `目标路径通过符号链接/重解析点逃逸工作区: "${targetAbs}"`;
    }
  } catch (err) {
    return `无法校验目标真实路径: ${err?.message || String(err)}`;
  }
  return '';
}

function detectFileEncodingAndEol(buf) {
  const hadBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = (hadBom ? buf.subarray(3) : buf).toString('utf8');
  const crlfCount = (text.match(/\r\n/g) || []).length;
  const lfOnlyCount = (text.match(/(?<!\r)\n/g) || []).length;
  const eol = crlfCount > 0 && crlfCount >= lfOnlyCount ? '\r\n' : '\n';
  const endsWithNewline = text.endsWith('\n');
  return { hadBom, eol, endsWithNewline, normalizedText: normalizeEol(text) };
}

function restoreEncodingAndEol(normalizedText, { hadBom = false, eol = '\n', endsWithNewline = false } = {}) {
  let out = String(normalizedText ?? '');
  if (endsWithNewline && !out.endsWith('\n')) {
    out += '\n';
  }
  if (eol === '\r\n') {
    out = out.replace(/\n/g, '\r\n');
  }
  const bodyBuf = Buffer.from(out, 'utf8');
  return hadBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bodyBuf]) : bodyBuf;
}

function splitLinesForDiff(normText) {
  if (!normText) {
    return [];
  }
  const lines = normText.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function summarizeLineDelta(beforeNorm, afterNorm) {
  const beforeLines = beforeNorm ? beforeNorm.split('\n').length : 0;
  const afterLines = afterNorm ? afterNorm.split('\n').length : 0;
  const deltaLines = afterLines - beforeLines;

  const a = splitLinesForDiff(beforeNorm);
  const b = splitLinesForDiff(afterNorm);
  if (a.length === 0) {
    return { beforeLines, afterLines, deltaLines, addedLines: b.length, deletedLines: 0 };
  }
  if (b.length === 0) {
    return { beforeLines, afterLines, deltaLines, addedLines: 0, deletedLines: a.length };
  }

  // Trim identical prefix & suffix first for speed
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (midA.length === 0 || midB.length === 0) {
    return {
      beforeLines,
      afterLines,
      deltaLines,
      addedLines: midB.length,
      deletedLines: midA.length,
    };
  }

  let common = 0;
  if (midA.length * midB.length <= 250000) {
    // Exact LCS DP on the changed middle window (O(min(m,n)) memory)
    let prev = new Uint32Array(midB.length + 1);
    let curr = new Uint32Array(midB.length + 1);
    for (let i = 1; i <= midA.length; i += 1) {
      const lineA = midA[i - 1];
      for (let j = 1; j <= midB.length; j += 1) {
        if (lineA === midB[j - 1]) {
          curr[j] = prev[j - 1] + 1;
        } else {
          curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
        }
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
      curr.fill(0);
    }
    common = prev[midB.length];
  } else {
    // Fast multiset overlap fallback for huge files
    const freq = new Map();
    for (const line of midA) {
      freq.set(line, (freq.get(line) || 0) + 1);
    }
    for (const line of midB) {
      const c = freq.get(line) || 0;
      if (c > 0) {
        common += 1;
        freq.set(line, c - 1);
      }
    }
  }

  return {
    beforeLines,
    afterLines,
    deltaLines,
    addedLines: midB.length - common,
    deletedLines: midA.length - common,
  };
}

/**
 * Build a deterministic, verified in-memory patch plan from external Markdown deliverables.
 */
export function buildPatchPlan({
  markdown = '',
  workspace = '',
  writeSet = null,
  baseHashes = null,
  allowOverwriteExisting = false,
  shards = null,
  fs: fsImpl = fs,
} = {}) {
  const issues = [];
  const structuredIssues = [];
  const failedFilesSet = new Set();
  const failedShardIdsSet = new Set();
  let unattributedFailures = false;
  let baselineDrifted = false;

  const fileToShardMap = buildShardWriteMap(shards);

  const recordIssue = (message, { code = 'patch_error', file = '' } = {}) => {
    issues.push(message);
    const normFile = file ? normalizeRelKey(file) : '';
    const shardId = normFile && fileToShardMap.size > 0
      ? fileToShardMap.get(normFile.toLowerCase()) || null
      : null;
    structuredIssues.push({ code, file: normFile, shardId, message });
    if (normFile) {
      failedFilesSet.add(normFile);
    }
    if (shardId) {
      failedShardIdsSet.add(shardId);
    } else {
      unattributedFailures = true;
    }
    if (code === 'baseline_drift') {
      baselineDrifted = true;
    }
  };

  const cleanMarkdown = extractProvenanceAndStripBody(markdown).strippedBody;
  const parsed = parsePatchDeliverables(cleanMarkdown);
  for (const err of parsed.parseErrors) {
    const fileMatch = err.match(/FILE_(?:EDIT|WRITE)\s+"([^"]+)"/);
    recordIssue(err, { code: 'parse_error', file: fileMatch ? fileMatch[1] : '' });
  }

  const resolvedWs = workspace ? path.resolve(String(workspace).trim()) : '';
  if (!resolvedWs || !fsImpl.existsSync(resolvedWs)) {
    recordIssue(`patch 校验要求提供真实存在的工作区路径（当前: "${workspace || '(未指定)'}"）`, {
      code: 'missing_workspace',
    });
    return {
      ok: false,
      issues,
      structuredIssues,
      failedFiles: [...failedFilesSet],
      failedShardIds: [...failedShardIdsSet],
      unattributedFailures,
      baselineDrifted,
      planHash: '',
      workspace: resolvedWs,
      operations: [],
      stats: { edits: parsed.edits.length, writes: parsed.writes.length },
    };
  }

  const allowedWriteSet = normalizeWriteSet(writeSet);
  const expectedBaseMap = new Map();
  if (baseHashes && typeof baseHashes === 'object') {
    for (const [k, v] of Object.entries(baseHashes)) {
      if (k && v) {
        expectedBaseMap.set(normalizeRelKey(k).toLowerCase(), String(v).trim().toLowerCase());
      }
    }
  }

  // Group by normalized case-insensitive relative path to catch collisions on Windows.
  const editsByFile = new Map();
  const writesByFile = new Map();

  for (const edit of parsed.edits) {
    const relNorm = normalizeRelKey(edit.path);
    const key = relNorm.toLowerCase();
    if (!isPathInsideWorkspace(resolvedWs, edit.path)) {
      recordIssue(`FILE_EDIT 路径越界或必须为相对路径: "${edit.path}"`, { code: 'path_escape', file: relNorm });
      continue;
    }
    const pathErr = checkWindowsAndProtectedPath(relNorm);
    if (pathErr) {
      recordIssue(pathErr, { code: 'protected_path', file: relNorm });
      continue;
    }
    if (allowedWriteSet && !allowedWriteSet.has(key)) {
      recordIssue(`FILE_EDIT 目标未在授权 write_set 中: "${relNorm}"`, { code: 'write_set_violation', file: relNorm });
      continue;
    }
    if (fileToShardMap.size > 0 && !fileToShardMap.has(key)) {
      recordIssue(`FILE_EDIT 目标未归属任何分片的授权 write_set: "${relNorm}"`, { code: 'shard_write_set_violation', file: relNorm });
      continue;
    }
    if (!edit.search) {
      recordIssue(`FILE_EDIT "${relNorm}" 的 search 块不能为空`, { code: 'empty_search', file: relNorm });
      continue;
    }
    const absPath = path.resolve(resolvedWs, relNorm);
    const realErr = checkRealpathInsideWorkspace(resolvedWs, absPath, fsImpl);
    if (realErr) {
      recordIssue(realErr, { code: 'symlink_escape', file: relNorm });
      continue;
    }
    if (!editsByFile.has(key)) {
      editsByFile.set(key, { relPath: relNorm, absPath, shardId: fileToShardMap.get(key) || '', edits: [] });
    }
    editsByFile.get(key).edits.push(edit);
  }

  for (const write of parsed.writes) {
    const relNorm = normalizeRelKey(write.path);
    const key = relNorm.toLowerCase();
    if (!isPathInsideWorkspace(resolvedWs, write.path)) {
      recordIssue(`FILE_WRITE 路径越界或必须为相对路径: "${write.path}"`, { code: 'path_escape', file: relNorm });
      continue;
    }
    const pathErr = checkWindowsAndProtectedPath(relNorm);
    if (pathErr) {
      recordIssue(pathErr, { code: 'protected_path', file: relNorm });
      continue;
    }
    if (allowedWriteSet && !allowedWriteSet.has(key)) {
      recordIssue(`FILE_WRITE 目标未在授权 write_set 中: "${relNorm}"`, { code: 'write_set_violation', file: relNorm });
      continue;
    }
    if (fileToShardMap.size > 0 && !fileToShardMap.has(key)) {
      recordIssue(`FILE_WRITE 目标未归属任何分片的授权 write_set: "${relNorm}"`, { code: 'shard_write_set_violation', file: relNorm });
      continue;
    }
    const absPath = path.resolve(resolvedWs, relNorm);
    const realErr = checkRealpathInsideWorkspace(resolvedWs, absPath, fsImpl);
    if (realErr) {
      recordIssue(realErr, { code: 'symlink_escape', file: relNorm });
      continue;
    }
    if (writesByFile.has(key)) {
      recordIssue(`同一文件重复出现多个 FILE_WRITE 块: "${relNorm}"`, { code: 'duplicate_write', file: relNorm });
      continue;
    }
    writesByFile.set(key, { relPath: relNorm, absPath, shardId: fileToShardMap.get(key) || '', content: write.content });
  }

  for (const key of editsByFile.keys()) {
    if (writesByFile.has(key)) {
      const relPath = editsByFile.get(key).relPath;
      recordIssue(`同一文件禁止混用 FILE_EDIT 与 FILE_WRITE: "${relPath}"`, { code: 'mixed_edit_write', file: relPath });
    }
  }

  const operations = [];

  for (const [key, group] of editsByFile.entries()) {
    if (writesByFile.has(key)) {
      continue;
    }
    if (!fsImpl.existsSync(group.absPath)) {
      recordIssue(`FILE_EDIT 目标文件不存在: "${group.relPath}"（新建文件请改用 ### FILE_WRITE）`, {
        code: 'missing_target',
        file: group.relPath,
      });
      continue;
    }
    let originalBuffer;
    try {
      const raw = fsImpl.readFileSync(group.absPath);
      originalBuffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
    } catch (err) {
      recordIssue(`FILE_EDIT 无法读取 "${group.relPath}": ${err?.message || String(err)}`, {
        code: 'read_failed',
        file: group.relPath,
      });
      continue;
    }

    const baseSha256 = sha256Buffer(originalBuffer);
    const expectedBase = expectedBaseMap.get(key);
    if (expectedBase && expectedBase !== baseSha256) {
      recordIssue(
        `文件基线已漂移: "${group.relPath}"（派单基线 ${expectedBase.slice(0, 12)}，当前 ${baseSha256.slice(0, 12)}）`,
        { code: 'baseline_drift', file: group.relPath },
      );
      continue;
    }

    const { hadBom, eol, endsWithNewline, normalizedText } = detectFileEncodingAndEol(originalBuffer);
    const located = [];
    let fileHasIssue = false;

    for (let idx = 0; idx < group.edits.length; idx += 1) {
      const edit = group.edits[idx];
      const searchNorm = normalizeEol(edit.search);
      const replaceNorm = normalizeEol(edit.replace);
      const matchCount = countOccurrences(normalizedText, searchNorm);
      if (matchCount === 0) {
        recordIssue(`FILE_EDIT "${group.relPath}" 的 search 块在当前文件中未找到精确匹配`, {
          code: 'anchor_not_found',
          file: group.relPath,
        });
        fileHasIssue = true;
        continue;
      }
      if (matchCount > 1) {
        recordIssue(
          `FILE_EDIT "${group.relPath}" 的 search 块在文件中匹配了 ${matchCount} 处（不唯一），请补充前后上下文行`,
          { code: 'anchor_not_unique', file: group.relPath },
        );
        fileHasIssue = true;
        continue;
      }
      const start = normalizedText.indexOf(searchNorm);
      const end = start + searchNorm.length;
      located.push({ index: idx, start, end, replaceNorm });
    }

    if (fileHasIssue) {
      continue;
    }

    // Reject overlapping edit ranges on the same file.
    const sortedAsc = [...located].sort((a, b) => a.start - b.start || a.end - b.end);
    let overlapFound = false;
    for (let i = 1; i < sortedAsc.length; i += 1) {
      const prev = sortedAsc[i - 1];
      const curr = sortedAsc[i];
      if (prev.end > curr.start) {
        recordIssue(`FILE_EDIT "${group.relPath}" 存在重叠修改区间，禁止合并`, {
          code: 'overlapping_edits',
          file: group.relPath,
        });
        overlapFound = true;
        break;
      }
    }
    if (overlapFound) {
      continue;
    }

    // Materialize in reverse offset order so indices never drift.
    let nextNorm = normalizedText;
    for (let i = sortedAsc.length - 1; i >= 0; i -= 1) {
      const span = sortedAsc[i];
      nextNorm = `${nextNorm.slice(0, span.start)}${span.replaceNorm}${nextNorm.slice(span.end)}`;
    }
    const nextBuffer = restoreEncodingAndEol(nextNorm, { hadBom, eol, endsWithNewline });
    const nextSha256 = sha256Buffer(nextBuffer);
    const delta = summarizeLineDelta(normalizedText, nextNorm);

    operations.push({
      path: group.relPath,
      absPath: group.absPath,
      ...(group.shardId ? { shardId: group.shardId } : {}),
      kind: 'edit',
      existed: true,
      editCount: group.edits.length,
      baseSha256,
      nextSha256,
      hadBom,
      eol,
      ...delta,
      bytesWritten: nextBuffer.length,
      originalBuffer,
      nextBuffer,
    });
  }

  for (const [key, item] of writesByFile.entries()) {
    if (editsByFile.has(key)) {
      continue;
    }
    const existed = fsImpl.existsSync(item.absPath);
    if (existed && !allowOverwriteExisting) {
      recordIssue(`FILE_WRITE 目标文件已存在，默认禁止整文件覆盖: "${item.relPath}"（请改用 FILE_EDIT）`, {
        code: 'overwrite_forbidden',
        file: item.relPath,
      });
      continue;
    }
    let originalBuffer = null;
    let baseSha256 = '';
    let encoding = { hadBom: false, eol: '\n', endsWithNewline: true };
    let beforeNorm = '';
    if (existed) {
      const raw = fsImpl.readFileSync(item.absPath);
      originalBuffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
      baseSha256 = sha256Buffer(originalBuffer);
      const expectedBase = expectedBaseMap.get(key);
      if (expectedBase && expectedBase !== baseSha256) {
        recordIssue(
          `文件基线已漂移: "${item.relPath}"（派单基线 ${expectedBase.slice(0, 12)}，当前 ${baseSha256.slice(0, 12)}）`,
          { code: 'baseline_drift', file: item.relPath },
        );
        continue;
      }
      const detected = detectFileEncodingAndEol(originalBuffer);
      encoding = { hadBom: detected.hadBom, eol: detected.eol, endsWithNewline: detected.endsWithNewline };
      beforeNorm = detected.normalizedText;
    }

    const nextNorm = normalizeEol(item.content);
    const nextBuffer = restoreEncodingAndEol(nextNorm, encoding);
    const nextSha256 = sha256Buffer(nextBuffer);
    const delta = summarizeLineDelta(beforeNorm, nextNorm);

    operations.push({
      path: item.relPath,
      absPath: item.absPath,
      ...(item.shardId ? { shardId: item.shardId } : {}),
      kind: 'write',
      existed,
      editCount: 1,
      baseSha256,
      nextSha256,
      hadBom: encoding.hadBom,
      eol: encoding.eol,
      ...delta,
      bytesWritten: nextBuffer.length,
      originalBuffer,
      nextBuffer,
    });
  }

  operations.sort((a, b) => a.path.localeCompare(b.path));

  const digestPayload = operations.map((op) => ({
    path: op.path,
    kind: op.kind,
    baseSha256: op.baseSha256,
    nextSha256: op.nextSha256,
  }));
  const planHash =
    issues.length === 0 && operations.length > 0
      ? sha256Buffer(JSON.stringify({ workspace: resolvedWs, operations: digestPayload }))
      : '';

  return {
    ok: issues.length === 0,
    issues,
    structuredIssues,
    failedFiles: [...failedFilesSet],
    failedShardIds: [...failedShardIdsSet],
    unattributedFailures,
    baselineDrifted,
    planHash,
    workspace: resolvedWs,
    operations,
    stats: {
      edits: parsed.edits.length,
      writes: parsed.writes.length,
      files: operations.length,
    },
  };
}

export function formatPatchPreview(plan) {
  if (!plan) {
    return '无可用补丁计划。';
  }
  const lines = [
    `Workspace: ${plan.workspace || '(unknown)'}`,
    `Valid: ${plan.ok ? 'yes' : 'no'}`,
    `Plan Hash: ${plan.planHash || '(none)'}`,
    `Operations: ${plan.operations?.length || 0} file(s)`,
  ];
  if (plan.issues?.length) {
    lines.push('Issues:');
    for (const issue of plan.issues) {
      lines.push(`  - ${issue}`);
    }
  }
  if (plan.operations?.length) {
    lines.push('Files:');
    for (const op of plan.operations) {
      const sign = op.deltaLines >= 0 ? `+${op.deltaLines}` : `${op.deltaLines}`;
      lines.push(
        `  - [${op.kind}] ${op.path} (${op.editCount} block(s), lines ${op.beforeLines} -> ${op.afterLines}, ${sign}, sha256=${op.nextSha256.slice(0, 12)})`,
      );
    }
  }
  return lines.join('\n');
}
