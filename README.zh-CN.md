# Perf Engineer

[English](README.md) | **简体中文**

[![npm version](https://img.shields.io/npm/v/@perf-engineer/web)](https://www.npmjs.com/package/@perf-engineer/web)
[![CI](https://github.com/perf-engineer/perf-engineer/actions/workflows/ci.yml/badge.svg)](https://github.com/perf-engineer/perf-engineer/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13.0-brightgreen)](#环境要求)

Perf Engineer 是个只读的 MCP 服务，用来查网页首屏为什么慢。它在本机用 Chrome 和 Lighthouse 12 测速，编程助手根据实测数据查本地源码，最后由工具生成报告和优化任务清单。

## 环境要求

本机需要 [Node.js](https://nodejs.org/) 22.13.0 或更高版本，以及 Chrome 或 Chromium。如果页面需要登录，还要能打开浏览器窗口。

## 快速开始

在你的 AI 编程客户端里全局注册一次 `@perf-engineer/web` 即可，不需要往被排查的业务仓库里添加任何文件。MCP 服务在握手时会自动下发只读诊断协议说明。

### 方式一：使用客户端原生命令/配置（推荐）

**Codex**

```sh
codex mcp add perf-engineer -- npx -y @perf-engineer/web
```

**Claude Code**

```sh
claude mcp add -s user perf-engineer -- npx -y @perf-engineer/web
```

**Cursor、VS Code 及其他支持 `mcpServers` JSON 配置的客户端**

```json
{
  "mcpServers": {
    "perf-engineer": {
      "command": "npx",
      "args": ["-y", "@perf-engineer/web"]
    }
  }
}
```

### 方式二：一键全局安装（附带 Skill / Antigravity 钩子）

如果希望一并安装 `perf-diagnose` 技能（Codex / Claude Code）或 Antigravity 的 `PreToolUse` 只读拦截钩子，可在任意目录运行安装命令。默认全部写入用户全局目录，不修改业务仓库。

```sh
npx -y @perf-engineer/web install codex
```

| 客户端 | 参数 | 默认用户全局安装内容（不修改业务仓库） |
| --- | --- | --- |
| Antigravity | `antigravity` | 安装完整插件到 `~/.gemini/config/plugins/perf-engineer`。诊断期间，`PreToolUse` 钩子会拦截受支持的编辑工具对仓库的写入，以及在仓库相关目录下执行的终端命令。装完重新加载插件。 |
| Codex | `codex` | 幂等合入 `~/.codex/config.toml` 的 `[mcp_servers.perf-engineer]`，并将技能装到 `~/.agents/skills/perf-diagnose/SKILL.md`。 |
| Claude Code | `claude-code` | 合入用户级 `~/.claude.json`，并将技能装到 `~/.claude/skills/perf-diagnose/SKILL.md`。 |
| Cursor | `cursor` | 合入用户级 `~/.cursor/mcp.json`。 |
| VS Code | `vscode` | 合入用户级 VS Code `mcp.json`（如 macOS 下的 `~/Library/Application Support/Code/User/mcp.json`）。 |

用 `--dry-run` 可先预览写入文件。如确需在团队仓库内共享项目级配置，可显式加上 `--project`（可选配合 `--dir <path>`）。

## 使用方式

告诉助手页面地址、本地代码在哪儿，以及页面是否需要登录。

> 用 perf-engineer 查一下 `https://shop.example.com/` 为什么首屏慢。本地代码在 `/path/to/storefront`，页面不用登录。

请用可信的 HTTP 或 HTTPS 地址。`localhost` 和常见的私网 IP 会被目标地址检查拦住。如果页面需要登录，Perf Engineer 会用临时浏览器配置打开 Chrome。手动登录后，告诉助手继续。

默认用桌面视口、模拟 4G 和冷缓存。Lighthouse 最多尝试 5 次，拿到 3 个成功样本就停，用实际采到的数据算中位数。少于 3 个样本时，无法确认测量是否稳定。

助手会核对线上产物和本地代码是否对应，证据不足就标为未知。助手引用源码时，Perf Engineer 会检查文件是否在目标仓库内，并核对文件哈希和对应行的内容。

先看报告，再按任务清单里的步骤改动和验收。改动上线后，带上基线运行 ID 让助手复测。Perf Engineer 会沿用上次的测试配置，对比两次的中位数。

## 输出文件

诊断完成后，默认把结果写到 `~/.perf-engineer/data/runs/<run-id>/`。要换数据目录，把 `PERF_ENGINEER_DATA_DIR` 设为待排查仓库以外的路径。

```text
~/.perf-engineer/data/runs/<run-id>/
├── report.md
├── perf-tasks.md
├── manifest.json
└── evidence/
    ├── measurement-summary.json
    ├── network.json
    ├── diagnostics.json
    └── screenshot.png               # Lighthouse 采到截图时才有
```

示例里的商城首页在桌面端测了 3 次，LCP 中位数是 12.2 秒。可以直接看[诊断报告](examples/storefront-report.md)和[优化任务清单](examples/storefront-tasks.md)。

## 只读权限

MCP 工具对目标仓库只有读取权限。构建、安装依赖、执行 Git 命令和发布要在诊断之外单独进行。Cursor 和 Codex 的规则是给助手看的。报告根据客户端配置记录只读保护级别。

登录会话由 Chrome 存在临时配置目录里。网络请求记录会遮掉已识别的敏感请求头、响应头和 URL 参数。截图可能拍到页面上显示的账号信息。细节见[安全说明](SECURITY.md)。

## 本地开发

进入本项目的仓库根目录，运行下面的命令。

```sh
npm ci
npm run build
npm run check
npm run check:plugins
npm run build:web
npm test
```

`check:plugins` 检查客户端插件文件是否与生成源一致，`build:web` 在 `packages/web` 下生成 npm 包的发布文件。要增补 JavaScript、图片或缓存等首屏排查项，改[内置排查清单](packages/guidance/playbooks/first-screen-sop.md)，再跑一次 `npm run build:web`。

[架构说明](docs/ARCHITECTURE.md) · [贡献指南](CONTRIBUTING.md) · [MIT 许可证](LICENSE)
