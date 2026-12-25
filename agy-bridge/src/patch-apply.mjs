import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertJobOwnerEpoch } from './handoff.mjs';
import { sha256Buffer } from './state.mjs';

function writeTempAndReplaceSync(targetPath, dataBuffer, fsImpl) {
  const dir = path.dirname(targetPath);
  fsImpl.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.agy-patch-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fsImpl.writeFileSync(tmpPath, dataBuffer);
    fsImpl.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fsImpl.existsSync(tmpPath)) {
        fsImpl.unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

function verifyBaselineBeforeApply(operations, fsImpl) {
  const driftIssues = [];
  for (const op of operations) {
    const exists = fsImpl.existsSync(op.absPath);
    if (op.existed) {
      if (!exists) {
        driftIssues.push(`应用前复核失败：目标文件已被删除 "${op.path}"`);
        continue;
      }
      const curRaw = fsImpl.readFileSync(op.absPath);
      const curBuf = Buffer.isBuffer(curRaw) ? curRaw : Buffer.from(String(curRaw ?? ''), 'utf8');
      const curHash = sha256Buffer(curBuf);
      if (curHash !== op.baseSha256) {
        driftIssues.push(
          `应用前复核失败：文件基线漂移 "${op.path}"（期望 ${op.baseSha256.slice(0, 12)}，当前 ${curHash.slice(0, 12)}）`,
        );
      }
    } else if (exists) {
      driftIssues.push(`应用前复核失败：待新建文件已存在 "${op.path}"`);
    }
  }
  return driftIssues;
}

function rollbackAppliedOperations(applied, fsImpl) {
  const report = [];
  for (let i = applied.length - 1; i >= 0; i -= 1) {
    const entry = applied[i];
    try {
      if (!fsImpl.existsSync(entry.absPath)) {
        report.push({ path: entry.path, action: 'skipped_missing' });
        continue;
      }
      const curRaw = fsImpl.readFileSync(entry.absPath);
      const curBuf = Buffer.isBuffer(curRaw) ? curRaw : Buffer.from(String(curRaw ?? ''), 'utf8');
      const curHash = sha256Buffer(curBuf);
      // Never clobber concurrent user edits made after our write.
      if (curHash !== entry.nextSha256) {
        report.push({ path: entry.path, action: 'skipped_modified_externally' });
        continue;
      }
      if (entry.existed && entry.originalBuffer !== null) {
        writeTempAndReplaceSync(entry.absPath, entry.originalBuffer, fsImpl);
        report.push({ path: entry.path, action: 'restored' });
      } else {
        fsImpl.unlinkSync(entry.absPath);
        report.push({ path: entry.path, action: 'removed_new_file' });
      }
    } catch (err) {
      report.push({ path: entry.path, action: 'rollback_failed', error: err?.message || String(err) });
    }
  }
  return report;
}

function computeApplyMetrics(applied = []) {
  let filesCreated = 0;
  let filesEdited = 0;
  let linesAdded = 0;
  let linesDeleted = 0;
  let netLines = 0;
  let bytesWritten = 0;
  let editBlocks = 0;

  const files = applied.map((op) => {
    const isCreated = op.kind === 'write' && !op.existed;
    if (isCreated) {
      filesCreated += 1;
    } else {
      filesEdited += 1;
    }
    const added = Number.isFinite(op.addedLines) ? op.addedLines : Math.max(0, Number(op.deltaLines || 0));
    const deleted = Number.isFinite(op.deletedLines) ? op.deletedLines : Math.max(0, -Number(op.deltaLines || 0));
    const delta = Number.isFinite(op.deltaLines) ? op.deltaLines : added - deleted;
    const bytes = Number.isFinite(op.bytesWritten)
      ? op.bytesWritten
      : Buffer.isBuffer(op.nextBuffer)
        ? op.nextBuffer.length
        : 0;

    linesAdded += added;
    linesDeleted += deleted;
    netLines += delta;
    bytesWritten += bytes;
    editBlocks += Number(op.editCount || 1);

    return {
      path: op.path,
      kind: op.kind,
      existed: Boolean(op.existed),
      added_lines: added,
      deleted_lines: deleted,
      delta_lines: delta,
      bytes_written: bytes,
    };
  });

  return {
    files_applied: applied.length,
    files_created: filesCreated,
    files_edited: filesEdited,
    edit_blocks: editBlocks,
    lines_added: linesAdded,
    lines_deleted: linesDeleted,
    net_lines: netLines,
    bytes_written: bytesWritten,
    files,
  };
}

/**
 * Safely apply a validated patch plan under workspace lock with baseline recheck and guarded rollback.
 */
export async function applyPatchPlan({
  plan,
  expectedPlanHash = '',
  requireExpectedPlanHash = false,
  store = null,
  handoffId = '',
  jobId = '',
  expectedEpoch = undefined,
  fs: fsImpl = fs,
  afterEachWrite = null,
} = {}) {
  if (!plan || !plan.ok) {
    return {
      ok: false,
      error: `补丁计划未通过校验：${(plan?.issues || ['invalid_plan']).join('；')}`,
      appliedCount: 0,
      files: [],
      rolledBack: [],
    };
  }
  if (!plan.operations || plan.operations.length === 0) {
    return {
      ok: false,
      error: '补丁计划为空，没有可应用的文件改动。',
      appliedCount: 0,
      files: [],
      rolledBack: [],
    };
  }
  if (requireExpectedPlanHash && !String(expectedPlanHash || '').trim()) {
    return {
      ok: false,
      error: '受控补丁落盘要求提供已验收的 plan-hash，拒绝无绑定落盘。',
      appliedCount: 0,
      files: [],
      rolledBack: [],
    };
  }
  if (expectedPlanHash && expectedPlanHash.trim().toLowerCase() !== plan.planHash.toLowerCase()) {
    return {
      ok: false,
      error: `plan-hash 不匹配（期望 ${expectedPlanHash}，实际 ${plan.planHash}），拒绝落盘。`,
      appliedCount: 0,
      files: [],
      rolledBack: [],
    };
  }

  const execute = async () => {
    const epochCheck = assertJobOwnerEpoch(store, jobId, expectedEpoch);
    if (!epochCheck.ok) {
      return {
        ok: false,
        reason: epochCheck.reason,
        error: epochCheck.error,
        planHash: plan.planHash,
        appliedCount: 0,
        files: [],
        rolledBack: [],
      };
    }
    const driftIssues = verifyBaselineBeforeApply(plan.operations, fsImpl);
    if (driftIssues.length > 0) {
      return {
        ok: false,
        error: driftIssues.join('；'),
        planHash: plan.planHash,
        appliedCount: 0,
        files: [],
        rolledBack: [],
      };
    }

    const applied = [];
    try {
      for (const op of plan.operations) {
        writeTempAndReplaceSync(op.absPath, op.nextBuffer, fsImpl);
        applied.push(op);
        if (typeof afterEachWrite === 'function') {
          await afterEachWrite(op);
        }
      }
      const metrics = computeApplyMetrics(applied);
      return {
        ok: true,
        planHash: plan.planHash,
        appliedCount: applied.length,
        metrics,
        files: applied.map((op) => ({
          path: op.path,
          kind: op.kind,
          existed: Boolean(op.existed),
          addedLines: op.addedLines ?? Math.max(0, Number(op.deltaLines || 0)),
          deletedLines: op.deletedLines ?? Math.max(0, -Number(op.deltaLines || 0)),
          deltaLines: op.deltaLines ?? 0,
          bytesWritten: op.bytesWritten ?? (Buffer.isBuffer(op.nextBuffer) ? op.nextBuffer.length : 0),
          baseSha256: op.baseSha256,
          nextSha256: op.nextSha256,
        })),
        rolledBack: [],
      };
    } catch (err) {
      const rollbackReport = rollbackAppliedOperations(applied, fsImpl);
      return {
        ok: false,
        error: `补丁落盘中途失败并已触发回滚：${err?.message || String(err)}`,
        planHash: plan.planHash,
        appliedCount: 0,
        files: [],
        rolledBack: rollbackReport,
      };
    }
  };

  if (store && typeof store.withWorkspaceLock === 'function') {
    return store.withWorkspaceLock(
      plan.workspace,
      { purpose: 'patch_apply', handoff_id: handoffId || '' },
      execute,
    );
  }
  return execute();
}
