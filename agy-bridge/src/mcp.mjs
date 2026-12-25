import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.mjs';
import { dispatchSmart, getChainStatusSmart, replySmart } from './daemon.mjs';
import { getTaskStatus } from './dispatcher.mjs';
import { createStateStore } from './state.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = {
  name: 'agy-bridge',
  version: '1.0.0',
};

const MCP_TOOLS = [
  {
    name: 'agy_dispatch',
    description:
      'Dispatch a coding/analysis task to Antigravity for a target workspace, archiving a handoff task file by default.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description:
            'Optional absolute path to the target workspace directory. Omit (or set hub: true) to route via 任务发派区 (Dispatch Hub) for project selection.',
        },
        prompt: {
          type: 'string',
          description: 'Task instructions or prompt body for Antigravity.',
        },
        title: {
          type: 'string',
          description: 'Optional conversation/task title.',
        },
        project: {
          type: 'string',
          description: 'Optional project folder name under handoff root.',
        },
        source: {
          type: 'string',
          description: 'Optional task source / drafter identifier (defaults to "grok-bot").',
        },
        drafter: {
          type: 'string',
          description: 'Optional drafter label (e.g. "dot", "gemini", "grok-bot").',
        },
        approved_by: {
          type: 'string',
          description: 'Optional approver label (defaults to "auto").',
        },
        runner: {
          type: 'string',
          enum: ['agy', 'codex', 'external'],
          description: 'Target runner: "agy" (default), "codex" (local official Codex CLI), or "external" (write handoff only).',
        },
        mode: {
          type: 'string',
          enum: ['write', 'read-only'],
          description: 'Permission mode: "write" (default) or "read-only".',
        },
        model: {
          type: 'string',
          description: 'Optional expected model identifier passed to target runner.',
        },
        auto_review: {
          type: 'boolean',
          description:
            'Whether to run automatic heterogeneous read-only cross-review after write execution (default false to save quota; enable explicitly for medium/large or high-risk tasks).',
        },
        review_runner: {
          type: 'string',
          enum: ['agy', 'codex', 'external'],
          description:
            'Optional override for review runner (for agy defaults to "external" so dot reviews via Drive + doorbell without spending Plus Codex CLI quota; set "codex" only when explicitly requested).',
        },
        review_model: {
          type: 'string',
          description: 'Optional expected model for the review step.',
        },
        max_auto_fix_rounds: {
          type: 'integer',
          description: 'Max auto-fix rounds when review returns needs_revision (default 1, capped at 2).',
        },
        attachments: {
          type: 'string',
          description: 'Optional comma-separated attachment file paths (relative to target workspace).',
        },
        allow_missing_attachments: {
          type: 'boolean',
          description: 'Allow dispatching even if an attachment path does not exist.',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional existing Antigravity/Codex conversation ID to continue.',
        },
        task_id: {
          type: 'string',
          description: 'Optional explicit task ID (auto-generated if omitted).',
        },
        handoff_id: {
          type: 'string',
          description: 'Optional handoff chain ID (defaults to task_id).',
        },
        feedback_path: {
          type: 'string',
          description: 'Optional explicit output path for the completion report.',
        },
        handoff_archive: {
          type: 'boolean',
          description: 'Whether to archive a Markdown handoff task file (defaults to true).',
        },
        hub: {
          type: 'boolean',
          description: 'Force routing through 任务发派区 (Dispatch Hub) to pick target project and dispatch worker.',
        },
        fresh_hub: {
          type: 'boolean',
          description: 'Start a fresh Hub triage conversation instead of reusing the pinned Hub chat.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_reply',
    description: 'Send a follow-up message to an existing Antigravity task_id or conversation_id.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Target task_id (resolved via state.json) or conversation_id.',
        },
        message: {
          type: 'string',
          description: 'Follow-up message content to send.',
        },
        auto_review: {
          type: 'boolean',
          description: 'Set false to skip automatic cross-review after this follow-up.',
        },
      },
      required: ['target', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_status',
    description:
      'Query status, conversation metadata, and feedback excerpt for a task_id or all tracked tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Optional task_id to inspect; omit for summary of all tasks.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_read_feedback',
    description: 'Read the full Markdown completion report or chain summary by task_id, handoff_id, or feedback_path.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Tracked task_id or handoff_id whose feedback/summary path will be resolved from state.json.',
        },
        feedback_path: {
          type: 'string',
          description: 'Direct path to a feedback Markdown file.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_chain_status',
    description:
      'Query multi-model handoff chain timeline, actual runner/model, diff snapshot path, and verdict by handoff_id or list all chains.',
    inputSchema: {
      type: 'object',
      properties: {
        handoff_id: {
          type: 'string',
          description: 'Optional handoff_id to inspect; omit to list all tracked chains.',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
];

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id, error };
}

function toolSuccess(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function toolError(message) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message }, null, 2) }],
    isError: true,
  };
}

function readStringArg(args, ...keys) {
  for (const key of keys) {
    if (typeof args?.[key] === 'string') {
      const trimmed = args[key].trim();
      if (trimmed) {
        return trimmed;
      }
    }
  }
  return '';
}

function readBooleanArg(args, fallback, ...keys) {
  for (const key of keys) {
    if (typeof args?.[key] === 'boolean') {
      return args[key];
    }
  }
  return fallback;
}

function readFeedbackSafely(args, { store, fsImpl }) {
  const taskId = readStringArg(args, 'task_id', 'taskId');
  let feedbackPath = readStringArg(args, 'feedback_path', 'feedbackPath');

  if (!feedbackPath) {
    if (!taskId) {
      return toolError('Either task_id or feedback_path is required.');
    }
    const chain = typeof store.getChain === 'function' ? store.getChain(taskId) : null;
    if (chain?.summary_path && fsImpl.existsSync(chain.summary_path)) {
      feedbackPath = chain.summary_path;
    } else {
      const task = store.getTask(taskId);
      if (!task) {
        return toolError(`Task "${taskId}" not found in state.`);
      }
      feedbackPath = typeof task.feedback_path === 'string' ? task.feedback_path.trim() : '';
      if (!feedbackPath) {
        return toolError(`Task "${taskId}" does not have a recorded feedback_path.`);
      }
    }
  }

  if (feedbackPath.includes('\0')) {
    return toolError('Invalid feedback_path containing null byte.');
  }

  const resolvedPath = path.resolve(feedbackPath);
  if (!fsImpl.existsSync(resolvedPath)) {
    return toolError(`Feedback file not found: ${resolvedPath}`);
  }

  let stat;
  try {
    stat = fsImpl.statSync(resolvedPath);
  } catch (err) {
    return toolError(`Unable to stat feedback file "${resolvedPath}": ${err?.message || String(err)}`);
  }

  if (!stat.isFile()) {
    return toolError(`Feedback path is not a regular file: ${resolvedPath}`);
  }

  try {
    const raw = fsImpl.readFileSync(resolvedPath, 'utf8');
    const content = raw.replace(/^\uFEFF/, '');
    return toolSuccess({
      taskId,
      feedbackPath: resolvedPath,
      length: content.length,
      content,
    });
  } catch (err) {
    return toolError(`Failed to read feedback file "${resolvedPath}": ${err?.message || String(err)}`);
  }
}

/**
 * Create a zero-dependency JSON-RPC 2.0 MCP message handler exposing
 * `agy_dispatch`, `agy_reply`, `agy_status`, and `agy_read_feedback`.
 * @param {object} [deps]
 * @returns {{ handleMessage: (req: object) => Promise<object | null> }}
 */
export function createMcpHandler(deps = {}) {
  const cfg = deps.config ?? getConfig(deps.env);
  const forwardDeps = { ...deps, config: cfg };
  const fsImpl = deps.fs ?? fs;
  const store = deps.stateStore ?? createStateStore(cfg.stateDir);
  const dispatchTaskFn = deps.dispatchTask ?? dispatchSmart;
  const replyTaskFn = deps.replyTask ?? replySmart;
  const getTaskStatusFn = deps.getTaskStatus ?? getTaskStatus;
  const getChainStatusFn = deps.getChainStatus ?? getChainStatusSmart;

  async function callTool(name, args) {
    if (name === 'agy_dispatch') {
      const runnerVal = readStringArg(args, 'runner');
      const drafterVal = readStringArg(args, 'drafter', 'source') || 'grok-bot';
      const input = {
        workspace: args?.workspace,
        prompt: args?.prompt,
        title: args?.title,
        project: args?.project,
        source: drafterVal,
        drafter: drafterVal,
        ...(readStringArg(args, 'approved_by', 'approvedBy')
          ? { approvedBy: readStringArg(args, 'approved_by', 'approvedBy') }
          : {}),
        ...(runnerVal ? { runner: runnerVal } : {}),
        ...(readStringArg(args, 'mode') ? { mode: readStringArg(args, 'mode') } : {}),
        model: args?.model,
        ...(typeof args?.auto_review === 'boolean' ? { autoReview: args.auto_review } : {}),
        ...(readStringArg(args, 'review_runner', 'reviewRunner')
          ? { reviewRunner: readStringArg(args, 'review_runner', 'reviewRunner') }
          : {}),
        ...(readStringArg(args, 'review_model', 'reviewModel')
          ? { reviewModel: readStringArg(args, 'review_model', 'reviewModel') }
          : {}),
        ...(args?.max_auto_fix_rounds !== undefined
          ? { maxAutoFixRounds: args.max_auto_fix_rounds }
          : {}),
        ...(readStringArg(args, 'attachments') ? { attachments: readStringArg(args, 'attachments') } : {}),
        ...(typeof args?.allow_missing_attachments === 'boolean'
          ? { allowMissingAttachments: args.allow_missing_attachments }
          : {}),
        conversationId: readStringArg(args, 'conversation_id', 'conversationId') || undefined,
        taskId: readStringArg(args, 'task_id', 'taskId') || undefined,
        ...(readStringArg(args, 'handoff_id', 'handoffId')
          ? { handoffId: readStringArg(args, 'handoff_id', 'handoffId') }
          : {}),
        feedbackPath: readStringArg(args, 'feedback_path', 'feedbackPath') || undefined,
        handoffArchive: readBooleanArg(args, true, 'handoff_archive', 'handoffArchive'),
        hub:
          runnerVal !== 'external' &&
          Boolean(readBooleanArg(args, false, 'hub') || !String(args?.workspace || '').trim()),
        freshHubConversation: readBooleanArg(args, false, 'fresh_hub', 'freshHub'),
      };
      try {
        const result = await dispatchTaskFn(input, forwardDeps);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err?.message || String(err));
      }
    }

    if (name === 'agy_reply') {
      const target = readStringArg(args, 'target', 'handoff_id', 'handoffId', 'task_id', 'taskId', 'conversation_id', 'conversationId');
      const message = typeof args?.message === 'string' ? args.message : '';
      try {
        const replyDeps =
          typeof args?.auto_review === 'boolean'
            ? { ...forwardDeps, autoReview: args.auto_review }
            : forwardDeps;
        const result = await replyTaskFn(target, message, replyDeps);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err?.message || String(err));
      }
    }

    if (name === 'agy_status') {
      const taskId = readStringArg(args, 'task_id', 'taskId') || undefined;
      try {
        const result = await getTaskStatusFn(taskId, forwardDeps);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err?.message || String(err));
      }
    }

    if (name === 'agy_read_feedback') {
      return readFeedbackSafely(args || {}, { store, fsImpl });
    }

    if (name === 'agy_chain_status') {
      const handoffId = readStringArg(args, 'handoff_id', 'handoffId', 'task_id', 'taskId') || undefined;
      try {
        const result = await getChainStatusFn(handoffId, forwardDeps);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err?.message || String(err));
      }
    }

    return null;
  }

  async function handleMessage(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }

    const hasId = Object.hasOwn(req, 'id') && req.id !== undefined;
    const id = hasId ? req.id : null;

    if (typeof req.method !== 'string' || !req.method.trim()) {
      return hasId ? jsonRpcError(id, -32600, 'Invalid Request: missing method') : null;
    }

    const method = req.method.trim();

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }

    if (!hasId) {
      return null;
    }

    if (method === 'initialize') {
      const requested =
        typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion.trim() : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : '2024-11-05';
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'ping') {
      return jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, { tools: MCP_TOOLS });
    }

    if (method === 'tools/call') {
      const toolName = typeof req.params?.name === 'string' ? req.params.name.trim() : '';
      if (!toolName) {
        return jsonRpcError(id, -32602, 'Invalid params: tool name is required');
      }
      const args = req.params?.arguments ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return jsonRpcError(id, -32602, 'Invalid params: arguments must be an object');
      }
      const toolResult = await callTool(toolName, args);
      if (toolResult === null) {
        return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
      }
      return jsonRpcResult(id, toolResult);
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  return { handleMessage };
}

function findHeaderSeparator(buffer) {
  const crlfIdx = buffer.indexOf('\r\n\r\n');
  const lfIdx = buffer.indexOf('\n\n');
  if (crlfIdx === -1 && lfIdx === -1) {
    return null;
  }
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
    return { index: crlfIdx, length: 4 };
  }
  return { index: lfIdx, length: 2 };
}

function stripLeadingLineBreaks(buffer) {
  let start = 0;
  while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) {
    start += 1;
  }
  return start > 0 ? buffer.subarray(start) : buffer;
}

function formatJsonRpcFrame(payload, framing) {
  const json = JSON.stringify(payload);
  if (framing === 'content-length') {
    const bytes = Buffer.byteLength(json, 'utf8');
    return `Content-Length: ${bytes}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

/**
 * Start the Stdio MCP server on `stdin`/`stdout` (logs strictly to `stderr`).
 * Automatically detects and mirrors `Content-Length` or newline-delimited JSON-RPC framing.
 * @param {object} [deps]
 * @returns {{ closed: Promise<void>, stop: () => void }}
 */
export function startStdioMcp(deps = {}) {
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const handler = createMcpHandler(deps);

  let buffer = Buffer.alloc(0);
  let lastFraming = 'newline';
  let stopped = false;
  const pending = new Set();

  function logError(message) {
    try {
      stderr.write(`[agy-bridge mcp] ${message}\n`);
    } catch {
      // Ignore stderr write failures during shutdown
    }
  }

  function writeFrame(payload, framing) {
    if (!payload) {
      return;
    }
    stdout.write(formatJsonRpcFrame(payload, framing), 'utf8');
  }

  function dispatchRawMessage(text, framing) {
    lastFraming = framing;
    const task = (async () => {
      let req;
      try {
        req = JSON.parse(text);
      } catch (err) {
        writeFrame(jsonRpcError(null, -32700, 'Parse error', err?.message), framing);
        return;
      }

      try {
        const response = await handler.handleMessage(req);
        if (response) {
          writeFrame(response, framing);
        }
      } catch (err) {
        logError(err?.stack || err?.message || String(err));
        const hasId = req && typeof req === 'object' && Object.hasOwn(req, 'id') && req.id !== undefined;
        if (hasId) {
          writeFrame(jsonRpcError(req.id, -32603, err?.message || 'Internal error'), framing);
        }
      }
    })();

    pending.add(task);
    task.finally(() => {
      pending.delete(task);
    });
  }

  function drainBuffer({ flushEof = false } = {}) {
    while (buffer.length > 0) {
      buffer = stripLeadingLineBreaks(buffer);
      if (buffer.length === 0) {
        break;
      }

      const firstByte = buffer[0];
      if (firstByte === 0x7b || firstByte === 0x5b) {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          if (!flushEof) {
            break;
          }
          const trailing = buffer.toString('utf8').trim();
          buffer = Buffer.alloc(0);
          if (trailing) {
            dispatchRawMessage(trailing, 'newline');
          }
          break;
        }
        const lineText = buffer.subarray(0, nlIdx).toString('utf8').trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (lineText) {
          dispatchRawMessage(lineText, 'newline');
        }
        continue;
      }

      const prefix = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii').toLowerCase();
      const firstNewline = buffer.indexOf(0x0a);
      if (
        firstNewline === -1 &&
        ('content-length:'.startsWith(prefix) || 'content-type:'.startsWith(prefix))
      ) {
        if (flushEof) {
          buffer = Buffer.alloc(0);
        }
        break;
      }

      if (/^content-(?:length|type)\s*:/i.test(prefix)) {
        const sep = findHeaderSeparator(buffer);
        if (!sep) {
          if (flushEof) {
            buffer = Buffer.alloc(0);
          }
          break;
        }

        const headerText = buffer.subarray(0, sep.index).toString('ascii');
        const match = headerText.match(/^\s*content-length\s*:\s*(\d+)\s*$/im);
        const bodyStart = sep.index + sep.length;

        if (!match) {
          buffer = buffer.subarray(bodyStart);
          writeFrame(jsonRpcError(null, -32600, 'Missing Content-Length header'), 'content-length');
          continue;
        }

        const contentLength = Number.parseInt(match[1], 10);
        if (!Number.isFinite(contentLength) || contentLength < 0) {
          buffer = buffer.subarray(bodyStart);
          writeFrame(jsonRpcError(null, -32600, 'Invalid Content-Length header'), 'content-length');
          continue;
        }

        if (buffer.length < bodyStart + contentLength) {
          if (flushEof) {
            buffer = Buffer.alloc(0);
          }
          break;
        }

        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        dispatchRawMessage(bodyText, 'content-length');
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (!flushEof) {
          break;
        }
        const rawTrailing = buffer.toString('utf8').trim();
        buffer = Buffer.alloc(0);
        if (rawTrailing) {
          dispatchRawMessage(rawTrailing, lastFraming);
        }
        break;
      }
      const badLine = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (badLine) {
        dispatchRawMessage(badLine, 'newline');
      }
    }
  }

  function onData(chunk) {
    if (stopped) {
      return;
    }
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buffer = buffer.length === 0 ? chunkBuf : Buffer.concat([buffer, chunkBuf]);
    drainBuffer();
  }

  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  function cleanup() {
    stdin.off('data', onData);
    stdin.off('end', onEnd);
    stdin.off('error', onStreamError);
  }

  function finish() {
    cleanup();
    Promise.allSettled(Array.from(pending)).then(() => {
      resolveClosed();
    });
  }

  function onEnd() {
    if (!stopped) {
      drainBuffer({ flushEof: true });
    }
    finish();
  }

  function onStreamError(err) {
    logError(`stdin error: ${err?.message || String(err)}`);
    finish();
  }

  function stop() {
    if (stopped) {
      return;
    }
    stopped = true;
    finish();
  }

  stdin.on('data', onData);
  stdin.on('end', onEnd);
  stdin.on('error', onStreamError);
  if (typeof stdin.resume === 'function') {
    stdin.resume();
  }

  return { closed, stop };
}
