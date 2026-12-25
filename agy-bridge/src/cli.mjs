#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureAgyReady } from './agentapi.mjs';
import { getConfig } from './config.mjs';
import { buildPatchPlan, formatPatchPreview } from './patch-plan.mjs';
import { applyPatchPlan } from './patch-apply.mjs';
import {
  acknowledgeTransfer,
  createCheckpoint,
  createOrAttachLogicalJob,
  initiateTransfer,
} from './handoff.mjs';
import { createStateStore, sha256 } from './state.mjs';
import {
  DEFAULT_PARALLELISM,
  MAX_PARALLELISM,
  isControlledProducerPolicy,
} from './producer-policy.mjs';
import {
  askDotSmart,
  delegateSmart,
  dispatchSmart,
  getChainStatusSmart,
  getWorkersStatusSmart,
  replySmart,
  startBridgeDaemon,
} from './daemon.mjs';
import { initWorkersConfigFile, loadWorkersConfig } from './workers.mjs';
import { sendDoorbellTest } from './doorbell.mjs';
import { getTaskStatus } from './dispatcher.mjs';
import { parseTaskDocument, updateFrontmatter } from './frontmatter.mjs';
import {
  readHubState,
  resetHubConversationId,
  scanWorkspaceProjects,
  setHubConversationId,
  syncHubWorkspaceDocs,
} from './hub.mjs';
import { startStdioMcp } from './mcp.mjs';
import {
  ALL_RUNNERS,
  normalizeHandoffMeta,
  renderChainSummary,
  resolveAttachments,
} from './protocol.mjs';
import {
  computeBridgeStats,
  formatExternalMetricsLine,
  formatStatsTerminal,
} from './stats.mjs';
import { createWatcher } from './watcher.mjs';

const VALUE_FLAG_MAP = new Map([
  ['--workspace', 'workspace'],
  ['-w', 'workspace'],
  ['--title', 'title'],
  ['-t', 'title'],
  ['--source', 'source'],
  ['-s', 'source'],
  ['--drafter', 'drafter'],
  ['--approved-by', 'approvedBy'],
  ['--runner', 'runner'],
  ['-r', 'runner'],
  ['--mode', 'mode'],
  ['--project', 'project'],
  ['-p', 'project'],
  ['--model', 'model'],
  ['-m', 'model'],
  ['--review-runner', 'reviewRunner'],
  ['--review-model', 'reviewModel'],
  ['--max-fix-rounds', 'maxAutoFixRounds'],
  ['--attachments', 'attachments'],
  ['--attach', 'attachments'],
  ['--transport', 'transport'],
  ['--producer-policy', 'producerPolicy'],
  ['--parallelism', 'parallelism'],
  ['--max-parallelism', 'parallelism'],
  ['--write-set', 'writeSet'],
  ['--shards-file', 'shardsFile'],
  ['--plan-hash', 'planHash'],
  ['--job-id', 'jobId'],
  ['--epoch', 'epoch'],
  ['--stage', 'stage'],
  ['--goal', 'goal'],
  ['--evidence', 'evidence'],
  ['--decisions', 'decisions'],
  ['--unresolved', 'unresolved'],
  ['--next-steps', 'nextSteps'],
  ['--forbidden', 'forbidden'],
  ['--pool', 'pool'],
  ['--worker', 'worker'],
  ['--acceptance', 'acceptance'],
  ['--acceptance-file', 'acceptanceFile'],
  ['--constraints', 'constraints'],
  ['--output-format', 'outputFormat'],
  ['--verify-cmd', 'verifyCmd'],
  ['--fanout', 'fanout'],
  ['--conversation-id', 'conversationId'],
  ['-c', 'conversationId'],
  ['--task-id', 'taskId'],
  ['--handoff-id', 'handoffId'],
  ['--feedback-path', 'feedbackPath'],
  ['--file', 'file'],
  ['-f', 'file'],
  ['--prompt', 'prompt'],
  ['--kind', 'kind'],
  ['--round', 'round'],
  ['--max-rounds', 'maxRounds'],
  ['--days', 'days'],
  ['--since', 'since'],
  ['--limit', 'limit'],
]);

/**
 * Format CLI usage and option reference.
 * @returns {string}
 */
export function formatUsage() {
  return [
    'Usage: agy-bridge <command> [options] [args]',
    '',
    'Commands:',
    '  delegate [prompt]       Delegate contracted tasks (review|research|draft|patch|transform) to pluggable worker pool',
    '  patch <check|preview|apply|verify> <handoff_id>  Validate, preview, safely apply, or verify a delivered patch',
    '  handoff <init|checkpoint|transfer|ack|status> [job_id]  Manage cross-session Structured Handoff & ownership epoch',
    '  ask-dot [prompt]        Alias of delegate targeting dot/primary pool and auto-resuming this Agy chat on reply',
    '  workers <list|init|test>  Inspect pluggable worker pool, initialize workers.json template, or verify readiness',
    '  dispatch [prompt]       Dispatch a task (agy / codex / external; routes to Hub if -w omitted)',
    '  draft [prompt]          Save a handoff draft into _drafts/ (never auto-dispatched)',
    '  send <draft_file>       Preview destination & attachments; pass --yes to send into tasks/',
    '  reply <target> [msg]    Reply to an existing task_id, handoff_id, or conversation_id',
    '  status [task_id]        Show status for one task or all tracked tasks',
    '  chain [handoff_id]      Show full multi-model handoff chain timeline & verdict',
    '  stats                   Show dot delegation output, git share & quota-saving audit',
    '  hub-status              Show Dispatch Hub workspace, projects, and active chat ID',
    '  hub-sync                Refresh PROJECTS.md, STATUS.md and DOT-STATS.md in Dispatch Hub',
    '  hub-set <conv_id>       Pin an existing conversation ID as Dispatch Hub chat',
    '  hub-reset               Clear pinned Dispatch Hub chat ID (start fresh next time)',
    '  sidecar                 Start Antigravity Sidecar daemon (watcher + orchestrator + IPC)',
    '  watch                   Start daemon (alias of sidecar)',
    '  ensure-agy              Ensure Antigravity and language_server are ready',
    '  mail-test [handoff_id]  Send a test AgentMail doorbell notification',
    '  mcp                     Start the JSON-RPC 2.0 Stdio MCP server',
    '  --help, -h              Show this help message',
    '',
    'Options:',
    '  -w, --workspace <path>        Target workspace path (omit or use --hub for Dispatch Hub)',
    '      --hub                     Force routing via 任务发派区 (Dispatch Hub)',
    '      --fresh-hub               Start a fresh Hub chat instead of reusing pinned chat',
    '  -t, --title <title>           Conversation / task title',
    '  -s, --source <source>         Task source / drafter label (default: "cli")',
    '      --drafter <name>          Drafter label (dot | gemini | cli | manual)',
    '      --approved-by <name>      Approver label (default: "auto")',
    '  -r, --runner <name>           Target runner: agy (default) | codex | external',
    '      --mode <mode>             Permission mode: write (default) | read-only',
    '      --auto-review             Enable heterogeneous read-only auto review (default: off to save quota)',
    '      --no-auto-review          Disable heterogeneous auto review',
    '      --review-runner <name>    Override review runner: external (default for agy/dot) | agy | codex',
    '      --review-model <model>    Expected model for review step',
    '      --max-fix-rounds <n>      Max auto-fix rounds (default: 1, capped at 2)',
    '      --attachments, --attach <paths>  Comma-separated paths (supports file.mjs:10-80 line slices)',
    '      --allow-missing-attachments  Do not fail if an attachment path does not exist',
    '      --inline-attachments / --no-inline-attachments  Inline UTF-8 text slices into delegate request (default: on)',
    '      --yes, -y                 Confirm sending a draft in `send` command',
    '      --force                   Overwrite existing workers.json in `workers init`',
    '  -p, --project <name>          Project name under handoff root',
    '  -m, --model <model>           Expected model name',
    '  -c, --conversation-id <id>    Existing conversation ID to continue or reply to',
    '      --task-id <id>            Explicit task ID',
    '      --handoff-id <id>         Explicit handoff chain ID',
    '      --feedback-path <path>    Explicit completion report path',
    '      --handoff                 Archive task markdown to handoff folder',
    '      --no-handoff              Disable handoff markdown archiving',
    '  -f, --file <path>             Read prompt or reply message from a file',
    '      --prompt <text>           Explicit prompt or reply text',
    '      --kind <kind>             Delegation kind: review|research|draft|patch|transform (default: review)',
    '      --pool <name>             Target worker pool from workers.json (default: primary)',
    '      --worker <name>           Target specific worker name from workers.json',
    '      --transport <mode>        Attachment transport: auto (default) | drive | inline',
    '      --producer-policy <p>     Model tier policy: tier_heavy (default for dot) | tier_balanced | tier_auto | standard',
    `      --parallelism <1-${MAX_PARALLELISM}>      Max concurrent subagent wave size for dot (default: ${DEFAULT_PARALLELISM}, cap: ${MAX_PARALLELISM})`,
    '      --write-set <paths>       Comma-separated authorized relative paths for patch deliverables (repeatable)',
    '      --shards-file <path>      Structured shards JSON file (array or {"shards":[...]} with id/tier/wave/write_set)',
    '      --plan-hash <sha256>      Expected validated patch plan hash for `patch apply --yes`',
    '      --acceptance <text>       Acceptance criteria contract for external worker',
    '      --acceptance-file <path>  Load acceptance criteria from file',
    '      --constraints <text>      Hard constraints / non-goals for external worker',
    '      --output-format <text>    Override default Output Contract description',
    '      --verify-cmd <cmd>        Local verification command for Agy after delivery',
    '      --fanout <text>           Optional parallel fan-out hints for dot (tiered subagent shards)',
    '      --auto-bounce / --no-auto-bounce  Auto-bounce on deterministic gate failure (default: on for patch/transform)',
    '      --diff / --no-diff        Capture git diff snapshot (default: auto for review)',
    '      --round <n>               Explicit round number',
    '      --max-rounds <n>          Max automatic external rounds (default: 3, capped at 5)',
    '      --no-auto-resume          Do not auto-wake the originating Agy conversation on reply',
    '      --days <7|30|all>         Time window for `stats` command (default: all)',
    '      --since <ref|YYYY-MM-DD>  Git ref or ISO date start boundary for `stats`',
    '      --limit <n>               Max recent delegations to list in `stats` (default: 15)',
    '      --json                    Output structured JSON',
    '  -h, --help                    Show help',
  ].join('\n');
}

/**
 * Parse CLI arguments into a command, typed options, and positional arguments.
 * @param {string[]} argv
 */
export function parseCliArgs(argv = []) {
  const result = {
    command: '',
    help: false,
    json: false,
    workspace: '',
    title: '',
    source: '',
    drafter: '',
    approvedBy: '',
    runner: '',
    mode: '',
    project: '',
    model: '',
    reviewRunner: '',
    reviewModel: '',
    maxAutoFixRounds: '',
    attachments: '',
    attachmentsList: [],
    transport: '',
    producerPolicy: '',
    parallelism: '',
    writeSet: [],
    shardsFile: '',
    planHash: '',
    allowMissingAttachments: false,
    inlineAttachments: true,
    autoReview: undefined,
    autoBounce: undefined,
    yes: false,
    force: false,
    conversationId: '',
    taskId: '',
    handoffId: '',
    feedbackPath: '',
    handoffArchive: undefined,
    hub: false,
    freshHubConversation: false,
    file: '',
    prompt: '',
    kind: '',
    pool: '',
    worker: '',
    acceptance: '',
    acceptanceFile: '',
    constraints: '',
    outputFormat: '',
    verifyCmd: '',
    fanout: '',
    round: '',
    maxRounds: '',
    days: '',
    since: '',
    limit: '',
    includeDiff: undefined,
    autoResume: true,
    positionals: [],
  };

  let stopFlags = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (stopFlags) {
      if (!result.command) {
        result.command = arg;
      } else {
        result.positionals.push(arg);
      }
      continue;
    }

    if (arg === '--') {
      stopFlags = true;
      continue;
    }

    if (arg === '-h' || arg === '--help') {
      result.help = true;
      continue;
    }

    if (arg === '--json') {
      result.json = true;
      continue;
    }

    if (arg === '--handoff') {
      result.handoffArchive = true;
      continue;
    }

    if (arg === '--no-handoff') {
      result.handoffArchive = false;
      continue;
    }

    if (arg === '--hub') {
      result.hub = true;
      continue;
    }

    if (arg === '--fresh-hub') {
      result.freshHubConversation = true;
      continue;
    }

    if (arg === '--auto-review') {
      result.autoReview = true;
      continue;
    }

    if (arg === '--no-auto-review') {
      result.autoReview = false;
      continue;
    }

    if (arg === '--allow-missing-attachments') {
      result.allowMissingAttachments = true;
      continue;
    }

    if (arg === '--inline-attachments') {
      result.inlineAttachments = true;
      continue;
    }

    if (arg === '--no-inline-attachments') {
      result.inlineAttachments = false;
      continue;
    }

    if (arg === '--auto-bounce') {
      result.autoBounce = true;
      continue;
    }

    if (arg === '--no-auto-bounce') {
      result.autoBounce = false;
      continue;
    }

    if (arg === '--force') {
      result.force = true;
      continue;
    }

    if (arg === '--yes' || arg === '-y') {
      result.yes = true;
      continue;
    }

    if (arg === '--diff') {
      result.includeDiff = true;
      continue;
    }

    if (arg === '--no-diff') {
      result.includeDiff = false;
      continue;
    }

    if (arg === '--no-auto-resume') {
      result.autoResume = false;
      continue;
    }

    const assignFlagValue = (field, val) => {
      if (field === 'attachments') {
        result.attachmentsList.push(val);
        result.attachments = result.attachmentsList.join(',');
        return;
      }
      if (field === 'writeSet') {
        for (const item of String(val || '').split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean)) {
          result.writeSet.push(item);
        }
        return;
      }
      result[field] = val;
    };

    const eqIdx = arg.indexOf('=');
    if (arg.startsWith('--') && eqIdx !== -1) {
      const flagName = arg.slice(0, eqIdx);
      const flagValue = arg.slice(eqIdx + 1);
      const field = VALUE_FLAG_MAP.get(flagName);
      if (!field) {
        throw new Error(`Unknown option: ${flagName}`);
      }
      assignFlagValue(field, flagValue);
      continue;
    }

    const mappedField = VALUE_FLAG_MAP.get(arg);
    if (mappedField) {
      if (i + 1 >= argv.length) {
        throw new Error(`Option ${arg} requires a value`);
      }
      i += 1;
      assignFlagValue(mappedField, argv[i]);
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (!result.command) {
      result.command = arg;
    } else {
      result.positionals.push(arg);
    }
  }

  return result;
}

function resolveTextInput(parsed, fsImpl) {
  if (parsed.file) {
    const filePath = path.resolve(parsed.file);
    return fsImpl.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  }
  if (parsed.prompt) {
    return parsed.prompt;
  }
  return parsed.positionals.join(' ');
}

function formatAskDotText(res) {
  const lines = [
    `Handoff ID: ${res.handoffId}`,
    `Project: ${res.project}`,
    `Pool / Worker: ${res.pool || 'primary'} / ${res.worker || 'dot'} (${res.mode || 'async'}${res.actualModel ? ` · ${res.actualModel}` : ''})`,
    `Kind: ${res.kind} (round ${res.round}/${res.maxRounds})`,
    `Request: ${res.requestPath}`,
  ];
  if (res.manifestPath) {
    lines.push(
      `Attachments Manifest: ${res.manifestPath} (${res.attachmentCount || 0} file(s), ${res.attachmentBytes || 0} bytes, sha256=${String(res.manifestSha256 || '').slice(0, 16)})`,
    );
  }
  if (Number(res.inlinedAttachments) > 0) {
    lines.push(`Inlined Context: ${res.inlinedAttachments} file(s), ${res.inlinedChars} chars`);
  }
  if (res.producerPolicy) {
    lines.push(`Producer Policy: ${res.producerPolicy} (transport=${res.transport || 'auto'})`);
  }
  if (res.diffPath) {
    lines.push(`Diff Snapshot: ${res.diffPath}`);
  }
  if (res.summaryPath) {
    lines.push(`Summary: ${res.summaryPath}`);
  }
  lines.push(`Expected Reply: ${res.expectedReplyPath}`);
  if (res.mode === 'sync') {
    lines.push(`Final Verdict: ${res.finalVerdict || 'done'} | Gate: ${res.gatePassed ? 'PASS' : 'FAIL'} (${res.gateSummary || ''})`);
  }
  if (Array.isArray(res.attemptedWorkers) && res.attemptedWorkers.length > 0) {
    lines.push(
      `Fallbacks Attempted: ${res.attemptedWorkers.map((a) => `${a.worker} (${a.error})`).join('; ')}`,
    );
  }
  if (res.targetConversationId) {
    lines.push(
      `Auto Resume: ${res.autoResume ? `enabled -> ${res.targetConversationId}` : 'disabled'}`,
    );
  }
  if (res.doorbell) {
    lines.push(
      `Doorbell: ${res.doorbell.sent ? `sent (${res.doorbell.subject})` : `skipped/failed (${res.doorbell.reason || res.doorbell.error || 'unknown'})`}`,
    );
  }
  return lines.join('\n');
}

function formatWorkersText(status) {
  const lines = [
    `Config: ${status.configPath || '(in-memory)'} [${status.source}]`,
    `Default Pool: ${status.defaultPool}`,
    'Pools:',
  ];
  for (const [poolName, poolDef] of Object.entries(status.pools || {})) {
    const order = Array.isArray(poolDef?.order) ? poolDef.order.join(' -> ') : '';
    lines.push(`  - ${poolName}: ${order}${poolDef?.description ? ` (${poolDef.description})` : ''}`);
  }
  lines.push('Workers:');
  for (const w of status.workers || []) {
    const badge = !w.enabled ? 'DISABLED' : w.ready ? 'READY' : 'NOT READY';
    lines.push(`  - ${w.name} [${w.type}] ${badge} :: ${w.detail || ''}`);
  }
  return lines.join('\n');
}

function formatDispatchText(res) {
  const lines = [
    `Task ID: ${res.taskId}`,
    ...(res.handoffId && res.handoffId !== res.taskId ? [`Handoff ID: ${res.handoffId}`] : []),
    `Status: ${res.status}`,
    ...(res.runner ? [`Runner: ${res.runner}`] : []),
    ...(res.actualModel ? [`Actual Model: ${res.actualModel}`] : []),
    ...(res.verdict ? [`Verdict: ${res.verdict}`] : []),
    `Conversation ID: ${res.conversationId || '(none)'}`,
    `Feedback Path: ${res.feedbackPath}`,
  ];
  if (res.summaryPath) {
    lines.push(`Summary Path: ${res.summaryPath}`);
  }
  if (res.taskFilePath) {
    lines.push(`Task File: ${res.taskFilePath}`);
  }
  return lines.join('\n');
}

function formatChainText(res) {
  if (Object.hasOwn(res, 'found')) {
    if (!res.found) {
      return `Handoff chain "${res.handoffId}" not found.`;
    }
    const c = res.chain;
    const lines = [
      `Handoff ID: ${c.handoff_id}`,
      `Status: ${c.status}`,
      `Verdict: ${c.verdict || '(pending)'}`,
      `Runner / Model: ${c.actual_runner || c.runner} / ${c.actual_model || '(pending)'}`,
      `Mode: ${c.mode || 'write'} (auto_review=${Boolean(c.auto_review)}, fix_round=${c.fix_round ?? 0}/${c.max_auto_fix_rounds ?? 1})`,
      `Workspace: ${c.workspace || ''}`,
    ];
    if (c.git_head) {
      lines.push(`Git HEAD: ${c.git_head}${c.git_branch ? ` (${c.git_branch})` : ''}`);
    }
    if (c.diff_path) {
      lines.push(`Diff Snapshot: ${c.diff_path}`);
    }
    if (c.summary_path) {
      lines.push(`Summary Path: ${c.summary_path}`);
    }
    if (c.reason) {
      lines.push(`Reason: ${c.reason}`);
    }
    for (const s of c.steps || []) {
      lines.push(
        `  - ${s.stage} (r${s.round ?? 1}) [${s.status}] runner=${s.actual_runner || s.runner} model=${s.actual_model || '-'} verdict=${s.verdict || '-'}`,
      );
    }
    return lines.join('\n');
  }

  const lines = [`Total Chains: ${res.total ?? (res.chains || []).length}`];
  for (const c of res.chains || []) {
    lines.push(
      `- ${c.handoff_id} [${c.status}] verdict=${c.verdict || '-'} runner=${c.actual_runner || c.runner} (${c.project || 'default'})`,
    );
  }
  return lines.join('\n');
}

function formatStatusText(res) {
  if (Object.hasOwn(res, 'found')) {
    if (!res.found) {
      return `Task "${res.taskId}" not found.`;
    }
    const lines = [
      `Task ID: ${res.taskId}`,
      `Status: ${res.status}`,
      `Workspace: ${res.workspace}`,
      `Project: ${res.project}`,
      `Source: ${res.source}`,
      `Conversation ID: ${res.conversationId || '(none)'}`,
      `Feedback Path: ${res.feedbackPath || '(none)'}`,
    ];
    if (res.feedback?.exists) {
      lines.push(`Feedback Preview:\n${res.feedback.excerpt}`);
    }
    return lines.join('\n');
  }

  const lines = [
    `State Dir: ${res.stateDir}`,
    `Counts: total=${res.counts.total} ready=${res.counts.ready} running=${res.counts.running} done=${res.counts.done} failed=${res.counts.failed} blocked=${res.counts.blocked}`,
  ];
  for (const task of res.tasks || []) {
    lines.push(
      `- ${task.taskId} [${task.status}] (${task.project || 'default'}) conv=${task.conversationId || '-'}`,
    );
  }
  return lines.join('\n');
}

/**
 * Execute the agy-bridge CLI router and return a numeric exit code.
 * @param {string[]} [argv]
 * @param {object} [deps]
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const fsImpl = deps.fs ?? fs;
  const askDotFn = deps.delegateExternal ?? deps.askDot ?? delegateSmart ?? askDotSmart;
  const dispatchTaskFn = deps.dispatchTask ?? dispatchSmart;
  const replyTaskFn = deps.replyTask ?? replySmart;
  const getTaskStatusFn = deps.getTaskStatus ?? getTaskStatus;
  const getChainStatusFn = deps.getChainStatus ?? getChainStatusSmart;
  const ensureAgyReadyFn = deps.ensureAgyReady ?? ensureAgyReady;
  const createWatcherFn = deps.createWatcher ?? createWatcher;
  const startBridgeDaemonFn = deps.startBridgeDaemon ?? startBridgeDaemon;
  const startStdioMcpFn = deps.startStdioMcp ?? startStdioMcp;

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`${err?.message || String(err)}\n\n${formatUsage()}\n`);
    return 1;
  }

  if (parsed.help || parsed.command === 'help') {
    stdout.write(`${formatUsage()}\n`);
    return 0;
  }

  if (!parsed.command) {
    stderr.write(`${formatUsage()}\n`);
    return 1;
  }

  try {
    if (parsed.command === 'ask-dot' || parsed.command === 'delegate') {
      const prompt = resolveTextInput(parsed, fsImpl);
      const acceptanceText = parsed.acceptanceFile
        ? fsImpl.readFileSync(path.resolve(parsed.acceptanceFile), 'utf8').replace(/^\uFEFF/, '')
        : parsed.acceptance || undefined;
      let shardsData;
      if (parsed.shardsFile) {
        const shardsPath = path.resolve(parsed.shardsFile);
        if (!fsImpl.existsSync(shardsPath)) {
          throw new Error(`Shards file not found: ${shardsPath}`);
        }
        let parsedShards;
        try {
          const rawShards = fsImpl.readFileSync(shardsPath, 'utf8').replace(/^\uFEFF/, '');
          parsedShards = JSON.parse(rawShards);
        } catch (err) {
          throw new Error(`Invalid JSON in --shards-file (${shardsPath}): ${err?.message || String(err)}`);
        }
        const extracted = Array.isArray(parsedShards)
          ? parsedShards
          : parsedShards && typeof parsedShards === 'object' && Array.isArray(parsedShards.shards)
            ? parsedShards.shards
            : null;
        if (!extracted || extracted.length === 0) {
          throw new Error(
            `Invalid --shards-file (${shardsPath}): expected a non-empty JSON array or an object with a non-empty "shards" array.`,
          );
        }
        shardsData = extracted;
      }
      const res = await askDotFn(
        {
          workspace: parsed.workspace || undefined,
          project: parsed.project || undefined,
          title: parsed.title || undefined,
          prompt,
          kind: parsed.kind || 'review',
          pool: parsed.pool || undefined,
          worker: parsed.worker || undefined,
          transport: parsed.transport || undefined,
          producerPolicy: parsed.producerPolicy || undefined,
          parallelism: parsed.parallelism || undefined,
          writeSet: parsed.writeSet.length > 0 ? parsed.writeSet : undefined,
          shards: shardsData,
          handoffId: parsed.handoffId || parsed.taskId || undefined,
          jobId: parsed.jobId || undefined,
          round: parsed.round || undefined,
          maxRounds: parsed.maxRounds || undefined,
          includeDiff: parsed.includeDiff,
          attachments: parsed.attachmentsList.length > 0 ? parsed.attachmentsList : parsed.attachments || undefined,
          allowMissingAttachments: Boolean(parsed.allowMissingAttachments),
          inlineAttachments: parsed.inlineAttachments,
          acceptance: acceptanceText,
          constraints: parsed.constraints || undefined,
          outputFormat: parsed.outputFormat || undefined,
          verifyCmd: parsed.verifyCmd || undefined,
          fanout: parsed.fanout || undefined,
          autoBounce: parsed.autoBounce,
          conversationId: parsed.conversationId || undefined,
          autoResume: parsed.autoResume,
        },
        deps,
      );
      stdout.write(parsed.json ? `${JSON.stringify(res, null, 2)}\n` : `${formatAskDotText(res)}\n`);
      if (res?.mode === 'async' && res?.doorbell && !res.doorbell.sent && !res.doorbell.skipped) {
        return 1;
      }
      return 0;
    }

    if (parsed.command === 'patch') {
      const cfg = deps.config ?? getConfig(deps.env);
      const store = deps.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });
      const action = (parsed.positionals[0] || 'preview').trim().toLowerCase();
      const handoffId = (parsed.handoffId || parsed.positionals[1] || '').trim();
      if (!handoffId) {
        throw new Error('patch command requires <handoff_id> (e.g. `agy-bridge patch preview <handoff_id>`).');
      }
      const chain = store.getChain(handoffId);
      if (!chain) {
        throw new Error(`Handoff chain not found: ${handoffId}`);
      }
      const cb = chain.external_callback || {};
      const replyPath = String(parsed.feedbackPath || cb.expected_reply_path || '').trim();
      const workspace = String(parsed.workspace || chain.workspace || '').trim();

      if (action === 'verify') {
        const trustedVerifyCmd = String(cb.verify_cmd || '').trim();
        if (!trustedVerifyCmd) {
          throw new Error(`No trusted local verify_cmd recorded for ${handoffId}.`);
        }
        const proc = spawnSync(trustedVerifyCmd, {
          cwd: workspace || process.cwd(),
          shell: true,
          encoding: 'utf8',
          env: deps.env ?? process.env,
        });
        const passed = proc.status === 0;
        if (passed && cb.round) {
          store.transitionExternalCallback({
            handoffId,
            expectedRound: Number(cb.round),
            patch: {
              delivery_state: 'verified',
              verified_at: new Date().toISOString(),
            },
          });
        }
        const outObj = {
          ok: passed,
          handoffId,
          verifyCmd: trustedVerifyCmd,
          exitCode: proc.status,
          stdout: proc.stdout || '',
          stderr: proc.stderr || '',
        };
        if (parsed.json) {
          stdout.write(`${JSON.stringify(outObj, null, 2)}\n`);
        } else {
          stdout.write(
            `Verify [${passed ? 'PASS' : 'FAIL'}] (${handoffId}): ${trustedVerifyCmd}\n${proc.stdout || ''}${proc.stderr || ''}`,
          );
        }
        return passed ? 0 : 1;
      }

      if (!replyPath || !fsImpl.existsSync(replyPath)) {
        throw new Error(`Reply report not found for ${handoffId}: ${replyPath || '(missing)'}`);
      }
      const rawReply = fsImpl.readFileSync(replyPath, 'utf8');
      const plan = buildPatchPlan({
        markdown: rawReply,
        workspace,
        writeSet: cb.write_set || null,
        baseHashes: cb.base_hashes || null,
        shards: cb.shards || null,
        fs: fsImpl,
      });

      if (action === 'check' || action === 'preview') {
        const sanitized = {
          ok: plan.ok,
          handoffId,
          planHash: plan.planHash,
          workspace: plan.workspace,
          issues: plan.issues,
          acceptance: {
            round: cb.round ?? null,
            deliveryState: cb.delivery_state || '',
            replyVerdict: cb.reply_verdict || '',
            gatePassed: cb.gate_passed === true,
            gateSkipped: cb.gate_skipped === true,
            provenanceValid: cb.provenance_valid ?? null,
            validatedPlanHash: cb.validated_plan_hash || '',
          },
          files: plan.operations.map((op) => ({
            path: op.path,
            ...(op.shardId ? { shardId: op.shardId } : {}),
            kind: op.kind,
            editCount: op.editCount,
            beforeLines: op.beforeLines,
            afterLines: op.afterLines,
            deltaLines: op.deltaLines,
            baseSha256: op.baseSha256,
            nextSha256: op.nextSha256,
          })),
        };
        stdout.write(parsed.json ? `${JSON.stringify(sanitized, null, 2)}\n` : `${formatPatchPreview(plan)}\n`);
        return plan.ok ? 0 : 1;
      }

      if (action === 'apply') {
        if (!parsed.yes) {
          stdout.write(
            `${formatPatchPreview(plan)}\n\nDry-run only. Re-run with \`--yes --plan-hash ${plan.planHash}\` to apply.\n`,
          );
          return plan.ok ? 0 : 1;
        }

        // Controlled patch apply (--yes) MUST bind strictly to the verified current round, workspace, and reply digest.
        const applyGateErrors = [];
        const expectedReplyPath = String(cb.expected_reply_path || '').trim();
        const expectedWorkspace = String(chain.workspace || '').trim();
        const normFsPath = (p) => {
          const abs = path.resolve(String(p || '').trim());
          try {
            return typeof fsImpl.realpathSync === 'function' && fsImpl.existsSync(abs)
              ? fsImpl.realpathSync(abs).toLowerCase()
              : abs.toLowerCase();
          } catch {
            return abs.toLowerCase();
          }
        };

        if (!expectedReplyPath) {
          applyGateErrors.push('当前链缺少已登记的 expected_reply_path，禁止受控落盘');
        } else if (parsed.feedbackPath && normFsPath(parsed.feedbackPath) !== normFsPath(expectedReplyPath)) {
          applyGateErrors.push(
            `受控 patch apply 禁止通过 --feedback-path 替换为非当前轮已验收回执（期望 "${expectedReplyPath}"，实际 "${parsed.feedbackPath}"）`,
          );
        }

        if (!expectedWorkspace) {
          applyGateErrors.push('当前链缺少绑定的 workspace，禁止受控落盘');
        } else if (parsed.workspace && normFsPath(parsed.workspace) !== normFsPath(expectedWorkspace)) {
          applyGateErrors.push(
            `受控 patch apply 禁止偏离链绑定工作区（期望 "${expectedWorkspace}"，实际 "${parsed.workspace}"）`,
          );
        }

        if (!cb.round) {
          applyGateErrors.push('当前链缺少有效轮次信息');
        }
        if (cb.reply_verdict !== 'deliverable') {
          applyGateErrors.push(
            `当前轮回执结论为 "${cb.reply_verdict || '(未验收)'}"，仅 verdict=deliverable 且通过门禁的回执允许正式应用`,
          );
        }
        if (cb.gate_passed !== true || cb.gate_skipped === true) {
          applyGateErrors.push(
            `当前轮未通过确定性验收门禁（gate_passed=${String(cb.gate_passed)}, gate_skipped=${String(cb.gate_skipped)}），禁止应用（阻塞或人工决策回执严禁落盘）`,
          );
        }
        if (cb.delivery_state === 'blocked' || cb.delivery_state === 'rejected' || cb.delivery_state === 'prepared') {
          applyGateErrors.push(`当前轮交付状态为 "${cb.delivery_state}"，不允许应用`);
        }
        const cbProtoVer = Number.isFinite(Number(cb.protocol_version)) ? Number(cb.protocol_version) : 1;
        if (cbProtoVer >= 2 && isControlledProducerPolicy(cb.producer_policy) && cb.provenance_valid !== true) {
          applyGateErrors.push('当前轮生产溯源校验未通过（provenance_valid !== true），禁止应用');
        }

        const expectedDigest = String(cb.delivered_sha256 || '').trim().toLowerCase();
        const actualDigest = sha256(rawReply).toLowerCase();
        if (!expectedDigest) {
          applyGateErrors.push('当前轮缺少已验收回执摘要 delivered_sha256（回执尚未经 Sidecar 回调验收），禁止直接应用');
        } else if (expectedDigest !== actualDigest) {
          applyGateErrors.push(
            `回执文件摘要与已验收记录不一致（已验收 ${expectedDigest.slice(0, 12)}，磁盘当前 ${actualDigest.slice(0, 12)}），疑似被篡改或替换，拒绝应用`,
          );
        }

        const validatedPlanHash = String(cb.validated_plan_hash || '').trim().toLowerCase();
        if (validatedPlanHash && plan.planHash.toLowerCase() !== validatedPlanHash) {
          applyGateErrors.push(
            `重建后的补丁 planHash (${plan.planHash || '(empty)'}) 与已验收 validated_plan_hash (${validatedPlanHash}) 不一致，拒绝应用`,
          );
        }
        if (parsed.planHash && parsed.planHash.trim().toLowerCase() !== plan.planHash.toLowerCase()) {
          applyGateErrors.push(
            `传入的 --plan-hash (${parsed.planHash}) 与当前计划 (${plan.planHash}) 不一致，拒绝应用`,
          );
        }

        if (applyGateErrors.length > 0) {
          const denied = {
            ok: false,
            error: `受控补丁落盘被拒绝：${applyGateErrors.join('；')}`,
            planHash: plan.planHash,
            appliedCount: 0,
            files: [],
            rolledBack: [],
          };
          stdout.write(
            parsed.json
              ? `${JSON.stringify({ handoffId, ...denied }, null, 2)}\n`
              : `Patch Apply Failed: ${denied.error}\n`,
          );
          return 1;
        }

        const applied = await applyPatchPlan({
          plan,
          expectedPlanHash: parsed.planHash || validatedPlanHash || '',
          requireExpectedPlanHash: Boolean(validatedPlanHash),
          store,
          handoffId,
          jobId: parsed.jobId || chain.logical_job_id || '',
          expectedEpoch: parsed.epoch !== undefined ? Number(parsed.epoch) : undefined,
          fs: fsImpl,
        });
        let metricsLine = '';
        if (applied.ok && cb.round) {
          const appliedAt = new Date().toISOString();
          const transitioned = store.transitionExternalCallback({
            handoffId,
            expectedRound: Number(cb.round),
            patch: {
              delivery_state: 'applied',
              applied_plan_hash: applied.planHash,
              applied_at: appliedAt,
              ...(applied.metrics ? { apply_metrics: applied.metrics } : {}),
            },
          });
          const updatedChain = transitioned?.chain || store.getChain(handoffId);
          if (updatedChain) {
            metricsLine = formatExternalMetricsLine(updatedChain, { fs: fsImpl });
            try {
              if (updatedChain.summary_path && fsImpl.existsSync(path.dirname(updatedChain.summary_path))) {
                fsImpl.writeFileSync(updatedChain.summary_path, renderChainSummary(updatedChain), 'utf8');
              }
            } catch {
              // Best-effort summary update
            }
          }
          try {
            if (cfg.hubWorkspace && fsImpl.existsSync(cfg.hubWorkspace)) {
              syncHubWorkspaceDocs({
                hubWorkspace: cfg.hubWorkspace,
                defaultWorkspaceRoot: cfg.defaultWorkspaceRoot,
                stateDir: cfg.stateDir,
                handoffRoot: cfg.handoffRoot,
                store,
                fsImpl,
              });
            }
          } catch {
            // Best-effort hub stats refresh
          }
        }
        stdout.write(
          parsed.json
            ? `${JSON.stringify({ handoffId, ...applied, ...(metricsLine ? { metricsLine } : {}) }, null, 2)}\n`
            : applied.ok
              ? `Applied ${applied.appliedCount} file(s) for ${handoffId} (planHash=${applied.planHash})${metricsLine ? `\ndot 实绩：${metricsLine}` : ''}\n`
              : `Patch Apply Failed: ${applied.error}\n`,
        );
        return applied.ok ? 0 : 1;
      }

      throw new Error(`Unknown patch subcommand: ${action} (expected check | preview | apply | verify).`);
    }

    if (parsed.command === 'handoff') {
      const cfg = deps.config ?? getConfig(deps.env);
      const store = deps.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });
      const action = (parsed.positionals[0] || 'status').trim().toLowerCase();
      const jobId = (parsed.jobId || parsed.positionals[1] || '').trim();
      const convId = (
        parsed.conversationId ||
        deps.env?.ANTIGRAVITY_CONVERSATION_ID ||
        process.env.ANTIGRAVITY_CONVERSATION_ID ||
        ''
      ).trim();

      if (action === 'status') {
        const res = jobId
          ? { found: Boolean(store.getJob(jobId)), job: store.getJob(jobId) }
          : { total: store.listJobs().length, jobs: store.listJobs() };
        stdout.write(parsed.json ? `${JSON.stringify(res, null, 2)}\n` : `${JSON.stringify(res, null, 2)}\n`);
        return jobId && !res.found ? 1 : 0;
      }

      if (action === 'init') {
        const job = createOrAttachLogicalJob(
          {
            jobId,
            conversationId: convId,
            workspace: parsed.workspace || '',
            project: parsed.project || '',
            title: parsed.title || '',
            goal: parsed.goal || resolveTextInput(parsed, fsImpl) || '',
            constraints: parsed.constraints || '',
          },
          { ...deps, config: cfg, stateStore: store, fs: fsImpl },
        );
        stdout.write(
          parsed.json
            ? `${JSON.stringify(job, null, 2)}\n`
            : `Logical Job Ready: ${job.logical_job_id} (epoch=${job.owner_epoch}, conv=${job.current_conversation_id || '(none)'})\n`,
        );
        return 0;
      }

      if (action === 'checkpoint') {
        const cp = createCheckpoint(
          {
            jobId,
            conversationId: convId,
            workspace: parsed.workspace || '',
            project: parsed.project || '',
            title: parsed.title || '',
            expectedEpoch: parsed.epoch !== undefined ? Number(parsed.epoch) : undefined,
            stage: parsed.stage || '',
            goal: parsed.goal || '',
            constraints: parsed.constraints || '',
            completedEvidence: parsed.evidence || '',
            decisions: parsed.decisions || '',
            unresolved: parsed.unresolved || '',
            nextSteps: parsed.nextSteps || resolveTextInput(parsed, fsImpl) || '',
            forbidden: parsed.forbidden || '',
          },
          { ...deps, config: cfg, stateStore: store, fs: fsImpl },
        );
        stdout.write(
          parsed.json
            ? `${JSON.stringify(cp, null, 2)}\n`
            : `Checkpoint #${cp.checkpointSeq} written: ${cp.handoffFile} (job=${cp.job.logical_job_id}, epoch=${cp.job.owner_epoch}, status=${cp.job.status})\n`,
        );
        return 0;
      }

      if (action === 'transfer') {
        if (!jobId) {
          throw new Error('handoff transfer requires <job_id>.');
        }
        const res = await initiateTransfer(
          {
            jobId,
            expectedEpoch: parsed.epoch !== undefined ? Number(parsed.epoch) : undefined,
            model: parsed.model || '',
            title: parsed.title || '',
          },
          { ...deps, config: cfg, stateStore: store, fs: fsImpl },
        );
        stdout.write(
          parsed.json
            ? `${JSON.stringify(res, null, 2)}\n`
            : res.ok
              ? `Transfer initiated: job=${jobId} -> newConv=${res.newConversationId} (targetEpoch=${res.targetEpoch})\n`
              : `Transfer failed (preserved old owner ${res.preservedOwner} epoch=${res.preservedEpoch}): ${res.error}\n`,
        );
        return res.ok ? 0 : 1;
      }

      if (action === 'ack') {
        if (!jobId) {
          throw new Error('handoff ack requires <job_id>.');
        }
        if (!convId) {
          throw new Error('handoff ack requires --conversation-id <new_conversation_id>.');
        }
        const ackRes = acknowledgeTransfer(
          {
            jobId,
            conversationId: convId,
            targetEpoch: parsed.epoch !== undefined ? Number(parsed.epoch) : undefined,
            forceOnDrift: Boolean(parsed.force),
          },
          { ...deps, config: cfg, stateStore: store, fs: fsImpl },
        );
        stdout.write(
          parsed.json
            ? `${JSON.stringify(ackRes, null, 2)}\n`
            : ackRes.ok
              ? `Handoff ACK OK: job=${jobId}, owner=${ackRes.conversationId}, epoch=${ackRes.ownerEpoch}, reroutedChains=${ackRes.reroutedChains.length}, pendingCallbacks=${ackRes.pendingCallbacks.length}\n`
              : `Handoff ACK Failed: ${ackRes.error}\n`,
        );
        return ackRes.ok ? 0 : 1;
      }

      throw new Error(`Unknown handoff subcommand: ${action} (expected init | checkpoint | transfer | ack | status).`);
    }

    if (parsed.command === 'workers') {
      const cfg = deps.config ?? getConfig(deps.env);
      const action = (parsed.positionals[0] || 'list').trim().toLowerCase();
      if (action === 'init') {
        const initRes = initWorkersConfigFile({
          stateDir: cfg.stateDir,
          env: deps.env,
          fs: fsImpl,
          force: parsed.force,
        });
        stdout.write(
          parsed.json
            ? `${JSON.stringify(initRes, null, 2)}\n`
            : initRes.created || initRes.overwritten
              ? `Initialized workers config: ${initRes.configPath}\n`
              : `Workers config already exists (pass --force to overwrite): ${initRes.configPath}\n`,
        );
        return 0;
      }

      if (action === 'list') {
        const status = await getWorkersStatusSmart({
          ...deps,
          config: cfg,
          fs: fsImpl,
        });
        stdout.write(parsed.json ? `${JSON.stringify(status, null, 2)}\n` : `${formatWorkersText(status)}\n`);
        return 0;
      }

      if (action === 'test') {
        const targetName = (parsed.worker || parsed.positionals[1] || '').trim();
        const status = await getWorkersStatusSmart({
          ...deps,
          config: cfg,
          fs: fsImpl,
        });
        const fullCfg = loadWorkersConfig({
          stateDir: cfg.stateDir,
          env: deps.env,
          fs: fsImpl,
          workersConfig: deps.workersConfig,
        });
        const candidates = targetName
          ? status.workers.filter((w) => w.name === targetName)
          : status.workers.filter((w) => w.enabled);
        if (targetName && candidates.length === 0) {
          throw new Error(`Worker "${targetName}" not found in workers config.`);
        }

        const results = [];
        const fetchImpl = deps.fetch ?? globalThis.fetch;
        for (const w of candidates) {
          const item = { name: w.name, type: w.type, enabled: w.enabled, ready: w.ready, detail: w.detail };
          if (w.type === 'openai-compat' && w.ready && typeof fetchImpl === 'function') {
            const spec = fullCfg.workers[w.name];
            const apiKey = String(spec?.apiKey || (deps.env ?? process.env)?.[spec?.apiKeyEnv || 'OPENAI_API_KEY'] || '').trim();
            const baseUrl = String(spec?.baseUrl || '').trim().replace(/\/+$/, '');
            try {
              const res = await fetchImpl(`${baseUrl}/models`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${apiKey}` },
                signal: AbortSignal.timeout(5000),
              });
              item.probeStatus = res.status;
              item.probeOk = res.ok;
            } catch (err) {
              item.probeOk = false;
              item.probeError = err?.message || String(err);
            }
          }
          results.push(item);
        }

        const out = { configPath: status.configPath, tested: results };
        stdout.write(
          parsed.json
            ? `${JSON.stringify(out, null, 2)}\n`
            : results
                .map((r) => {
                  const probe = r.probeStatus !== undefined ? ` (HTTP ${r.probeStatus})` : r.probeError ? ` (${r.probeError})` : '';
                  return `- ${r.name} [${r.type}]: ${r.ready ? 'READY' : 'NOT READY'} · ${r.detail}${probe}`;
                })
                .join('\n') + '\n',
        );
        return 0;
      }

      throw new Error(`Unknown workers subcommand "${action}". Expected list | init | test.`);
    }

    if (parsed.command === 'dispatch') {
      const prompt = resolveTextInput(parsed, fsImpl);
      const runnerName = parsed.runner ? parsed.runner.trim().toLowerCase() : '';
      const res = await dispatchTaskFn(
        {
          workspace: parsed.workspace,
          prompt,
          title: parsed.title || undefined,
          source: parsed.drafter || parsed.source || 'cli',
          drafter: parsed.drafter || parsed.source || 'cli',
          approvedBy: parsed.approvedBy || undefined,
          runner: runnerName || undefined,
          mode: parsed.mode || undefined,
          autoReview: parsed.autoReview,
          reviewRunner: parsed.reviewRunner || undefined,
          reviewModel: parsed.reviewModel || undefined,
          maxAutoFixRounds: parsed.maxAutoFixRounds || undefined,
          attachments: parsed.attachments || undefined,
          allowMissingAttachments: Boolean(parsed.allowMissingAttachments),
          project: parsed.project || undefined,
          model: parsed.model || undefined,
          conversationId: parsed.conversationId || undefined,
          taskId: parsed.taskId || undefined,
          handoffId: parsed.handoffId || undefined,
          feedbackPath: parsed.feedbackPath || undefined,
          handoffArchive: Boolean(parsed.handoffArchive),
          hub:
            runnerName !== 'external' &&
            Boolean(parsed.hub || !String(parsed.workspace || '').trim()),
          freshHubConversation: Boolean(parsed.freshHubConversation),
        },
        deps,
      );
      stdout.write(parsed.json ? `${JSON.stringify(res, null, 2)}\n` : `${formatDispatchText(res)}\n`);
      return 0;
    }

    if (parsed.command === 'draft') {
      const cfg = deps.config ?? getConfig(deps.env);
      const prompt = resolveTextInput(parsed, fsImpl);
      if (!prompt.trim()) {
        throw new Error('draft requires prompt text or --file');
      }
      const workspace = parsed.workspace ? path.resolve(parsed.workspace) : '';
      const project =
        parsed.project || (workspace ? path.basename(workspace) : '_inbox-tasks');
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
      const rand = crypto.randomBytes(2).toString('hex');
      const handoffId = parsed.handoffId || parsed.taskId || `${project.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}-${stamp}-${rand}`;
      const norm = normalizeHandoffMeta(
        {
          handoff_id: handoffId,
          task_id: handoffId,
          drafter: parsed.drafter || parsed.source || 'cli',
          approved_by: parsed.approvedBy || 'pending',
          runner: parsed.runner || 'agy',
          expected_model: parsed.model || '',
          mode: parsed.mode || 'write',
          auto_review: parsed.autoReview,
          review_runner: parsed.reviewRunner || '',
          review_model: parsed.reviewModel || '',
          max_auto_fix_rounds: parsed.maxAutoFixRounds || '',
          attachments: parsed.attachments || '',
        },
        { taskId: handoffId, source: 'cli' },
      );
      if (!ALL_RUNNERS.has(norm.runner)) {
        throw new Error(`Unsupported runner: "${norm.runner}".`);
      }

      const draftsDir = path.join(cfg.handoffRoot, '_drafts');
      fsImpl.mkdirSync(draftsDir, { recursive: true });
      const draftPath = path.join(draftsDir, `${handoffId}.md`);
      const meta = {
        handoff_id: norm.handoff_id,
        task_id: norm.task_id,
        title: parsed.title || handoffId,
        status: 'draft',
        drafter: norm.drafter,
        approved_by: norm.approved_by,
        runner: norm.runner,
        mode: norm.mode,
        auto_review: String(norm.auto_review),
        max_auto_fix_rounds: String(norm.max_auto_fix_rounds),
        project,
        ...(workspace ? { workspace } : {}),
        ...(norm.expected_model ? { expected_model: norm.expected_model } : {}),
        ...(norm.review_runner ? { review_runner: norm.review_runner } : {}),
        ...(norm.review_model ? { review_model: norm.review_model } : {}),
        ...(norm.attachments ? { attachments: norm.attachments } : {}),
      };
      const content = `${updateFrontmatter('', meta)}\n${prompt.trim()}\n`;
      fsImpl.writeFileSync(draftPath, content, 'utf8');

      const out = { handoffId, draftPath, status: 'draft', project, workspace, runner: norm.runner, mode: norm.mode };
      stdout.write(
        parsed.json
          ? `${JSON.stringify(out, null, 2)}\n`
          : `Draft saved (never auto-dispatched): ${draftPath}\nPreview & send with: agy-bridge send "${draftPath}"\n`,
      );
      return 0;
    }

    if (parsed.command === 'send') {
      const cfg = deps.config ?? getConfig(deps.env);
      const rawArg = parsed.file || parsed.positionals[0] || '';
      if (!rawArg) {
        throw new Error('send requires a draft file path or draft filename under _drafts/');
      }
      const directCandidate = path.resolve(rawArg);
      const draftsCandidate = path.join(cfg.handoffRoot, '_drafts', rawArg.endsWith('.md') ? rawArg : `${rawArg}.md`);
      const draftPath = fsImpl.existsSync(directCandidate) ? directCandidate : draftsCandidate;
      if (!fsImpl.existsSync(draftPath)) {
        throw new Error(`Draft file not found: ${rawArg}`);
      }

      const raw = fsImpl.readFileSync(draftPath, 'utf8');
      const doc = parseTaskDocument(raw);
      const project =
        parsed.project ||
        (doc.meta.project || '').trim() ||
        (doc.meta.workspace ? path.basename(path.resolve(doc.meta.workspace)) : '_inbox-tasks');
      const workspace =
        parsed.workspace
          ? path.resolve(parsed.workspace)
          : doc.meta.workspace
            ? path.resolve(doc.meta.workspace)
            : path.join(cfg.defaultWorkspaceRoot, project);
      const baseId = (doc.meta.handoff_id || doc.meta.task_id || path.basename(draftPath, '.md')).trim();
      const norm = normalizeHandoffMeta(
        {
          ...doc.meta,
          ...(parsed.runner ? { runner: parsed.runner } : {}),
          ...(parsed.mode ? { mode: parsed.mode } : {}),
          ...(parsed.approvedBy ? { approved_by: parsed.approvedBy } : {}),
          ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
        },
        { taskId: baseId, source: 'cli' },
      );
      if (!ALL_RUNNERS.has(norm.runner)) {
        throw new Error(`Unsupported runner: "${norm.runner}".`);
      }

      const attachInfo = norm.attachments
        ? resolveAttachments(norm.attachments, workspace, {
            fs: fsImpl,
            allowMissing: Boolean(parsed.allowMissingAttachments || !parsed.yes),
          })
        : { items: [], missing: [] };

      const targetPath = path.join(cfg.handoffRoot, project, 'tasks', `${norm.handoff_id}.md`);
      const preview = {
        confirmed: Boolean(parsed.yes),
        handoffId: norm.handoff_id,
        drafter: norm.drafter,
        approvedBy: parsed.approvedBy || (norm.approved_by === 'pending' ? 'user' : norm.approved_by),
        runner: norm.runner,
        expectedModel: norm.expected_model || '(runner default)',
        mode: norm.mode,
        autoReview: norm.auto_review,
        reviewRunner: norm.review_runner || '(none)',
        workspace,
        sourceDraft: draftPath,
        destination: targetPath,
        attachments: attachInfo.items,
        missingAttachments: attachInfo.missing,
      };

      if (!parsed.yes) {
        stdout.write(
          parsed.json
            ? `${JSON.stringify(preview, null, 2)}\n`
            : [
                '=== Handoff Send Preview (NOT sent yet) ===',
                `Handoff ID:   ${preview.handoffId}`,
                `Drafter:      ${preview.drafter} -> Approved By: ${preview.approvedBy}`,
                `Runner:       ${preview.runner} (expected_model: ${preview.expectedModel})`,
                `Mode:         ${preview.mode} (auto_review=${preview.autoReview}, review_runner=${preview.reviewRunner})`,
                `Workspace:    ${preview.workspace}`,
                `Destination:  ${preview.destination}`,
                `Attachments:  ${preview.attachments.length ? preview.attachments.map((a) => `${a.resolved}${a.exists ? '' : ' [MISSING]'}`).join(', ') : '(none)'}`,
                '',
                `Re-run with --yes to confirm and deliver.`,
              ].join('\n') + '\n',
        );
        return 0;
      }

      const readyContent = updateFrontmatter(raw, {
        handoff_id: norm.handoff_id,
        task_id: norm.task_id,
        status: 'ready',
        approved_by: preview.approvedBy,
        runner: norm.runner,
        mode: norm.mode,
        auto_review: String(norm.auto_review),
        max_auto_fix_rounds: String(norm.max_auto_fix_rounds),
        project,
        workspace,
        ...(norm.review_runner ? { review_runner: norm.review_runner } : {}),
        ...(norm.attachments ? { attachments: norm.attachments } : {}),
      });
      fsImpl.mkdirSync(path.dirname(targetPath), { recursive: true });
      fsImpl.writeFileSync(targetPath, readyContent, 'utf8');
      if (path.resolve(draftPath).toLowerCase() !== path.resolve(targetPath).toLowerCase()) {
        fsImpl.unlinkSync(draftPath);
      }

      stdout.write(
        parsed.json
          ? `${JSON.stringify({ ...preview, status: 'ready' }, null, 2)}\n`
          : `Sent handoff ${preview.handoffId} -> ${targetPath} (status: ready)\n`,
      );
      return 0;
    }

    if (parsed.command === 'reply') {
      const explicitTarget = parsed.conversationId || parsed.handoffId || parsed.taskId;
      const target = explicitTarget || parsed.positionals[0] || '';
      const message = parsed.file
        ? fsImpl.readFileSync(path.resolve(parsed.file), 'utf8').replace(/^\uFEFF/, '')
        : parsed.prompt ||
          (explicitTarget ? parsed.positionals.join(' ') : parsed.positionals.slice(1).join(' '));

      const res = await replyTaskFn(target, message, {
        ...deps,
        ...(parsed.autoReview === false ? { autoReview: false } : {}),
      });
      stdout.write(
        parsed.json
          ? `${JSON.stringify(res, null, 2)}\n`
          : `Conversation ID: ${res.conversationId}${res.async ? ' (running asynchronously in daemon)' : ''}\n`,
      );
      return 0;
    }

    if (parsed.command === 'status') {
      const taskId = parsed.taskId || parsed.positionals[0] || '';
      const res = await getTaskStatusFn(taskId, deps);
      stdout.write(parsed.json ? `${JSON.stringify(res, null, 2)}\n` : `${formatStatusText(res)}\n`);
      return 0;
    }

    if (parsed.command === 'chain') {
      const handoffId = parsed.handoffId || parsed.taskId || parsed.positionals[0] || '';
      const res = await getChainStatusFn(handoffId, deps);
      stdout.write(parsed.json ? `${JSON.stringify(res, null, 2)}\n` : `${formatChainText(res)}\n`);
      return 0;
    }

    if (parsed.command === 'ensure-agy') {
      const res = await ensureAgyReadyFn(deps);
      stdout.write(
        parsed.json
          ? `${JSON.stringify(res, null, 2)}\n`
          : `Antigravity ready (launched: ${Boolean(res.launched)})\n`,
      );
      return 0;
    }

    if (parsed.command === 'watch' || parsed.command === 'sidecar') {
      const useInjectedWatcherOnly = Boolean(deps.createWatcher && !deps.startBridgeDaemon);
      const logger = deps.logger ?? ((msg) => stderr.write(`${msg}\n`));
      const runner = useInjectedWatcherOnly
        ? await (async () => {
            const watcher = createWatcherFn({
              ...deps,
              logger,
            });
            await watcher.start();
            stderr.write('[agy-bridge] Watcher running. Press Ctrl+C to stop.\n');
            return watcher;
          })()
        : await (async () => {
            const daemon = await startBridgeDaemonFn({
              ...deps,
              logger,
            });
            stderr.write('[agy-bridge] Sidecar / Watcher running. Press Ctrl+C to stop.\n');
            return daemon;
          })();

      if (deps.waitForSignal === false) {
        return 0;
      }

      await new Promise((resolve) => {
        let stopping = false;
        const onSignal = async () => {
          if (stopping) {
            return;
          }
          stopping = true;
          process.off('SIGINT', onSignal);
          process.off('SIGTERM', onSignal);
          try {
            await runner.stop();
          } finally {
            resolve();
          }
        };
        process.on('SIGINT', onSignal);
        process.on('SIGTERM', onSignal);
      });
      return 0;
    }

    if (parsed.command === 'mail-test' || parsed.command === 'doorbell-test') {
      const cfg = deps.config ?? getConfig(deps.env);
      const handoffId = parsed.handoffId || parsed.positionals[0] || '';
      const result = await sendDoorbellTest({
        handoffId,
        project: parsed.project || '_test',
        stateDir: cfg.stateDir,
        handoffRoot: cfg.handoffRoot,
        env: deps.env ?? process.env,
        fs: fsImpl,
        fetchImpl: deps.fetch ?? fetch,
        doorbellConfig: deps.doorbellConfig,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout.write(
          [
            `Doorbell Sent: ${result.subject}`,
            `From: ${result.from}`,
            `To: ${Array.isArray(result.to) ? result.to.join(', ') : result.to}`,
            `Message ID: ${result.messageId || '(none)'}`,
          ].join('\n') + '\n',
        );
      }
      return 0;
    }

    if (parsed.command === 'mcp') {
      const controller = startStdioMcpFn(deps);
      if (controller?.closed) {
        await controller.closed;
      }
      return 0;
    }

    if (parsed.command === 'stats') {
      const cfg = deps.config ?? getConfig(deps.env);
      const store = deps.stateStore ?? createStateStore(cfg.stateDir, { fs: fsImpl });
      const stateData = store.load();
      const report = computeBridgeStats({
        stateData,
        project: parsed.project || parsed.positionals[0] || '',
        days: parsed.days || 'all',
        since: parsed.since || '',
        limit: parsed.limit ? Number.parseInt(parsed.limit, 10) : 15,
        includeGit: deps.includeGit ?? true,
        fs: fsImpl,
        ...(deps.execFileSync ? { execFileSync: deps.execFileSync } : {}),
      });
      stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatStatsTerminal(report)}\n`);
      return 0;
    }

    if (
      parsed.command === 'hub-status' ||
      parsed.command === 'hub-sync' ||
      parsed.command === 'hub-set' ||
      parsed.command === 'hub-reset'
    ) {
      const cfg = deps.config ?? getConfig(deps.env);
      if (parsed.command === 'hub-set') {
        const convId = parsed.conversationId || parsed.positionals[0] || '';
        setHubConversationId(cfg.stateDir, convId, {
          hubWorkspace: cfg.hubWorkspace,
          fs: fsImpl,
        });
      } else if (parsed.command === 'hub-reset') {
        resetHubConversationId(cfg.stateDir, {
          hubWorkspace: cfg.hubWorkspace,
          fs: fsImpl,
        });
      }

      const synced =
        parsed.command === 'hub-status'
          ? {
              hubWorkspace: cfg.hubWorkspace,
              projects: scanWorkspaceProjects(cfg.defaultWorkspaceRoot, cfg.hubWorkspace, fsImpl),
              hubState: readHubState(cfg.stateDir, fsImpl),
            }
          : syncHubWorkspaceDocs({
              hubWorkspace: cfg.hubWorkspace,
              defaultWorkspaceRoot: cfg.defaultWorkspaceRoot,
              stateDir: cfg.stateDir,
              handoffRoot: cfg.handoffRoot,
              store: deps.stateStore,
              fsImpl,
            });

      if (parsed.json) {
        stdout.write(`${JSON.stringify(synced, null, 2)}\n`);
      } else {
        stdout.write(
          [
            `Hub Workspace: ${synced.hubWorkspace}`,
            `Pinned Conversation ID: ${synced.hubState?.conversationId || '(none)'}`,
            `Discovered Projects: ${synced.projects?.length ?? 0}`,
          ].join('\n') + '\n',
        );
      }
      return 0;
    }

    stderr.write(`Unknown command: ${parsed.command}\n\n${formatUsage()}\n`);
    return 1;
  } catch (err) {
    stderr.write(`Error: ${err?.message || String(err)}\n`);
    return 1;
  }
}

function isCliEntrypoint() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
    const entryPath = fs.realpathSync(path.resolve(process.argv[1])).toLowerCase();
    return selfPath === entryPath;
  } catch {
    return (
      path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
      path.resolve(process.argv[1]).toLowerCase()
    );
  }
}

if (isCliEntrypoint()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) {
        process.exitCode = code;
      }
    },
    (err) => {
      process.stderr.write(`Fatal: ${err?.stack || err?.message || String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
