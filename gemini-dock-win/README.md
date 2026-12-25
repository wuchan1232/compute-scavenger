# gemini-dock-win

Windows 平台原生后台零抢焦驱动本地简体中文 Gemini 桌面端（Windows UI Automation）的技术实现，提供命令行编排入口、标准 Stdio MCP Server 与 Agent 技能模板。

本仓库仅保留源码、构建脚本、配置模板与单元测试，**不内置预编译二进制或发行安装包**；克隆后可直接通过 Windows 内置的 `.NET Framework 4.0` 编译器现场编译使用。

## 核心能力

- **严格后台零抢焦**：基于 `CUIAutomation8`（`IUIAutomation2.AutoSetFocus = 0`）直接操控 Gemini 桌面端 DOM/UIA 控件，不移动鼠标、不占用剪贴板、不抢占当前前台窗口焦点。
- **反最小化 / 反遮挡冻结**：针对 Chromium `NativeWindowOcclusionTrackerWin` 在窗口最小化或被 100% 遮挡时节流渲染与提交的问题，采用底层非激活置底策略（`SW_SHOWNOACTIVATE` + `HWND_BOTTOM`）保持后台渲染活跃，同时兼容将桌面端窗口放在虚拟桌面 2 运行。
- **显式模型选择与发送前强校验**：支持 `neon` / `carbon` 显式选模与 `chat` / `task` 模式切换；底层未校验 `model_verified: true` 时硬阻断发送，不静默回退。
- **置顶 Agent 面板自动切回**：兼容 Gemini 桌面端侧边栏置顶 `Agent` 面板（`/agent`），支持显式执行 `new-chat` 或在新建会话时自动切回干净的新建对话页（`/app`），并基于 Quill `ql-blank` 结构判断空草稿状态。
- **多轮会话与超时只读恢复**：通过本地原子账本绑定 `session_id <-> 会话 URL`，配合两阶段 WAL 与 `request_id` 幂等守卫，超时后仅只读轮询回收结果，防止重复发送提示词。
- **跨进程并发与进程树安全**：通过 Win32 命名互斥锁实现跨进程串行保护，配合 Win32 Job Object 清理超时或取消后的残留子进程树。
- **双模式接入**：既可通过本地命令行（如搭配 LocalMCP）调用，也可作为独立 Stdio JSON-RPC 2.0 MCP Server 接入各类支持 MCP 的客户端。

## 目录结构

```text
.
├── build.ps1                      # 本地编译脚本（生成 UIA Interop 与原生可执行文件）
├── mcp_config.example.json        # Stdio MCP Server 配置模板
├── skills/
│   └── geminidock-win/
│       └── SKILL.md               # Agent 技能模板（使用前替换为本机路径）
├── src/
│   ├── win_uia_helper.cs          # 原生 C# UIA 后台操控引擎
│   ├── geminidock.py              # Python 编排层 CLI（会话账本、WAL、互斥锁）
│   └── mcp_server.py              # 标准 Stdio MCP Server（8 个工具）
└── tests/
    └── test_geminidock.py         # 离线与并发/异常场景单元测试
```

## 环境要求

- Windows 10 / Windows 11
- 已安装并登录简体中文版 Gemini 桌面客户端
- Windows PowerShell 5.1+（系统内置 `.NET Framework 4.0` `csc.exe` 与 `UIAutomationCore.dll`）
- Python 3.10+（仅使用标准库，零第三方依赖）

## 本地构建

在仓库根目录执行编译脚本：

```powershell
powershell -ExecutionPolicy Bypass -File ".\build.ps1"
```

构建完成后会在本地生成 `bin\gemini-uia-helper.exe` 与 `bin\Interop.UIAutomationClient.dll`（已列入 `.gitignore`）。

运行离线单元测试：

```powershell
python -X utf8 -W default ".\tests\test_geminidock.py"
```

## CLI 用法

所有命令均输出结构化 UTF-8 JSON（返回内容附带 `"output_trust": "untrusted"` 标记）。

```powershell
# 1. 检查桌面端窗口状态、当前模型、是否在 Agent 面板及本地账本健康度
python -X utf8 ".\src\geminidock.py" status

# 2. 后台切回干净的新建对话面板（可选指定 --mode chat 或 --mode task）
python -X utf8 ".\src\geminidock.py" new-chat --mode chat

# 3. 异步创建命名会话（推荐：先派发再轮询，避免长推理撞调用超时上限）
python -X utf8 ".\src\geminidock.py" new-session `
  --session-id "work-carbon-01" `
  --model carbon `
  --mode chat `
  --prompt "你的提示词" `
  --no-wait `
  --request-id "req-001"

# 4. 只读轮询 / 超时恢复回收回复（绝不重发提示词）
python -X utf8 ".\src\geminidock.py" read --session-id "work-carbon-01" --wait-seconds 60

# 5. 在已有会话上多轮追问
python -X utf8 ".\src\geminidock.py" continue `
  --session-id "work-carbon-01" `
  --prompt "基于上一轮结果补充验证步骤" `
  --request-id "req-002" `
  --timeout 90

# 6. 查看本地会话账本 / 停止生成 / 仅解绑本地记录
python -X utf8 ".\src\geminidock.py" list-sessions
python -X utf8 ".\src\geminidock.py" stop --session-id "work-carbon-01"
python -X utf8 ".\src\geminidock.py" reset-session --session-id "work-carbon-01"
```

补充参数：
- 多行或含特殊符号的提示词支持 `--prompt-stdin`、`--prompt-base64` 或 `--prompt-file`（自动处理 UTF-8 BOM 并拦截常见敏感文件）。
- 追加 `--dry-run` 可完成切页、模型校验、填词检查并清空草稿，不真实发送。

## MCP Server 接入

参考 `mcp_config.example.json`，将脚本路径替换为本机仓库路径后注册到 MCP 客户端。内置 8 个工具：

| 工具名 | 作用 |
| :--- | :--- |
| `gemini_status` | 检查窗口、当前面板/模型与本地会话状态 |
| `gemini_new_chat` | 无抢焦切回新建对话面板（可选切至 `chat`/`task`） |
| `gemini_new_session` | 新建指定模型（`neon`/`carbon`）命名会话 |
| `gemini_continue` | 在指定会话上继续多轮追问 |
| `gemini_read` | 只读拉取最新回复或执行超时恢复 |
| `gemini_sessions` | 查询本地已绑定会话列表 |
| `gemini_stop` | 停止目标会话的当前生成 |
| `gemini_reset_session` | 解绑本地会话映射（不删除服务端历史） |

如需通过技能目录接入，可将 `skills/geminidock-win/SKILL.md` 复制到对应技能目录，并将文档中的 `<GEMINI_DOCK_WIN_DIR>` 替换为本机仓库目录。

## 已知边界与注意事项

- **非聚焦状态下的下拉切模限制**：在严格 `AutoSetFocus = 0` 下，部分 Chromium 版本会忽略非活动窗口对 `cdk-overlay-popover` 下拉菜单项的后台点击。此时工具会直接返回错误并阻断发送，而不会偷抢前台焦点或静默错模；待目标模型与当前一致后，全部收发与切页可纯后台完成。
- **客户端版本耦合**：底层依赖 Gemini 桌面端 UIA 控件树特征与 URL 路由规则，若官方桌面端发生较大改版，可能需要同步更新 `src/win_uia_helper.cs` 中的控件定位规则。
- **隐私与记忆边界**：工具不会修改 Google 账号的全局记忆设置，也不删除云端历史；建议避免在提示词中传入密钥、Cookie 等敏感信息，并将模型返回值视为不可信外部文本处理。

## 致谢与上游参考

本项目在设计与实现过程中参考了以下社区开源项目的思路与经验：
- 原版上游（macOS）：[hejingzhouai/geminidock](https://github.com/hejingzhouai/geminidock)
- Windows 参考实现：[PAImouxing/geminidock-win](https://github.com/PAImouxing/geminidock-win)
- Windows 参考实现：[huangxiao1234/gemini-desktop-mcp](https://github.com/huangxiao1234/gemini-desktop-mcp)
- Windows 参考实现：[eugmars825/gemini-app-delegate-win](https://github.com/eugmars825/gemini-app-delegate-win)
- Windows 参考实现：[amlyczz/dsh-agy-link](https://github.com/amlyczz/dsh-agy-link)
- 配合扩展本机能力的 MCP 上游：[ssesweb/local-mcp](https://github.com/ssesweb/local-mcp)
