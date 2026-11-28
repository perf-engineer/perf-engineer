# Contributing to Perf Engineer

Thank you for your interest in contributing to Perf Engineer!

## Development Setup

Requirements:
- Node.js `>= 22.13.0`
- npm `>= 10`

Install dependencies and build all workspaces:

```bash
npm install
npm run build
```

## Verification Checks

Before opening a pull request, make sure all checks pass:

```bash
npm run build
npm run check
npm run check:plugins
npm test
```

## Architecture Conventions

- **Single source of truth for host plugins**: Never hand-edit generated files under `adapters/antigravity`, `adapters/codex/bundle`, `adapters/cursor/bundle`, or `adapters/vscode/bundle`. Edit `packages/contracts/agent-definition/*` or `scripts/generate-host-plugins.mjs`, then run `npm run generate:plugins`.
- **Keep MCP tools strictly read-only**: Any new MCP tool in `packages/mcp-server/src/tools.ts` must keep the `perf_` prefix, remain `<= 24` characters (for host tool-name length compatibility), set `readOnlyHint: true` and `destructiveHint: false`, and respect the 24 KiB response budget.
- **Built-in diagnostic SOP**: Diagnostic playbook rules live in `packages/guidance/playbooks/first-screen-sop.md` and are exposed read-only via `perf_get_sop`.
- **Commit style**: Please follow [Conventional Commits](https://www.conventionalcommits.org/) (e.g. `feat(reporting): ...`, `fix(browser): ...`, `docs: ...`).
