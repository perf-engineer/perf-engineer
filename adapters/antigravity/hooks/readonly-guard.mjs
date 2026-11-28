#!/usr/bin/env node
// Generated from Perf Engineer Agent Definition v2.0.0. Do not edit by hand; run npm run generate:plugins.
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
      return join(parentReal, targetPath.split(/[\\/]/).pop() ?? "");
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
    appendFileSync(join(dir, `${runId}.jsonl`), `${JSON.stringify(violation)}\n`, { mode: 0o600 });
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
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
  process.exit(0);
}

const stateDir = process.env.PERF_ENGINEER_STATE_DIR || join(homedir(), ".perf-engineer");
const activeRuns = readActiveRuns(stateDir);
if (activeRuns.length === 0) {
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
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
      const reason = `Perf Engineer diagnostic run ${run.runId} is strictly read-only; blocked ${toolName} inside diagnosed repository.`;
      recordViolation(stateDir, run.runId, {
        timestamp: new Date().toISOString(),
        toolName,
        category: "repository.write",
        reason,
        blocked: true
      });
      process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
      process.exit(0);
    }
  }
}

if (SHELL_TOOLS.has(toolName)) {
  const scopes = [cwd, ...workspacePaths].filter((p) => typeof p === "string" && p.trim());
  for (const run of activeRuns) {
    const hit = scopes.some((scope) => isInside(run.repositoryPath, scope) || isInside(scope, run.repositoryPath));
    if (hit) {
      const reason = `Perf Engineer diagnostic run ${run.runId} prohibits shell/git/build commands on the diagnosed repository.`;
      recordViolation(stateDir, run.runId, {
        timestamp: new Date().toISOString(),
        toolName,
        category: "shell",
        reason,
        blocked: true
      });
      process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
      process.exit(0);
    }
  }
}

process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
