import fs from 'node:fs';
import path from 'node:path';
import { sha256Buffer } from './state.mjs';
import { parseAttachmentSliceSpec } from './contracts.mjs';

const MANIFEST_VERSION = 4;
const INLINE_PREVIEW_MAX_FILE_CHARS = 16_000;
const INLINE_PREVIEW_MAX_TOTAL_CHARS = 24_000;

function sanitizeFileName(name, fallback = 'file.txt') {
  const cleaned = String(name || '')
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
    .replace(/\.+$/, '')
    .slice(0, 80);
  return cleaned || fallback;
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

function normalizeRawAttachmentList(rawAttachments) {
  if (!rawAttachments) {
    return [];
  }
  if (Array.isArray(rawAttachments)) {
    return rawAttachments
      .flatMap((entry) =>
        typeof entry === 'string'
          ? entry
              .split(/[\r\n,]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      )
      .filter(Boolean);
  }
  return String(rawAttachments)
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Load an existing immutable attachment manifest snapshot (used for Auto-Bounce rounds).
 */
export function loadAttachmentManifest(manifestPath, { fs: fsImpl = fs } = {}) {
  if (!manifestPath || !fsImpl.existsSync(manifestPath)) {
    return null;
  }
  try {
    const rawBuf = fsImpl.readFileSync(manifestPath);
    const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf ?? ''), 'utf8');
    const parsed = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.files)) {
      return null;
    }
    return {
      manifest: parsed,
      manifestPath,
      manifestSha256: sha256Buffer(buf),
    };
  } catch {
    return null;
  }
}

/**
 * Prepare an immutable Drive attachment snapshot directory + machine-verifiable manifest.json.
 * Eliminates the 24k/80k single-file inline truncation ceiling while strictly preserving line-range slices.
 */
export function prepareDriveAttachmentBundle({
  rawAttachments = null,
  workspace = '',
  feedbackDir = '',
  handoffId = '',
  round = 1,
  handoffRoot = '',
  diffPath = '',
  allowMissing = false,
  shards = null,
  reuseManifestPath = '',
  expectedManifestSha256 = '',
  fs: fsImpl = fs,
} = {}) {
  if (reuseManifestPath) {
    const reused = loadAttachmentManifest(reuseManifestPath, { fs: fsImpl });
    if (reused) {
      if (
        expectedManifestSha256 &&
        String(expectedManifestSha256).trim().toLowerCase() !== String(reused.manifestSha256 || '').toLowerCase()
      ) {
        throw new Error(
          `Frozen attachment manifest digest mismatch (${reuseManifestPath}): expected ${String(expectedManifestSha256).slice(0, 12)}, got ${String(reused.manifestSha256 || '').slice(0, 12)}.`,
        );
      }
      const files = reused.manifest.files || [];
      return {
        reused: true,
        bundleDir: path.dirname(reuseManifestPath),
        bundleRel: formatRelativeToRoot(path.dirname(reuseManifestPath), handoffRoot),
        manifestPath: reuseManifestPath,
        manifestRel: formatRelativeToRoot(reuseManifestPath, handoffRoot),
        manifestSha256: reused.manifestSha256,
        files,
        missing: [],
        baseHashes: reused.manifest.base_hashes || {},
        totalBytes: files.reduce((sum, f) => sum + Number(f.bytes || 0), 0),
        manifest: reused.manifest,
      };
    }
    if (expectedManifestSha256) {
      throw new Error(`Frozen attachment manifest is missing or unreadable: ${reuseManifestPath}`);
    }
  }

  const baseDir = workspace ? path.resolve(workspace) : process.cwd();
  const rawList = normalizeRawAttachmentList(rawAttachments);
  const seen = new Set();
  const missing = [];
  const files = [];
  const baseHashes = {};

  const bundleDir = path.join(feedbackDir, `${handoffId}-r${round}`);
  const attachmentsDir = path.join(bundleDir, 'attachments');

  let seq = 1;
  const ensureDirs = () => {
    fsImpl.mkdirSync(attachmentsDir, { recursive: true });
  };

  if (diffPath && fsImpl.existsSync(diffPath)) {
    ensureDirs();
    const diffBufRaw = fsImpl.readFileSync(diffPath);
    const diffBuf = Buffer.isBuffer(diffBufRaw) ? diffBufRaw : Buffer.from(String(diffBufRaw ?? ''), 'utf8');
    const diffSha = sha256Buffer(diffBuf);
    const targetName = 'A000-diff.patch';
    const targetAbs = path.join(attachmentsDir, targetName);
    fsImpl.writeFileSync(targetAbs, diffBuf);
    files.push({
      id: 'A000',
      path: `attachments/${targetName}`,
      drive_rel: formatRelativeToRoot(targetAbs, handoffRoot),
      source: path.basename(diffPath),
      range: null,
      bytes: diffBuf.length,
      sha256: diffSha,
      required: true,
      kind: 'diff',
    });
  }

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

    if (!fsImpl.existsSync(resolved)) {
      missing.push(resolved);
      continue;
    }

    if (typeof fsImpl.statSync === 'function') {
      try {
        const st = fsImpl.statSync(resolved);
        if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
          continue;
        }
      } catch {
        // Proceed to read
      }
    }

    const relFromWs = workspace ? path.relative(baseDir, resolved).replace(/\\/g, '/') : '';
    const sourceLogical =
      relFromWs && !relFromWs.startsWith('..') && !path.isAbsolute(relFromWs)
        ? relFromWs
        : path.basename(resolved);

    const rawFile = fsImpl.readFileSync(resolved);
    const fullBuf = Buffer.isBuffer(rawFile) ? rawFile : Buffer.from(String(rawFile ?? ''), 'utf8');

    if (relFromWs && !relFromWs.startsWith('..') && !path.isAbsolute(relFromWs)) {
      baseHashes[sourceLogical] = sha256Buffer(fullBuf);
    }

    let payloadBuf = fullBuf;
    let rangeLabel = null;
    if (spec.startLine !== null && spec.endLine !== null) {
      const text = fullBuf.toString('utf8').replace(/^\uFEFF/, '');
      const lines = text.split(/\r?\n/);
      const actualEnd = Math.min(spec.endLine, lines.length);
      const sliced = lines.slice(spec.startLine - 1, actualEnd).join('\n');
      payloadBuf = Buffer.from(sliced, 'utf8');
      rangeLabel = `L${spec.startLine}-${actualEnd}`;
    }

    ensureDirs();
    const id = `A${String(seq).padStart(3, '0')}`;
    seq += 1;
    const targetName = `${id}-${sanitizeFileName(path.basename(resolved))}`;
    const targetAbs = path.join(attachmentsDir, targetName);
    fsImpl.writeFileSync(targetAbs, payloadBuf);

    files.push({
      id,
      path: `attachments/${targetName}`,
      drive_rel: formatRelativeToRoot(targetAbs, handoffRoot),
      source: sourceLogical,
      range: rangeLabel,
      bytes: payloadBuf.length,
      sha256: sha256Buffer(payloadBuf),
      required: true,
      kind: rangeLabel ? 'slice' : 'file',
    });
  }

  if (missing.length > 0 && !allowMissing) {
    throw new Error(`Missing attachment(s): ${missing.join(', ')}`);
  }

  if (files.length === 0) {
    return {
      reused: false,
      bundleDir: '',
      bundleRel: '',
      manifestPath: '',
      manifestRel: '',
      manifestSha256: '',
      files: [],
      missing,
      baseHashes,
      totalBytes: 0,
      manifest: null,
    };
  }

  const manifest = {
    version: MANIFEST_VERSION,
    handoff_id: handoffId,
    round: Number(round || 1),
    created_at: new Date().toISOString(),
    attachments_dir: formatRelativeToRoot(attachmentsDir, handoffRoot),
    files,
    ...(Array.isArray(shards) && shards.length > 0 ? { shards } : {}),
    ...(Object.keys(baseHashes).length > 0 ? { base_hashes: baseHashes } : {}),
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestPath = path.join(bundleDir, 'manifest.json');
  fsImpl.mkdirSync(bundleDir, { recursive: true });
  fsImpl.writeFileSync(manifestPath, manifestText, 'utf8');

  return {
    reused: false,
    bundleDir,
    bundleRel: formatRelativeToRoot(bundleDir, handoffRoot),
    manifestPath,
    manifestRel: formatRelativeToRoot(manifestPath, handoffRoot),
    manifestSha256: sha256Buffer(Buffer.from(manifestText, 'utf8')),
    files,
    missing,
    baseHashes,
    totalBytes: files.reduce((sum, f) => sum + Number(f.bytes || 0), 0),
    manifest,
  };
}

export function shouldInlineSmallBundle(bundle) {
  if (!bundle || !Array.isArray(bundle.files) || bundle.files.length === 0) {
    return false;
  }
  if (bundle.totalBytes > INLINE_PREVIEW_MAX_TOTAL_CHARS) {
    return false;
  }
  return bundle.files.every((f) => Number(f.bytes || 0) <= INLINE_PREVIEW_MAX_FILE_CHARS);
}
