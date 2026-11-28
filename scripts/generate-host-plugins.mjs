#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..");

function sha256(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** 从单一合约源加载 Agent Definition，避免任何宿主手写分叉版本。 */
export async function loadAgentDefinitionSource(repoRoot = REPO_ROOT) {
  const manifestPath = join(repoRoot, "packages/contracts/agent-definition/manifest.json");
  const instructionsPath = join(repoRoot, "packages/contracts/agent-definition/instructions.md");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const instructions = (await readFile(instructionsPath, "utf8")).trim();
  return { manifest, instructions };
}

function renderWorkflowRunbook(definitionVersion) {
  return `<!-- Generated from Perf Engineer Agent Definition v${definitionVersion}. Do not edit by hand; run npm run generate:plugins. -->

## Diagnostic Workflow (MCP-First, Strictly Read-Only)

1. Collect and confirm the three minimum user inputs: target URL, local repository path, and whether login is required.
2. Call \`perf_create_run\` with \`request: { requestedUrl, repositoryPath, loginRequired }\`. Follow the \`nextActions\` returned by Core.
3. Call \`perf_confirm_scenario\` with \`runId\` and \`expectedRevision\`.
4. If login is required (\`WAITING_FOR_LOGIN\`):
   - Call \`perf_begin_login\`. Core opens a visible browser window with an isolated \`0o700\` profile.
   - Ask the user to complete login manually and confirm; never inspect or request cookies, storage values, or credentials.
   - Call \`perf_confirm_login\` once the user confirms.
5. Call \`perf_start_measurement\`. Measurement runs asynchronously; poll \`perf_get_operation\` until \`COMPLETED\` (or cancel via \`perf_cancel_operation\`).
6. Call \`perf_claim_source_phase\` to obtain a Core-issued single-use \`phaseExecutionId\` lease, compact issue packets, playbook summary, and Lighthouse 12 diagnostics.
   - Call \`perf_get_sop\` to read the built-in First-Screen Diagnostic SOP Playbook, then use \`perf_get_evidence\` (\`top-assets\`, \`image-audit\`, \`script-and-third-party\`, \`network-waterfall\`, \`resource-headers\`, \`lcp-breakdown\`) and \`perf_read_anchor\` to fetch exact read-only line snippets with SHA-256 \`fileDigest\`.
   - Compare live served assets vs local repository to determine \`versionParity\`, walk through every SOP dimension across BOTH live runtime and local source, fill \`sopChecklist\`, and call \`perf_submit_claims\` with the \`phaseExecutionId\` lease.
7. Call \`perf_claim_task_phase\` to obtain a task-planning \`phaseExecutionId\` lease and compact Claim Gate decisions.
   - Emit \`code-execution\`, \`ops-action\`, \`deploy-action\`, or \`investigation\` tasks in clear \`executionOrder\`.
   - Call \`perf_submit_tasks\` with the \`phaseExecutionId\` lease.
8. Call \`perf_compile_artifacts\` to run Report Quality Gate and publish \`report.md\`, \`perf-tasks.md\`, and \`evidence/\` outside the diagnosed repository.
9. Stop after publishing artifacts and report their paths. Never modify repository files, run git/shell/build/install/deploy commands, or claim performance improved without a separate comparable retest.
`;
}

function renderReadOnlyRules(definitionVersion) {
  return `<!-- Generated from Perf Engineer Agent Definition v${definitionVersion}. Do not edit by hand; run npm run generate:plugins. -->

# Perf Engineer Read-Only Diagnostic Rules

When running a Perf Engineer diagnostic workflow:

- Operate strictly in read-only mode on the diagnosed repository.
- Never write, edit, create, or delete files inside the diagnosed repository.
- Never run shell commands, build/test commands, Git operations, dependency installs, deployments, or patch applications against the diagnosed repository.
- Never inspect, log, or request browser cookies, localStorage/sessionStorage values, passwords, or auth tokens.
- Always obtain a Core-issued \`phaseExecutionId\` lease before submitting source claims or task proposals.
- Never claim a performance improvement during an initial diagnostic run; only a separate comparable retest run can establish improvement.
`;
}

function renderAntigravityGuardScript(definitionVersion) {
  return `#!/usr/bin/env node
// Generated from Perf Engineer Agent Definition v${definitionVersion}. Do not edit by hand; run npm run generate:plugins.
import { existsSync, mkdirSync, readFileSync, realpathSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content"
]);
const SHELL_TOOLS = new Set(["run_command"]);

function resolveSafe(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    try {
      const parentReal = realpathSync(dirname(targetPath));
      return join(parentReal, targetPath.split(/[\\\\/]/).pop() ?? "");
    } catch {
      return resolve(targetPath);
    }
  }
}

function isInside(parent, candidate) {
  const rel = relative(resolveSafe(parent), resolveSafe(candidate));
  return rel === "" || (!rel.startsWith("..") && !rel.includes(".."));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function readActiveRuns(stateDir) {
  const activeFile = join(stateDir, "active-runs.json");
  if (!existsSync(activeFile)) return [];
  try {
    const parsed = JSON.parse(readFileSync(activeFile, "utf8"));
    const now = Date.now();
    return (Array.isArray(parsed.runs) ? parsed.runs : []).filter(
      (entry) => entry && typeof entry.repositoryPath === "string" && Date.parse(entry.expiresAt) > now && isProcessAlive(entry.pid)
    );
  } catch {
    return [];
  }
}

function recordViolation(stateDir, runId, violation) {
  try {
    const dir = join(stateDir, "violations");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, \`\${runId}.jsonl\`), \`\${JSON.stringify(violation)}\\n\`, { mode: 0o600 });
  } catch {
    // 违规记录失败不放行拦截决策。
  }
}

function extractTargetPaths(args) {
  if (!args || typeof args !== "object") return [];
  const candidates = [];
  for (const key of ["Path", "TargetFile", "path", "filePath", "FilePath"]) {
    if (typeof args[key] === "string" && args[key].trim()) {
      candidates.push(args[key]);
    }
  }
  return candidates;
}

let rawInput = "";
for await (const chunk of process.stdin) {
  rawInput += chunk.toString("utf8");
}

let payload = {};
try {
  payload = rawInput.trim() ? JSON.parse(rawInput) : {};
} catch {
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
  process.exit(0);
}

const stateDir = process.env.PERF_ENGINEER_STATE_DIR || join(homedir(), ".perf-engineer");
const activeRuns = readActiveRuns(stateDir);
if (activeRuns.length === 0) {
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
  process.exit(0);
}

const toolName = String(payload?.toolCall?.name || "");
const toolArgs = payload?.toolCall?.args || {};
const workspacePaths = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
const cwd = typeof payload?.cwd === "string" ? payload.cwd : "";

if (WRITE_TOOLS.has(toolName)) {
  const targetPaths = extractTargetPaths(toolArgs);
  for (const run of activeRuns) {
    const hit = targetPaths.some((target) => isInside(run.repositoryPath, target));
    if (hit) {
      const reason = \`Perf Engineer diagnostic run \${run.runId} is strictly read-only; blocked \${toolName} inside diagnosed repository.\`;
      recordViolation(stateDir, run.runId, {
        timestamp: new Date().toISOString(),
        toolName,
        category: "repository.write",
        reason,
        blocked: true
      });
      process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\\n");
      process.exit(0);
    }
  }
}

if (SHELL_TOOLS.has(toolName)) {
  const scopes = [cwd, ...workspacePaths].filter((p) => typeof p === "string" && p.trim());
  for (const run of activeRuns) {
    const hit = scopes.some((scope) => isInside(run.repositoryPath, scope) || isInside(scope, run.repositoryPath));
    if (hit) {
      const reason = \`Perf Engineer diagnostic run \${run.runId} prohibits shell/git/build commands on the diagnosed repository.\`;
      recordViolation(stateDir, run.runId, {
        timestamp: new Date().toISOString(),
        toolName,
        category: "shell",
        reason,
        blocked: true
      });
      process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\\n");
      process.exit(0);
    }
  }
}

process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
`;
}

function renderAntigravityMcpWrapper(definitionVersion) {
  return `#!/usr/bin/env node
// Generated from Perf Engineer Agent Definition v${definitionVersion}. Do not edit by hand; run npm run generate:plugins.
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.PERF_ENGINEER_ROOT
  ? resolve(process.env.PERF_ENGINEER_ROOT)
  : resolve(__dirname, "../../..");
const cliPath = resolve(repoRoot, "packages/mcp-server/dist/cli.js");
await import(pathToFileURL(cliPath).href);
`;
}

function addManifest(hostDir, filesMap, definitionVersion, protocolVersion) {
  const entries = {};
  for (const [relPath, content] of Object.entries(filesMap)) {
    entries[relPath] = sha256(content);
  }
  const manifest = stableJson({
    agentDefinitionVersion: definitionVersion,
    protocolVersion,
    files: entries
  });
  return {
    ...filesMap,
    [`${hostDir}/generated-manifest.json`]: manifest
  };
}

/** 在内存中生成全部宿主插件产物映射（相对路径 -> 文件内容）。 */
export async function renderAllHostBundles(repoRoot = REPO_ROOT) {
  const { manifest, instructions } = await loadAgentDefinitionSource(repoRoot);
  const version = manifest.definitionVersion;
  const protocolVersion = manifest.protocolRange.minimum;
  const workflow = renderWorkflowRunbook(version);
  const rules = renderReadOnlyRules(version);

  // 1. Antigravity 完整插件包
  const antigravityHostCaps = JSON.stringify({
    hostName: "antigravity",
    preToolUseHook: true,
    readOnlyRules: true
  });
  const antigravityRaw = {
    "adapters/antigravity/plugin.json": stableJson({
      name: "perf-engineer",
      displayName: "Perf Engineer",
      description: "Evidence-gated web performance diagnosis: collect real Lighthouse evidence via MCP, map bottlenecks to source code read-only, and compile verifiable report.md and perf-tasks.md.",
      version,
      suggestedPrompts: [
        "Diagnose performance for https://example.com using local repo /path/to/repo (login not required)",
        "Run an authenticated performance diagnosis with visible login and produce report.md and perf-tasks.md",
        "Compare a retest run against baseline run_xxx to check whether Core Web Vitals improved"
      ]
    }),
    "adapters/antigravity/mcp_config.json": stableJson({
      mcpServers: {
        core: {
          command: "node",
          args: ["./bin/perf-engineer-mcp.mjs"],
          env: {
            PERF_ENGINEER_HOST_CAPABILITIES: antigravityHostCaps
          }
        }
      }
    }),
    "adapters/antigravity/bin/perf-engineer-mcp.mjs": renderAntigravityMcpWrapper(version),
    "adapters/antigravity/agents/perf-engineer.md": `---
name: perf-engineer
description: Single read-only performance diagnosis and task-planning agent backed by Perf Engineer Core MCP gates.
---

<!-- Generated from Perf Engineer Agent Definition v${version}. Do not edit by hand; run npm run generate:plugins. -->

${instructions}

${workflow}`,
    "adapters/antigravity/skills/perf-diagnose/SKILL.md": `---
name: perf-diagnose
description: Run an evidence-gated, read-only web performance diagnosis via Perf Engineer MCP tools and produce report.md and perf-tasks.md.
---

<!-- Generated from Perf Engineer Agent Definition v${version}. Do not edit by hand; run npm run generate:plugins. -->

# Perf Engineer Diagnosis

${instructions}

${workflow}`,
    "adapters/antigravity/rules/AGENTS.md": rules,
    "adapters/antigravity/hooks.json": stableJson({
      "perf-engineer-readonly-guard": {
        PreToolUse: [
          {
            matcher: "write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|run_command",
            hooks: [
              {
                type: "command",
                command: "node ./hooks/readonly-guard.mjs",
                timeout: 10
              }
            ]
          }
        ]
      }
    }),
    "adapters/antigravity/hooks/readonly-guard.mjs": renderAntigravityGuardScript(version),
    "adapters/antigravity/README.md": `<!-- Generated from Perf Engineer Agent Definition v${version}. Do not edit by hand; run npm run generate:plugins. -->

# Perf Engineer Antigravity Plugin

Evidence-gated, strictly read-only web performance diagnosis plugin for Antigravity.

## Protection Level

- \`tool-surface-rules-and-hooks\`: Core MCP exposes only read-only \`perf_*\` tools, \`rules/AGENTS.md\` states read-only constraints, and \`hooks.json\` (\`PreToolUse\`) blocks file edits and shell commands targeting any repository with an active diagnostic run.

## Local Installation

1. Build the workspace: \`npm run build\`
2. Symlink or copy \`adapters/antigravity\` into \`~/.gemini/config/plugins/perf-engineer\`.
3. (Optional) Set \`PERF_ENGINEER_SKILL_ROOT\` if you also want to verify an external pinned \`web-quality-skills\` checkout; otherwise Perf Engineer uses its built-in First-Screen Diagnostic SOP out of the box.
`
  };
  const antigravityFiles = addManifest("adapters/antigravity", antigravityRaw, version, protocolVersion);

  // 2. Codex 打包清单
  const codexCaps = JSON.stringify({ hostName: "codex", preToolUseHook: false, readOnlyRules: true });
  const codexRaw = {
    "adapters/codex/bundle/mcp-config.json": stableJson({
      mcpServers: {
        "perf-engineer": {
          command: "node",
          args: ["packages/mcp-server/dist/cli.js"],
          env: { PERF_ENGINEER_HOST_CAPABILITIES: codexCaps }
        }
      }
    }),
    "adapters/codex/bundle/AGENTS.md": `${rules}\n${instructions}\n`,
    "adapters/codex/bundle/skills/perf-diagnose/SKILL.md": `---
name: perf-diagnose
description: Run an evidence-gated, read-only web performance diagnosis via Perf Engineer MCP tools.
---

<!-- Generated from Perf Engineer Agent Definition v${version}. Do not edit by hand; run npm run generate:plugins. -->

${instructions}

${workflow}`
  };
  const codexFiles = addManifest("adapters/codex/bundle", codexRaw, version, protocolVersion);

  // 3. Cursor 打包清单
  const cursorCaps = JSON.stringify({ hostName: "cursor", preToolUseHook: false, readOnlyRules: true });
  const cursorRaw = {
    "adapters/cursor/bundle/.cursor/mcp.json": stableJson({
      mcpServers: {
        "perf-engineer": {
          command: "node",
          args: ["packages/mcp-server/dist/cli.js"],
          env: { PERF_ENGINEER_HOST_CAPABILITIES: cursorCaps }
        }
      }
    }),
    "adapters/cursor/bundle/.cursor/rules/perf-engineer.mdc": `---
description: Perf Engineer read-only performance diagnosis workflow and constraints (Agent Definition v${version})
alwaysApply: false
---

${rules}

${instructions}

${workflow}`
  };
  const cursorFiles = addManifest("adapters/cursor/bundle", cursorRaw, version, protocolVersion);

  // 4. VS Code 打包清单
  const vscodeCaps = JSON.stringify({ hostName: "vscode", preToolUseHook: false, readOnlyRules: false });
  const vscodeRaw = {
    "adapters/vscode/bundle/mcp.json": stableJson({
      servers: {
        "perf-engineer": {
          type: "stdio",
          command: "node",
          args: ["packages/mcp-server/dist/cli.js"],
          env: { PERF_ENGINEER_HOST_CAPABILITIES: vscodeCaps }
        }
      }
    }),
    "adapters/vscode/bundle/README.md": `<!-- Generated from Perf Engineer Agent Definition v${version}. Do not edit by hand; run npm run generate:plugins. -->

# Perf Engineer VS Code MCP Bundle

Configure \`.vscode/mcp.json\` using \`mcp.json\` in this directory. Read-only protection level without host hooks/rules is \`tool-surface-only\` and is disclosed in \`report.md\`.
`
  };
  const vscodeFiles = addManifest("adapters/vscode/bundle", vscodeRaw, version, protocolVersion);

  return {
    ...antigravityFiles,
    ...codexFiles,
    ...cursorFiles,
    ...vscodeFiles
  };
}

export async function generateHostBundles(repoRoot = REPO_ROOT) {
  const files = await renderAllHostBundles(repoRoot);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(repoRoot, relPath);
    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, content, "utf8");
  }
  return Object.keys(files);
}

export async function checkHostBundles(repoRoot = REPO_ROOT) {
  const expected = await renderAllHostBundles(repoRoot);
  const drifted = [];
  for (const [relPath, content] of Object.entries(expected)) {
    const absPath = join(repoRoot, relPath);
    if (!existsSync(absPath)) {
      drifted.push({ path: relPath, reason: "missing" });
      continue;
    }
    const actual = await readFile(absPath, "utf8");
    if (actual !== content) {
      drifted.push({ path: relPath, reason: "content-mismatch" });
    }
  }
  return drifted;
}

const isCli = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const checkOnly = process.argv.includes("--check");
  if (checkOnly) {
    const drifted = await checkHostBundles(REPO_ROOT);
    if (drifted.length > 0) {
      console.error("Host plugin drift detected (run `npm run generate:plugins`):");
      for (const item of drifted) console.error(`  - ${item.path} (${item.reason})`);
      process.exitCode = 1;
    } else {
      console.log("All generated host plugin bundles match Agent Definition.");
    }
  } else {
    const written = await generateHostBundles(REPO_ROOT);
    console.log(`Generated ${written.length} host plugin bundle files.`);
  }
}
