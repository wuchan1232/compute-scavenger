import fs from 'node:fs';
import path from 'node:path';
import { runBatchFile } from './agentapi.mjs';
import { getConfig } from './config.mjs';

const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';

function parseSearchResults(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? '').trim());
  } catch (err) {
    throw new Error(`Failed to parse gdrive search JSON output: ${err.message}`);
  }
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && Array.isArray(parsed.files)) {
    return parsed.files;
  }
  return [];
}

function selectMatchingGoogleDoc(entries, docName) {
  const matches = entries.filter(
    (entry) =>
      entry &&
      !entry.trashed &&
      entry.mimeType === GOOGLE_DOC_MIME &&
      entry.name === docName &&
      typeof entry.id === 'string' &&
      entry.id.trim().length > 0,
  );
  if (matches.length === 0) {
    return null;
  }
  matches.sort((a, b) => {
    const tA = Date.parse(a.modifiedTime || '') || 0;
    const tB = Date.parse(b.modifiedTime || '') || 0;
    return tB - tA;
  });
  return matches[0];
}

/**
 * Resolve a Google DriveFS `.gdoc` virtual file to a local Markdown file without ever reading
 * the `.gdoc` stream directly (which fails with `Incorrect function` on Windows DriveFS).
 * @param {string} gdocPath
 * @param {string} outMdPath
 * @param {object} [deps]
 * @returns {Promise<{ docId: string, mdPath: string, content: string }>}
 */
export async function resolveGdocToMarkdown(gdocPath, outMdPath, deps = {}) {
  if (!gdocPath || typeof gdocPath !== 'string' || !gdocPath.trim()) {
    throw new Error('resolveGdocToMarkdown requires a non-empty gdocPath');
  }
  if (!outMdPath || typeof outMdPath !== 'string' || !outMdPath.trim()) {
    throw new Error('resolveGdocToMarkdown requires a non-empty outMdPath');
  }

  const docName = path.basename(gdocPath).replace(/\.gdoc$/i, '').trim();
  if (!docName) {
    throw new Error(`Cannot determine Google Doc name from path: ${gdocPath}`);
  }

  const cfg = deps.config ?? getConfig(deps.env);
  const fsImpl = deps.fs ?? fs;
  const runner = deps.runner;

  const { stdout: searchStdout = '' } = await runBatchFile(
    cfg.gdriveCmd,
    ['readonly', 'search', '--json', '--name-contains', docName],
    {},
    runner,
  );

  const entries = parseSearchResults(searchStdout);
  const match = selectMatchingGoogleDoc(entries, docName);
  if (!match) {
    throw new Error(
      `No matching Google Doc found for "${docName}" (${GOOGLE_DOC_MIME}) from ${gdocPath}`,
    );
  }

  const mdPath = path.resolve(outMdPath);
  fsImpl.mkdirSync(path.dirname(mdPath), { recursive: true });

  await runBatchFile(
    cfg.gdocsCmd,
    ['readonly', 'pull', match.id, mdPath],
    {},
    runner,
  );

  const content = fsImpl.readFileSync(mdPath, 'utf8');
  return {
    docId: match.id,
    mdPath,
    content,
  };
}
