# agy-bridge

零第三方依赖的 Node.js ESM 多模型跨端协同桥接服务，主要用于串联本地主控 Agent、`dot` 外部并发代理与独立只读复核端（既可用于异步盘活 `dot` 的并发算力，也是一套通用的跨端任务交接、自动门禁与结构化交接底座）。

> **时效性说明（截至 2026 年 12 月实测）**：文档与默认策略中关于「`dot` 内部可调起最多 6 路并发 Astra/Sol 子代理且不消耗 Codex CLI 额度」的描述取决于当时平台策略，具有时效性，后续若平台调整并发槽位或计费规则，请通过 `workers.json` 与分片策略参数自行适配。

## 核心能力

- **契约化异步外派（`delegate`）**：支持 `patch`、`draft`、`transform`、`review`、`research` 5 类工种，支持 `--attach` 精确行切片与共享云盘不可变快照（`manifest.json` + SHA-256 完整性校验），支持 `--shards-file` / `--fanout` 结构化并发分片。
- **门铃 + 共享云盘双向闭环**：本地 Sidecar 将任务包写入共享交接目录，并通过外部邮件门铃（纯元数据、不含源码与附件）触发远端代理执行；远端回写指定 `reply_file` 后，Sidecar 自动检出并回调唤醒原会话。
- **零 LLM 成本本地确定性门禁**：回执落地后自动分离 `agy-provenance` 溯源区块与业务正文，校验模型白名单策略、降级链、分片写集隔离、`FILE_EDIT` 锚点唯一性与 `transform` JSON 合法性；不达标且工作区基线未漂移时自动原链返工（Auto-Bounce）。
- **强绑定受控补丁落盘**：`patch preview` → `patch apply --plan-hash <hash> --yes` → `patch verify` 强校验链路、轮次、门禁状态、溯源有效性与计划哈希，防止绕过门禁落盘。
- **跨会话结构化交接（Structured Handoff）**：支持 `handoff checkpoint` / `transfer` / `ack`，在上下文接近上限时将任务状态、基线与在途外部回调平滑迁移至新会话。
- **可插拔外部算力池**：通过 `~/.gemini/agy-bridge/workers.json` 支持 `doorbell-drive`、`openai-compat` 与 `cli-exec` 三类后端。
- **流程护栏 Hooks**：附带计划门禁、执行写集防撞门禁、防空转轮询守卫、Stop 收尾兜底与上下文预算监控 5 个标准 Hook 脚本。

## 目录结构

```text
agy-bridge/
├── package.json
├── mcp_config.example.json        # Stdio MCP Server 配置模板
├── sidecar/
│   └── sidecar.example.json       # Sidecar 注册配置模板
├── scripts/                       # Agent 生命周期 Hook 脚本
│   ├── agy-bridge-plan-gate-hook.mjs
│   ├── agy-bridge-stop-hook.mjs
│   ├── agy-execution-gate-hook.mjs
│   ├── agy-poll-guard-hook.mjs
│   └── context-budget-hook.mjs
├── skills/                        # 多端协作协议与 Skill 模板
│   ├── PROTOCOL.md
│   ├── WORKER-PLAYBOOK.md
│   ├── DOT-SKILL.md
│   ├── GEMINI-GEM-SKILL.md
│   └── agy-handoff/
│       └── SKILL.md
├── src/                           # 核心 ESM 源码（CLI、Sidecar、MCP、门禁、编排）
└── tests/                         # Node 内置 test runner 单元测试套件
```

## 环境要求与配置

- Node.js 20+（零第三方依赖，仅使用 Node 标准库）
- 常用环境变量（均有默认值，可按本机目录覆盖）：
  - `AGY_BRIDGE_WORKSPACE_ROOT`：本地工作区根目录（默认 `~/workspace`）
  - `AGY_BRIDGE_HANDOFF_ROOT`：共享云盘交接根目录（默认 `~/Agy-Handoff`）
  - `AGY_BRIDGE_STATE_DIR`：本地状态与锁目录（默认 `~/.gemini/agy-bridge`）
  - `AGY_BRIDGE_HUB_WORKSPACE`：默认调度分拣工作区（默认 `<WORKSPACE_ROOT>/_hub`）
- 门铃配置（私密文件，切勿入仓）：在 `~/.gemini/agy-bridge/doorbell.json` 中配置发件箱、收件箱与 API 凭据，可通过 `node src/cli.mjs mail-test` 验证连通性。

## 运行测试

```powershell
node --test tests/*.test.mjs
```

## 常用 CLI 命令

```powershell
# 查看完整 CLI 帮助
node src/cli.mjs --help

# 启动 Sidecar 监听服务 / Stdio MCP 服务
node src/cli.mjs sidecar
node src/cli.mjs mcp

# 发起契约化外派任务
node src/cli.mjs delegate -w "<WORKSPACE_ROOT>/my-project" --kind review --diff --title "PR 交叉审查" --prompt "重点核查边界竞态与测试断言"

# 受控预览、落盘与验证 patch 回执
node src/cli.mjs patch preview <handoff_id>
node src/cli.mjs patch apply <handoff_id> --plan-hash <plan_hash> --yes
node src/cli.mjs patch verify <handoff_id>

# 外部算力池与跨会话交接
node src/cli.mjs workers list
node src/cli.mjs handoff checkpoint <job_id> -w "<WORKSPACE_ROOT>/my-project" --stage "review"
```
