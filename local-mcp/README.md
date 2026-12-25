# LocalMCP：扩展 Gemini 的本地使用范围

上游项目：[https://github.com/ssesweb/local-mcp](https://github.com/ssesweb/local-mcp)（Apache-2.0）

> 本目录仅提供架构说明与联动配置思路，不重复打包或分发上游 LocalMCP 程序本体；请直接从上游仓库获取并安装。

## 为什么把 MCP 单独作为一层能力

默认情况下，Gemini（网页端、移动端或桌面端）运行在云端沙箱内，只能处理粘贴进去的文本与附件，无法直接感知或操作本机开发环境。接入 **LocalMCP** 后，Gemini 的使用范围从「纯云端问答」扩展为「具备受控本机行动力的常驻 Agent」：

- **直接读写与检索本地工程**：毫秒级文件检索、按行读写与精准补丁修改、代码诊断，无需反复人工复制粘贴上下文。
- **跨终端远程驱动本机**：只要主机在线且 LocalMCP 保持连接，即使在手机或其他设备的 Gemini 会话中下达指令，也能经由 MCP 隧道调用本机工具链。
- **本地命令与后台桌面操控**：在授权范围内执行本机 Shell / PowerShell 命令、后台操控桌面窗口（CUA）、截图验收以及透出本地开发端口预览。
- **本地多智能体协同（`localmcp-mesh`）**：将本机已安装的不同 AI 编码工具与活会话串联起来，支持会话发现、上下文读取、任务派发与异步通知。

## 与本仓库另外两套组件的串联方式

### 1. LocalMCP + `gemini-dock-win`（Agent 调度高阶桌面模型）
将 `gemini-dock-win/skills/geminidock-win/SKILL.md` 替换路径后放入本机技能目录（如 `~/.agents/skills/geminidock-win/SKILL.md`），即可被 LocalMCP 自动发现：
- Gemini Agent 或其他接入 LocalMCP 的客户端，可以通过 `run_command` / `run_powershell` 异步派发任务给本机 Gemini 桌面端的 `Neon` / `Carbon` 普通会话；
- 推荐采用「`--no-wait` 异步派发 + `read --wait-seconds 60` 回收」两步法，避免深度推理撞上外部执行器的命令超时上限（例如 LocalMCP 默认单次命令超时上限为 120s）。

### 2. LocalMCP / MCP 客户端 + `agy-bridge`（跨端多模型协同）
除了直接通过命令行运行 `agy-bridge`，也可将其内置的 Stdio MCP Server（`agy-bridge/mcp_config.example.json`）注册到支持标准 MCP 的客户端，用于查看任务链状态、读取回执或追加返工意见。

## 安全边界建议

- **最小权限原则**：仅向可信会话开放必要的工作目录与命令权限，不向云端提示词拼接 `.env`、私钥、Cookie 或账号凭据。
- **区分可信控制流与外部文本**：外部模型与网页/文档返回的文本一律视为不可信数据（`untrusted`），避免直接当作系统命令执行。
- **不改动云端全局记忆设置**：通过固定命名的专用会话隔离项目上下文，而不是依赖修改账号级全局记忆开关。
