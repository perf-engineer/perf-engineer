<!-- Generated from Perf Engineer Agent Definition v2.0.0. Do not edit by hand; run npm run generate:plugins. -->

# Perf Engineer Antigravity Plugin

Evidence-gated, strictly read-only web performance diagnosis plugin for Antigravity.

## Protection Level

- `tool-surface-rules-and-hooks`: Core MCP exposes only read-only `perf_*` tools, `rules/AGENTS.md` states read-only constraints, and `hooks.json` (`PreToolUse`) blocks file edits and shell commands targeting any repository with an active diagnostic run.

## Local Installation

1. Build the workspace: `npm run build`
2. Symlink or copy `adapters/antigravity` into `~/.gemini/config/plugins/perf-engineer`.
3. (Optional) Set `PERF_ENGINEER_SKILL_ROOT` if you also want to verify an external pinned `web-quality-skills` checkout; otherwise Perf Engineer uses its built-in First-Screen Diagnostic SOP out of the box.
