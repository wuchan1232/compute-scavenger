# Agy-Bridge 多模型自动交接协议（v2）

统一协调 **dot（Codex 官方桌面端）**、**Gemini（云端第二双眼睛）** 与 **本地执行引擎（Antigravity / Agy + 本机官方 `codex exec`）** 的共享交接台规范。

---

## 1. 共享云盘目录结构（`<HANDOFF_ROOT>\`）

```text
<HANDOFF_ROOT>\
├── _protocol\
│   ├── README.md                 # 本总纲协议
│   ├── DOT-SKILL.md              # Codex 桌面端 dot 协作指南
│   └── GEMINI-GEM-SKILL.md       # Gemini 云端协作与独立复核指南
├── _drafts\                      # 【草稿区】watcher 永不扫描，任何模型可安心起草
├── _inbox\                       # 快速投递口（仅非 draft 且非 external 触发；兼容 .md / .gdoc）
│   └── _processed\               # 已归档 .gdoc 存根
└── <project>\
    ├── INDEX.md                  # 【项目总账】结案自动倒序追加一行，5 秒回顾近期工作
    ├── tasks\
    │   └── <handoff_id>.md       # 交接单主文件（仅 status: ready 且 runner 为本地端时触发）
    └── feedback\
        ├── <task_id>-result.md         # 单步执行报告
        ├── <handoff_id>-diff-r<N>.patch # 自动固化的 Git HEAD + diff 快照（不锁工作区）
        ├── <handoff_id>-review-r<N>.md # 异构只读复核报告
        ├── <handoff_id>-summary.md     # 【30 秒体检卡】顶部放行灯+人话成果+改动规模+明细链接
        └── <handoff_id>-brief.html     # （大版本可选）单页离线可视化检阅简报
```

- **默认本地工作区根目录**：`<WORKSPACE_ROOT>\`。
- **防误触硬规**：`_drafts\` 永不扫描；`_inbox\` 与 `tasks\` 中标 `runner: external` 的单子本地 watcher 原地跳过不抢单。

---

## 2. 交接单标准 Frontmatter（向后兼容 v1）

```yaml
---
handoff_id: myproj-20261207-a1b2
task_id: myproj-20261207-a1b2
title: 简短任务标题
status: ready                # draft | ready | received | running | reviewing | done | blocked | failed
drafter: dot                 # dot | gemini | cli | mcp | manual（兼容旧 source）
approved_by: auto            # auto | user | <name>
runner: agy                  # agy（默认） | codex | external
expected_model: ""           # 期望模型（兼容旧 model）
mode: write                  # write（默认） | read-only
auto_review: false           # 默认 false（省额度）；中高风险/大改动显式设 true 或指定 review_runner 开启
review_runner: ""            # agy 留空默认 external（交 dot + 云端门铃，不扣 Plus Codex 额度）；仅显式设 codex 才调本地 CLI
review_model: ""             # 复核期望模型（可选）
max_auto_fix_rounds: 1       # 复核需返工时最多自动回修轮数（默认 1，硬上限 2）
project: MyProject
workspace: <WORKSPACE_ROOT>\MyProject
attachments: ""              # 可选：随附文件路径（逗号分隔，相对路径以 workspace 为基准）
# --- 以下由接收端自动回写（不把期望当实际）---
actual_runner: ""
actual_model: ""
received_at: ""
conversation_id: ""
verdict: ""                  # deliverable | needs_revision | needs_review | blocked
summary_path: ""
---
```

**推荐正文结构（4 项）**：目标、必要上下文、权限边界（只读/可改范围）、验收标准。

---

## 3. 流转机制与安全护栏

1. **接单回执（`received`）**：本地接单先回写 `status: received`、`received_at`、`actual_runner`，再切 `running`；未接单前不自动重发。
2. **全执行期同工作区串行**：不同工作区并行，同一工作区存在 `received / running / reviewing` 活跃链时，新单排队等待；异步 Agy 步骤带 30 分钟超时防死锁回收。
3. **只读权限真落实**：
   - `codex` 强制启用 `--sandbox read-only` + `-c sandbox_mode="read-only"`；
   - `agy` 注入 `[PERMISSION: READ-ONLY]` 硬约束并在收尾核对 `git status --porcelain` 快照，发现改动直接判 `blocked` 停链告警。
4. **自动交叉复核 + 最多 1 轮回修**：
   - 写阶段收尾自动落盘 `feedback/<handoff_id>-diff-r<N>.patch`（含 `git_head`，256KB 上限保护），再派给异构只读端复核；
   - `verdict: deliverable`（通过）→ 写 `summary.md` 结案并通知；
   - `verdict: needs_revision`（需返工）且未超 `max_auto_fix_rounds` 且 `decision_owner != user` → 自动发回原会话修 1 轮再复检；
   - `verdict: needs_review`（证据不足/待拍板）、`decision_owner: user`、`review_runner: external` 或达上限 → 立刻停机写 `summary.md`、**释放工作区锁**并通知人类 / `dot` / Gemini 接力。

---

## 4. 统一 5 段反馈与三档结论

```yaml
---
handoff_id: <id>
task_id: <step_task_id>
stage: execute | review | fix
round: 1
status: done | blocked
verdict: deliverable | needs_revision | needs_review | blocked
decision_owner: none | runner | user
blocked_reason: ""           # 仅 status: blocked 时填写：input_incomplete | producer_unavailable | spec_ambiguous
actual_runner: agy | codex | dot
actual_model: <actual>
mode: write | read-only
---
```

正文固定 5 节：
1. `## 1. 完成了什么 / 核心发现`
2. `## 2. 怎么验证的（命令与结果）`
3. `## 3. 哪些没验证（边界与盲区）`
4. `## 4. 产物位置`
5. `## 5. 需要谁决定 / 下一步建议`

---

## 5. 云端实时门铃通知与 `dot` 全自动回流闭环（Agy ↔ AgentMail/Gmail ↔ Google Drive ↔ `dot`）

为让 `dot` 可作为 Antigravity 的全自动外置零额度并发审查官与重生产代理（`dot` 主会话与内部并发的 `GPT-6.2 Astra` / `GPT-6.2 Sol` / `GPT-6.1 Sol` 均不消耗额度，且不动本机 `codex` CLI），交接台采用 **「Gmail 做实时门铃 + Google Drive 存正本 + Sidecar 监听回传自动唤醒原会话」** 的双向闭环：

- **发出触发时机**：
  - Agy 任意会话执行 `agy-bridge ask-dot`（自动捕获可选 `diff`、写入 `feedback/<handoff_id>-request-r<N>.md` 与 `summary.md` 并绑定当前 `ANTIGRAVITY_CONVERSATION_ID`），或桥接任务链以 `review_runner: external` 结案进入 `needs_review` 后，Sidecar 缓冲 `4s` 等待 Drive 同步，再通过本机私密 `~/.gemini/agy-bridge/doorbell.json` 调用 AgentMail REST API 发送门铃邮件。
- **固定门铃格式**：
  - **发件人**：专属发件箱（如 `bot@agentmail.to`）
  - **主题**：`[Agy-Handoff] needs_review <handoff_id>`
  - **正文**：极简纯文本元数据（`handoff_id`、`review_round`、`project`、`status`、`verdict`、`summary_file`，以及全自动外派附加字段 `kind`、`request_file`、`diff_file`、`reply_file`、`auto_execute: true`），**严禁夹带代码、diff 或附件**。
- **自动回流唤醒**：
  - `dot` 收到带 `auto_execute: true` 的门铃后，按 `producer_policy`（默认 `tier_heavy`：`6.2 Astra -> 6.2 Sol -> 6.1 Sol`；可选 `tier_balanced` / `tier_auto`）与有界并发（默认 `4` 路、硬顶 `6` 路，线程槽位满等空槽原模型补投不耗降级次数）调起白名单子代理并行完成分析/审查/生产，再由主会话云端预检、去重、消解冲突后，附唯一 ```` ```agy-provenance ```` 溯源区块（`schema_version: 2`）统一写回 Google Drive 指定的 `reply_file`（`feedback/<handoff_id>-review-r<N>.md`）；
  - 本地 Sidecar（每 5s 轮询 `reconcileAll`，带 `2s` 同步稳定防撕裂检查与 `sha256` 幂等去重）检出 `reply_file` 后，先剥离 `agy-provenance` 块再独立验证溯源声明、写集隔离与业务交付，通过后经 `agentapi send-message` 注入 `[AGY-DOT-CALLBACK:<handoff_id>:r<N>]` 唤醒原 Antigravity 会话安全落盘或继续推进任务。
- **安全护栏与唯一对接方铁律**：
  - 忽略带 `test: true` 的测试邮件；双端按 `handoff_id + review_round` 去重，默认最多 `3` 轮防死循环；
  - `Agy` 是所有 `[Agy-Handoff]` 外派任务的唯一对接方，**严禁 `dot` 绕过 `reply_file` 在聊天端直接向人类发消息提问或弹出选项**。遇契约/规格不明时：可按保守安全口径先交付主体则写回 `reply_file`（`status: done`、`verdict: needs_review`、`decision_owner: runner`）；确实卡死则写回 `reply_file`（`status: blocked`、`verdict: blocked`、`blocked_reason: spec_ambiguous`、`decision_owner: runner`），Sidecar 跳过格式打回并立即唤醒 `Agy` 补契约重派；仅不可逆操作、费用或账号授权等必须人工拍板事项才标 `decision_owner: user` 交回 `Agy` 统一向用户请示；
  - 门铃仅允许外部端按「生产权外放、落盘验真权收回」原则写回 `reply_file`，绝不允许借邮件直接改本地代码、派 `write` 单或自动触发 `codex` CLI；
  - 连通性自检：`node src/cli.mjs mail-test [handoff_id]`。

---

## 6. v3 升级：全工种受控外派、自动门禁与可插拔算力池

为进一步降低主模型（Agy）Token 消耗、减少外部端返工并支持 Token 来源热切换，v3 在保持向后兼容的前提下新增：

1. **5 种标准外派工种（`agy-bridge delegate --kind ...`，`ask-dot` 保持兼容别名）**：
   - `review`（交叉审查）、`research`（调研定界）、`draft`（文案/文档/脚本/分镜等非代码成品）、`patch`（使用 `FILE_EDIT` search/replace 与 `FILE_WRITE` 的受控代码/测试补丁）、`transform`（结构化数据清洗与格式转换）。
2. **契约化派单、不可变附件快照与结构化并发分片（`--attach` / `--write-set` / `--shards-file` / `--producer-policy` / `--parallelism` / `--fanout`）**：
   - 支持逗号分隔本地文件及精确行范围（如 `src/app.mjs:10-80`），大附件自动通过 Drive 不可变快照与 `manifest.json`（含原始字节数与 `sha256`）无截断传递；
   - 支持通过 `--shards-file`（结构化 `id` / `tier` / `wave` / `write_set` / `attachment_ids`，patch 单文件归属单分片跨波互斥）或 `--fanout` 引导 `dot` 并发调度白名单子代理并行处理、云端预检并由主会话合并写回 `reply_file`。
3. **零 LLM 成本本地确定性门禁、受控落盘绑定与增量返工全量写回**：
   - Sidecar 收到外部回执后先分离 `agy-provenance` 与业务正文，分别验证白名单与降级链顺序、分片覆盖率、`patch` 写集与锚点唯一性以及 `transform` 业务 JSON；
   - 不达标且未超 `max_rounds`（且工作区基线未漂移）时，自动原链发出下一轮返工并携带 `retry_shard_ids`、`previous_reply_file`、`previous_reply_sha256` 与冻结原始基线，要求 `dot` 仅重跑失败片并原样合并首轮通过分片全量写回；
   - 受控 `agy-bridge patch apply --yes` 强绑定当前链/轮/工作区、`verdict=deliverable`、`gate_passed=true && gate_skipped!==true`、`provenance_valid=true`、`delivered_sha256` 与已验收 `planHash`，杜绝绕过门禁或替换回执落盘。
4. **可插拔外部算力池（`~/.gemini/agy-bridge/workers.json`）**：
   - 支持 `doorbell-drive`（当前 `dot`）、`openai-compat`（任意兼容 API）与 `cli-exec`（任意外部 CLI）三类驱动；
   - 模型降级与 Worker 降级严格解耦：受控 `tier_*` 任务仅在 `dot` 白名单模型链内降级，严禁静默转发给普通 API/CLI 备用 Worker；非受控 `standard` 任务继续支持按 `pools.<name>.order` 降级，全程严禁自动启用本地 `codex` CLI。
