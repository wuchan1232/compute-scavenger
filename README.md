# agent-bridge-kit

面向本地 AI Agent 编排的两套零第三方依赖技术桥接组件合集（纯源码仓库，不附带预编译二进制或发行包）：

1. **[`gemini-dock-win/`](./gemini-dock-win/)**：Windows 平台基于原生 UI Automation（`CUIAutomation8` / `AutoSetFocus = 0`）的简体中文 Gemini 桌面端零抢焦后台驱动，提供 CLI 编排层、标准 Stdio MCP Server 与技能模板。
2. **[`agy-bridge/`](./agy-bridge/)**：基于 Node.js ESM 与共享云盘目录的多模型跨端异步协同桥接服务（支持外置代理门铃触发、分片并发委派、确定性本地门禁自动返工、受控补丁落盘、可插拔算力池与跨会话结构化交接）。

## 两条桥接链路一览

| 模块 | 核心解决的问题 | 技术栈 | 接入方式 |
| :--- | :--- | :--- | :--- |
| **`gemini-dock-win`** | 本地 Agent 零抢焦、不动鼠标、不占剪贴板驱动 Windows 简体中文 Gemini 桌面端进行显式 `Neon`/`Carbon` 多轮推理与超时恢复 | C# (`.NET 4.0` 原生 UIA) + Python 3.10+ 标准库 | CLI / Stdio MCP (`8` 工具) / Skill |
| **`agy-bridge`** | 本地主控 Agent 与外部高并发代理（如桌面端代理、云端复核端或兼容 API/CLI）之间的异步派单、附件快照、自动化门禁与回调唤醒 | Node.js ESM（零第三方 npm 依赖） | CLI / Sidecar / Stdio MCP / Hooks / Skills |

## 快速开始

### 1. 构建并测试 `gemini-dock-win`（Windows）

```powershell
Set-Location ".\gemini-dock-win"
powershell -ExecutionPolicy Bypass -File ".\build.ps1"
python -X utf8 -W default ".\tests\test_geminidock.py"
```

详细用法与 MCP 接入说明见 [gemini-dock-win/README.md](./gemini-dock-win/README.md)。

### 2. 运行 `agy-bridge` 单元测试

```powershell
Set-Location ".\agy-bridge"
node --test tests/*.test.mjs
```

详细架构、环境变量配置、Hooks 与门铃/云盘协议说明见 [agy-bridge/README.md](./agy-bridge/README.md)。

## 安全与使用边界

- 本仓库为纯技术源码分享，所有配置模板均已去除本机路径与真实账号信息；运行前请按各自子目录 `README.md` 配置本地环境变量、云盘根目录或私密配置文件（切勿将真实 API Key、邮箱凭据或本地运行态账本提交到 Git）。
- 外部模型与外部代理返回的内容均应视为不可信外部输入（`untrusted`），经确定性校验或人工复核后再落盘执行。

## 许可证

本项目采用 [MIT License](./LICENSE)。
