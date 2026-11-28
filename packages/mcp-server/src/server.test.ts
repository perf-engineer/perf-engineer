import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  createClaimId,
  createMeasurementId,
  createTaskId,
  type HostCapabilities,
  type ScenarioDefinition
} from "@perf-engineer/contracts";
import type { BrowserMeasurement } from "@perf-engineer/browser";
import { CoreRuntime, dispatchCoreCommand, type OperationProgressEvent } from "@perf-engineer/core-app";
import type { GuidanceLock } from "@perf-engineer/guidance";
import { createPerfEngineerMcpServer, enforceResponseBudget, type PerfEngineerMcpServerHandle } from "./index.js";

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

async function createFixtureEnv() {
  const root = await mkdtemp(join(tmpdir(), "perf-mcp-"));
  const repoDir = join(root, "repo");
  const skillRoot = join(root, "skills");
  const dataDir = join(root, "data");
  const outDir = join(root, "out");
  await mkdir(join(repoDir, "src"), { recursive: true });
  await mkdir(join(skillRoot, "skills/performance"), { recursive: true });
  await mkdir(join(skillRoot, "skills/core-web-vitals"), { recursive: true });
  const appFile = join(repoDir, "src/index.html");
  const appContent = '<link rel="stylesheet" href="/app.css">\n';
  await writeFile(appFile, appContent);
  const perfSkill = "# Performance\nAdvisory.\n";
  const cwvSkill = "# CWV\nAdvisory.\n";
  await writeFile(join(skillRoot, "skills/performance/SKILL.md"), perfSkill);
  await writeFile(join(skillRoot, "skills/core-web-vitals/SKILL.md"), cwvSkill);
  const guidanceLock: GuidanceLock = {
    provider: "test/web-quality-skills",
    repository: "https://example.com/skills.git",
    revision: "rev-mcp",
    skills: [
      { name: "performance", path: "skills/performance/SKILL.md", sha256: createHash("sha256").update(perfSkill).digest("hex") },
      { name: "core-web-vitals", path: "skills/core-web-vitals/SKILL.md", sha256: createHash("sha256").update(cwvSkill).digest("hex") }
    ]
  };
  const appDigest = createHash("sha256").update(appContent).digest("hex");
  return { root, repoDir, skillRoot, dataDir, outDir, appFile, appDigest, guidanceLock };
}

function makeMeasurement(scenario: ScenarioDefinition, extraRequests = 5): BrowserMeasurement {
  const network = [
    {
      requestId: "r0",
      url: "https://example.com/",
      method: "GET",
      initiator: "network-requests:document",
      status: 200,
      transferSize: 10000,
      startedAt: 0,
      completedAt: 0.15,
      requestHeaders: {},
      responseHeaders: { "content-type": "text/html" }
    },
    {
      requestId: "r1",
      url: "https://example.com/app.css",
      method: "GET",
      initiator: "network-requests:stylesheet",
      status: 200,
      transferSize: 45000,
      startedAt: 0.15,
      completedAt: 0.55,
      requestHeaders: {},
      responseHeaders: { "content-type": "text/css" }
    }
  ];
  for (let i = 0; i < extraRequests; i += 1) {
    network.push({
      requestId: `extra_${i}`,
      url: `https://example.com/assets/chunk-${i}.js`,
      method: "GET",
      initiator: "network-requests:script",
      status: 200,
      transferSize: 15000 + i * 100,
      startedAt: 0.2 + i * 0.01,
      completedAt: 0.5 + i * 0.01,
      requestHeaders: {},
      responseHeaders: { "content-type": "application/javascript" }
    });
  }
  return {
    measurementId: createMeasurementId(),
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    finalUrl: scenario.requestedUrl,
    lhr: { audits: { "server-response-time": { numericValue: 180 } } },
    trace: { rawTrace: "NEVER_INLINE" },
    network,
    metrics: { fcpMs: 3100 },
    rawReport: JSON.stringify({ rawLhr: "NEVER_INLINE" })
  };
}

function parseToolJson(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }): any {
  const first = result.content[0];
  return JSON.parse(first?.text ?? "{}");
}

describe("@perf-engineer/mcp-server", () => {
  it("exposes strictly read-only perf_* tools (<= 24 chars) with zero write/shell/git capabilities", async () => {
    const env = await createFixtureEnv();
    const runtime = new CoreRuntime({
      dataDirectory: env.dataDir,
      skillRoot: env.skillRoot,
      guidanceLock: env.guidanceLock,
      scenarioDefaults,
      collector: async (scn) => makeMeasurement(scn)
    });
    const mcp = createPerfEngineerMcpServer({ runtime });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "antigravity", version: "2.1.0" });
    try {
      await Promise.all([mcp.server.connect(serverTransport), client.connect(clientTransport)]);
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThanOrEqual(19);
      for (const tool of tools) {
        expect(tool.name.startsWith("perf_")).toBe(true);
        // 保证工具名足够短，避免宿主拼接 mcp_<plugin>_<server>_<tool> 后超过 64 字符上限
        expect(tool.name.length).toBeLessThanOrEqual(24);
        expect(tool.name).not.toMatch(/write|edit|patch|shell|exec|git|deploy|install/i);
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
      }
      expect(mcp.getClientInfo()).toEqual({ name: "antigravity", version: "2.1.0" });
    } finally {
      await client.close();
      await mcp.server.close();
      await runtime.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });

  it("matches sidecar dispatch behavior, enforces response budget, streams progress notifications, and covers conformance trust boundaries", async () => {
    const env = await createFixtureEnv();
    let mcpHandle: PerfEngineerMcpServerHandle | undefined;
    const runtime = new CoreRuntime({
      dataDirectory: env.dataDir,
      skillRoot: env.skillRoot,
      guidanceLock: env.guidanceLock,
      scenarioDefaults,
      successfulSampleTarget: 2,
      collector: async (scn) => makeMeasurement(scn, 30),
      onOperationProgress: (event: OperationProgressEvent) => {
        void mcpHandle?.notifyOperationProgress(event);
      }
    });
    const antigravityDefaults: Partial<HostCapabilities> = {
      hostName: "antigravity",
      preToolUseHook: true,
      readOnlyRules: true
    };
    mcpHandle = createPerfEngineerMcpServer({
      runtime,
      maxResponseBytes: 16 * 1024,
      defaultCapabilities: antigravityDefaults
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "antigravity", version: "2.5.0" });
    const receivedProgress: Array<{ progress: number; total?: number }> = [];
    client.setNotificationHandler(ProgressNotificationSchema, (notification) => {
      receivedProgress.push({
        progress: notification.params.progress,
        ...(notification.params.total === undefined ? {} : { total: notification.params.total })
      });
    });

    try {
      await Promise.all([mcpHandle.server.connect(serverTransport), client.connect(clientTransport)]);

      // 1. 缺失必需能力必须阻断
      const blocked = await client.callTool({
        name: "perf_create_run",
        arguments: {
          request: { requestedUrl: "https://example.com/", repositoryPath: env.repoDir, loginRequired: false },
          capabilities: { structuredResults: false }
        }
      });
      const blockedJson = parseToolJson(blocked as never);
      expect(blockedJson.status).toBe("FAILED");
      expect(blockedJson.data.missingCapabilities).toContain("structuredResults");

      // 2. MCP 与 sidecar 同请求产生等价 Core 行为
      const sidecarCreated = await dispatchCoreCommand(runtime, "createRun", {
        request: { requestedUrl: "https://example.com/", repositoryPath: env.repoDir, loginRequired: false },
        capabilities: {
          agentExecution: true, agentPhaseExecution: true, toolInvocation: true, structuredResults: true,
          controlledSourceRead: true, browserCollection: true, visibleLoginBrowser: true, progressEvents: true,
          cancellation: true, artifactOutput: true, preToolUseHook: true, readOnlyRules: true,
          capabilitiesVersion: "2.0.0", hostName: "antigravity"
        }
      }) as { status: string; protocolVersion: string; data: { runnable: boolean; readOnlyProtectionLevel: string } };

      const mcpCreatedRes = await client.callTool({
        name: "perf_create_run",
        arguments: {
          request: { requestedUrl: "https://example.com/", repositoryPath: env.repoDir, loginRequired: false }
        }
      });
      const mcpCreated = parseToolJson(mcpCreatedRes as never);
      expect(mcpCreated.status).toBe(sidecarCreated.status);
      expect(mcpCreated.protocolVersion).toBe(sidecarCreated.protocolVersion);
      expect(mcpCreated.data.runnable).toBe(true);
      expect(mcpCreated.data.readOnlyProtectionLevel).toBe("tool-surface-rules-and-hooks");

      // 非法状态跳转（测量前提交 claims）被 Core 拒绝
      const illegalSubmit = await client.callTool({
        name: "perf_submit_claims",
        arguments: {
          runId: mcpCreated.runId,
          expectedRevision: mcpCreated.revision,
          phaseExecutionId: "phase_fake",
          claims: []
        }
      });
      expect(illegalSubmit.isError).toBe(true);

      // 3. 确认场景 + 异步启动测量（带 progressToken 推送进度）
      const confirmed = parseToolJson((await client.callTool({
        name: "perf_confirm_scenario",
        arguments: { runId: mcpCreated.runId, expectedRevision: mcpCreated.revision }
      })) as never);
      expect(confirmed.status).toBe("SCENARIO_READY");

      const started = parseToolJson((await client.callTool({
        name: "perf_start_measurement",
        arguments: { runId: mcpCreated.runId, expectedRevision: confirmed.revision },
        _meta: { progressToken: "tok_measure_1" }
      } as never)) as never);
      expect(started.status).toBe("MEASURING");
      expect(started.data.operationStatus).toBe("RUNNING");

      await runtime.waitForOperation(started.data.operationId);
      const opAfter = parseToolJson((await client.callTool({
        name: "perf_get_operation",
        arguments: { operationId: started.data.operationId }
      })) as never);
      expect(opAfter.status).toBe("COMPLETED");
      expect(opAfter.runStatus).toBe("EVIDENCE_READY");
      expect(receivedProgress.length).toBeGreaterThanOrEqual(2);

      // 4. 领取源码分析阶段租约 + 分页读取证据投影（测试响应体量预算裁剪） + 只读锚点读取
      const sourcePhase = parseToolJson((await client.callTool({
        name: "perf_claim_source_phase",
        arguments: { runId: mcpCreated.runId }
      })) as never);
      expect(sourcePhase.phaseExecutionId).toMatch(/^phase_/);
      expect(JSON.stringify(sourcePhase)).not.toContain("NEVER_INLINE");

      const anchor = parseToolJson((await client.callTool({
        name: "perf_read_anchor",
        arguments: { runId: mcpCreated.runId, path: "src/index.html", startLine: 1, endLine: 1 }
      })) as never);
      expect(anchor.fileDigest).toBe(env.appDigest);
      expect(anchor.snippet).toBe('<link rel="stylesheet" href="/app.css">');

      const sopFull = parseToolJson((await client.callTool({
        name: "perf_get_sop",
        arguments: {}
      })) as never);
      expect(sopFull.playbookId).toBe("first-screen-sop");
      expect(sopFull.sections.length).toBeGreaterThanOrEqual(6);
      expect(sopFull.content).toContain("Bundle 瘦身");

      const sopSection = parseToolJson((await client.callTool({
        name: "perf_get_sop",
        arguments: { section: "dim-3" }
      })) as never);
      expect(sopSection.section.heading).toContain("图片");

      const evidenceId = sourcePhase.evidenceRefs[0].evidenceId;
      const topAssets = parseToolJson((await client.callTool({
        name: "perf_get_evidence",
        arguments: { runId: mcpCreated.runId, evidenceId, projectionKind: "top-assets", limit: 5 }
      })) as never);
      expect(topAssets.items.length).toBeGreaterThan(0);
      expect(topAssets.items[0].transferSize).toBeGreaterThanOrEqual(topAssets.items[1].transferSize);

      const waterfall = parseToolJson((await client.callTool({
        name: "perf_get_evidence",
        arguments: { runId: mcpCreated.runId, evidenceId, projectionKind: "network-waterfall", limit: 10 }
      })) as never);
      expect(waterfall.items.some((i: { kind: string }) => i.kind === "origin-summary")).toBe(true);

      const projection = parseToolJson((await client.callTool({
        name: "perf_get_evidence",
        arguments: { runId: mcpCreated.runId, evidenceId, projectionKind: "network-requests", limit: 10 }
      })) as never);
      expect(projection.items).toHaveLength(10);
      expect(projection.truncated).toBe(true);
      expect(projection.nextCursor).toBe("10");

      // 响应体量预算函数：超限自动裁剪并保持合法 JSON
      const clipped = enforceResponseBudget({ items: Array.from({ length: 50 }, (_, i) => ({ id: i, text: "x".repeat(120) })) }, 1024) as { truncated: boolean; items: unknown[]; nextCursor: string };
      expect(clipped.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(clipped), "utf8")).toBeLessThanOrEqual(1024);
      expect(clipped.nextCursor).toBeDefined();

      // 5. 畸形输出拒收且不消费租约 -> 随后用同一租约正常提交成功
      const badSubmit = await client.callTool({
        name: "perf_submit_claims",
        arguments: {
          runId: mcpCreated.runId,
          expectedRevision: opAfter.runRevision,
          phaseExecutionId: sourcePhase.phaseExecutionId,
          sourceAnalysis: "unstructured prose"
        }
      });
      expect(badSubmit.isError).toBe(true);

      const issueEvidenceId = sourcePhase.input.issuePackets[0].issue.evidenceIds[0];
      const claimId = createClaimId();
      const goodSubmit = parseToolJson((await client.callTool({
        name: "perf_submit_claims",
        arguments: {
          runId: mcpCreated.runId,
          expectedRevision: opAfter.runRevision,
          phaseExecutionId: sourcePhase.phaseExecutionId,
          sourceAnalysis: {
            coverage: {
              repositoryRoot: env.repoDir,
              projectTypeCandidates: ["static-html"],
              packageFiles: [],
              buildConfigFiles: [],
              entryFiles: [{ path: env.appFile, startLine: 1, endLine: 1, snippet: '<link rel="stylesheet" href="/app.css">', fileDigest: env.appDigest, role: "entry" }],
              routeOrPageFiles: [{ path: env.appFile, startLine: 1, endLine: 1, snippet: '<link rel="stylesheet" href="/app.css">', fileDigest: env.appDigest, role: "route" }],
              assetDirectories: [],
              styleFiles: [],
              deploymentConfigFiles: [],
              searchedPatterns: ["app.css"],
              searchedButRejected: [{ path: join(env.repoDir, "README.md"), reason: "unused" }],
              limitations: []
            },
            issueAnalyses: [{ issueId: "issue_fcpMs", outcome: "verified", summary: "Blocking stylesheet delays FCP", claimIds: [claimId], evidenceIds: [issueEvidenceId], unknowns: [] }],
            claims: [{
              claimId,
              revision: 0,
              issueId: "issue_fcpMs",
              statement: "Blocking /app.css delays FCP",
              sourceRole: "asset",
              whyThisFile: "Entry HTML synchronously loads /app.css",
              runtimeUrls: ["https://example.com/app.css"],
              initiatorChain: ["document -> /app.css"],
              buildOutputMapping: ["src/index.html -> /"],
              searchedAlternatives: [{ path: join(env.repoDir, "README.md"), reason: "unused" }],
              confidence: "high",
              locations: [{ path: env.appFile, startLine: 1, endLine: 1, snippet: '<link rel="stylesheet" href="/app.css">', fileDigest: env.appDigest }],
              runtimeEvidenceIds: [issueEvidenceId],
              mappingEvidence: [{ kind: "asset", runtimeEvidenceId: issueEvidenceId, description: "Same render-blocking stylesheet asset /app.css" }],
              causalEvidence: [{ kind: "css-blocking", runtimeEvidenceId: issueEvidenceId, description: "Render-blocking /app.css delays FCP on initial document load" }],
              supportingEvidence: [{ evidenceId: issueEvidenceId, description: "Render-blocking stylesheet observed" }],
              counterEvidence: [],
              alternatives: [],
              unknowns: [],
              preserveBehaviors: ["Initial visual styling"],
              suggestedChecks: [{ kind: "screenshot", description: "Check above-the-fold styles" }]
            }],
            unknowns: []
          }
        }
      })) as never);
      expect(goodSubmit.status).toBe("TASK_PLANNING");

      // 重放同一租约必须被拒收
      const replaySubmit = await client.callTool({
        name: "perf_submit_claims",
        arguments: {
          runId: mcpCreated.runId,
          expectedRevision: goodSubmit.revision,
          phaseExecutionId: sourcePhase.phaseExecutionId,
          claims: []
        }
      });
      expect(replaySubmit.isError).toBe(true);

      // 6. 任务规划 + 编译报告，确认 clientInfo 与只读防护等级写入 report.md
      const taskPhase = parseToolJson((await client.callTool({
        name: "perf_claim_task_phase",
        arguments: { runId: mcpCreated.runId }
      })) as never);
      const taskId = createTaskId();
      const tasksSubmitted = parseToolJson((await client.callTool({
        name: "perf_submit_tasks",
        arguments: {
          runId: mcpCreated.runId,
          expectedRevision: goodSubmit.revision,
          phaseExecutionId: taskPhase.phaseExecutionId,
          tasks: [{
            taskId,
            kind: "execution",
            issueIds: ["issue_fcpMs"],
            claimIds: [claimId],
            evidenceIds: [issueEvidenceId],
            priority: "P0",
            priorityRationale: "FCP > 3s",
            title: "Defer non-critical app.css",
            currentCodeFacts: ["src/index.html blocks rendering on /app.css"],
            allowedFiles: [{ path: env.appFile, digest: env.appDigest }],
            prohibitedFiles: [],
            requiredChanges: [{ action: "preload", description: "Preload /app.css and inline critical styles" }],
            preserveBehaviors: ["Keep initial styling"],
            dependencies: [],
            conflicts: [],
            risks: [{ description: "FOUC", mitigation: "Inline critical CSS" }],
            acceptanceChecks: [{ kind: "diff", description: "Only src/index.html edited" }],
            stopConditions: ["Stop if digest changed"],
            rollbackGuidance: ["Revert src/index.html"],
            evidenceLimitations: [],
            repositorySnapshotId: `snapshot_${mcpCreated.runId}`
          }]
        }
      })) as never);
      expect(tasksSubmitted.status).toBe("TASK_GATING");

      const compiled = parseToolJson((await client.callTool({
        name: "perf_compile_artifacts",
        arguments: { runId: mcpCreated.runId, expectedRevision: tasksSubmitted.revision, outputDirectory: env.outDir }
      })) as never);
      expect(compiled.status).toBe("COMPLETED");
      expect(compiled.data.diagnosticCompletion).toBe("full-diagnostic-complete");

      const reportText = await readFile(join(env.outDir, "report.md"), "utf8");
      expect(reportText).toContain("antigravity (2.5.0)");
      expect(reportText).toContain("tool-surface-rules-and-hooks");
      expect(reportText).toContain("mcp-agent-driven");
    } finally {
      await client.close();
      await mcpHandle.server.close();
      await runtime.close();
      await rm(env.root, { recursive: true, force: true });
    }
  });
});
