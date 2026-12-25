# Worker 能力画像与派单避坑手册（WORKER-PLAYBOOK）

> **核心原则**：**零额度三档白名单子代理并发生产权外放，确定性验收落盘权收回**。`dot` 主会话与内部并发的 **`GPT-6.2 Astra` / `GPT-6.2 Sol` / `GPT-6.1 Sol`** 子任务均**不消耗额度**，且 `dot` 主代理仅负责拆单调度、按 `manifest.json` 核验/路由完整附件、有界波次编排（默认 4 路、硬顶 6 路）、写回前预检与合流，核心审查/调研/`patch` 补丁正文**强制由白名单子代理产出**；Agy 主会话专注极小微调、实时调试闭环、`agy-bridge patch apply/verify` 受控落盘与实景运行验证。

---

## 一、5 大标准工种路由矩阵

| 工种 (`--kind`) | 适用场景 | 交付物格式契约 | 本地自动门禁 (`verifier`) |
| :--- | :--- | :--- | :--- |
| **`patch`** | 新模块起草、测试套件编写、明确作用域的重构/Bug 修复 | `### FILE_EDIT: <relpath>`（精确 `search`/`replace` 块）或 `### FILE_WRITE: <relpath>` | 校验路径不越界 + 真实文件 `search` 块全局唯一精确匹配；失败**自动原链返工**（不唤醒 Agy） |
| **`draft`** | 文案脚本、小红书图文、视频分镜表、PPT 逐页讲稿、世界书扩写、PRD | 直接给完整可用成品正文（禁止只交大纲占位） | 检查正文非空达标；若 `--output-format` 含 JSON 则校验 JSON 合法性 |
| **`transform`** | 多文档汇总、JSON/YAML 清洗、表格整理、日志提取 | 严格可机解析的结构化代码块（如 ```` ```json ````） | 自动提取并执行 `JSON.parse`；失败**自动原链返工** |
| **`research`** | 架构方案定界、跨多文件摸底、长日志根因分析、技术对比 | 结论 + 文件/行号依据 + 风险边界 + 建议 | 基础完整性校验 |
| **`review`** | 代码/Diff/方案/文档的独立异构交叉审查 | 按严重度列缺陷、区分已验证与未验证盲区 | 保留保守审慎口径（缺 verdict 自动标 `needs_review`） |

---

## 二、擅长外派区 vs 留在本地 Agy 区

- **积极外派给外部池（`dot` + 多路 `6.2Astra / 6.2Sol / 6.1Sol` 零额度分档并发红利区）**：
  - **中小至大型代码/测试生产（`patch`）**：多模块同步起草、为多个源文件批量编写单元测试、按文件分工的多文件重构补丁；
  - **大批量/多维度交叉审查（`review`）**：例如一口气审多个 PR、对大改动从“逻辑/安全/边界/测试有效性/文档口径”并行多视角复核；
  - **宽上下文调研与批量转换（`research` / `transform` / `draft`）**：多方案/多仓库文件横向摸底、大批量文档撰写或数据格式清洗转换。
- **必须留在本地 Agy（严禁外派浪费轮次）**：
  - 1~3 行即可搞定的极小修改、顺手重命名或纯短问答；
  - 需要高频“改一行 → 跑命令看报错 → 再改”的紧耦合调试闭环；
  - 浏览器交互、桌面 GUI 自动化、像素级界面微调；
  - 确定性落盘写文件及构建、打包、单测、实景启动验真。

---

## 三、高命中率派单 5 铁律（少返工 + 用满并发关键）

1. **必须带真实现场切片（`--attach`）**：不要让外部端盲猜接口名或行文风格，优先用 `--attach "src/a.mjs:1-120,src/b.mjs:40-90"` 精确喂入相关代码或 1 段参考样稿。
2. **验收标准可检验（`--acceptance`）**：写成逐条可打钩的硬条件（例如“导出 `foo()`、处理空数组不抛错、覆盖 3 个边界用例”），不要写“尽量优雅”。
3. **写死禁止范围（`--constraints`）**：明确不改哪些文件、禁止引入重依赖、禁止使用哪种腔调/词库。
4. **单包聚焦 1 个核心目标**：大任务尽量先按清晰主题发总单，避免一包混入毫不相干的杂项诉求；若包含多个独立可并行子项，交由第 5 条做内部扇出。
5. **打包总任务 + 给清并发切分（`--shards-file` / `--fanout`）**：面对多文件、多 PR、多维度任务，Agy **不要自己手写连发一堆零散门铃**，而是发 **1 个总包**，通过 `--shards-file`（结构化 `id` / `tier` / `wave` / `write_set` / `attachment_ids`）或 `--fanout` 列出互不重叠的子分片清单，让 `dot` 内部按默认 4 路 / 硬顶 6 路并发调起白名单子代理干完、云端预检并统一合流写回 `reply_file`（含唯一 `agy-provenance` 溯源区块）。

---

## 四、高频返工避坑与经验沉淀区

- **【硬规则 #1】绝不让外部端手写带行号的 `unified diff`**：行号极易漂移导致无法 apply；`patch` 工种统一强制使用 `### FILE_EDIT`（`search`/`replace` 原文锚点）与 `### FILE_WRITE`。
- **【硬规则 #2】`FILE_EDIT` 的 `search` 块必须含上下文防撞车**：仅写 `return null;` 会在文件里命中多处而被本地门禁打回，至少带 3~5 行唯一上下文。
- **【硬规则 #3】`patch` 自动补带 `--verify-cmd`**：让外部端知道交付后会由本地跑哪条命令验真，同时在回传唤醒 Agy 后直接执行该命令实测。
- **【硬规则 #4】模型降级与 Worker 降级严格解耦**：受控 `tier_*` 任务仅在 `dot` 白名单链内按顺序降级，严禁静默转发给 `openai-backup` / `cli-backup` 等普通 Worker；仅在需要切备用 API/CLI 的非受控 `standard` 任务时使用 `--pool fast --producer-policy standard` 或调整 `~/.gemini/agy-bridge/workers.json`，绝不把 `codex` 加入默认降级链。
- **【硬规则 #5】多路并发 `patch` 必须按单文件归属单分片（跨波次亦互斥）**：给 `dot` 派结构化并发改码单时，每个 patch 分片 `write_set` 必须非空、属整包授权集合子集且跨波次全局互斥；失败自动返工遵循「**增量重跑失败片，全量合并写回新回执**」（保留首轮通过分片，工作区基线漂移则停止自动返工交回 Agy）。
- **【硬规则 #6】异步发单 + 文件零重叠真并行**：`agy-bridge delegate` 发给 `dot` 默认异步不阻塞；发单后若有本地独占活（装依赖、改配置、起服务、写验收脚本、调另一独立模块），主会话应继续推进以压减总耗时并保持 KV Cache 温热，但**严禁修改与在途 `dot` `FILE_EDIT` 重叠的文件**（避免本地改动导致回传补丁基线漂移）。
- **【硬规则 #7】轻装发单、严禁空转保活**：尽量在会话较轻（`<100k`）或刚 `/compact` 后发出耗时 `dot` 大单；若主会话上下文已达 `160k–180k` 且必须原地等待 `dot` 回执，应先 Memory Flush + `/compact` 或准备阶段交接再发单，绝不为保缓存凑无意义调用。
- **【硬规则 #8】大附件统一走 Drive 不可变快照 + 受控验收落盘绑定**：给 `dot` 派发多文件或大 diff 时使用默认 `--transport auto`（或显式 `--transport drive`），可重复传多个 `--attach` 并配合 `--write-set` / `--shards-file` 绑定授权写入集合与原始文件基线 SHA-256；回传必须经 Sidecar 回调验过 `agy-provenance`、摘要与 `planHash` 后，再用 `agy-bridge patch preview <id>` → `agy-bridge patch apply <id> --plan-hash <hash> --yes` → `agy-bridge patch verify <id>` 确定性落盘与验真（未验收、阻塞或被篡改的回执会被硬拒绝）。
- **【硬规则 #9】三档白名单路由（默认 `tier_heavy`）+ 4/6 并发 + 严禁轮询 `manage_task`**：`tier_heavy`（默认：`6.2 Astra -> 6.2 Sol -> 6.1 Sol`）、`tier_balanced`（`6.2 Sol -> 6.1 Sol -> 6.2 Astra`）、`tier_auto`（分片显式指定前两档之一）；严禁 `Terra` / 6.0 / 5.x / `Luna` / 默认子代理 / 主代理代写；线程槽位满（`agent thread limit reached`）仅等空槽原模型补投，绝不消耗降级次数；严禁循环调用 `manage_task(status/list)` 空转。
- **【硬规则 #10】唯一对接方与契约缺口回流协议（严禁 `dot` 直接找人类弹窗请示）**：`Agy` 是所有 `[Agy-Handoff]` 外派任务的唯一对接方，严禁 `dot` 绕过 `reply_file` 在聊天端向人类发消息提问或弹出选项按钮。遇到契约未写明的实现细节时：① 能按保守安全口径完成主体交付的，写回 `reply_file` 标 `status: done`、`verdict: needs_review`、`decision_owner: runner` 并列出缺口与假设，唤醒 `Agy` 补齐；② 确实卡死无法继续的，写回 `reply_file` 标 `status: blocked`、`verdict: blocked`、`blocked_reason: spec_ambiguous`、`decision_owner: runner` 并列出缺失字段/待确认项/所需文件，由 Sidecar 跳过格式打回并自动唤醒 `Agy` 补全契约重派；③ 仅涉及不可逆操作、费用或账号授权等必须人工拍板事项时才标 `decision_owner: user` 交回 `Agy` 统一向用户请示。
