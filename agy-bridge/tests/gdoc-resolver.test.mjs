import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveGdocToMarkdown } from '../src/gdoc-resolver.mjs';

test('resolveGdocToMarkdown never reads .gdoc directly, searches exact Google Doc, and pulls markdown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdoc-resolver-'));
  try {
    const gdocPath = 'C:\\handoff\\Agy-Handoff\\_inbox\\架构设计方案.gdoc';
    const outMdPath = path.join(tmpDir, 'out', '架构设计方案.md');
    const calls = [];

    const fsProxy = {
      mkdirSync: (...args) => fs.mkdirSync(...args),
      readFileSync: (targetPath, ...rest) => {
        if (String(targetPath).toLowerCase().endsWith('.gdoc')) {
          throw new Error('FORBIDDEN: must never call readFileSync on .gdoc');
        }
        return fs.readFileSync(targetPath, ...rest);
      },
    };

    const runner = async (file, args, opts) => {
      calls.push({ file, args, opts });
      assert.equal(file, 'cmd.exe');
      assert.deepEqual(args.slice(0, 3), ['/d', '/s', '/c']);
      const cmdLine = args[3];

      if (cmdLine.includes('gdrive.cmd')) {
        assert.ok(cmdLine.includes('"readonly" "search" "--json" "--name-contains" "架构设计方案"'));
        return {
          stdout: JSON.stringify([
            {
              id: 'wrong-md-id',
              name: '架构设计方案',
              mimeType: 'text/markdown',
              modifiedTime: '2026-11-17T04:00:00.000Z',
            },
            {
              id: 'wrong-partial-id',
              name: '架构设计方案-旧版',
              mimeType: 'application/vnd.google-apps.document',
              modifiedTime: '2026-11-17T04:30:00.000Z',
            },
            {
              id: 'doc-older-id',
              name: '架构设计方案',
              mimeType: 'application/vnd.google-apps.document',
              modifiedTime: '2026-11-16T10:00:00.000Z',
            },
            {
              id: 'doc-latest-id',
              name: '架构设计方案',
              mimeType: 'application/vnd.google-apps.document',
              modifiedTime: '2026-11-17T05:00:00.000Z',
            },
          ]),
          stderr: '',
        };
      }

      if (cmdLine.includes('gdocs.cmd')) {
        assert.ok(cmdLine.includes('"readonly" "pull" "doc-latest-id"'));
        assert.ok(cmdLine.includes(`"${outMdPath}"`));
        fs.writeFileSync(outMdPath, '# 架构设计方案\n\nConverted markdown body.\n', 'utf8');
        return { stdout: 'Pulled markdown', stderr: '' };
      }

      throw new Error(`Unexpected command: ${cmdLine}`);
    };

    const result = await resolveGdocToMarkdown(gdocPath, outMdPath, {
      config: {
        gdriveCmd: 'C:\\Users\\Test User\\.gemini\\antigravity\\bin\\gdrive.cmd',
        gdocsCmd: 'C:\\Users\\Test User\\.gemini\\antigravity\\bin\\gdocs.cmd',
      },
      runner,
      fs: fsProxy,
    });

    assert.equal(calls.length, 2);
    assert.deepEqual(result, {
      docId: 'doc-latest-id',
      mdPath: outMdPath,
      content: '# 架构设计方案\n\nConverted markdown body.\n',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveGdocToMarkdown throws descriptive error when no matching remote Google Doc ID is found', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdoc-miss-'));
  try {
    const gdocPath = 'C:\\handoff\\Agy-Handoff\\_inbox\\Missing Doc.gdoc';
    const outMdPath = path.join(tmpDir, 'Missing Doc.md');

    await assert.rejects(
      () =>
        resolveGdocToMarkdown(gdocPath, outMdPath, {
          config: {
            gdriveCmd: 'C:\\bin\\gdrive.cmd',
            gdocsCmd: 'C:\\bin\\gdocs.cmd',
          },
          runner: async () => ({
            stdout: JSON.stringify([
              {
                id: 'partial-only',
                name: 'Missing Doc Copy',
                mimeType: 'application/vnd.google-apps.document',
              },
              {
                id: 'non-doc',
                name: 'Missing Doc',
                mimeType: 'application/pdf',
              },
            ]),
            stderr: '',
          }),
        }),
      /No matching Google Doc found for "Missing Doc"/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
