import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTaskDocument, updateFrontmatter } from '../src/frontmatter.mjs';

test('parses valid CRLF YAML frontmatter and preserves body', () => {
  const raw = '---\r\ntask_id: t1\r\nstatus: ready\r\nworkspace: "C:\\\\workspace\\\\Demo"\r\n---\r\n# Title\r\nBody\r\n';
  const parsed = parseTaskDocument(raw);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.meta.task_id, 't1');
  assert.equal(parsed.meta.status, 'ready');
  assert.equal(parsed.meta.workspace, 'C:\\workspace\\Demo');
  assert.equal(parsed.eol, '\r\n');
  assert.match(parsed.body, /^# Title/);
});

test('returns hasFrontmatter false for plain markdown without header', () => {
  const parsed = parseTaskDocument('# Just a heading\nHello');
  assert.equal(parsed.hasFrontmatter, false);
  assert.deepEqual(parsed.meta, {});
  assert.equal(parsed.body, '# Just a heading\nHello');
});

test('updateFrontmatter patches existing keys, adds new keys, and inserts frontmatter when absent', () => {
  const updated = updateFrontmatter('---\ntask_id: t1\nstatus: ready\n---\nHello', { status: 'running', conversation_id: 'c-1' });
  const reparsed = parseTaskDocument(updated);
  assert.equal(reparsed.meta.status, 'running');
  assert.equal(reparsed.meta.conversation_id, 'c-1');
  assert.equal(reparsed.body.trim(), 'Hello');

  const inserted = updateFrontmatter('# Plain', { task_id: 't2', status: 'ready' });
  assert.equal(parseTaskDocument(inserted).meta.task_id, 't2');
});

test('handles UTF-8 BOM, single-quoted values, and colons in values', () => {
  const raw = "\uFEFF---\ntask_id: 't-bom'\nurl: https://example.com:8443/path\nnote: 'it''s fine'\n---\nBody text\n";
  const parsed = parseTaskDocument(raw);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.meta.task_id, 't-bom');
  assert.equal(parsed.meta.url, 'https://example.com:8443/path');
  assert.equal(parsed.meta.note, "it's fine");
  assert.equal(parsed.eol, '\n');
  assert.equal(parsed.body, 'Body text\n');
});

test('updateFrontmatter preserves CRLF, Windows paths, and handles empty or BOM documents', () => {
  const raw = '\uFEFF---\r\ntask_id: t3\r\n---\r\n# Heading\r\n';
  const updated = updateFrontmatter(raw, { workspace: 'C:\\workspace\\Demo', status: 'done' });
  assert.ok(updated.includes('\r\n'));
  const reparsed = parseTaskDocument(updated);
  assert.equal(reparsed.meta.task_id, 't3');
  assert.equal(reparsed.meta.workspace, 'C:\\workspace\\Demo');
  assert.equal(reparsed.meta.status, 'done');
  assert.equal(reparsed.body, '# Heading\r\n');

  const emptyParsed = parseTaskDocument('');
  assert.equal(emptyParsed.hasFrontmatter, false);
  assert.deepEqual(emptyParsed.meta, {});
  assert.equal(emptyParsed.body, '');
  const emptyInserted = updateFrontmatter('', { task_id: 't4' });
  assert.equal(emptyInserted, '---\ntask_id: t4\n---\n');
});

test('empty frontmatter does not swallow body before horizontal rule ---', () => {
  const raw = '---\n---\nBody\n---\nMore\n';
  const parsed = parseTaskDocument(raw);
  assert.equal(parsed.hasFrontmatter, true);
  assert.deepEqual(parsed.meta, {});
  assert.equal(parsed.body, 'Body\n---\nMore\n');

  const updated = updateFrontmatter(raw, { status: 'ready' });
  assert.equal(updated, '---\nstatus: ready\n---\nBody\n---\nMore\n');
});
