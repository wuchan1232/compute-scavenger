import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createMcpHandler, startStdioMcp } from '../src/mcp.mjs';
import { parseCliArgs, runCli } from '../src/cli.mjs';
import { createStateStore } from '../src/state.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'src', 'cli.mjs');

function makeTempDirs(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-mcp-test-'));
  const stateDir = path.join(root, 'state');
  const handoffRoot = path.join(root, 'handoff');
  const workspace = path.join(root, 'workspaces', 'DemoProject');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(handoffRoot, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, handoffRoot, workspace };
}

function encodeContentLengthMessage(obj) {
  const json = JSON.stringify(obj);
  const len = Buffer.byteLength(json, 'utf8');
  return Buffer.from(`Content-Length: ${len}\r\n\r\n${json}`, 'utf8');
}

function parseContentLengthFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    const sepIdx = buf.indexOf('\r\n\r\n', offset);
    assert.notEqual(sepIdx, -1, `Expected CRLF header separator in output: ${buf.toString('utf8')}`);
    const header = buf.slice(offset, sepIdx).toString('ascii');
    const match = header.match(/Content-Length:\s*(\d+)/i);
    assert.ok(match, `Expected Content-Length header in: ${header}`);
    const len = Number(match[1]);
    const bodyStart = sepIdx + 4;
    const bodyEnd = bodyStart + len;
    assert.ok(bodyEnd <= buf.length, `Expected ${len} body bytes, got ${buf.length - bodyStart}`);
    frames.push(JSON.parse(buf.slice(bodyStart, bodyEnd).toString('utf8')));
    offset = bodyEnd;
  }
  return frames;
}

test('initialize returns protocolVersion and capabilities.tools, and notifications return null', async () => {
  const handler = createMcpHandler();

  const initResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    },
  });

  assert.equal(initResp.jsonrpc, '2.0');
  assert.equal(initResp.id, 1);
  assert.equal(typeof initResp.result.protocolVersion, 'string');
  assert.ok(initResp.result.protocolVersion.length > 0);
  assert.ok(initResp.result.capabilities);
  assert.ok(initResp.result.capabilities.tools);
  assert.equal(initResp.result.serverInfo.name, 'agy-bridge');

  const notifResp = await handler.handleMessage({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(notifResp, null);
});

test('tools/list returns exactly 5 tools with valid JSON input schemas', async () => {
  const handler = createMcpHandler();
  const resp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
  });

  assert.equal(resp.jsonrpc, '2.0');
  assert.equal(resp.id, 2);
  const tools = resp.result.tools;
  assert.equal(Array.isArray(tools), true);
  assert.equal(tools.length, 5);

  const names = tools.map((t) => t.name);
  assert.deepEqual(names, [
    'agy_dispatch',
    'agy_reply',
    'agy_status',
    'agy_read_feedback',
    'agy_chain_status',
  ]);

  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.inputSchema.properties, 'object');
    assert.equal(Array.isArray(tool.inputSchema.required), true);
  }

  const dispatchTool = tools.find((t) => t.name === 'agy_dispatch');
  assert.deepEqual(dispatchTool.inputSchema.required, ['prompt']);
  const replyTool = tools.find((t) => t.name === 'agy_reply');
  assert.deepEqual(replyTool.inputSchema.required, ['target', 'message']);
});

test('tools/call routes agy_dispatch (with handoffArchive: true and source: grok-bot defaults), agy_reply, and agy_status', async () => {
  const calls = [];
  const handler = createMcpHandler({
    dispatchTask: async (input) => {
      calls.push({ fn: 'dispatchTask', input });
      return {
        taskId: 'demo-001',
        status: 'running',
        conversationId: 'conv-abc',
        feedbackPath: 'G:\\Agy-Handoff\\Demo\\feedback\\demo-001-result.md',
        taskFilePath: 'G:\\Agy-Handoff\\Demo\\tasks\\demo-001.md',
      };
    },
    replyTask: async (target, message) => {
      calls.push({ fn: 'replyTask', target, message });
      return { conversationId: 'conv-abc', stdout: 'ok' };
    },
    getTaskStatus: async (taskId) => {
      calls.push({ fn: 'getTaskStatus', taskId });
      return { found: true, taskId, status: 'done' };
    },
  });

  const dispatchResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'agy_dispatch',
      arguments: {
        workspace: 'C:\\workspace\\DemoProject',
        prompt: 'Implement MCP server',
        title: 'MCP Task',
        model: 'pro',
      },
    },
  });

  assert.equal(calls[0].fn, 'dispatchTask');
  assert.equal(calls[0].input.workspace, 'C:\\workspace\\DemoProject');
  assert.equal(calls[0].input.prompt, 'Implement MCP server');
  assert.equal(calls[0].input.handoffArchive, true);
  assert.equal(calls[0].input.source, 'grok-bot');
  assert.equal(dispatchResp.result.isError, undefined);
  const dispatchBody = JSON.parse(dispatchResp.result.content[0].text);
  assert.equal(dispatchBody.taskId, 'demo-001');
  assert.equal(dispatchBody.conversationId, 'conv-abc');

  await handler.handleMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: {
      name: 'agy_dispatch',
      arguments: {
        workspace: 'C:\\workspace\\DemoProject',
        prompt: 'No archive',
        handoff_archive: false,
        source: 'custom-src',
      },
    },
  });
  assert.equal(calls[1].input.handoffArchive, false);
  assert.equal(calls[1].input.source, 'custom-src');

  const replyResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: {
      name: 'agy_reply',
      arguments: {
        target: 'demo-001',
        message: 'Please also verify CRLF.',
      },
    },
  });
  assert.equal(calls[2].fn, 'replyTask');
  assert.equal(calls[2].target, 'demo-001');
  assert.equal(calls[2].message, 'Please also verify CRLF.');
  assert.equal(JSON.parse(replyResp.result.content[0].text).conversationId, 'conv-abc');

  const statusResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: {
      name: 'agy_status',
      arguments: { task_id: 'demo-001' },
    },
  });
  assert.equal(calls[3].fn, 'getTaskStatus');
  assert.equal(calls[3].taskId, 'demo-001');
  assert.equal(JSON.parse(statusResp.result.content[0].text).status, 'done');

  const hubDispatchResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: {
      name: 'agy_dispatch',
      arguments: {
        prompt: 'Analyze where this belongs',
      },
    },
  });
  assert.equal(calls[4].fn, 'dispatchTask');
  assert.equal(calls[4].input.hub, true);
  assert.equal(calls[4].input.workspace, undefined);
  assert.notEqual(hubDispatchResp.result.isError, true);
});

test('tools/call for agy_read_feedback reads markdown by task_id or feedback_path and handles missing safely', async (t) => {
  const { stateDir, handoffRoot, workspace } = makeTempDirs(t);
  const store = createStateStore(stateDir);
  const feedbackPath = path.join(handoffRoot, 'DemoProject', 'feedback', 'fb-01-result.md');
  fs.mkdirSync(path.dirname(feedbackPath), { recursive: true });
  fs.writeFileSync(feedbackPath, '\uFEFF# Result\n\n完成测试 ✅\n', 'utf8');

  store.upsertTask({
    task_id: 'fb-01',
    status: 'done',
    workspace,
    feedback_path: feedbackPath,
  });

  const handler = createMcpHandler({
    config: { stateDir, handoffRoot },
    stateStore: store,
  });

  const byIdResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: { name: 'agy_read_feedback', arguments: { task_id: 'fb-01' } },
  });
  assert.notEqual(byIdResp.result.isError, true);
  const byIdData = JSON.parse(byIdResp.result.content[0].text);
  assert.equal(byIdData.taskId, 'fb-01');
  assert.equal(byIdData.feedbackPath, path.resolve(feedbackPath));
  assert.equal(byIdData.content, '# Result\n\n完成测试 ✅\n');

  const byPathResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: { name: 'agy_read_feedback', arguments: { feedback_path: feedbackPath } },
  });
  assert.notEqual(byPathResp.result.isError, true);
  assert.ok(byPathResp.result.content[0].text.includes('完成测试'));

  const missingTaskResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: { name: 'agy_read_feedback', arguments: { task_id: 'no-such-task' } },
  });
  assert.equal(missingTaskResp.result.isError, true);
  assert.match(missingTaskResp.result.content[0].text, /not found/i);

  const missingFileResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 23,
    method: 'tools/call',
    params: {
      name: 'agy_read_feedback',
      arguments: { feedback_path: path.join(handoffRoot, 'missing.md') },
    },
  });
  assert.equal(missingFileResp.result.isError, true);
  assert.match(missingFileResp.result.content[0].text, /not found/i);

  const emptyArgsResp = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 24,
    method: 'tools/call',
    params: { name: 'agy_read_feedback', arguments: {} },
  });
  assert.equal(emptyArgsResp.result.isError, true);
});

test('stdio MCP framing handles split Content-Length chunks with multi-byte UTF-8 CJK payloads', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdoutChunks = [];
  const stderrChunks = [];
  stdout.on('data', (chunk) => stdoutChunks.push(chunk));
  stderr.on('data', (chunk) => stderrChunks.push(chunk));

  const controller = startStdioMcp({
    stdin,
    stdout,
    stderr,
    dispatchTask: async (input) => ({
      taskId: 'cjk-01',
      status: 'running',
      echoPrompt: input.prompt,
    }),
  });

  const msg1 = encodeContentLengthMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  });
  const msg2 = encodeContentLengthMessage({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  const msg3 = encodeContentLengthMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'agy_dispatch',
      arguments: {
        workspace: 'C:\\workspace\\中文项目',
        prompt: '请检查 UTF-8 多字节字符处理 🚀 和换行逻辑',
      },
    },
  });

  const combined = Buffer.concat([msg1, msg2, msg3]);
  // Split at arbitrary byte boundaries including inside headers and multi-byte UTF-8 characters.
  for (let i = 0; i < combined.length; i += 7) {
    stdin.write(combined.subarray(i, i + 7));
  }
  stdin.end();

  await controller.closed;

  const outBuf = Buffer.concat(stdoutChunks);
  const frames = parseContentLengthFrames(outBuf);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].id, 1);
  assert.ok(frames[0].result.capabilities.tools);
  assert.equal(frames[1].id, 2);
  const callPayload = JSON.parse(frames[1].result.content[0].text);
  assert.equal(callPayload.echoPrompt, '请检查 UTF-8 多字节字符处理 🚀 和换行逻辑');
  assert.equal(Buffer.concat(stderrChunks).toString('utf8'), '');
});

test('stdio MCP framing handles split newline-delimited JSON lines with CJK payloads', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdoutChunks = [];
  stdout.on('data', (chunk) => stdoutChunks.push(chunk));

  const controller = startStdioMcp({
    stdin,
    stdout,
    stderr,
    getTaskStatus: async () => ({ counts: { total: 1 }, tasks: [{ taskId: '任务-1' }] }),
  });

  const line1 = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`;
  const line2 = `${JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'agy_status', arguments: {} },
  })}\r\n`;

  const combined = Buffer.from(line1 + line2, 'utf8');
  // Split right inside multi-byte CJK bytes and CRLF boundaries
  stdin.write(combined.subarray(0, 20));
  stdin.write(combined.subarray(20, 65));
  stdin.write(combined.subarray(65));
  stdin.end();

  await controller.closed;

  const outText = Buffer.concat(stdoutChunks).toString('utf8');
  const lines = outText.trim().split('\n');
  assert.equal(lines.length, 2);
  const resp1 = JSON.parse(lines[0]);
  const resp2 = JSON.parse(lines[1]);
  assert.equal(resp1.result.tools.length, 5);
  assert.equal(JSON.parse(resp2.result.content[0].text).tasks[0].taskId, '任务-1');
});

test('parseCliArgs parses dispatch, reply, status, and all supported flags', () => {
  const parsedDispatch = parseCliArgs([
    'dispatch',
    '--workspace',
    'C:\\workspace\\App',
    '--title',
    'Build CLI',
    '--source',
    'grok-bot',
    '--project',
    'App',
    '--model',
    'pro',
    '--conversation-id',
    'conv-123',
    '--handoff',
    '--json',
    'Run',
    'tests',
  ]);
  assert.equal(parsedDispatch.command, 'dispatch');
  assert.equal(parsedDispatch.workspace, 'C:\\workspace\\App');
  assert.equal(parsedDispatch.title, 'Build CLI');
  assert.equal(parsedDispatch.source, 'grok-bot');
  assert.equal(parsedDispatch.project, 'App');
  assert.equal(parsedDispatch.model, 'pro');
  assert.equal(parsedDispatch.conversationId, 'conv-123');
  assert.equal(parsedDispatch.handoffArchive, true);
  assert.equal(parsedDispatch.json, true);
  assert.deepEqual(parsedDispatch.positionals, ['Run', 'tests']);

  const parsedNoHandoff = parseCliArgs([
    'dispatch',
    '--workspace=C:\\workspace\\App',
    '--no-handoff',
    '--file',
    'task.md',
    '--prompt',
    'Inline prompt',
  ]);
  assert.equal(parsedNoHandoff.handoffArchive, false);
  assert.equal(parsedNoHandoff.file, 'task.md');
  assert.equal(parsedNoHandoff.prompt, 'Inline prompt');

  const parsedHelp = parseCliArgs(['--help']);
  assert.equal(parsedHelp.help, true);
});

test('CLI subprocess supports --help, status --json, and exits non-zero on unknown command', async (t) => {
  const { stateDir } = makeTempDirs(t);
  const store = createStateStore(stateDir);
  store.upsertTask({
    task_id: 'cli-task-1',
    status: 'done',
    workspace: 'C:\\workspace\\Demo',
    project: 'Demo',
    source: 'cli',
  });

  const helpRes = await execFileAsync(process.execPath, [CLI_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(helpRes.stdout, /Usage:/i);
  assert.match(helpRes.stdout, /dispatch/);
  assert.match(helpRes.stdout, /reply/);
  assert.match(helpRes.stdout, /status/);
  assert.match(helpRes.stdout, /watch/);
  assert.match(helpRes.stdout, /ensure-agy/);
  assert.match(helpRes.stdout, /mcp/);

  const statusRes = await execFileAsync(process.execPath, [CLI_PATH, 'status', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, AGY_BRIDGE_STATE_DIR: stateDir },
  });
  const parsedStatus = JSON.parse(statusRes.stdout);
  assert.equal(parsedStatus.counts.total, 1);
  assert.equal(parsedStatus.tasks[0].taskId, 'cli-task-1');

  await assert.rejects(
    execFileAsync(process.execPath, [CLI_PATH, 'unknown-command'], { encoding: 'utf8' }),
    (err) => {
      assert.notEqual(err.code, 0);
      assert.match(err.stderr, /unknown command/i);
      return true;
    },
  );
});

test('runCli routes dispatch, reply, ensure-agy, watch, and handles invalid flags/errors', async (t) => {
  const { root } = makeTempDirs(t);
  const promptFile = path.join(root, 'prompt.md');
  fs.writeFileSync(promptFile, '\uFEFF# Prompt from file\nRun checks.', 'utf8');

  const makeCaptureStream = () => {
    const chunks = [];
    return {
      write(chunk) {
        chunks.push(String(chunk));
      },
      text() {
        return chunks.join('');
      },
    };
  };

  let capturedDispatch = null;
  const out1 = makeCaptureStream();
  const err1 = makeCaptureStream();
  const code1 = await runCli(
    [
      'dispatch',
      '--workspace',
      root,
      '--file',
      promptFile,
      '--handoff',
      '--source',
      'manual-cli',
      '--json',
    ],
    {
      stdout: out1,
      stderr: err1,
      dispatchTask: async (input) => {
        capturedDispatch = input;
        return {
          taskId: 't-100',
          status: 'running',
          conversationId: 'conv-100',
          feedbackPath: path.join(root, 'fb.md'),
          taskFilePath: path.join(root, 'task.md'),
        };
      },
    },
  );
  assert.equal(code1, 0);
  assert.equal(capturedDispatch.handoffArchive, true);
  assert.equal(capturedDispatch.source, 'manual-cli');
  assert.equal(capturedDispatch.prompt, '# Prompt from file\nRun checks.');
  assert.equal(JSON.parse(out1.text()).taskId, 't-100');

  let capturedReply = null;
  const out2 = makeCaptureStream();
  const code2 = await runCli(['reply', '-c', 'conv-100', 'Check logs'], {
    stdout: out2,
    stderr: makeCaptureStream(),
    replyTask: async (target, message) => {
      capturedReply = { target, message };
      return { conversationId: target, stdout: 'ok' };
    },
  });
  assert.equal(code2, 0);
  assert.deepEqual(capturedReply, { target: 'conv-100', message: 'Check logs' });
  assert.match(out2.text(), /Conversation ID: conv-100/);

  const out3 = makeCaptureStream();
  const code3 = await runCli(['ensure-agy', '--json'], {
    stdout: out3,
    stderr: makeCaptureStream(),
    ensureAgyReady: async () => ({ ready: true, launched: false }),
  });
  assert.equal(code3, 0);
  assert.deepEqual(JSON.parse(out3.text()), { ready: true, launched: false });

  let watcherStarted = false;
  let watcherLogger = null;
  const customLogger = () => {};
  const err4 = makeCaptureStream();
  const code4 = await runCli(['watch'], {
    stdout: makeCaptureStream(),
    stderr: err4,
    logger: customLogger,
    waitForSignal: false,
    createWatcher: (opts) => {
      watcherLogger = opts.logger;
      return {
        start: async () => {
          watcherStarted = true;
        },
        stop: async () => {},
      };
    },
  });
  assert.equal(code4, 0);
  assert.equal(watcherStarted, true);
  assert.equal(watcherLogger, customLogger);
  assert.match(err4.text(), /Watcher running/i);

  const err5 = makeCaptureStream();
  const code5 = await runCli(['dispatch', '--unknown-flag'], {
    stdout: makeCaptureStream(),
    stderr: err5,
  });
  assert.equal(code5, 1);
  assert.match(err5.text(), /Unknown option: --unknown-flag/);
});

test('CLI subprocess mcp handles Content-Length stdio session with zero stdout pollution', async () => {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [CLI_PATH, 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stdoutChunks = [];
  const stderrChunks = [];
  child.stdout.on('data', (d) => stdoutChunks.push(d));
  child.stderr.on('data', (d) => stderrChunks.push(d));

  const initPayload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  });
  const listPayload = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const frame1 = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(initPayload, 'utf8')}\r\n\r\n${initPayload}`;
  const frame2 = `Content-Length: ${Buffer.byteLength(listPayload, 'utf8')}\r\n\r\n${listPayload}`;

  child.stdin.write(frame1);
  child.stdin.write(frame2);
  child.stdin.end();

  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });

  assert.equal(exitCode, 0);
  assert.equal(Buffer.concat(stderrChunks).toString('utf8'), '');
  const frames = parseContentLengthFrames(Buffer.concat(stdoutChunks));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].id, 1);
  assert.ok(frames[0].result.capabilities.tools);
  assert.equal(frames[1].id, 2);
  assert.equal(frames[1].result.tools.length, 5);
});
