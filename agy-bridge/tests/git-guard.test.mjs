import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  captureGitStatusSnapshot,
  detectReadOnlyViolation,
  captureDiffSnapshot,
} from '../src/git-guard.mjs';

function initTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-guard-'));
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'app.txt'), 'line1\n', 'utf8');
  execFileSync('git', ['add', 'app.txt'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
  return dir;
}

test('git-guard detects read-only violations and passes when unchanged', async () => {
  const repo = initTempGitRepo();
  try {
    const before = await captureGitStatusSnapshot(repo);
    assert.equal(before.isGitRepo, true);
    assert.ok(before.head.length >= 6);

    const unchanged = await captureGitStatusSnapshot(repo);
    assert.equal(detectReadOnlyViolation(before, unchanged).violated, false);

    fs.writeFileSync(path.join(repo, 'app.txt'), 'line1\nmutated\n', 'utf8');
    const after = await captureGitStatusSnapshot(repo);
    const check = detectReadOnlyViolation(before, after);
    assert.equal(check.violated, true);
    assert.ok(check.changedFiles.includes('app.txt'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('captureDiffSnapshot writes patch with HEAD and truncates oversized diffs', async () => {
  const repo = initTempGitRepo();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diff-out-'));
  try {
    fs.writeFileSync(path.join(repo, 'app.txt'), 'line1\n' + 'x'.repeat(2000) + '\n', 'utf8');
    const patchPath = path.join(outDir, 'test-diff-r1.patch');
    const res = await captureDiffSnapshot({
      workspace: repo,
      outputPath: patchPath,
      maxBytes: 600,
    });
    assert.equal(res.captured, true);
    assert.equal(res.truncated, true);
    assert.ok(fs.existsSync(patchPath));
    const text = fs.readFileSync(patchPath, 'utf8');
    assert.match(text, /TRUNCATED/);
    assert.match(text, /# HEAD:/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('git-guard degrades safely for non-git directories', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nongit-'));
  try {
    const snap = await captureGitStatusSnapshot(dir);
    assert.equal(snap.isGitRepo, false);
    const diffRes = await captureDiffSnapshot({
      workspace: dir,
      outputPath: path.join(dir, 'unused.patch'),
    });
    assert.equal(diffRes.captured, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
