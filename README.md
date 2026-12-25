# compute-scavenger

一个面向 **Gemini 桌面端** 与 **`dot`** 的技术源码仓库，初衷是把平时零散、没有标准 API、不太方便直接投入生产流水线的 AI 算力（如桌面端订阅额度、非标准交互入口等）收拢成可编排、可自动化的工程工具。仓库仅保留纯源码、接入说明、配置模板与单元测试，不附带预编译二进制或发行包。

> **时效性说明（截至 2026 年 12 月实测）**：本仓库针对 `dot` 与 Gemini 桌面端的交互特性与额度分工具有明显时效性——例如当前实测 `dot` 内部可调起最多 **6 路并发 Astra（及白名单 Sol）子代理且不消耗 Codex 额度**；桌面端 UI 控件结构与各平台计费/并发策略均可能随版本更新而变化，使用前请以当前实际行为为准。

---

## 核心定位与三条链路

本仓库围绕 **Gemini App** 与 **`dot`** 两条主线展开，把原本零散难用的端侧/跨端能力接进日常开发工作流：

1. **用 LocalMCP 扩展 Gemini App 的使用范围（向外拿本机能力）**：通过本地 MCP 桥接，让原本局限于云端对话框的 Gemini（含手机、网页与桌面端 Agent 模式）可以直接读写本机代码、检索文件、执行终端命令、后台操控桌面界面与透出本地端口，并串联本机其他 AI 编程工具。
2. **用 `gemini-dock-win` 盘活 Windows Gemini 桌面端订阅（向内把桌面端变成可调算力）**：在 Windows 下基于原生 UI Automation（`CUIAutomation8` / `AutoSetFocus = 0`）零抢焦后台驱动简体中文 Gemini 桌面端，支持显式 `Neon` / `Carbon` 选模与发送前强校验、置顶 `Agent` 面板自动切回、命名多轮会话与超时只读恢复，对外提供 CLI 与 Stdio MCP Server（8 个工具）。
3. **用 `agy-bridge` 串联 `dot` 的异步并发能力（兼作通用跨端协同桥接）**：通过共享云盘目录 + 纯元数据邮件门铃 + 本地确定性门禁，把代码审查、跨模块调研与分片补丁起草异步外派给 `dot`（当前实测可扇出最多 6 路并发 Astra/Sol 子代理且不消耗 Codex 额度，**注：具时效性**），回流过门禁后再受控落盘。*注：`agy-bridge` 并非只为凑零散算力而设计，本身也是一套通用的多模型跨端交接、自动门禁与结构化交接桥接服务。*

```mermaid
flowchart LR
  User["多端用户 / 本地主控 Agent"] --> LMCP["LocalMCP（扩展 Gemini 本机使用范围）"]
  LMCP --> LocalEnv["本机文件 / 终端 / CUA / 多智能体协同"]
  LMCP --> Dock["gemini-dock-win（盘活 Gemini 桌面端）"]
  User --> Dock
  Dock --> GemApp["Windows 简体中文 Gemini 桌面端（Neon / Carbon）"]
  User --> Bridge["agy-bridge（dot 异步并发 / 跨端协同）"]
  Bridge --> Dot["dot（实测支持 6 路并发 Astra 且不耗 Codex 额度*）"]
```

## 上游项目与参考链接

| 方向 | 项目 | 角色 / 说明 |
| :--- | :--- | :--- |
| **本地 MCP 扩展** | [ssesweb/local-mcp](https://github.com/ssesweb/local-mcp) | **LocalMCP 上游项目**（Apache-2.0），为 Gemini 提供文件系统、终端、Everything 检索、后台桌面操控与多智能体协同能力 |
| **GeminiDock 原版** | [hejingzhouai/geminidock](https://github.com/hejingzhouai/geminidock) | **GeminiDock 上游原版**（macOS 原生辅助功能方案，启发本仓库 Windows UIA 后台驱动思路） |
| **Windows 参考实现** | [PAImouxing/geminidock-win](https://github.com/PAImouxing/geminidock-win) | MIT 协议，原生 UIA 与虚拟桌面后台思路参考 |
| **Windows 参考实现** | [huangxiao1234/gemini-desktop-mcp](https://github.com/huangxiao1234/gemini-desktop-mcp) | 简体中文 Gemini 桌面端 MCP、多轮会话与恢复思路参考 |
| **Windows 参考实现** | [eugmars825/gemini-app-delegate-win](https://github.com/eugmars825/gemini-app-delegate-win) | Chat/Task 模式、模型参数与后台委托思路参考 |
| **Windows 参考实现** | [amlyczz/dsh-agy-link](https://github.com/amlyczz/dsh-agy-link) | Windows UIA 控件匹配与隔离桌面实现参考 |

## 目录结构

| 目录 | 定位 | 技术栈 | 详细文档 |
| :--- | :--- | :--- | :--- |
| **`local-mcp/`** | 基于 LocalMCP 扩展 Gemini 使用范围的架构说明与串联指南（不重复打包上游程序） | MCP / 技能与命令行联动 | [local-mcp/README.md](./local-mcp/README.md) |
| **`gemini-dock-win/`** | Windows 原生 UIA 零抢焦 Gemini 桌面端驱动、编排 CLI 与 Stdio MCP Server | C# (`.NET 4.0`) + Python 3.10+ 标准库 | [gemini-dock-win/README.md](./gemini-dock-win/README.md) |
| **`agy-bridge/`** | 面向 `dot` 及多模型跨端协同的异步桥接服务（Sidecar、Stdio MCP、门铃、分片并发、确定性门禁与 5 个 Hook） | Node.js 20+ ESM（零第三方 npm 依赖） | [agy-bridge/README.md](./agy-bridge/README.md) |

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
