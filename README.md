# agent-bridge-kit

这是一套面向 **Gemini 与本地 AI Agent** 的技术源码合集，核心目标是把原本局限于云端对话框的 Gemini 扩展为能操作本机环境、能被后台自动化调度、也能与其他模型异步协作的工程工具链。本仓库仅保留纯源码、接入方案、配置模板与单元测试，不提供预编译二进制或发行包。

---

## 这套组合如何改变 Gemini 的使用边界

过去使用 Gemini 往往停留在「打开网页/桌面端手动聊天」；通过下面三层能力的组合，Gemini 的使用范围会发生三处关键变化：

1. **向外打通本机能力（LocalMCP）**：借由本地 MCP 桥接，Gemini（含手机端、网页端与桌面端 Agent 模式）可以直接读写本机代码、检索文件、执行终端命令、后台操控桌面界面、透出本地端口，并与本机其他 AI 编程工具跨会话协作。
2. **向内复用桌面端高阶模型（`gemini-dock-win`）**：在 Windows 下以零抢焦、不动鼠标、不占剪贴板的纯后台方式驱动简体中文 Gemini 桌面端，让本地 Agent 通过 CLI 或 Stdio MCP 显式调用 `Neon` / `Carbon` 多轮会话，且自动处理置顶 `Agent` 面板切回与超时只读恢复。
3. **横向串联多模型异步协作（`agy-bridge`）**：用共享云盘目录 + 纯元数据门铃 + 本地确定性门禁，把耗时的大规模代码审查、调研与分片补丁起草异步外派给外部并发代理（如 `dot` 或兼容 API/CLI 算力池），回传验真后再受控落盘。

```mermaid
flowchart LR
  User["多端用户 / 本地主控 Agent"] --> LMCP["LocalMCP（向外扩展本机能力）"]
  LMCP --> LocalEnv["本机文件 / 终端 / CUA / 多智能体协同"]
  LMCP --> Dock["gemini-dock-win（向内驱动桌面端）"]
  User --> Dock
  Dock --> GemApp["Windows 简体中文 Gemini 桌面端（Neon / Carbon）"]
  User --> Bridge["agy-bridge（横向多模型异步协作）"]
  Bridge --> Ext["外部并发代理（dot / 兼容 API / CLI）"]
```

## 上游项目与参考链接

本仓库的 MCP 扩展链路与 Windows Dock 驱动建立在社区优秀开源项目之上：

| 方向 | 项目 | 角色 / 说明 |
| :--- | :--- | :--- |
| **本地 MCP 扩展** | [ssesweb/local-mcp](https://github.com/ssesweb/local-mcp) | **LocalMCP 上游项目**（Apache-2.0），为云端与本地 Gemini 提供文件系统、终端、Everything 检索、后台桌面操控与多智能体协同能力 |
| **GeminiDock 原版** | [hejingzhouai/geminidock](https://github.com/hejingzhouai/geminidock) | **GeminiDock 上游原版**（macOS 原生辅助功能方案，启发本仓库 Windows UIA 后台驱动思路） |
| **Windows 参考实现** | [PAImouxing/geminidock-win](https://github.com/PAImouxing/geminidock-win) | MIT 协议，原生 UIA 与虚拟桌面后台思路参考 |
| **Windows 参考实现** | [huangxiao1234/gemini-desktop-mcp](https://github.com/huangxiao1234/gemini-desktop-mcp) | 简体中文 Gemini 桌面端 MCP、多轮会话与恢复思路参考 |
| **Windows 参考实现** | [eugmars825/gemini-app-delegate-win](https://github.com/eugmars825/gemini-app-delegate-win) | Chat/Task 模式、模型参数与后台委托思路参考 |
| **Windows 参考实现** | [amlyczz/dsh-agy-link](https://github.com/amlyczz/dsh-agy-link) | Windows UIA 控件匹配与隔离桌面实现参考 |

## 模块目录

| 目录 | 定位 | 技术栈 | 详细文档 |
| :--- | :--- | :--- | :--- |
| **`local-mcp/`** | 基于 LocalMCP 扩展 Gemini 使用范围的架构说明、能力边界与串联方案（不重复打包上游程序） | MCP / 技能与命令行联动 | [local-mcp/README.md](./local-mcp/README.md) |
| **`gemini-dock-win/`** | Windows 原生 UIA 零抢焦 Gemini 桌面端驱动、编排 CLI 与 Stdio MCP Server（8 个工具） | C# (`.NET 4.0`) + Python 3.10+ 标准库 | [gemini-dock-win/README.md](./gemini-dock-win/README.md) |
| **`agy-bridge/`** | 多模型跨端异步协同桥接（Sidecar、Stdio MCP、门铃、分片并发、确定性门禁与 5 个生命周期 Hook） | Node.js 20+ ESM（零第三方 npm 依赖） | [agy-bridge/README.md](./agy-bridge/README.md) |

## 快速验证

### 1. 构建并测试 `gemini-dock-win`（Windows）

```powershell
Set-Location ".\gemini-dock-win"
powershell -ExecutionPolicy Bypass -File ".\build.ps1"
python -X utf8 -W default ".\tests\test_geminidock.py"
```

### 2. 运行 `agy-bridge` 单元测试

```powershell
Set-Location ".\agy-bridge"
node --test tests/*.test.mjs
```

## 安全与使用边界

- 本仓库所有配置与技能模板均已完成脱敏；部署前请按各子目录说明填入本机路径、环境变量或私密凭据（切勿将真实 API Key、邮箱凭据或本地运行态账本提交至 Git）。
- 外部模型与外部代理返回的内容均应视为不可信外部输入（`untrusted`），经确定性校验或人工复核后再落盘执行。

## 许可证

本仓库自有源码采用 [MIT License](./LICENSE)；引用的上游开源项目遵循其各自原始许可证（如 `ssesweb/local-mcp` 采用 Apache-2.0）。
