import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createClaimId,
  createMeasurementId,
  createTaskId,
  type HostCapabilities,
  type RunId,
  type ScenarioDefinition
} from "@perf-engineer/contracts";
import type { BrowserMeasurement, VisibleLoginHost } from "@perf-engineer/browser";
import type { GuidanceLock } from "@perf-engineer/guidance";
import { CoreRuntime, dispatchCoreCommand } from "./index.js";

const baseCapabilities: HostCapabilities = {
  agentExecution: true,
  agentPhaseExecution: true,
  toolInvocation: true,
  structuredResults: true,
  controlledSourceRead: true,
  browserCollection: true,
  visibleLoginBrowser: true,
  progressEvents: true,
  cancellation: true,
  artifactOutput: true,
  preToolUseHook: true,
  readOnlyRules: true,
  capabilitiesVersion: "2.0.0",
  hostName: "antigravity",
  hostVersion: "2.0.0",
  clientInfo: { name: "antigravity", version: "2.0.0" }
};

const scenarioDefaults = {
  device: { id: "desktop", userAgent: "perf-test", mobile: false },
  viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  network: { id: "4g", downloadKbps: 1600, uploadKbps: 750, latencyMs: 150 },
  cpuSlowdownMultiplier: 4,
  cachePolicy: "cold" as const,
  locale: "zh-CN",
  browserVersion: "test-chrome",
  lighthouseVersion: "12.6.0"
};

async function createTestEnv() {
  const root = await mkdtemp(join(tmpdir(), "perf-core-runtime-"));
  const repoDir = join(root, "repo");
  const skillRoot = join(root, "skills");
  const dataDir = join(root, "data");
  const outDir = join(root, "out");
  await mkdir(join(repoDir, "src"), { recursive: true });
  await mkdir(join(skillRoot, "skills/performance"), { recursive: true });
  await mkdir(join(skillRoot, "skills/core-web-vitals"), { recursive: true });
  const appFile = join(repoDir, "src/index.html");
  const appContent = '<link rel="stylesheet" href="/app.css">\n<script src="/app.js"></script>\n';
  await writeFile(appFile, appContent);
  const perfSkill = "# Performance Skill\nAdvisory guidance only.\n";
  const cwvSkill = "# CWV Skill\nAdvisory guidance only.\n";
  await writeFile(join(skillRoot, "skills/performance/SKILL.md"), perfSkill);
  await writeFile(join(skillRoot, "skills/core-web-vitals/SKILL.md"), cwvSkill);
  const guidanceLock: GuidanceLock = {
    provider: "test/web-quality-skills",
    repository: "https://example.com/skills.git",
    revision: "rev-test",
    skills: [
      { name: "performance", path: "skills/performance/SKILL.md", sha256: createHash("sha256").update(perfSkill).digest("hex") },
      { name: "core-web-vitals", path: "skills/core-web-vitals/SKILL.md", sha256: createHash("sha256").update(cwvSkill).digest("hex") }
    ]
  };
  const appDigest = createHash("sha256").update(appContent).digest("hex");
  return { root, repoDir, skillRoot, dataDir, outDir, appFile, appDigest, guidanceLock };
}

function fakeMeasurement(scenario: ScenarioDefinition): BrowserMeasurement {
  return {
    measurementId: createMeasurementId(),
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    finalUrl: scenario.requestedUrl,
    lhr: {
      audits: {
        "server-response-time": { numericValue: 200 },
        "long-tasks": { details: { items: [{ url: "https://example.com/app.js", duration: 180 }] } }
      }
    },
    trace: { hugeTraceMarker: "RAW_TRACE_SHOULD_NOT_INLINE" },
    screenshot: "data:image/png;base64,HUGE_SCREENSHOT_SHOULD_NOT_INLINE",
    network: [
      {
        requestId: "r1",
        url: "https://example.com/",
        method: "GET",
        initiator: "network-requests:document",
        status: 200,
        transferSize: 12000,
        startedAt: 0,
        completedAt: 0.2,
        requestHeaders: {},
        responseHeaders: { "content-type": "text/html" }
      },
      {
        requestId: "r2",
        url: "https://example.com/app.css",
        method: "GET",
        initiator: "network-requests:stylesheet",
        status: 200,
        transferSize: 45000,
        startedAt: 0.2,
        completedAt: 0.7,
        requestHeaders: {},
        responseHeaders: { "content-type": "text/css" }
      },
      {
        requestId: "r3",
        url: "https://example.com/app.js",
        method: "GET",
        initiator: "network-requests:script",
        status: 200,
        transferSize: 220000,
        startedAt: 0.2,
        completedAt: 1.1,
        requestHeaders: {},
        responseHeaders: { "content-type": "application/javascript" }
      }
    ],
    metrics: { fcpMs: 3200 },
    rawReport: JSON.stringify({ rawLighthouseMarker: "RAW_LHR_SHOULD_NOT_INLINE" })
  };
}

describe("CoreRuntime MCP-first leases, async measurement, projections, and visible login", () => {
  it("enforces Core-issued phase leases, rejects malformed without consuming, supports projections, and downgrades fixture mode", async () => {
    const env = await createTestEnv();
    const progressUpdates: number[] = [];
    const runtime = new CoreRuntime({
      dataDirectory: env.dataDir,
      skillRoot: env.skillRoot,
      guidanceLock: env.guidanceLock,
      scenarioDefaults,
      successfulSampleTarget: 2,
      collector: async (scenario) => fakeMeasurement(scenario),
      onOperationProgress: (ev) => { progressUpdates.push(ev.progress); }
    });
    try {
      const created = await runtime.negotiateCapabilities({
        request: { requestedUrl: "https://example.com/", repositoryPath: env.repoDir, loginRequired: false, runMode: "fixture" },
        capabilities: baseCapabilities
      });
      expect(created.data?.runnable).toBe(true);
      expect(created.nextActions?.[0]?.tool).toBe("perf_confirm_scenario");

      const confirmed = await runtime.confirmScenario({ runId: created.runId, expectedRevision: created.revision });
      expect(confirmed.nextActions?.[0]?.tool).toBe("perf_start_measurement");

      const started = await runtime.startMeasurement({ runId: created.runId, expectedRevision: confirmed.revision });
      expect(started.status).toBe("MEASURING");
      expect(started.data?.operationStatus).toBe("RUNNING");
      expect(started.nextActions?.[0]?.tool).toBe("perf_get_operation");

      const doneOp = await runtime.waitForOperation(started.data!.operationId);
      expect(doneOp?.status).toBe("COMPLETED");
      expect(progressUpdates.length).toBeGreaterThanOrEqual(2);

      const runAfterMeasure = await runtime.getRun({ runId: created.runId }) as { status: string; revision: number; nextActions: Array<{ tool: string }> };
      expect(runAfterMeasure.status).toBe("EVIDENCE_READY");
      expect(runAfterMeasure.nextActions[0]?.tool).toBe("perf_claim_source_phase");

      // 领取阶段租约：响应不得内联原始 LHR/trace/screenshot，且二次领取作废旧租约。
      const firstLease = await runtime.getSourceAnalysisPhaseRequest({ runId: created.runId });
      const serialized = JSON.stringify(firstLease);
      expect(serialized).not.toContain("RAW_LHR_SHOULD_NOT_INLINE");
      expect(serialized).not.toContain("RAW_TRACE_SHOULD_NOT_INLINE");
      expect(serialized).not.toContain("HUGE_SCREENSHOT_SHOULD_NOT_INLINE");

      const secondLease = await runtime.getSourceAnalysisPhaseRequest({ runId: created.runId });
      expect(secondLease.phaseExecutionId).not.toBe(firstLease.phaseExecutionId);

      // 分页证据投影与跨运行隔离校验
      const evidenceId = secondLease.evidenceRefs![0]!.evidenceId;
      const page1 = await runtime.getEvidenceProjection({ runId: created.runId, evidenceId, projectionKind: "network-requests", limit: 2 });
      expect(page1.items).toHaveLength(2);
      expect(page1.truncated).toBe(true);
      expect(page1.nextCursor).toBe("2");
      const page2 = await runtime.getEvidenceProjection({ runId: created.runId, evidenceId, projectionKind: "network-requests", cursor: page1.nextCursor!, limit: 2 });
      expect(page2.items).toHaveLength(1);
      expect(page2.truncated).toBe(false);
      await expect(runtime.getEvidenceProjection({ runId: created.runId, evidenceId: "evd_foreign", projectionKind: "network-requests" })).rejects.toThrow(/does not belong/);

      // 伪造租约或被作废的旧租约都必须被拒收
      const issueEvidenceId = ((secondLease.input as { issuePackets: Array<{ issue: { evidenceIds: string[] } }> }).issuePackets[0]!.issue.evidenceIds[0])!;
      const claimId = createClaimId();
      const validSourceAnalysis = {
        coverage: {
          repositoryRoot: env.repoDir,
          projectTypeCandidates: ["static-html"],
          packageFiles: [],
          buildConfigFiles: [],
          entryFiles: [{ path: env.appFile, startLine: 1, endLine: 2, snippet: '<link rel="stylesheet" href="/app.css">', fileDigest: env.appDigest, role: "entry" as const }],
          routeOrPageFiles: [{ path: env.appFile, startLine: 1, endLine: 2, snippet: '<link rel="stylesheet" href="/app.css">', fileDigest: env.appDigest, role: "route" as const }],
          assetDirectories: [],
          styleFiles: [],
          deploymentConfigFiles: [],
          searchedPatterns: ["app.css", "app.js"],
          searchedButRejected: [{ path: join(env.repoDir, "README.md"), reason: "Not served" }],
          limitations: []
        },
        issueAnalyses: [{ issueId: "issue_fcpMs", outcome: "verified" as const, summary: "Blocking stylesheet delays FCP", claimIds: [claimId], evidenceIds: [issueEvidenceId as never], unknowns: [] }],
        claims: [{
          claimId,
          revision: 0,
          issueId: "issue_fcpMs",
          statement: "Blocking stylesheet /app.css delays FCP",
          sourceRole: "asset" as const,
          whyThisFile: "Entry HTML loads render-blocking /app.css directly.",
          runtimeUrls: ["https://example.com/app.css"],
          initiatorChain: ["document -> /app.css"],
          buildOutputMapping: ["src/index.html -> /"],
          searchedAlternatives: [{ path: join(env.repoDir, "README.md"), reason: "Unrelated" }],
          confidence: "high" as const,
          locations: [{ path: env.appFile, startLine: 1, endLine: 1, snippet: '<link rel="stylesheet" href="/app.css">', fileDigest: env.appDigest }],
          runtimeEvidenceIds: [issueEvidenceId as never],
          mappingEvidence: [{ kind: "url" as const, runtimeEvidenceId: issueEvidenceId as never, description: "Matches /app.css render-blocking request" }],
          supportingEvidence: [{ evidenceId: issueEvidenceId as never, description: "Render-blocking stylesheet observed on document load" }],
          counterEvidence: [],
          alternatives: [],
          unknowns: [],
          preserveBehaviors: ["Keep initial styling"],
          suggestedChecks: [{ kind: "screenshot" as const, description: "Verify no FOUC" }]
        }],
        unknowns: []
      };

      await expect(runtime.submitSourceClaims({
        runId: created.runId,
        expectedRevision: runAfterMeasure.revision,
        phaseExecutionId: "phase_forged_by_script",
        sourceAnalysis: validSourceAnalysis
      })).rejects.toThrow(/Unknown phase lease/);

      await expect(runtime.submitSourceClaims({
        runId: created.runId,
        expectedRevision: runAfterMeasure.revision,
        phaseExecutionId: firstLease.phaseExecutionId,
        sourceAnalysis: validSourceAnalysis
      })).rejects.toThrow(/CANCELLED/);

      // 非结构化输出必须被拒收，且保持 secondLease 仍处于未消费状态
      await expect(runtime.submitSourceClaims({
        runId: created.runId,
        expectedRevision: runAfterMeasure.revision,
        phaseExecutionId: secondLease.phaseExecutionId,
        sourceAnalysis: "just prose" as never
      })).rejects.toThrow(/SourceAnalysisResult must be an object/);

      // 同一个 secondLease 在合法提交时仍然可用，且只允许消费一次
      const submittedClaims = await runtime.submitSourceClaims({
        runId: created.runId,
        expectedRevision: runAfterMeasure.revision,
        phaseExecutionId: secondLease.phaseExecutionId,
        sourceAnalysis: validSourceAnalysis
      });
      expect(submittedClaims.status).toBe("TASK_PLANNING");

      await expect(runtime.submitSourceClaims({
        runId: created.runId,
        expectedRevision: submittedClaims.revision,
        phaseExecutionId: secondLease.phaseExecutionId,
        sourceAnalysis: validSourceAnalysis
      })).rejects.toThrow(/already been consumed/);

      // 记录一条策略违规，并走 task-planning 租约 + compileArtifacts
      await dispatchCoreCommand(runtime, "recordPolicyViolation", {
        runId: created.runId,
        toolName: "write_file",
        category: "repository.write",
        reason: "Blocked by Antigravity PreToolUse hook",
        blocked: true
      });

      const taskLease = await runtime.getTaskPlanningPhaseRequest({ runId: created.runId });
      const taskId = createTaskId();
      const submittedTasks = await runtime.submitTaskProposals({
        runId: created.runId,
        expectedRevision: submittedClaims.revision,
        phaseExecutionId: taskLease.phaseExecutionId,
        tasks: [{
          taskId,
          kind: "execution",
          issueIds: ["issue_fcpMs"],
          claimIds: [claimId],
          evidenceIds: [issueEvidenceId as never],
          priority: "P0",
          priorityRationale: "FCP > 3s",
          title: "Inline critical CSS and defer app.css",
          currentCodeFacts: ["src/index.html loads /app.css synchronously."],
          allowedFiles: [{ path: env.appFile, digest: env.appDigest }],
          prohibitedFiles: [],
          requiredChanges: [{ action: "defer stylesheet", description: "Preload /app.css non-blocking" }],
          preserveBehaviors: ["Initial visual layout intact"],
          dependencies: [],
          conflicts: [],
          risks: [{ description: "FOUC", mitigation: "Inline above-the-fold styles" }],
          acceptanceChecks: [{ kind: "diff", description: "Only src/index.html changed" }],
          stopConditions: ["Stop if digest differs"],
          rollbackGuidance: ["Revert src/index.html"],
          evidenceLimitations: [],
          repositorySnapshotId: `snapshot_${created.runId}`
        }]
      });
      expect(submittedTasks.status).toBe("TASK_GATING");

      const compiled = await runtime.compileArtifacts({ runId: created.runId, expectedRevision: submittedTasks.revision, outputDirectory: env.outDir });
      expect(compiled.status).toBe("COMPLETED");
      // fixture 模式严禁输出 full-diagnostic-complete
      expect(compiled.data?.diagnosticCompletion).toBe("fixture-validation");
      expect(compiled.data?.policyViolationCount).toBe(1);
    } finally {
      await runtime.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });

  it("cancels in-flight async measurement via AbortSignal and recovers interrupted operations after restart", async () => {
    const env = await createTestEnv();
    let releaseFirstSample: (() => void) | undefined;
    const runtime1 = new CoreRuntime({
      dataDirectory: env.dataDir,
      skillRoot: env.skillRoot,
      guidanceLock: env.guidanceLock,
      scenarioDefaults,
      instanceId: "inst_one",
      successfulSampleTarget: 2,
      collector: async (scenario, { signal }) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000);
          releaseFirstSample = () => { clearTimeout(timer); resolve(); };
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
        return fakeMeasurement(scenario);
      }
    });

    try {
      // 场景 A：中途取消异步测量
      const runA = await runtime1.negotiateCapabilities({
        request: { requestedUrl: "https://example.com/", repositoryPath: env.repoDir, loginRequired: false },
        capabilities: baseCapabilities
      });
      const confA = await runtime1.confirmScenario({ runId: runA.runId, expectedRevision: runA.revision });
      const startA = await runtime1.startMeasurement({ runId: runA.runId, expectedRevision: confA.revision });
      const cancelled = await runtime1.cancelOperation({ operationId: startA.data!.operationId }) as { status: string; runStatus: string };
      expect(cancelled.status).toBe("CANCELLED");
      expect(cancelled.runStatus).toBe("CANCELLED");

      // 场景 B：模拟进程崩溃重启后发现孤儿 RUNNING 操作 -> 转为 INTERRUPTED 并回退至 SCENARIO_READY
      const runB = await runtime1.negotiateCapabilities({
        request: { requestedUrl: "https://example.com/", repositoryPath: env.repoDir, loginRequired: false },
        capabilities: baseCapabilities
      });
      const confB = await runtime1.confirmScenario({ runId: runB.runId, expectedRevision: runB.revision });
      const startB = await runtime1.startMeasurement({ runId: runB.runId, expectedRevision: confB.revision });
      const opIdB = startB.data!.operationId;
      // 模拟不优雅关闭：直接打开第二个 instanceId 不同的 CoreRuntime 查询同一个 DB
      const runtime2 = new CoreRuntime({
        dataDirectory: env.dataDir,
        skillRoot: env.skillRoot,
        guidanceLock: env.guidanceLock,
        scenarioDefaults,
        instanceId: "inst_two",
        successfulSampleTarget: 1,
        collector: async (scenario) => fakeMeasurement(scenario)
      });
      try {
        const recoveredOp = await runtime2.getOperation({ operationId: opIdB }) as { status: string; runStatus: string; nextActions: Array<{ tool: string }> };
        expect(recoveredOp.status).toBe("INTERRUPTED");
        expect(recoveredOp.runStatus).toBe("SCENARIO_READY");
        expect(recoveredOp.nextActions[0]?.tool).toBe("perf_start_measurement");
      } finally {
        await runtime2.close();
      }
      if (releaseFirstSample) releaseFirstSample();
    } finally {
      await runtime1.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });

  it("blocks login runs without GUI display and reuses isolated profile directory when visible login succeeds", async () => {
    const env = await createTestEnv();
    // 无图形环境必须阻断
    const headlessRuntime = new CoreRuntime({
      dataDirectory: join(env.dataDir, "headless"),
      skillRoot: env.skillRoot,
      guidanceLock: env.guidanceLock,
      scenarioDefaults,
      checkVisibleBrowser: async () => ({ available: false, reason: "No DISPLAY" })
    });
    try {
      const blocked = await headlessRuntime.negotiateCapabilities({
        request: { requestedUrl: "https://example.com/private", repositoryPath: env.repoDir, loginRequired: true },
        capabilities: baseCapabilities
      });
      expect(blocked.status).toBe("FAILED");
      expect(blocked.data?.missingCapabilities).toContain("visibleLoginBrowser");
    } finally {
      await headlessRuntime.close();
    }

    // 有图形环境：beginLogin 打开可见窗口 -> confirmLogin 关闭窗口释放锁 -> startMeasurement 复用 userDataDir
    let openedProfileDir = "";
    let closedSession = false;
    let collectorUserDataDir = "";
    const fakeLauncher: VisibleLoginHost = {
      async openVisibleLogin(req) {
        openedProfileDir = req.profileDirectory;
      },
      async closeVisibleLogin() {
        closedSession = true;
      }
    };
    const guiRuntime = new CoreRuntime({
      dataDirectory: join(env.dataDir, "gui"),
      skillRoot: env.skillRoot,
      guidanceLock: env.guidanceLock,
      scenarioDefaults,
      successfulSampleTarget: 1,
      checkVisibleBrowser: async () => ({ available: true, chromePath: "/mock/chrome" }),
      visibleLoginLauncher: fakeLauncher,
      collector: async (scenario, { userDataDir }) => {
        collectorUserDataDir = userDataDir ?? "";
        return fakeMeasurement(scenario);
      }
    });
    try {
      const created = await guiRuntime.negotiateCapabilities({
        request: { requestedUrl: "https://example.com/private", repositoryPath: env.repoDir, loginRequired: true },
        capabilities: baseCapabilities
      });
      const confirmed = await guiRuntime.confirmScenario({ runId: created.runId, expectedRevision: created.revision });
      expect(confirmed.status).toBe("WAITING_FOR_LOGIN");

      const loginStarted = await guiRuntime.beginLogin({ runId: created.runId });
      expect(loginStarted.data?.status).toBe("WAITING_FOR_LOGIN");
      expect(JSON.stringify(loginStarted)).not.toContain(openedProfileDir);
      expect(openedProfileDir).toContain("login-profiles");

      const loginConfirmed = await guiRuntime.confirmLogin({ runId: created.runId, expectedRevision: confirmed.revision });
      expect(closedSession).toBe(true);
      expect(loginConfirmed.status).toBe("SCENARIO_READY");

      const measured = await guiRuntime.startMeasurement({ runId: created.runId, expectedRevision: loginConfirmed.revision });
      const op = await guiRuntime.waitForOperation(measured.data!.operationId);
      expect(op?.status).toBe("COMPLETED");
      expect(collectorUserDataDir).toBe(openedProfileDir);
    } finally {
      await guiRuntime.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });

  it("rejects expired phase leases cleanly", async () => {
    const env = await createTestEnv();
    const runtime = new CoreRuntime({
      dataDirectory: env.dataDir,
      skillRoot: env.skillRoot,
      guidanceLock: env.guidanceLock,
      scenarioDefaults,
      phaseLeaseTtlMs: 1,
      successfulSampleTarget: 1,
      collector: async (scenario) => fakeMeasurement(scenario)
    });
    try {
      const created = await runtime.negotiateCapabilities({
        request: { requestedUrl: "https://example.com/", repositoryPath: env.repoDir, loginRequired: false },
        capabilities: baseCapabilities
      });
      const confirmed = await runtime.confirmScenario({ runId: created.runId, expectedRevision: created.revision });
      const started = await runtime.startMeasurement({ runId: created.runId, expectedRevision: confirmed.revision });
      await runtime.waitForOperation(started.data!.operationId);
      const run = await runtime.getRun({ runId: created.runId }) as { revision: number };
      const lease = await runtime.getSourceAnalysisPhaseRequest({ runId: created.runId });
      await new Promise((resolve) => setTimeout(resolve, 15));
      await expect(runtime.submitSourceClaims({
        runId: created.runId,
        expectedRevision: run.revision,
        phaseExecutionId: lease.phaseExecutionId,
        claims: []
      })).rejects.toThrow(/expired/i);
    } finally {
      await runtime.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });
});
