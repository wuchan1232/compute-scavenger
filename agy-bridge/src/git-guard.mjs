import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
const MAX_EXEC_BUFFER = 16 * 1024 * 1024;

function defaultRunGit(args, cwd) {
  return execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: MAX_EXEC_BUFFER,
  });
}

function parsePorcelainPaths(statusText) {
  const entries = new Map();
  for (const rawLine of String(statusText ?? '').split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 3) {
      continue;
    }
    const code = rawLine.slice(0, 2);
    const filePath = rawLine.slice(3).trim();
    if (filePath) {
      entries.set(filePath, code);
    }
  }
  return entries;
}

/**
 * Capture git repository status and HEAD metadata before/after a step.
 * Safely degrades when workspace is missing or not a git repository.
 * @param {string} workspace
 * @param {{ fs?: typeof fs, runGit?: (args: string[], cwd: string) => Promise<{ stdout: string }> }} [deps]
 */
export async function captureGitStatusSnapshot(workspace, deps = {}) {
  const fsImpl = deps.fs ?? fs;
  const runGit = deps.runGit ?? defaultRunGit;

  if (!workspace || !fsImpl.existsSync(workspace)) {
    return { isGitRepo: false, head: '', branch: '', statusText: '' };
  }

  try {
    const inside = await runGit(['rev-parse', '--is-inside-work-tree'], workspace);
    if (String(inside?.stdout ?? '').trim().toLowerCase() !== 'true') {
      return { isGitRepo: false, head: '', branch: '', statusText: '' };
    }
  } catch {
    return { isGitRepo: false, head: '', branch: '', statusText: '' };
  }

  let head = '';
  let branch = '';
  let statusText = '';

  try {
    const res = await runGit(['rev-parse', '--short', 'HEAD'], workspace);
    head = String(res?.stdout ?? '').trim();
  } catch {
    head = '';
  }

  try {
    const res = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], workspace);
    branch = String(res?.stdout ?? '').trim();
  } catch {
    branch = '';
  }

  try {
    const res = await runGit(['status', '--porcelain', '--untracked-files=all'], workspace);
    statusText = String(res?.stdout ?? '');
  } catch {
    statusText = '';
  }

  return { isGitRepo: true, head, branch, statusText };
}

/**
 * Compare pre- and post-step git status snapshots to detect unauthorized mutations in read-only steps.
 * @param {{ isGitRepo?: boolean, head?: string, statusText?: string } | null} beforeSnapshot
 * @param {{ isGitRepo?: boolean, head?: string, statusText?: string } | null} afterSnapshot
 */
export function detectReadOnlyViolation(beforeSnapshot, afterSnapshot) {
  if (!beforeSnapshot?.isGitRepo || !afterSnapshot?.isGitRepo) {
    return { violated: false, changedFiles: [] };
  }

  const changedFiles = [];
  if (beforeSnapshot.head && afterSnapshot.head && beforeSnapshot.head !== afterSnapshot.head) {
    changedFiles.push(`HEAD:${beforeSnapshot.head}->${afterSnapshot.head}`);
  }

  const beforeMap = parsePorcelainPaths(beforeSnapshot.statusText);
  const afterMap = parsePorcelainPaths(afterSnapshot.statusText);

  for (const [filePath, code] of afterMap.entries()) {
    if (!beforeMap.has(filePath) || beforeMap.get(filePath) !== code) {
      changedFiles.push(filePath);
    }
  }
  for (const filePath of beforeMap.keys()) {
    if (!afterMap.has(filePath)) {
      changedFiles.push(filePath);
    }
  }

  return {
    violated: changedFiles.length > 0,
    changedFiles,
  };
}

/**
 * Export a fixed Git HEAD + compact text diff snapshot for offline/external review without locking the workspace.
 * @param {{ workspace: string, outputPath: string, baseHead?: string, maxBytes?: number, deps?: object }} opts
 */
export async function captureDiffSnapshot({
  workspace,
  outputPath,
  baseHead = '',
  maxBytes = DEFAULT_MAX_DIFF_BYTES,
  deps = {},
} = {}) {
  const fsImpl = deps.fs ?? fs;
  const runGit = deps.runGit ?? defaultRunGit;

  const snap = await captureGitStatusSnapshot(workspace, { fs: fsImpl, runGit });
  if (!snap.isGitRepo) {
    return { captured: false, head: '', branch: '', diffPath: '', truncated: false, stat: '' };
  }

  let stat = '';
  let diffText = '';
  let untracked = '';

  const diffRef = baseHead && baseHead !== snap.head ? `${baseHead}..HEAD` : 'HEAD';

  try {
    const statArgs =
      diffRef === 'HEAD'
        ? ['diff', '--stat', 'HEAD']
        : ['diff', '--stat', baseHead];
    stat = String((await runGit(statArgs, workspace))?.stdout ?? '').trim();
  } catch {
    try {
      stat = String((await runGit(['diff', '--stat'], workspace))?.stdout ?? '').trim();
    } catch {
      stat = '';
    }
  }

  try {
    const diffArgs =
      diffRef === 'HEAD'
        ? ['diff', '--no-color', '--no-ext-diff', 'HEAD']
        : ['diff', '--no-color', '--no-ext-diff', baseHead];
    diffText = String((await runGit(diffArgs, workspace))?.stdout ?? '');
  } catch {
    try {
      diffText = String((await runGit(['diff', '--no-color', '--no-ext-diff'], workspace))?.stdout ?? '');
    } catch {
      diffText = '';
    }
  }

  try {
    untracked = String(
      (await runGit(['ls-files', '--others', '--exclude-standard'], workspace))?.stdout ?? '',
    ).trim();
  } catch {
    untracked = '';
  }

  const headerLines = [
    `# Git Diff Snapshot`,
    `# Branch: ${snap.branch || '(detached)'}`,
    `# HEAD: ${snap.head || '(no-commits)'}`,
    ...(baseHead ? [`# Base HEAD: ${baseHead}`] : []),
    '',
    '## Summary (--stat)',
    stat || '(no tracked diff)',
  ];

  if (untracked) {
    headerLines.push('', '## Untracked Files', untracked);
  }

  headerLines.push('', '## Diff', '');
  const header = headerLines.join('\n');
  let combined = `${header}${diffText || '(empty tracked diff)\n'}`;
  let truncated = false;

  const buf = Buffer.from(combined, 'utf8');
  if (Number.isFinite(maxBytes) && maxBytes > 0 && buf.length > maxBytes) {
    truncated = true;
    const notice = `\n\n# [TRUNCATED: diff exceeded ${maxBytes} bytes; inspect local repo at ${snap.head || 'HEAD'}]\n`;
    const budget = Math.max(0, maxBytes - Buffer.byteLength(notice, 'utf8'));
    combined = `${buf.subarray(0, budget).toString('utf8')}${notice}`;
  }

  fsImpl.mkdirSync(path.dirname(outputPath), { recursive: true });
  fsImpl.writeFileSync(outputPath, combined, 'utf8');

  const statLines = String(stat || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let shortStat = statLines.length > 0 ? statLines[statLines.length - 1] : '';
  const untrackedCount = untracked ? untracked.split(/\r?\n/).filter(Boolean).length : 0;
  if (!shortStat && untrackedCount > 0) {
    shortStat = `${untrackedCount} untracked file${untrackedCount > 1 ? 's' : ''}`;
  } else if (shortStat && untrackedCount > 0) {
    shortStat = `${shortStat}, +${untrackedCount} untracked`;
  }

  return {
    captured: true,
    head: snap.head,
    branch: snap.branch,
    diffPath: outputPath,
    truncated,
    stat,
    shortStat,
  };
}
