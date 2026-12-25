import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractConversationId,
  ensureAgyReady,
  hasAgentApiSessionEnv,
  newConversation,
  sendMessage,
  getConversationMetadata,
} from '../src/agentapi.mjs';
import { getConfig } from '../src/config.mjs';
import { sendToast } from '../src/notify.mjs';

const SAMPLE_UUID = 'a1b2c3d4-e5f6-4789-abcd-ef0123456789';

test('extractConversationId extracts UUID from JSON formats, nested objects, or plain text', () => {
  assert.equal(extractConversationId(JSON.stringify({ conversationId: SAMPLE_UUID })), SAMPLE_UUID);
  assert.equal(extractConversationId(JSON.stringify({ conversation_id: SAMPLE_UUID })), SAMPLE_UUID);
  assert.equal(extractConversationId(JSON.stringify({ id: SAMPLE_UUID })), SAMPLE_UUID);
  assert.equal(
    extractConversationId(JSON.stringify({ response: { conversationId: SAMPLE_UUID } })),
    SAMPLE_UUID,
  );
  assert.equal(
    extractConversationId(`Initializing...\n{"conversationId":"${SAMPLE_UUID}"}\nDone`),
    SAMPLE_UUID,
  );
  assert.equal(
    extractConversationId(`Started conversation: ${SAMPLE_UUID}\n`),
    SAMPLE_UUID,
  );
  assert.equal(extractConversationId('{"status":"ok"}'), '');
  assert.equal(extractConversationId('No id here'), '');
  assert.equal(extractConversationId(''), '');
});

test('ensureAgyReady returns ready without launching when Antigravity and language_server are running', async () => {
  const calls = [];
  let launchedCount = 0;

  const res = await ensureAgyReady({
    config: {
      antigravityExe: 'C:\\Programs\\Antigravity\\Antigravity.exe',
      agentapiCmd: 'C:\\Users\\Test User\\.gemini\\antigravity\\bin\\agentapi.bat',
    },
    runner: async (file, args) => {
      calls.push({ file, args });
      return { stdout: 'Antigravity\r\nAntigravity\r\nlanguage_server\r\n', stderr: '' };
    },
    launcher: () => {
      launchedCount += 1;
    },
  });

  assert.deepEqual(res, { ready: true, launched: false });
  assert.equal(launchedCount, 0);
  assert.equal(calls.length, 1);
  assert.match(calls[0].file, /powershell/i);
});

test('ensureAgyReady launches Antigravity.exe and polls until processes and agentapi probe succeed', async () => {
  let processProbeCount = 0;
  let apiProbeCount = 0;
  let sleepCalls = 0;
  const launchedPaths = [];

  const res = await ensureAgyReady({
    config: {
      antigravityExe: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
      agentapiCmd: 'C:\\Users\\Test User\\.gemini\\antigravity\\bin\\agentapi.bat',
    },
    pollIntervalMs: 10,
    timeoutMs: 5000,
    launcher: (exe) => {
      launchedPaths.push(exe);
    },
    sleep: async () => {
      sleepCalls += 1;
    },
    runner: async (file, args) => {
      if (/powershell/i.test(file)) {
        processProbeCount += 1;
        if (processProbeCount === 1) {
          return { stdout: '', stderr: '' };
        }
        if (processProbeCount === 2) {
          return { stdout: 'Antigravity\r\n', stderr: '' };
        }
        return { stdout: 'Antigravity\r\nlanguage_server\r\n', stderr: '' };
      }
      if (/cmd\.exe/i.test(file)) {
        apiProbeCount += 1;
        assert.equal(args[0], '/d');
        assert.equal(args[1], '/s');
        assert.equal(args[2], '/c');
        assert.ok(args[3].includes('--help'));
        return { stdout: 'Usage: agentapi <command> [args]', stderr: '' };
      }
      throw new Error(`Unexpected command: ${file}`);
    },
  });

  assert.deepEqual(res, { ready: true, launched: true });
  assert.deepEqual(launchedPaths, ['C:\\Program Files\\Antigravity\\Antigravity.exe']);
  assert.equal(processProbeCount, 3);
  assert.equal(apiProbeCount, 1);
  assert.equal(sleepCalls, 2);
});

test('ensureAgyReady throws clear error on timeout', async () => {
  let now = 0;
  await assert.rejects(
    () =>
      ensureAgyReady({
        config: {
          antigravityExe: 'C:\\Programs\\Antigravity.exe',
          agentapiCmd: 'C:\\bin\\agentapi.bat',
        },
        timeoutMs: 100,
        pollIntervalMs: 50,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        launcher: () => {},
        runner: async () => ({ stdout: '', stderr: '' }),
      }),
    /timed out|not become ready/i,
  );
});

test('newConversation forwards --title, --model, --profile, --, <prompt> via cmd.exe /d /s /c', async () => {
  const calls = [];
  const res = await newConversation(
    {
      prompt: 'Fix "bug" in C:\\workspace\\Demo\\',
      title: 'Task #1 & Review',
      model: 'pro',
      profile: 'coder',
      cwd: 'C:\\workspace\\Demo',
    },
    {
      config: {
        agentapiCmd: 'C:\\Users\\Test User\\.gemini\\antigravity\\bin\\agentapi.bat',
      },
      runner: async (file, args, opts) => {
        calls.push({ file, args, opts });
        return { stdout: JSON.stringify({ conversationId: SAMPLE_UUID }), stderr: '' };
      },
    },
  );

  assert.equal(res.conversationId, SAMPLE_UUID);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'cmd.exe');
  assert.deepEqual(calls[0].args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(calls[0].opts.windowsVerbatimArguments, true);
  assert.equal(calls[0].opts.cwd, 'C:\\workspace\\Demo');

  const cmdLine = calls[0].args[3];
  assert.ok(cmdLine.startsWith('"') && cmdLine.endsWith('"'));
  assert.ok(cmdLine.includes('"C:\\Users\\Test User\\.gemini\\antigravity\\bin\\agentapi.bat"'));
  assert.ok(cmdLine.includes('"new-conversation" "--title" "Task #1 & Review" "--model" "pro" "--profile" "coder" "--"'));
  assert.ok(cmdLine.includes('Fix \\"bug\\" in C:\\workspace\\Demo\\\\'));
});

test('sendMessage and getConversationMetadata forward args cleanly and parse JSON metadata', async () => {
  const calls = [];
  const runner = async (file, args, opts) => {
    calls.push({ file, args, opts });
    if (args[3].includes('"send-message"')) {
      return { stdout: '{"ok":true}', stderr: '' };
    }
    if (args[3].includes('"get-conversation-metadata"')) {
      return {
        stdout: JSON.stringify({
          response: {
            conversationMetadata: {
              metadata: { createdAt: '2026-11-17T05:00:00Z' },
            },
          },
        }),
        stderr: '',
      };
    }
    throw new Error('Unexpected call');
  };

  const config = { agentapiCmd: 'C:\\bin\\agentapi.bat' };
  const msgRes = await sendMessage(
    { conversationId: SAMPLE_UUID, content: 'Continue step 2', title: 'Follow-up' },
    { config, runner },
  );
  assert.equal(msgRes.stdout, '{"ok":true}');
  assert.ok(calls[0].args[3].includes(`"send-message" "--title" "Follow-up" "--" "${SAMPLE_UUID}" "Continue step 2"`));

  const meta = await getConversationMetadata(SAMPLE_UUID, { config, runner });
  assert.equal(meta.response.conversationMetadata.metadata.createdAt, '2026-11-17T05:00:00Z');
  assert.ok(calls[1].args[3].includes(`"get-conversation-metadata" "${SAMPLE_UUID}"`));

  const missingMeta = await getConversationMetadata(SAMPLE_UUID, {
    config,
    runner: async () => ({ stdout: '{"response":{},"error":"not found"}', stderr: '' }),
  });
  assert.equal(missingMeta, null);
});

test('sendToast respects AGY_BRIDGE_DISABLE_NOTIFY=1 and spawns detached PowerShell otherwise', async () => {
  let spawnCalls = 0;
  await sendToast('Title', 'Body', {
    env: { AGY_BRIDGE_DISABLE_NOTIFY: '1' },
    spawn: () => {
      spawnCalls += 1;
      return { unref() {}, on() {} };
    },
  });
  assert.equal(spawnCalls, 0);

  let unrefCalled = false;
  let capturedOpts = null;
  await sendToast('Bridge Ready', 'Task queued', {
    env: {},
    spawn: (exe, args, opts) => {
      spawnCalls += 1;
      capturedOpts = { exe, args, opts };
      return {
        unref() {
          unrefCalled = true;
        },
        on() {},
      };
    },
  });
  assert.equal(spawnCalls, 1);
  assert.equal(unrefCalled, true);
  assert.match(capturedOpts.exe, /powershell/i);
  assert.equal(capturedOpts.opts.detached, true);
  assert.equal(capturedOpts.opts.stdio, 'ignore');
  assert.equal(capturedOpts.opts.env.AGY_NOTIFY_TITLE, 'Bridge Ready');
  assert.equal(capturedOpts.opts.env.AGY_NOTIFY_MESSAGE, 'Task queued');
});

test('newConversation bypasses cmd.exe when agentapiCmd is a single-line wrapper .bat pointing to an existing executable', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wrapper-'));
  try {
    const batPath = path.join(tmpDir, 'agentapi.bat');
    const targetExe = process.execPath;
    fs.writeFileSync(batPath, `@echo off\r\n"${targetExe}" agentapi %*\r\n`, 'utf8');

    const multilinePrompt = [
      '# Task Title',
      'Run `echo "hello" & dir | findstr %PATH%`',
      'Line 3 with C:\\workspace\\Demo\\',
    ].join('\n');

    const calls = [];
    const res = await newConversation(
      {
        prompt: multilinePrompt,
        title: 'Direct Wrapper Test',
        model: 'pro',
        cwd: 'C:\\workspace\\Demo',
      },
      {
        config: { agentapiCmd: batPath },
        runner: async (file, args, opts) => {
          calls.push({ file, args, opts });
          return { stdout: JSON.stringify({ conversationId: SAMPLE_UUID }), stderr: '' };
        },
      },
    );

    assert.equal(res.conversationId, SAMPLE_UUID);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, targetExe);
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, true);
    assert.equal(calls[0].opts.cwd, 'C:\\workspace\\Demo');
    assert.deepEqual(calls[0].args, [
      'agentapi',
      'new-conversation',
      '--title',
      'Direct Wrapper Test',
      '--model',
      'pro',
      '--',
      multilinePrompt,
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('assertNoAgentApiError formats object parsed.error with JSON.stringify instead of [object Object]', async () => {
  await assert.rejects(
    () =>
      newConversation(
        { prompt: 'Hello' },
        {
          config: { agentapiCmd: 'C:\\missing\\agentapi.bat' },
          runner: async () => ({
            stdout: JSON.stringify({ response: {}, error: { code: 500, detail: 'backend down' } }),
            stderr: '',
          }),
        },
      ),
    (err) => {
      assert.ok(!err.message.includes('[object Object]'));
      assert.ok(err.message.includes('backend down'));
      return true;
    },
  );
});

test('hasAgentApiSessionEnv and ANTIGRAVITY_AGENTAPI_EXE work with default getConfig(env)', async () => {
  assert.equal(hasAgentApiSessionEnv({}), false);
  assert.equal(hasAgentApiSessionEnv({ ANTIGRAVITY_LS_ADDRESS: 'localhost:1234' }), false);
  assert.equal(hasAgentApiSessionEnv({ ANTIGRAVITY_CSRF_TOKEN: 'secret' }), false);
  assert.equal(
    hasAgentApiSessionEnv({ ANTIGRAVITY_LS_ADDRESS: 'localhost:1234', ANTIGRAVITY_CSRF_TOKEN: 'secret' }),
    true,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-agentapi-env-'));
  try {
    const fakeLsExe = path.join(tmpDir, 'language_server.exe');
    const customBat = path.join(tmpDir, 'custom-agentapi.bat');
    fs.writeFileSync(fakeLsExe, '', 'utf8');
    fs.writeFileSync(customBat, '@echo off\r\necho custom\r\n', 'utf8');

    const envWithLs = {
      ANTIGRAVITY_LS_ADDRESS: 'localhost:62000',
      ANTIGRAVITY_CSRF_TOKEN: 'tok-1',
      ANTIGRAVITY_AGENTAPI_EXE: fakeLsExe,
    };

    const calls = [];
    const res = await newConversation(
      { prompt: 'Test default config routing' },
      {
        env: envWithLs,
        config: getConfig(envWithLs),
        runner: async (file, args, opts) => {
          calls.push({ file, args, opts });
          return { stdout: JSON.stringify({ conversationId: SAMPLE_UUID }), stderr: '' };
        },
      },
    );
    assert.equal(res.conversationId, SAMPLE_UUID);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, fakeLsExe);
    assert.equal(calls[0].opts.shell, false);
    assert.deepEqual(calls[0].args, ['agentapi', 'new-conversation', '--', 'Test default config routing']);

    // Explicit non-default config.agentapiCmd overrides ANTIGRAVITY_AGENTAPI_EXE
    const overrideCalls = [];
    await newConversation(
      { prompt: 'Override bat' },
      {
        env: envWithLs,
        config: { ...getConfig(envWithLs), agentapiCmd: customBat },
        runner: async (file, args) => {
          overrideCalls.push({ file, args });
          return { stdout: JSON.stringify({ conversationId: SAMPLE_UUID }), stderr: '' };
        },
      },
    );
    assert.equal(overrideCalls[0].file, 'cmd.exe');
    assert.ok(overrideCalls[0].args.some((a) => String(a).includes(customBat)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
