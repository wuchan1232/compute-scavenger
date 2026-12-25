import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexRunner, parseCodexJsonlEvents } from '../src/runners/codex.mjs';

test('parseCodexJsonlEvents extracts thread_id, actual model, and error messages', () => {
  const sample = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thr_12345' }),
    JSON.stringify({ type: 'turn.started', model: 'gpt-6.2-sol' }),
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'agent_message', text: '{"status":"done"}' },
    }),
  ].join('\n');

  const parsed = parseCodexJsonlEvents(sample);
  assert.equal(parsed.threadId, 'thr_12345');
  assert.equal(parsed.actualModel, 'gpt-6.2-sol');
  assert.equal(parsed.lastAgentMessage, '{"status":"done"}');
  assert.equal(parsed.errors.length, 0);
});

test('codexRunner.execute passes read-only sandbox flags, stdin prompt, images, and renders 5-section feedback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-runner-'));
  const feedbackPath = path.join(tmpDir, 'feedback', 'h1-review-r1.md');
  const imgPath = path.join(tmpDir, 'shot.png');
  fs.writeFileSync(imgPath, 'png', 'utf8');

  let capturedArgs = null;
  let capturedPrompt = '';

  try {
    const res = await codexRunner.execute(
      {
        handoffId: 'h1',
        taskId: 'h1-review-r1',
        title: '只读复核',
        stage: 'review',
        round: 1,
        mode: 'read-only',
        workspace: tmpDir,
        model: 'gpt-6.2-sol',
        images: [imgPath],
        prompt: '请只读审查代码',
        feedbackPath,
      },
      {
        config: { stateDir: tmpDir, codexCmd: 'codex', codexTimeoutMs: 5000 },
        runCodexProcess: async (_cmd, args, opts) => {
          capturedArgs = args;
          capturedPrompt = opts.prompt;
          const outIdx = args.indexOf('-o');
          const outFile = args[outIdx + 1];
          fs.writeFileSync(
            outFile,
            JSON.stringify({
              status: 'done',
              verdict: 'needs_revision',
              decision_owner: 'runner',
              completed: '发现 src/a.mjs 第 12 行缺少边界校验',
              verified: 'node --test PASS',
              unverified: '未测高并发场景',
              artifacts: 'src/a.mjs',
              next_steps: '补充空输入处理',
            }),
            'utf8',
          );
          return {
            exitCode: 0,
            stdout: [
              JSON.stringify({ type: 'thread.started', thread_id: 'thr_abc' }),
              JSON.stringify({ type: 'turn.started', model: 'gpt-6.2-sol' }),
            ].join('\n'),
            stderr: '',
          };
        },
      },
    );

    assert.ok(capturedArgs.includes('--sandbox'));
    assert.ok(capturedArgs.includes('read-only'));
    assert.ok(capturedArgs.includes('sandbox_mode="read-only"'));
    assert.ok(capturedArgs.includes('-i'));
    assert.equal(capturedArgs[capturedArgs.length - 1], '-');
    assert.equal(capturedPrompt, '请只读审查代码');

    assert.equal(res.conversationId, 'thr_abc');
    assert.equal(res.actualModel, 'gpt-6.2-sol');
    assert.equal(res.verdict, 'needs_revision');
    assert.ok(fs.existsSync(feedbackPath));
    const fbText = fs.readFileSync(feedbackPath, 'utf8');
    assert.match(fbText, /verdict: needs_revision/);
    assert.match(fbText, /发现 src\/a\.mjs 第 12 行缺少边界校验/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('codexRunner.resume uses exec resume without --sandbox and overrides sandbox_mode via -c', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-resume-'));
  let capturedArgs = null;

  try {
    const res = await codexRunner.resume(
      {
        handoffId: 'h2',
        taskId: 'h2-fix-r1',
        stage: 'fix',
        round: 1,
        mode: 'write',
        workspace: tmpDir,
        conversationId: 'thr_prev',
      },
      '请按审查意见修复',
      {
        config: { stateDir: tmpDir, codexCmd: 'codex', codexTimeoutMs: 5000 },
        runCodexProcess: async (_cmd, args) => {
          capturedArgs = args;
          const outFile = args[args.indexOf('-o') + 1];
          fs.writeFileSync(
            outFile,
            JSON.stringify({
              status: 'done',
              verdict: 'deliverable',
              decision_owner: 'none',
              completed: '已修复',
              verified: 'tests PASS',
              unverified: '无',
              artifacts: 'src/a.mjs',
              next_steps: '无',
            }),
            'utf8',
          );
          return { exitCode: 0, stdout: JSON.stringify({ type: 'thread.started', thread_id: 'thr_prev' }), stderr: '' };
        },
      },
    );

    assert.equal(capturedArgs[0], 'exec');
    assert.equal(capturedArgs[1], 'resume');
    assert.equal(capturedArgs.includes('--sandbox'), false);
    assert.ok(capturedArgs.includes('sandbox_mode="workspace-write"'));
    assert.ok(capturedArgs.includes('thr_prev'));
    assert.equal(res.verdict, 'deliverable');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
