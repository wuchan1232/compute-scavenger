import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli.mjs';
import { parseTaskDocument } from '../src/frontmatter.mjs';
import { createStateStore } from '../src/state.mjs';

function makeBufferStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    text() {
      return out;
    },
  };
}

test('CLI draft -> send preview -> send --yes moves draft atomically to tasks/ as status: ready', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-handoff-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const workspace = path.join(root, 'MyProj');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const attachFile = path.join(workspace, 'spec.md');
  fs.writeFileSync(attachFile, '# spec', 'utf8');

  try {
    const cfg = { stateDir, handoffRoot, defaultWorkspaceRoot: root };

    // 1. Create draft in _drafts/
    const out1 = makeBufferStream();
    const err1 = makeBufferStream();
    const code1 = await runCli(
      [
        'draft',
        '--handoff-id',
        'myproj-d1',
        '-w',
        workspace,
        '-p',
        'MyProj',
        '--drafter',
        'dot',
        '--runner',
        'agy',
        '--mode',
        'write',
        '--attachments',
        'spec.md',
        '--prompt',
        '实现草稿测试功能',
        '--json',
      ],
      { config: cfg, stdout: out1, stderr: err1 },
    );
    assert.equal(code1, 0, err1.text());
    const draftRes = JSON.parse(out1.text());
    assert.equal(draftRes.status, 'draft');
    assert.ok(draftRes.draftPath.includes('_drafts'));
    assert.ok(fs.existsSync(draftRes.draftPath));

    // 2. Preview send without --yes: does NOT move file
    const out2 = makeBufferStream();
    const err2 = makeBufferStream();
    const code2 = await runCli(['send', 'myproj-d1.md'], { config: cfg, stdout: out2, stderr: err2 });
    assert.equal(code2, 0, err2.text());
    assert.match(out2.text(), /NOT sent yet/);
    assert.match(out2.text(), /spec\.md/);
    assert.equal(fs.existsSync(draftRes.draftPath), true);

    // 3. Confirm send with --yes --approved-by reviewer
    const out3 = makeBufferStream();
    const err3 = makeBufferStream();
    const code3 = await runCli(['send', 'myproj-d1', '--approved-by', 'reviewer', '--yes'], {
      config: cfg,
      stdout: out3,
      stderr: err3,
    });
    assert.equal(code3, 0, err3.text());
    assert.equal(fs.existsSync(draftRes.draftPath), false);
    const destPath = path.join(handoffRoot, 'MyProj', 'tasks', 'myproj-d1.md');
    assert.equal(fs.existsSync(destPath), true);
    const parsed = parseTaskDocument(fs.readFileSync(destPath, 'utf8'));
    assert.equal(parsed.meta.status, 'ready');
    assert.equal(parsed.meta.approved_by, 'reviewer');
    assert.equal(parsed.meta.drafter, 'dot');

    // 4. chain command reads chain record
    const store = createStateStore(stateDir);
    store.upsertChain({
      handoff_id: 'myproj-d1',
      status: 'done',
      verdict: 'deliverable',
      runner: 'agy',
      actual_runner: 'agy',
      actual_model: 'agy-default',
      project: 'MyProj',
      workspace,
      steps: [{ stage: 'execute', round: 1, status: 'done', actual_runner: 'agy', actual_model: 'agy-default' }],
    });
    const out4 = makeBufferStream();
    const err4 = makeBufferStream();
    const code4 = await runCli(['chain', 'myproj-d1'], {
      config: cfg,
      stateStore: store,
      stdout: out4,
      stderr: err4,
      probeBridgeDaemon: async () => null,
    });
    assert.equal(code4, 0, err4.text());
    assert.match(out4.text(), /Handoff ID: myproj-d1/);
    assert.match(out4.text(), /Verdict: deliverable/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
