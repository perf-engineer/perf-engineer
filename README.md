# Perf Engineer

**English** | [简体中文](https://github.com/perf-engineer/perf-engineer/blob/main/README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/@perf-engineer/web)](https://www.npmjs.com/package/@perf-engineer/web)
[![CI](https://github.com/perf-engineer/perf-engineer/actions/workflows/ci.yml/badge.svg)](https://github.com/perf-engineer/perf-engineer/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13.0-brightgreen)](#requirements)

Perf Engineer is a read-only MCP server for investigating slow initial page loads. It runs Lighthouse 12 in local Chrome and gives your coding assistant the measurements to check against the source. A completed diagnosis produces a report and a list of proposed fixes.

## Requirements

Install [Node.js](https://nodejs.org/) 22.13.0 or later and Chrome or Chromium. Pages that require login also need a graphical desktop.

## Quick start

Register `@perf-engineer/web` once in your AI coding client. No files need to be added to the repository you are diagnosing, and the MCP server sends read-only diagnostic instructions automatically on connect.

### Native client setup (recommended)

**Codex**

```sh
codex mcp add perf-engineer -- npx -y @perf-engineer/web
```

**Claude Code**

```sh
claude mcp add -s user perf-engineer -- npx -y @perf-engineer/web
```

**Cursor, VS Code, and other `mcpServers` JSON clients**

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

### One-command global installer (includes Skill / Antigravity Hook)

To also install the built-in `perf-diagnose` skill (Codex / Claude Code) or the Antigravity `PreToolUse` read-only hook, run the installer from anywhere. It writes to your user-level client directory by default and does not touch your project repository.

```sh
npx -y @perf-engineer/web install codex
```

| Client | Name | Default user-level install (never modifies your repo) |
| --- | --- | --- |
| Antigravity | `antigravity` | Installs the full plugin in `~/.gemini/config/plugins/perf-engineer` with a `PreToolUse` hook that blocks repository writes and repo-scoped shell calls during an active run. Reload the plugin after installing. |
| Codex | `codex` | Merges `[mcp_servers.perf-engineer]` into `~/.codex/config.toml` and installs the skill at `~/.agents/skills/perf-diagnose/SKILL.md`. |
| Claude Code | `claude-code` | Merges the server into `~/.claude.json` and installs the skill at `~/.claude/skills/perf-diagnose/SKILL.md`. |
| Cursor | `cursor` | Merges the server into `~/.cursor/mcp.json`. |
| VS Code | `vscode` | Merges the server into your user-level VS Code `mcp.json` (e.g. `~/Library/Application Support/Code/User/mcp.json` on macOS). |

Use `--dry-run` to preview changes. To intentionally share config inside a repository, pass `--project` (optionally with `--dir <path>`).

## Usage

Give your coding assistant the URL, local repository path and whether the page needs a login.

> Use perf-engineer to diagnose `https://shop.example.com/`. The code is in `/path/to/storefront`. The page is public.

Use a trusted HTTP or HTTPS URL. The target check rejects `localhost` and common private IP addresses. If the page needs a login, sign in when Perf Engineer opens Chrome with a temporary browser profile, then tell the assistant to continue.

The default is a desktop viewport with simulated 4G and a cold cache. Perf Engineer aims for three successful Lighthouse samples in up to five attempts. It reports medians from the available samples and needs at least three to assess stability.

The assistant checks whether the deployed assets match the local checkout. The report records the result, including when there is too little evidence to tell. Perf Engineer verifies that cited files are inside the repository and checks their hashes and quoted lines before accepting source findings.

Review the report and use the task list for proposed changes and their acceptance checks. After deployment, ask the assistant to retest using the baseline run ID. Perf Engineer reuses the baseline settings and compares the medians from the two runs.

## Output files

A completed diagnosis publishes its files to `~/.perf-engineer/data/runs/<run-id>/` by default. To change the data directory, set `PERF_ENGINEER_DATA_DIR` to a path outside the repository you are diagnosing.

```text
~/.perf-engineer/data/runs/<run-id>/
├── report.md
├── perf-tasks.md
├── manifest.json
└── evidence/
    ├── measurement-summary.json
    ├── network.json
    ├── diagnostics.json
    └── screenshot.png               # If Lighthouse captures one
```

The storefront example had a median LCP of 12.2 seconds over three desktop measurements. The [example report](examples/storefront-report.md) and [task list](examples/storefront-tasks.md) are in Chinese.

## Read-only access

The MCP tools read the target repository and publish reports outside it. Run builds, dependency installs, Git commands and deployments outside the diagnosis. The Cursor and Codex rules guide the assistant. The report records the protection level based on the client's configured capabilities.

Chrome manages the login session in its temporary profile. The server masks known sensitive headers and query parameters in the network evidence. Screenshots can include account data shown on the page. See the [security policy](SECURITY.md) for details.

## Local development

Run these commands from a checkout of this repository.

```sh
npm ci
npm run build
npm run check
npm run check:plugins
npm run build:web
npm test
```

`check:plugins` checks the generated client bundles against their sources. `build:web` builds the npm package in `packages/web`. To change the built-in checks for JavaScript, images, caching or other page-load issues, edit the [diagnostic playbook](packages/guidance/playbooks/first-screen-sop.md) and rerun `npm run build:web`.

[Architecture (Chinese)](docs/ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)
