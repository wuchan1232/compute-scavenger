import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluatePlanGate,
  isBridgeDaemonAlive,
  loadPlanGateState,
  parseStructuredPlanDeclaration,
  resolvePlanGateStatePath,
} from '../scripts/agy-bridge-plan-gate-hook.mjs';

function makeTempEnv(t, { withDaemon = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plan-gate-test-'));
  const stateDir = path.join(root, 'state');
  const artifactDir = path.join(root, 'artifacts');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(artifactDir, { recursive: true });
  if (withDaemon) {
    fs.writeFileSync(
      path.join(stateDir, 'daemon.json'),
      JSON.stringify({ pid: 42424, port: 55730 }),
      'utf8',
    );
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, artifactDir };
}

function makeBulkPlan(extra = '') {
  return [
    '### 实施计划（多模块重构与测试补全）',
    '1. 新建 src/alpha.ts 实现数据聚合与归一化逻辑，导出核心格式化函数并确保零外部依赖，同时兼容 Windows 路径分隔符。',
    '2. 重构 src/beta.tsx 拆出独立卡片组件，清理冗余状态订阅并同步更新样式文件 src/styles.css 中的响应式布局规则。',
    '3. 编写 tests/alpha.test.mjs 与 tests/beta.test.mjs 覆盖边界条件、异常输入及多轮状态回放回归测试。',
    '4. 完成后运行全量单元测试与构建检查，确认产物无语法或类型错误，并输出简洁改动摘要与验证命令结果。',
    extra,
  ].join('\n');
}

test('allows non-exit_plan_mode tools and short plans', (t) => {
  const { stateDir, artifactDir } = makeTempEnv(t);
  const deps = { config: { stateDir }, isPidAlive: () => true };

  assert.deepEqual(
    evaluatePlanGate(
      {
        conversationId: 'conv-1',
        lastUserInput: 'build a lot of files',
        artifactDirectoryPath: artifactDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } },
      },
      deps,
    ),
    { decision: 'allow' },
  );

  assert.deepEqual(
    evaluatePlanGate(
      {
        conversationId: 'conv-1',
        lastUserInput: 'fix typo',
        artifactDirectoryPath: artifactDir,
        toolCall: { name: 'exit_plan_mode', args: { plan: 'Fix typo in src/a.ts, src/b.ts.' } },
      },
      deps,
    ),
    { decision: 'allow' },
  );
});

test('allows when Agy Bridge daemon is offline', (t) => {
  const { stateDir, artifactDir } = makeTempEnv(t, { withDaemon: false });
  assert.equal(isBridgeDaemonAlive(stateDir), false);

  const res = evaluatePlanGate(
    {
      conversationId: 'conv-2',
      lastUserInput: 'refactor modules',
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'exit_plan_mode', args: { plan: makeBulkPlan() } },
    },
    { config: { stateDir }, isPidAlive: () => true },
  );
  assert.deepEqual(res, { decision: 'allow' });
});

test('blocks hollow keyword bypasses and repeated non-compliant submissions', (t) => {
  const { stateDir, artifactDir } = makeTempEnv(t);
  const deps = { config: { stateDir }, isPidAlive: () => true };

  // Hollow "纯本地" without valid exception code & reason -> deny
  const hollowLocal = evaluatePlanGate(
    {
      conversationId: 'conv-hollow-1',
      lastUserInput: 'refactor modules',
      artifactDirectoryPath: artifactDir,
      toolCall: { name: 'exit_plan_mode', args: { plan: makeBulkPlan('本地直做，纯本地。') } },
    },
    deps,
  );
  assert.equal(hollowLocal.decision, 'deny');

  // Hollow mention of agy-bridge delegate without external_shards / write_sets -> deny
  const hollowDelegate = evaluatePlanGate(
    {
      conversationId: 'conv-hollow-2',
      lastUserInput: 'refactor modules',
      artifactDirectoryPath: artifactDir,
      toolCall: {
        name: 'exit_plan_mode',
        args: { plan: makeBulkPlan('后续按需考虑 agy-bridge delegate 给 dot。') },
      },
    },
    deps,
  );
  assert.equal(hollowDelegate.decision, 'deny');

  // Resubmitting exact same non-compliant plan MUST STILL BE DENIED (no repeat bypass)
  const repeat = evaluatePlanGate(
    {
      conversationId: 'conv-hollow-2',
      lastUserInput: '继续',
      artifactDirectoryPath: artifactDir,
      toolCall: {
        name: 'exit_plan_mode',
        args: { plan: makeBulkPlan('后续按需考虑 agy-bridge delegate 给 dot。') },
      },
    },
    deps,
  );
  assert.equal(repeat.decision, 'deny');
  assert.match(repeat.reason, /不会自动放行/);
});

test('allows structured external_shards + write_sets declaration and persists plan state for execution gate', (t) => {
  const { stateDir, artifactDir } = makeTempEnv(t);
  const deps = { config: { stateDir }, isPidAlive: () => true };
  const payload = {
    conversationId: 'conv-structured-1',
    lastUserInput: 'refactor modules',
    artifactDirectoryPath: artifactDir,
    workspacePaths: ['C:\\workspace\\demo'],
    toolCall: {
      name: 'exit_plan_mode',
      args: {
        plan: makeBulkPlan(`
external_shards:
- shard-alpha (--kind patch): src/alpha.ts, tests/alpha.test.mjs
- shard-beta (--kind patch): src/beta.tsx, tests/beta.test.mjs
local_exclusive_work: src/styles.css 样式微调与本地集成验证
write_sets:
- external: src/alpha.ts, tests/alpha.test.mjs, src/beta.tsx, tests/beta.test.mjs
- local: src/styles.css
acceptance: 全量 node --test 绿灯且零写集重叠
`),
      },
    },
  };

  const res = evaluatePlanGate(payload, deps);
  assert.deepEqual(res, { decision: 'allow' });

  const saved = loadPlanGateState(resolvePlanGateStatePath({ stateDir }, payload));
  const rec = saved.conversations['conv-structured-1'];
  assert.equal(rec.declaredMode, 'delegated');
  assert.deepEqual(rec.expectedKinds, ['patch']);
  assert.ok(rec.externalWriteSet.includes('src/alpha.ts'));
  assert.ok(rec.localWriteSet.includes('src/styles.css'));
});

test('rejects overlapping external and local write sets', (t) => {
  const { stateDir, artifactDir } = makeTempEnv(t);
  const deps = { config: { stateDir }, isPidAlive: () => true };
  const res = evaluatePlanGate(
    {
      conversationId: 'conv-overlap-1',
      artifactDirectoryPath: artifactDir,
      toolCall: {
        name: 'exit_plan_mode',
        args: {
          plan: makeBulkPlan(`
external_shards:
- shard-1: src/alpha.ts, src/beta.tsx
local_exclusive_work: src/beta.tsx 局部联调
write_sets:
- external: src/alpha.ts, src/beta.tsx
- local: src/beta.tsx
acceptance: tests pass
`),
        },
      },
    },
    deps,
  );
  assert.equal(res.decision, 'deny');
  assert.match(res.reason, /重叠/);
  assert.match(res.reason, /src\/beta\.tsx/);
});

test('allows valid typed local_exception with concrete reason and scope', (t) => {
  const { stateDir, artifactDir } = makeTempEnv(t);
  const deps = { config: { stateDir }, isPidAlive: () => true };

  const parsed = parseStructuredPlanDeclaration(
    makeBulkPlan(
      'local_exception: interactive_debug — 强耦合本机浏览器实时 UI 交互与 DOM 状态调试，需单步截图验证闭环\nexception_scope: src/beta.tsx, src/styles.css',
    ),
  );
  assert.equal(parsed.hasValidException, true);
  assert.equal(parsed.exceptionCode, 'interactive_debug');

  const res = evaluatePlanGate(
    {
      conversationId: 'conv-exc-1',
      artifactDirectoryPath: artifactDir,
      toolCall: {
        name: 'exit_plan_mode',
        args: {
          plan: makeBulkPlan(
            'local_exception: interactive_debug — 强耦合本机浏览器实时 UI 交互与 DOM 状态调试，需单步截图验证闭环',
          ),
        },
      },
    },
    deps,
  );
  assert.deepEqual(res, { decision: 'allow' });
});
