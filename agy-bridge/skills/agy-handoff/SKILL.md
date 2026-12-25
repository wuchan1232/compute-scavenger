---
name: agy-handoff
description: 通用多模型协同开发工序、收尾检阅与跨端交接指南（协调 Antigravity / Agy、本机 Codex CLI、dot 桌面端与云端 Gemini，覆盖勘察定界、构筑实测、分批只读交叉验收、原链回修、30 秒体检卡与项目总账）。
---

# 多模型协同开发工序与交接规范（Agy-Handoff v2.4）

适用于任何中大型功能开发、重构、缺陷治理、独立代码审查、大上下文深度调研，以及所有带 `[AGY-BRIDGE-TASK:<task_id>]` / `[AGY-DOT-CALLBACK:<handoff_id>:r<N>]` 标记或经由 `<HANDOFF_ROOT>\` 派发的跨端任务。

---

## 一、多端角色与通信渠道
- **Antigravity / Agy（主导演、拆包与实测端）**：负责需求拆解、精准上下文切片、结果核验落盘、耗时构建/单测/浏览器/桌面自动化与实景验收；**优先把高 Token 消耗的生产/调研/审查活通过 `agy-bridge delegate`（或兼容别名 `ask-dot`）外派给外部算力池**，主会话仅保留极低 Token 闭环。
- **外部主力算力池（默认 `dot`，可经 `workers.json` 热插拔）**：
  - 当前默认主通道 `dot` 通过 `agy_bridge` MCP 与云端 Gmail 实时门铃接入，承担 **`draft`（内容/脚本/文档）、`patch`（代码/测试补丁块）、`transform`（结构化清洗）、`research`（深度调研）与 `review`（独立审查）** 5 类工作；**`dot` 主会话及其内部并发调起的白名单子代理（`GPT-6.2 Astra` / `GPT-6.2 Sol` / `GPT-6.1 Sol`，默认 4 路、硬顶 6 路）均不消耗额度**——鼓励 `dot` 收到总任务后按档位策略（默认 `tier_heavy`：`6.2 Astra -> 6.2 Sol -> 6.1 Sol`；可选 `tier_balanced` / `tier_auto`）分波并发扇出处理，云端预检合流并附唯一 `agy-provenance` 区块写回 `reply_file`；**严禁使用 `Terra` / 6.0 / 5.x / `Luna` / 默认子代理 / 主代理代写，严禁直接修改本地工作区磁盘、自动派发 `write` 单或触发本机 `codex` CLI**；
  - 模型降级与 Worker 降级严格解耦：受控 `tier_*` 任务仅在 `dot` 白名单链内降级，绝不静默转发给备用 API/CLI；仅在非受控 `standard` 任务时可经 `~/.gemini/agy-bridge/workers.json` 切换 `openai-compat` 或 `cli-exec` 备用节点。
- **本机官方 Codex CLI（禁用自动触发，仅人工点名备用）**：默认永不自动触发，仅在用户明确点名 `codex`（或指定 `runner: codex` / `review_runner: codex`）时调用；通过 `CODEX_HOME` 指向官方登录实例（默认模型 `gpt-6.3-astra`，消耗额度），同对话仅首次确认一次。
- **全自动双向闭环**：Agy 执行 `agy-bridge delegate` → 自动打包 `--attach` 文本切片与验收契约 → 异步通道走门铃+Drive（同步 API/CLI 通道直出结果）→ Sidecar 跑完**本地确定性自动门禁**（`patch` 锚点 / `transform` JSON 不合格自动原链打回，不耗主 Token；`status: blocked` 如 `blocked_reason: spec_ambiguous` 或 `decision_owner: user` 自动放行不打回）→ 立即注入 `[AGY-DOT-CALLBACK:<handoff_id>:r<N>]` / `[AGY-WORKER-CALLBACK:...]` 唤醒原 Agy 会话落盘实测或补全契约重派。
- **唯一对接方与契约缺口协商铁律**：`Agy` 是所有 `[Agy-Handoff]` 外派任务的唯一对接方，**严禁 `dot` 绕过 `reply_file` 直接向人类发消息提问或弹出选项**。遇契约缺口时：`dot` 能按保守口径完成主体交付则写回 `reply_file`（`status: done`、`verdict: needs_review`、`decision_owner: runner`）；确实卡死则写回 `reply_file`（`status: blocked`、`verdict: blocked`、`blocked_reason: spec_ambiguous`、`decision_owner: runner`）唤醒 `Agy` 补契约重派；仅不可逆操作、费用或账号授权等必须人工拍板事项才标 `decision_owner: user` 交回 `Agy` 统一向用户请示。

---

## 二、额度分级分流与 Agy 主动外派（`delegate` / `ask-dot`）

### 额度分工策略（`dot` + 三档白名单子代理零额度并发主力，严禁自动碰 `codex` CLI）
- **1 级 · 极小微调与本地实景闭环**：仅限 **1~3 行微调**、高频“改一行 → 跑命令看报错”紧耦合调试、浏览器/桌面 GUI 交互与纯短问答，由 Agy 直接完成。
- **2 级 · 中小型至大型生产任务（大胆打包外派 + `--shards-file` / `--fanout` 并发）**：由于 `dot` 主会话及内部白名单子代理（`6.2 Astra` / `6.2 Sol` / `6.1 Sol`）均不消耗额度，中小型及大型的代码/测试补丁、文案/文档/脚本、结构化数据清洗均可优先由 Agy 打包发 **1 个总单**（通过 `agy-bridge delegate --kind patch|draft|transform` 配 `--producer-policy tier_heavy|tier_balanced|tier_auto`、`--attach`、`--acceptance` 与可选 `--shards-file` / `--fanout`，默认单波 4 路、硬顶 6 路），由 `dot` 内部并发起草、云端预检并附唯一 `agy-provenance` 块写回 `reply_file`；回流过机检后 Agy 通过 `patch apply --yes` 受控落盘并跑实测。
- **3 级 · 多维度并行审查 & 跨模块深度调研**：批量 PR 审查、大改动独立审查（拆逻辑/安全/边界/测试有效性维度）或跨模块重调研，直接通过 `agy-bridge delegate --kind review|research` 配 `--shards-file` 或 `--fanout` 扇出给 `dot` 并发跑完后汇总回传，唤醒 Agy 核实与落盘。
- **4 级 · 本机官方 `codex` CLI 严禁自动触碰（点名后一步直达）**：平时一律走 `dot` 开多路免费白名单子代理并发；除非用户明确点名 `codex`，否则绝不调用。点名后直接一步调起配置好的官方登录 Codex（通过 `CODEX_HOME` 指定配置目录，默认模型 `gpt-6.3-astra`，与 `dot` 外部池相互独立），同一对话经 `PreToolUse` + `PostToolUse` 护栏仅首次确认一次，**禁止多轮串行探测本地配置**。
- **详细派单与并发防返工规范**：参阅同目录 [WORKER-PLAYBOOK.md](./WORKER-PLAYBOOK.md)。

### Agy 主动外派标准命令（自动绑定当前会话，无需人工搬运）
```powershell
# 1) 受控代码/测试补丁（Drive 不可变快照 + 授权 write_set + 基线哈希 + 默认 tier_heavy 生产；不通过自动返工全量写回）
agy-bridge delegate -w "<WORKSPACE_ROOT>\<项目目录>" --kind patch --transport drive --producer-policy tier_heavy --attach "src/core.mjs" --attach "tests/core.test.mjs" --write-set "src/core.mjs,tests/core.test.mjs" --acceptance "1. 新增 foo() 导出; 2. 边界空输入返回 null" --constraints "不引入新依赖" --verify-cmd "node --test tests/core.test.mjs" --title "<任务标题>" --prompt "<详细任务要求>"

# 1b) 收到 patch 回调验收通过后：预览 -> 强绑定 plan-hash 受控落盘 -> 运行本地可信 verify_cmd 验真
agy-bridge patch preview <handoff_id>
agy-bridge patch apply <handoff_id> --plan-hash <plan_hash> --yes
agy-bridge patch verify <handoff_id>

# 1c) 结构化分片总单（--shards-file 或 --fanout，单波默认 4 路 / 硬顶 6 路，patch 单文件归属单分片跨波互斥）
agy-bridge delegate -w "<WORKSPACE_ROOT>\<项目目录>" --kind patch --producer-policy tier_auto --parallelism 4 --attach "src/a.mjs" --attach "src/b.mjs" --shards-file "shards.json" --acceptance "1. 通过全部新增单测" --verify-cmd "node --test tests/a.test.mjs" --title "<并发补丁标题>" --prompt "<总目标说明>"

# 2) 非代码重生产（文案/分镜/PPT内容/世界书等）或结构化数据清洗
agy-bridge delegate -w "<WORKSPACE_ROOT>\<项目目录>" --kind draft --attach "参考样稿.md:1-80" --acceptance "完整输出3个章节，禁用套话" --prompt "<需求说明>"
agy-bridge delegate -w "<WORKSPACE_ROOT>\<项目目录>" --kind transform --attach "raw.txt" --output-format "JSON" --prompt "<转换规则>"

# 3) 代码审查 / 深度调研（可配 --fanout 做批量 PR 或多视角并行审查；ask-dot 作为兼容别名保留）
agy-bridge delegate -w "<WORKSPACE_ROOT>\<项目目录>" --kind review --diff --fanout "视角1: 逻辑与边界竞态; 视角2: 测试断言有效性与文档口径" --title "<简短标题>" --prompt "<背景、改动要点、实测命令结果与重点审查项>"
agy-bridge delegate -w "<WORKSPACE_ROOT>\<项目目录>" --kind research --no-diff --attach "日志或设计文档.md:1-150" --title "<调研主题>" --prompt "<问题描述与期望输出>"

# 4) 查看 / 初始化 / 检测外部算力池（dot 额度收紧时一键切换备用 API/CLI）
agy-bridge workers list
agy-bridge workers init

# 5) 跨会话 Structured Handoff（180k–200k 安全交接，回调自动暂存并动态迁移至新会话）
agy-bridge handoff checkpoint <job_id> -w "<WORKSPACE_ROOT>\<项目目录>" --stage "<阶段>" --evidence "<已验证据>" --next-steps "<下一步>"
agy-bridge handoff transfer <job_id> --epoch <current_epoch>
# 新会话读完 HANDOFF.md 并核对工作区基线后执行 ACK（原子迁移 owner_epoch 与在途外派回调）：
agy-bridge handoff ack <job_id> --epoch <next_epoch> --conversation-id <new_conv_id>

# 6) 仅在用户明确点名 `codex` 时一步直达官方 Codex（消耗额度；同对话仅首次确认一次）
# 按需设置用户级 CODEX_HOME（官方登录，默认模型 gpt-6.3-astra）
@"
<审查或任务提示词>
"@ | codex exec -m gpt-6.3-astra --sandbox read-only -C "<WORKSPACE_ROOT>\<项目目录>" --skip-git-repo-check -
# 或经由 agy-bridge 结构化派单（只读审查）：
agy-bridge dispatch -w "<WORKSPACE_ROOT>\<项目目录>" --runner codex --mode read-only --expected-model gpt-6.3-astra --no-auto-review --prompt "<审查提示词>"
```
> **防架空门禁提醒**：中大型多文件构筑计划（`exit_plan_mode`）须给出结构化 `external_shards` + 互斥 `write_sets` + `local_exclusive_work` + `acceptance`，或法定 `local_exception`（`tiny_change|interactive_debug|sensitive_context|tightly_coupled|worker_unavailable|user_required_local` 及具体依据）；执行阶段 `agy-execution-gate-hook` 会实时阻断与在途外部 `write_set` 的撞写及未真实发单就地重写。
> **异步并行提醒**：异步通道（如 `dot`）发单后立刻返回。若存在与外派目标**文件零重叠**的本地独占工作（如装依赖、改配置、起服务、写验收脚本、调另一独立模块），主会话可继续推进以压缩总耗时并顺带保温 KV Cache；若必须等待回执且当前上下文已达 `150k+`，应先提醒 Memory Flush 与 `/compact`（或 `handoff checkpoint`）再发单，严禁为保缓存空转凑步骤。仅需向用户简短说明“已外派给 `dot`（`<handoff_id>`），回传通过门禁后将自动唤醒本会话继续工作”，**不要让用户手动复制粘贴**。收到回调唤醒后，直接核对并落盘/实测或向用户汇报。

### 阶段 1 · 只读勘察与定界（大中任务必走）
1. 动手改代码前，对复杂或跨模块需求先做一次只读勘察（可派异构只读端独立摸底代码现状与根因）。
2. 输出精简可拍板方案，明确列出：**目标、精选交付清单、不做清单（Non-Goals）、风险边界、验收标准**。
3. 确认边界后再进入构筑，避免中途范围膨胀。

### 阶段 2 · 主端构筑与动态实测
1. 严格在目标工作区（`Target Workspace`）内实施改动，先读取工作区内 `AGENTS.md` / `GEMINI.md`（若存在）。
2. 由主构筑端承担**全部耗时动态验证**：类型检查、构建打包、单元测试、回归脚本、隔离端口/真实界面运行核验，保留精确命令与退出码。
3. 大范围探索、长测试日志或超大文件优先借助本机批处理/索引工具控量，避免主上下文被原始日志撑爆。

### 阶段 3 · 分批只读交叉验收
1. 构筑完成并跑通动态实测后，派给异构只读端做独立交叉验收，聚焦：**逻辑缺陷、边界与竞态、测试断言是否流于形式、文档与实测口径是否一致**。
2. **大改动必须拆批（防超时铁律）**：
   - 将跨多模块改动按职责拆成小批次（如核心逻辑批、交互/集成批、文档口径批），单批力争 **3–5 分钟**内完结；
   - 在只读静态验收提示词中明确告知**不要重跑耗时重构建/全量慢测**（动态实测结果由主执行端提供证据，复核端专注静态代码、diff 与测试有效性审查）。

### 阶段 4 · 原链有界回修
1. 收到 `needs_revision` 后，执行端须**独立核实每条发现**：仅修复原始任务范围内的真实缺陷并补充针对性回归测试，不盲从、不越权扩 scope。
2. 修完复测通过后，通过原任务链（`reply`）续检；若涉及产品/架构取舍（`decision_owner: user`）或达到最大回修轮次，立刻停机转人工拍板。

---

## 三、通用 4 项收尾门禁（Finishing Gate）

任务进入收尾阶段，必须逐项完成以下检查再宣告交付：

1. **证据与文档口径一致**：
   - 若更新了 `CHANGELOG`、发布说明、交接状态或 README，所有结论、兼容范围与实测时间点（回修前实测 vs 回修后复验）必须 100% 对应真实跑过的命令；
   - **严禁写未验证的绝对承诺**（如未做跨版本迁移矩阵却宣称“100% 无损兼容”）。
2. **工作区清洁与安全边界**：
   - 清理本次产生的临时演练/调试脚本与垃圾文件；
   - 运行 `git status --short` 核对无意外脏文件、无 API Key/Token 等敏感信息入库、未越权触碰工作区外受保护目录。
3. **30 秒易检阅交付（体检卡 + 项目总账）**：
   - 写全下方「5 段结构化反馈」；**第 1 段开头先给 3~5 条人话成果要点**（少堆变量名，先讲人能感知的变化与核心结论），以便 Sidecar 自动聚合生成顶部一屏可读的 `feedback/<handoff_id>-summary.md`（30 秒体检卡）并更新 `<project>/INDEX.md`（项目倒序总账单）；
   - 所有未实际运行的检查必须老实写入第 3 段「哪些没验证」，不把局部检查吹成整体通过。
4. **大版本可选可视化检阅简报**：
   - 日常中小任务直接交付 `summary.md` 体检卡 + `INDEX.md` 即可，不搞形式主义；
   - 跨多模块大版本收尾或用户需要轻松复盘时，额外生成一份单文件离线可读 HTML 简报（`feedback/<handoff_id>-brief.html`），包含：放行状态总览、改动模块分布、审查「抓出 → 修复 → 复检」折叠时间轴、实测证据清单与未验证盲区高亮。

---

## 四、桥接任务执行规范与权限红线

1. **严格绑定工作区**：只在提示词给定的 `Target Workspace` 内操作，不假设当前打开的其他窗口为目标目录。
2. **只读模式铁律**：看到 `Permission Mode: READ-ONLY` 或 `[PERMISSION: READ-ONLY]` 时，**严禁在工作区内创建、修改、删除或提交任何文件**（Agy 仅可写 `Feedback Path`；Codex 只读沙箱只需返回结构化 JSON，由 Sidecar 自动落盘）。
3. **统一 5 段反馈模板**（写入 `Feedback Path`）：
   ```yaml
   ---
   handoff_id: <handoff_id>
   task_id: <task_id>
   stage: execute | review | fix
   round: 1
   status: done | blocked
   verdict: deliverable | needs_revision | needs_review | blocked
   decision_owner: none | runner | user
   blocked_reason: ""   # 仅 blocked 时填写：input_incomplete | producer_unavailable | spec_ambiguous
   actual_runner: agy
   mode: write | read-only
   ---
   ```
   正文固定 5 节：
   - `## 1. 完成了什么 / 核心发现`（开头先给 3~5 条人话摘要，再展开技术细节）
   - `## 2. 怎么验证的（命令与结果）`
   - `## 3. 哪些没验证（边界与盲区）`
   - `## 4. 产物位置`
   - `## 5. 需要谁决定 / 下一步建议`
4. **状态同步与 Stop Hook 兜底**：主执行任务提供了 `Task File` 时同步更新其 frontmatter `status`；全局 `Stop` Hook 会自动补写缺失报告并向 Sidecar 发送 `/reconcile` 唤醒。
