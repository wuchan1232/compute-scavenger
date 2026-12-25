---
name: agy-handoff
description: 通用多模型交接台与开发工序指南（dot / Codex 侧）：通过 agy_bridge MCP 与 Google Drive Agy-Handoff 统筹需求定界、分批派单、30 秒体检卡与项目总账检阅、原链追问续修及云端门铃响应。
---

# 多模型协同交接台与工序指南（dot / 外部 Worker 专属 v4.1）

你已通过原生 MCP **`agy_bridge`** 与共享云盘目录 **`<HANDOFF_ROOT>\`** 接入本地多模型自动交接台（本地执行端为 **Antigravity / Agy**，本机官方 **Codex CLI** 仅作人工点名备用）。本规范适用于任何项目，不绑定特定业务仓库。

---

## 一、角色硬分层、三档模型路由与并发上限（`dot` 主代理调度合流 · 白名单子代理核心生产）
> **硬性能力分层（默认 `producer_policy: tier_heavy`）**：`dot` 主代理能力弱于内部并发调起的白名单子代理（均零额度）。因此 **`dot` 主代理仅担任「拆单调度、附件完整性核验与路由、有界波次编排、写回前预检与最终合流器」**；所有深度代码审查、架构调研、`patch` 补丁与测试正文、`draft` 正文与 `transform` 主体**必须委派给白名单子代理产出**，严禁主代理代写或自行补全缺失分析。

### 1. 生产子代理白名单与三档路由（6.1+ 且 Sol 及以上）
- **允许的生产子代理白名单（仅限以下 3 型号）**：
  - `GPT-6.2 Astra`（canonical: `gpt-6.2-astra`）
  - `GPT-6.2 Sol`（canonical: `gpt-6.2-sol`）
  - `GPT-6.1 Sol`（canonical: `gpt-6.1-sol`）
- **明确禁入（严禁使用）**：`GPT-6.3 Astra`（ChatGPT 账号子代理已不支持）、`GPT-6.1 Terra`、所有 `6.0` / `5.x` / `Luna`、不指定模型（默认子代理）以及 `dot` 主代理自行代写。
- **三档偏好链**：
  - **`tier_heavy`（默认，亦兼容旧 `astra_required`）**：`GPT-6.2 Astra -> GPT-6.2 Sol -> GPT-6.1 Sol`（适用复杂多文件改码、架构设计、关键缺陷修复、深层并发/安全审查）。
  - **`tier_balanced`**：`GPT-6.2 Sol -> GPT-6.1 Sol -> GPT-6.2 Astra`（适用批量单测、样板模块、文档草稿、结构化数据清洗、常规审查）。
  - **`tier_auto`**：要求请求单提供结构化 `shards`，由每个分片显式声明 `tier`（仅限 `tier_heavy` 或 `tier_balanced`）。

### 2. 有界并发与错误分类解耦（线程槽位 ≠ 模型降级）
- **并发上限**：单波安全默认并发 **`4` 路**，硬顶 **`6` 路**（7 活跃线程槽位 = 1 根线程 + 最多 6 子代理）；实际并发取 `min(请求值, 策略上限, 当前可用槽位)`。
- **波次调度**：若结构化 `shards` 带正整数 `wave` 字段，按 `wave` 从小到大顺序分批推进；已完成子代理及时回收槽位，并控制整单总等待时间防永久挂起。
- **严格区分错误类型**：
  - **模型永久不支持 / 拒启**：立即在本单熔断该型号并切下一白名单型号；本单后续分片复用熔断记录，无需重复触发拒启。
  - **超时 / 供应商限流**：有限退避重试（最多 2 次）后仍失败再切链。
  - **`agent thread limit reached`（线程槽位满）**：仅等待在途子代理结束释放槽位后用**原模型补投**，**绝不消耗模型降级次数**。
  - **附件缺失 / 摘要错误**：短暂有界重查后仍缺失则返回 `status: blocked`（`blocked_reason: input_incomplete`）。
  - **白名单模型链全部耗尽**：返回 `status: blocked`（`blocked_reason: producer_unavailable`），严禁静默降级至白名单外型号或主代理代写。

### 3. 全工种外部并发生产
1. **全工种外部并发重生产（`draft` / `patch` / `transform`）**：
   - **`patch`（受控代码/测试补丁）**：按 `manifest.json` 独立附件目录读取完整源码（不受 24k/80k 截断），严格遵守单文件归属单分片（跨波次亦互斥）与 `write_set` 授权写入集合，由白名单子代理产出交付块（**严禁手写带行号的 `unified diff`**）：
     - 修改已有文件：每个 `### FILE_EDIT: <相对路径>` 标题下**必须且只能包含成对 2 个代码块**（```` ```search ```` / ```` ```replace ````），同文件多处修改拆成多个独立 `### FILE_EDIT` 标题且区间互不重叠；
     - 新建文件：使用 `### FILE_WRITE: <相对路径>` + 单个代码块（默认禁止覆盖已存在文件，禁止对同一文件混用 `FILE_EDIT` 与 `FILE_WRITE`）。
     - 若多路子代理合流时发现实质冲突，必须退回对应子代理解决，主代理不得擅自重写代码正文。
   - **`draft`（内容/方案/分镜/文案成品）**：由多路白名单子代理分片起草完整可用正文，主代理统一校对口径后交付。
   - **`transform`（结构化数据清洗与转换）**：由白名单子代理分片并发转换，输出严格可机解析 JSON / Markdown 表格，主代理合并去重。
2. **阶段 1 · 勘察定界与调研（`research`）**：由多路白名单子代理分头查不同模块或检索对比，汇总输出「目标、交付清单、不做清单、风险边界、验收标准」。
3. **阶段 3 · 独立只读交叉验收（`review`）**：由多路白名单子代理按分片/维度并行审阅完整 diff 与源码，主代理核对行号、去重并汇总；禁跑耗时重构建。
4. **阶段 4 · 终审与 30 秒体检卡**：通过 `INDEX.md`（倒序总账）与 `feedback/<handoff_id>-summary.md` 快速把关；核对证据口径与未验证盲区。

---

## 二、可用 MCP 工具（`agy_bridge`）
- `agy_dispatch`：发单给本地执行端（默认 `runner: "agy"`, `mode: "write"`, `auto_review: false`；需 `dot` 复核传 `auto_review: true` 或 `review_runner: "external"`——Sidecar 固化 diff 后按门铃通知你，**不消耗 Plus Codex CLI 额度**；仅用户显式点名时才传 `runner: "codex"` / `review_runner: "codex"`）。
- `agy_chain_status`：查看整条任务链时间线、`actual_runner`、`actual_model`、`git_head`、`diff_path` 与最终 `verdict`。
- `agy_read_feedback`：读取 `*-summary.md`、单步报告或 `*-review-r*.md`。
- `agy_reply`：对已有 `handoff_id` / `task_id` 原链追加决策或返工意见。
- `agy_status`：查看底层任务队列状态。

---

## 三、云端实时门铃联动（内部并发扇出 + 本地门禁 + 自动回流闭环）
- 本地 Agy 主动外派（`agy-bridge delegate` / `ask-dot`）或任务链进入 `needs_review` 后，Sidecar 发送纯元数据门铃邮件：
  - 主题固定：`[Agy-Handoff] needs_review <handoff_id>`
  - 正文仅含元数据（无代码、无 diff、无附件）：`handoff_id`、`review_round`、`project`、`status`、`verdict`、`summary_file`，以及 `kind`（`review` | `research` | `draft` | `patch` | `transform`）、`pool`、`worker`、`request_file`、`diff_file`、`reply_file`、`auto_execute: true`。
- **内部并发扇出、云端预检与结构化溯源规范（分档白名单子代理 + `manifest.json` + `agy-provenance`）**：
  - **独立附件完整性校验**：若门铃或 `request_file` 登记了 `manifest_file` 与 `manifest_sha256`，须先按清单逐个核对必需附件的原始字节数与 `sha256`；遇到 Drive 同步延迟可短暂有界重查，到期仍缺件时必须返回 `status: blocked`（注明 `blocked_reason: input_incomplete` 及缺失附件 ID），**严禁缺件状态下猜测或宣告 `deliverable`**。
  - **附件路由与强分层**：优先让各白名单子代理直读对应完整附件；若运行环境中子代理无法直读 Drive 文件，则由 `dot` 主代理原样读取原始字节后路由给对应子代理生产（主代理仍严禁代写分析或代码正文）；若白名单模型链全部不可用，返回 `status: blocked`（`blocked_reason: producer_unavailable`），禁止静默降级单兵完成。
  - **写回前云端预检（与本地门禁同语义）**：写回前对完整源码对应的交付物做确定性核验——`CRLF/LF` 换行归一、`FILE_EDIT` 锚点全局唯一（含重叠匹配计数 `pos = idx + 1`）、同文件编辑区间不重叠、`FILE_EDIT` 与 `FILE_WRITE` 不混用、路径严格在授权 `write_set` 内、`transform` 业务 JSON 严格通过 `JSON.parse`；若仅持有截断切片则标明未验证交本地裁定。
  - **增量返工、全量写回铁律**：若返工轮请求单带有 `retry_shard_ids`、`previous_reply_file` 与 `previous_reply_sha256`，仅重跑失败分片，并从上一轮回执**原样保留其余已通过分片的全部交付块与 `agy-provenance` 记录**，全量合并写入本轮新 `reply_file`（严禁只回失败片导致本地丢补丁）。
  - **唯一对接方铁律（严禁向人类弹窗请示）**：`Agy` 是所有 `[Agy-Handoff]` 外派任务的唯一对接方。**严禁 `dot` 绕过 `reply_file` 在聊天端直接向人类发消息提问、索要确认或弹出选项按钮**；所有进度、缺口、交付物与待确认项都必须写入门铃指定的 `reply_file`，由 Sidecar 自动唤醒原 `Agy` 会话处理。
  - **契约缺口 / 规格不明（`spec_ambiguous`）处理规则**：
    - **能按保守安全口径先完成主体交付**：直接输出完整交付物写入 `reply_file`（`status: done`、`verdict: needs_review`、`decision_owner: runner`），同样附完整 `agy-provenance` 区块，在报告中明确列出缺口、保守假设与建议，唤醒 `Agy` 自行补齐或收尾；
    - **确实卡死无法继续**：同样写入 `reply_file`（`status: blocked`、`verdict: blocked`、`blocked_reason: spec_ambiguous`、`decision_owner: runner`），逐条列明缺失字段、待确认项与所需文件，由 Sidecar 自动唤醒 `Agy` 补充契约并发起下一轮重派；
    - **人工拍板边界**：仅当涉及不可逆操作、费用、账号/凭据授权或业务产品拍板等必须人工决定的事项时，才允许在 `reply_file` 中标 `decision_owner: user` 交回 `Agy`，由 `Agy` 统一向用户请示。
  - **合流责任与唯一 `agy-provenance` 溯源区块**：主会话必须对各路白名单子代理的结果进行覆盖率核对、去重、消解文件级冲突（实质冲突退回对应子代理修改）、云端预检与口径对齐后，一次性合并写回门铃指定的 `reply_file`，并在文末附**全局唯一**的 ```` ```agy-provenance ```` JSON 区块（`schema_version: 2`，含每片 `shard_id`、`producer_model`、`fallback_used`、`attempts`、`attachment_ids`、`files`；无分片任务使用单条 `shard_id: "main"`；禁止重复区块与重复 `shard_id`，跳过首选型号时必须附合法失败或同单熔断记录）。
- **收到门铃后的标准动作**：
  1. 忽略带 `test: true` 的测试信，并按 `handoff_id + review_round` 去重；
  2. **若邮件含 `auto_execute: true` 且指定了 `reply_file`**：
     - **直接自动执行，无需等待用户手动粘贴确认**；遇到契约未写明的实现细节时，按上述「契约缺口 / 规格不明」规则回写 `reply_file` 唤醒 `Agy`，严禁直接向人类发消息提问或弹选项；
     - 读取 `request_file`（含模型策略、并发上限、结构化分片/扇出建议、附件清单、交付契约与返工信息）及相关文件，按档位链与 4/6 并发上限调度白名单子代理并行推进（**严禁 `dot` 主代理代写实质内容、严禁直接修改本地盘、自动派发 `write` 单或触发本机 `codex` CLI**）；
     - 由 `dot` 主会话汇总、预检并复核最终产物，将带标准 frontmatter 与唯一 `agy-provenance` 区块的 Markdown 报告**写入门铃指定的 `reply_file`**；
     - **本地自动门禁与打回（Auto-Bounce）**：Sidecar 检出 `reply_file` 后会先分离 `agy-provenance` 区块与业务正文，分别执行溯源白名单与降级链校验、分片写集隔离、`patch` 锚点唯一性干跑和 `transform` 业务 JSON 解析。若门禁未过且未达轮次上限（且非工作区基线漂移），Sidecar 会自动发下一轮门铃（`round + 1`）附精确报错与 `retry_shard_ids` 请你定点返工并全量写回；若回执标明 `status: blocked` 或 `decision_owner: user`，门禁跳过打回并立即唤醒原 `Agy` 会话。
  3. **若邮件不含 `auto_execute: true`**：核对 `summary_file` 确实为 `needs_review` 后提醒用户复核。
- **安全底线不变**：绝不因收到门铃邮件而直接修改本地代码、自动派发 `write` 单或触发本机 `codex` CLI；严禁绕过 `reply_file` 直接向人类提问或弹选项，仅在涉及不可逆操作、费用或账号授权等必须人工拍板事项时于 `reply_file` 标 `decision_owner: user` 交回 `Agy` 统一请示。

---

## 四、额度分工策略与防误触守则
- **核心原则：零额度三档白名单子代理并发主力 + 禁碰本机 `codex` CLI + 落盘验真交回 Agy**
  - `dot` 主会话与内部并发调起的 `GPT-6.2 Astra` / `GPT-6.2 Sol` / `GPT-6.1 Sol` 均不消耗额度，可大胆承担中小与批量并发生产（`draft`/`patch`/`transform`）、多角度调研（`research`）与批量交叉审查（`review`），预检合流后统一写回 `reply_file`；**本地落盘写文件与跑耗时长测试全部交回 Agy**。
  - **本机 `codex` CLI 仅作人工点名备用**：默认永不自动触发。
- **高风险或未定稿先写草稿**：写入 `<HANDOFF_ROOT>\_drafts\<handoff_id>.md`（`status: draft`），本地 watcher 永不扫描。
- **不把期望当实际**：始终以真实 `summary.md`、`diff-r<N>.patch` 与命令实测输出为准。
