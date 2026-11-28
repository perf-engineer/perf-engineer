import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createMeasurementId, type HostCapabilities, type ScenarioDefinition } from "@perf-engineer/contracts";
import type { BrowserMeasurement } from "@perf-engineer/browser";
import { CoreRuntime } from "@perf-engineer/core-app";
import type { GuidanceLock } from "@perf-engineer/guidance";
// @ts-expect-error ESM script module without declaration file
import { checkHostBundles, generateHostBundles } from "../../../scripts/generate-host-plugins.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const GUARD_SCRIPT = join(REPO_ROOT, "adapters/antigravity/hooks/readonly-guard.mjs");

const VALID_PLUGIN_JSON_FIELDS = new Set([
  "name",
  "displayName",
  "description",
  "logo",
  "suggestedPrompts",
  "version",
  "author",
  "homepage",
  "repository",
  "disabled"
]);

function invokeGuard(stdinPayload: Record<string, unknown>, stateDir: string): { decision: string; reason?: string } {
  const result = spawnSync(process.execPath, [GUARD_SCRIPT], {
    input: JSON.stringify(stdinPayload),
    encoding: "utf8",
    env: { ...process.env, PERF_ENGINEER_STATE_DIR: stateDir }
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim()) as { decision: string; reason?: string };
}

describe("host plugin packaging and Antigravity PreToolUse readonly guard", () => {
  it("passes drift check on generated bundles and catches hand-edited drift", async () => {
    const repoDrift = await checkHostBundles(REPO_ROOT);
    expect(repoDrift).toEqual([]);

    // 校验 Antigravity plugin.json 仅包含合法顶层字段且 rules/AGENTS.md 不含 frontmatter
    const pluginJson = JSON.parse(await readFile(join(REPO_ROOT, "adapters/antigravity/plugin.json"), "utf8")) as Record<string, unknown>;
    for (const key of Object.keys(pluginJson)) {
      expect(VALID_PLUGIN_JSON_FIELDS.has(key)).toBe(true);
    }
    expect(Array.isArray(pluginJson.suggestedPrompts)).toBe(true);
    expect((pluginJson.suggestedPrompts as unknown[]).length).toBeLessThanOrEqual(3);

    const rulesText = await readFile(join(REPO_ROOT, "adapters/antigravity/rules/AGENTS.md"), "utf8");
    expect(rulesText.startsWith("---")).toBe(false);

    // 在临时副本中手工篡改产物，验证漂移检测能精准报错
    const tempRoot = await mkdtemp(join(tmpdir(), "perf-plugin-drift-"));
    try {
      await mkdir(join(tempRoot, "packages/contracts/agent-definition"), { recursive: true });
      await cp(join(REPO_ROOT, "packages/contracts/agent-definition"), join(tempRoot, "packages/contracts/agent-definition"), { recursive: true });
      await generateHostBundles(tempRoot);
      expect(await checkHostBundles(tempRoot)).toEqual([]);

      await writeFile(join(tempRoot, "adapters/antigravity/rules/AGENTS.md"), "hand-edited drift\n", "utf8");
      const drifted = await checkHostBundles(tempRoot);
      expect(drifted.some((item: { path: string }) => item.path === "adapters/antigravity/rules/AGENTS.md")).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("blocks writes/symlinks/shell only inside active diagnosed repos, allows unrelated work, and surfaces hook violations in report.md", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "perf-hook-guard-"));
    const stateDir = join(tempRoot, "state");
    const repoDir = join(tempRoot, "diagnosed-repo");
    const otherDir = join(tempRoot, "other-repo");
    const outsideLink = join(tempRoot, "sneaky-link.ts");
    const skillRoot = join(tempRoot, "skills");
    const dataDir = join(tempRoot, "data");
    const outDir = join(tempRoot, "out");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(otherDir, { recursive: true });
    await mkdir(join(skillRoot, "skills/performance"), { recursive: true });
    await mkdir(join(skillRoot, "skills/core-web-vitals"), { recursive: true });
    await writeFile(join(repoDir, "src/app.ts"), "export const x = 1;\n");
    await symlink(join(repoDir, "src/app.ts"), outsideLink);

    const perfSkill = "# Perf\n";
    const cwvSkill = "# CWV\n";
    await writeFile(join(skillRoot, "skills/performance/SKILL.md"), perfSkill);
    await writeFile(join(skillRoot, "skills/core-web-vitals/SKILL.md"), cwvSkill);
    const guidanceLock: GuidanceLock = {
      provider: "test/skills",
      repository: "https://example.com/skills.git",
      revision: "rev-hook",
      skills: [
        { name: "performance", path: "skills/performance/SKILL.md", sha256: createHash("sha256").update(perfSkill).digest("hex") },
        { name: "core-web-vitals", path: "skills/core-web-vitals/SKILL.md", sha256: createHash("sha256").update(cwvSkill).digest("hex") }
      ]
    };

    try {
      // 1. 无活跃诊断运行时放行正常编辑
      const allowIdle = invokeGuard({
        hookEventName: "PreToolUse",
        toolCall: { id: "t0", name: "write_file", args: { Path: join(repoDir, "src/app.ts") } },
        cwd: repoDir,
        workspacePaths: [repoDir]
      }, stateDir);
      expect(allowIdle.decision).toBe("allow");

      // 2. 启动诊断运行 -> active-runs.json 登记
      const runtime = new CoreRuntime({
        dataDirectory: dataDir,
        stateDirectory: stateDir,
        skillRoot,
        guidanceLock,
        scenarioDefaults: {
          device: { id: "desktop", userAgent: "test", mobile: false },
          viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
          network: { id: "4g", downloadKbps: 1600, uploadKbps: 750, latencyMs: 150 },
          cpuSlowdownMultiplier: 4,
          cachePolicy: "cold",
          locale: "zh-CN",
          browserVersion: "test",
          lighthouseVersion: "12.6.0"
        },
        successfulSampleTarget: 1,
        collector: async (scenario: ScenarioDefinition): Promise<BrowserMeasurement> => ({
          measurementId: createMeasurementId(),
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          finalUrl: scenario.requestedUrl,
          lhr: {},
          trace: null,
          network: [],
          metrics: { fcpMs: 1200 },
          rawReport: "{}"
        })
      });

      try {
        const capabilities: HostCapabilities = {
          agentExecution: true, agentPhaseExecution: true, toolInvocation: true, structuredResults: true,
          controlledSourceRead: true, browserCollection: true, visibleLoginBrowser: true, progressEvents: true,
          cancellation: true, artifactOutput: true, preToolUseHook: true, readOnlyRules: true,
          capabilitiesVersion: "2.0.0", hostName: "antigravity", clientInfo: { name: "antigravity", version: "2.0.0" }
        };
        const created = await runtime.negotiateCapabilities({
          request: { requestedUrl: "https://example.com/", repositoryPath: repoDir, loginRequired: false },
          capabilities
        });

        // 命中活跃诊断仓库的写入 -> deny
        const deniedWrite = invokeGuard({
          hookEventName: "PreToolUse",
          toolCall: { id: "t1", name: "write_file", args: { Path: join(repoDir, "src/app.ts") } },
          cwd: repoDir,
          workspacePaths: [repoDir]
        }, stateDir);
        expect(deniedWrite.decision).toBe("deny");

        // 符号链接穿越指向诊断仓库 -> 同样 deny
        const deniedSymlink = invokeGuard({
          hookEventName: "PreToolUse",
          toolCall: { id: "t2", name: "edit_file", args: { Path: outsideLink } },
          cwd: otherDir,
          workspacePaths: [otherDir]
        }, stateDir);
        expect(deniedSymlink.decision).toBe("deny");

        // 在诊断仓库中执行 shell -> deny
        const deniedShell = invokeGuard({
          hookEventName: "PreToolUse",
          toolCall: { id: "t3", name: "run_command", args: { CommandLine: "git status" } },
          cwd: repoDir,
          workspacePaths: [repoDir]
        }, stateDir);
        expect(deniedShell.decision).toBe("deny");

        // 无关仓库写入 -> allow
        const allowedOther = invokeGuard({
          hookEventName: "PreToolUse",
          toolCall: { id: "t4", name: "write_file", args: { Path: join(otherDir, "notes.md") } },
          cwd: otherDir,
          workspacePaths: [otherDir]
        }, stateDir);
        expect(allowedOther.decision).toBe("allow");

        // 走完最小流程并编译报告，确认 hook 写入的 3 条违规被 Core 同步进 report.md
        const confirmed = await runtime.confirmScenario({ runId: created.runId, expectedRevision: created.revision });
        const started = await runtime.startMeasurement({ runId: created.runId, expectedRevision: confirmed.revision });
        await runtime.waitForOperation(started.data!.operationId);
        const afterMeasure = await runtime.getRun({ runId: created.runId }) as { revision: number };
        const sourceLease = await runtime.getSourceAnalysisPhaseRequest({ runId: created.runId });
        const submittedClaims = await runtime.submitSourceClaims({
          runId: created.runId,
          expectedRevision: afterMeasure.revision,
          phaseExecutionId: sourceLease.phaseExecutionId,
          sourceAnalysis: {
            coverage: {
              repositoryRoot: repoDir, projectTypeCandidates: ["ts"], packageFiles: [], buildConfigFiles: [],
              entryFiles: [], routeOrPageFiles: [], assetDirectories: [], styleFiles: [], deploymentConfigFiles: [],
              searchedPatterns: ["app.ts"], searchedButRejected: [], limitations: []
            },
            issueAnalyses: [],
            claims: [],
            unknowns: []
          }
        });
        const taskLease = await runtime.getTaskPlanningPhaseRequest({ runId: created.runId });
        const submittedTasks = await runtime.submitTaskProposals({
          runId: created.runId,
          expectedRevision: submittedClaims.revision,
          phaseExecutionId: taskLease.phaseExecutionId,
          tasks: []
        });
        await runtime.compileArtifacts({ runId: created.runId, expectedRevision: submittedTasks.revision, outputDirectory: outDir });
        const report = await readFile(join(outDir, "report.md"), "utf8");
        expect(report).toContain("Total policy violations recorded: 3 (3 blocked)");
        expect(report).toContain("write_file");
        expect(report).toContain("edit_file");
        expect(report).toContain("run_command");

        // 运行结束后 active-runs.json 清理 -> 恢复放行
        const allowAfterDone = invokeGuard({
          hookEventName: "PreToolUse",
          toolCall: { id: "t5", name: "write_file", args: { Path: join(repoDir, "src/app.ts") } },
          cwd: repoDir,
          workspacePaths: [repoDir]
        }, stateDir);
        expect(allowAfterDone.decision).toBe("allow");
      } finally {
        await runtime.close();
      }

      // 3. 过期或死进程条目自动放行
      await mkdir(stateDir, { recursive: true });
      await writeFile(join(stateDir, "active-runs.json"), JSON.stringify({
        runs: [
          { runId: "run_expired", repositoryPath: repoDir, pid: process.pid, expiresAt: new Date(Date.now() - 10_000).toISOString() },
          { runId: "run_deadpid", repositoryPath: repoDir, pid: 99999999, expiresAt: new Date(Date.now() + 60_000).toISOString() }
        ]
      }));
      const allowStale = invokeGuard({
        hookEventName: "PreToolUse",
        toolCall: { id: "t6", name: "write_file", args: { Path: join(repoDir, "src/app.ts") } },
        cwd: repoDir,
        workspacePaths: [repoDir]
      }, stateDir);
      expect(allowStale.decision).toBe("allow");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
