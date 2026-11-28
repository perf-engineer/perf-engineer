import { describe, expect, it } from "vitest";
import { createClaimId, createEvidenceId, createRunId, createScenarioId, createTaskId, type HostCapabilities, type ScenarioDefinition } from "@perf-engineer/contracts";
import { compileArtifacts, evaluateReportQuality, type ReportInput } from "./index.js";

/** 报告质量测试保护 traceable execution task 和 investigation-only 降级规则。 */
const scenario: ScenarioDefinition = {
  scenarioId: createScenarioId(), scenarioVersion: "scenario-v1", requestedUrl: "https://example.com", allowedOrigins: ["https://example.com"], navigationSteps: [], authState: "anonymous",
  device: { id: "desktop", userAgent: "test", mobile: false }, viewport: { width: 1440, height: 900, deviceScaleFactor: 1 }, network: { id: "4g", downloadKbps: 1600, uploadKbps: 750, latencyMs: 150 },
  cpuSlowdownMultiplier: 4, cachePolicy: "cold", locale: "en", browserVersion: "1", lighthouseVersion: "1"
};
const capabilities: HostCapabilities = { agentExecution: true, agentPhaseExecution: true, toolInvocation: true, structuredResults: true, controlledSourceRead: true, browserCollection: true, visibleLoginBrowser: true, progressEvents: true, cancellation: true, artifactOutput: true, preToolUseHook: true, readOnlyRules: true, capabilitiesVersion: "2", hostName: "antigravity", clientInfo: { name: "antigravity", version: "2.0.0" } };

function reportInput() {
  const evidenceId = createEvidenceId();
  const claimId = createClaimId();
  const taskId = createTaskId();
  const input: ReportInput = {
    runId: createRunId(), createdAt: new Date().toISOString(), scenario, capabilities, guidance: { provider: "test", version: "1", integrityDigest: "digest" },
    aggregate: { representative: "median", stabilityVerified: true, sampleCount: 3, measurementIds: ["m1" as never, "m2" as never, "m3" as never], metrics: [{ metric: "lcpMs", representative: 3000, min: 2900, max: 3100, sampleCount: 3 }] },
    evidenceIndex: [{ evidenceId, type: "Observation", artifactPath: "artifact.json", summary: "LCP 3000ms exceeds the reference threshold." }],
    runtimeEvidence: [{ evidenceId, issueId: "issue_lcp", category: "lcp", target: "hero", summary: "LCP exceeds threshold.", facts: ["lcpMs=3000ms threshold=2500ms", "image hero.webp transfer=120000B"] }],
    sourceAnalysis: {
      coverage: {
        repositoryRoot: "/repo",
        projectTypeCandidates: ["vite"],
        packageFiles: [],
        buildConfigFiles: [],
        entryFiles: [{ path: "/repo/page.ts", startLine: 1, endLine: 1, snippet: "hero", fileDigest: "digest", role: "component" }],
        routeOrPageFiles: [],
        assetDirectories: [],
        styleFiles: [],
        deploymentConfigFiles: [],
        searchedPatterns: ["hero", "lcp", "page"],
        searchedButRejected: [{ path: "/repo/other.ts", reason: "not rendered on the target route" }],
        limitations: []
      },
      issueAnalyses: [{ issueId: "issue_lcp", outcome: "verified", summary: "Hero source maps to the target route.", claimIds: [claimId], evidenceIds: [evidenceId], unknowns: [] }],
      claims: [],
      unknowns: []
    },
    phaseMetadata: [{ phaseExecutionId: "phase_source", phaseId: "source-analysis", status: "completed", bridgeMode: "mcp-agent-driven", leaseVerified: true, readOnlyProtectionLevel: "tool-surface-rules-and-hooks", hostName: "antigravity", agentDefinitionVersion: "2.0.0", inputDigest: "in", outputDigest: "out", allowedTools: ["repository.search"], startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() }],
    diagnosticCompletion: "full-diagnostic-complete",
    runMode: "production",
    issues: [{
      issueId: "issue_lcp", category: "lcpMs", severity: "P1", target: "hero", scenarioId: scenario.scenarioId, confirmed: true, limitations: [], evidenceIds: [evidenceId],
      causalEvidence: { lcp: { breakdownStatus: "complete", element: { selector: "img.hero", nodeType: "element" }, resource: { url: "https://example.com/hero.webp" }, serverResponseMs: 120, resourceLoadDelayMs: 400, resourceLoadDurationMs: 1800, elementRenderDelayMs: 680, likelyBottleneck: "resource-discovery-load", executionPlanningEligible: true, unavailableReasons: [] } },
      observations: [{ observationId: "obs", metric: "lcpMs", observedValue: 3000, unit: "ms", threshold: 2500, thresholdSource: "reference", target: "hero", scenarioId: scenario.scenarioId, evidenceIds: [evidenceId], reproduction: "run scenario" }]
    }],
    claims: [{ claimId, revision: 0, issueId: "issue_lcp", statement: "Hero source is delayed.", sourceRole: "component", whyThisFile: "The target route renders this hero component.", runtimeUrls: ["https://example.com/hero.webp"], initiatorChain: ["document -> page.ts"], buildOutputMapping: ["page.ts -> page.js"], searchedAlternatives: [{ path: "/repo/other.ts", reason: "not used on this route" }], confidence: "high", locations: [{ path: "/repo/page.ts", startLine: 1, endLine: 1, snippet: "hero", fileDigest: "digest" }], runtimeEvidenceIds: [evidenceId], mappingEvidence: [{ kind: "url", runtimeEvidenceId: evidenceId, description: "same URL" }], supportingEvidence: [], counterEvidence: [], alternatives: [], unknowns: [], preserveBehaviors: [], suggestedChecks: [] }],
    claimDecisions: [{ claimId, status: "accepted", evidenceLevel: "verified-source-mapping", reasons: [], verifiedLocations: [] }],
    tasks: [{ taskId, kind: "execution", issueIds: ["issue_lcp"], claimIds: [claimId], evidenceIds: [evidenceId], priority: "P1", priorityRationale: "LCP is poor.", title: "Preload hero", currentCodeFacts: ["Hero is in page.ts."], allowedFiles: [{ path: "/repo/page.ts", digest: "digest" }], prohibitedFiles: [], requiredChanges: [{ action: "add preload", description: "Preload existing hero." }], preserveBehaviors: ["Keep URL"], dependencies: [], conflicts: [], risks: [], acceptanceChecks: [{ kind: "diff", description: "Inspect diff" }], stopConditions: ["Stop on dynamic URL"], rollbackGuidance: ["Remove preload"], evidenceLimitations: [], repositorySnapshotId: "snapshot" }],
    taskDecisions: [{ taskId, status: "accepted", evidenceLevel: "optimization-hypothesis", reasons: [] }], limitations: []
  };
  return input;
}

describe("report quality gate", () => {
  it("publishes only a traceable execution task and rejects missing evidence", () => {
    const input = reportInput();
    expect(evaluateReportQuality(input).accepted).toBe(true);
    const artifacts = compileArtifacts(input);
    expect(artifacts.report).toContain("【本地代码｜P1】Preload hero");
    expect(artifacts.report).toContain("## 一、一句话结论");
    expect(artifacts.report).toContain("## 二、线上分析");
    expect(artifacts.report).toContain("## 三、代码分析");
    expect(artifacts.taskSheet).toContain(input.tasks[0]!.taskId);
    expect(artifacts.taskSheet).toContain("具体怎么改");
    expect(artifacts.taskSheet).toContain("baseline_run_id:");
    input.issues[0]!.evidenceIds = ["missing" as never];
    expect(evaluateReportQuality(input).accepted).toBe(false);
  });

  it("allows a bounded investigation task without pretending it is an execution task", () => {
    const input = reportInput();
    const task = input.tasks[0]!;
    task.kind = "investigation";
    task.allowedFiles = [];
    task.requiredChanges = [];
    input.diagnosticCompletion = "investigation-only-complete";
    input.claimDecisions = [{ claimId: input.claims[0]!.claimId, status: "needs-input", evidenceLevel: "evidence-conflict", reasons: ["conflict"], verifiedLocations: [] }];
    expect(evaluateReportQuality(input).accepted).toBe(true);
  });

  it("discloses clientInfo, protection level, policy violations, and blocks fixture runs from full completion", () => {
    const input = reportInput();
    input.policyViolations = [{ timestamp: "2026-11-27T00:00:00.000Z", toolName: "write_file", category: "repository.write", reason: "Read-only diagnostic run", blocked: true }];
    const compiled = compileArtifacts(input);
    expect(compiled.report).toContain("antigravity (2.0.0)");
    expect(compiled.report).toContain("tool-surface-rules-and-hooks");
    expect(compiled.report).toContain("write_file");

    input.runMode = "fixture";
    expect(evaluateReportQuality(input).accepted).toBe(false);
  });

  it("distinguishes measured diagnostic costs from savings, deduplicates LCP selector, and localizes mismatch task notice", () => {
    const input = reportInput();
    input.diagnosticCompletion = "investigation-only-complete";
    input.sourceAnalysis!.versionParity = { status: "mismatch", summary: "live theme differs from local base template" };
    input.issues[0]!.causalEvidence!.lcp!.element = { selector: "img.hero", nodeType: "element" };
    input.diagnostics = [
      {
        auditId: "render-blocking-insight",
        title: "Render blocking requests",
        score: 0,
        items: [{ url: "https://example.com/rocket-loader.min.js", totalBytes: 4096 }]
      },
      {
        auditId: "bootup-time",
        title: "Reduce JavaScript execution time",
        score: 0.2,
        numericValue: 1600,
        wastedMs: 1600,
        items: [{ url: "https://example.com/shop.js", durationMs: 4120 }]
      },
      {
        auditId: "third-party-summary",
        title: "Minimize third-party usage",
        score: 0,
        numericValue: 440,
        wastedMs: 440,
        items: [{ label: "Stripe", durationMs: 1800, blockingTimeMs: 440 }]
      },
      {
        auditId: "mainthread-work-breakdown",
        title: "Minimize main-thread work",
        score: 0.1,
        numericValue: 4300,
        wastedMs: 4300,
        items: [{ label: "Script Evaluation", durationMs: 4300 }]
      },
      {
        auditId: "dom-size",
        title: "Avoid an excessive DOM size",
        score: 0.3,
        numericValue: 6015,
        displayValue: "6,015 elements",
        items: [{ label: "Total DOM Elements" }]
      }
    ];
    input.completionDowngradeReasons = [
      "issue_lcpMs: investigation-required (Source analysis found unresolved evidence conflict)"
    ];

    const compiled = compileArtifacts(input);

    expect(compiled.report).toContain("| 瓶颈项 | 现状与阻塞原因 | 预计可省 / 实测规模 | 涉及主要资源 |");
    expect(compiled.report).toContain("解析阻塞（未单独量化耗时）");
    expect(compiled.report).not.toContain("见现状数据");
    expect(compiled.report).toContain("脚本执行耗时 1.60 秒");
    expect(compiled.report).not.toContain("可省耗时 1.60 秒");
    expect(compiled.report).toContain("主线程阻塞 440 毫秒");
    expect(compiled.report).not.toContain("可省耗时 440 毫秒");
    expect(compiled.report).toContain("主线程总耗时 4.30 秒");
    expect(compiled.report).not.toContain("可省耗时 4.30 秒");
    expect(compiled.report).toContain("6,015 个节点");
    expect(compiled.report).toContain("6,015 个 DOM 节点");
    expect(compiled.report).not.toContain("6,015 elements");
    expect(compiled.report).toContain("页面最大元素为 `img.hero`；");
    expect(compiled.report).not.toContain("（选择器 `img.hero`）");
    expect(compiled.report).toContain("Downgrade reasons: issue_lcpMs: investigation-required (Source analysis found unresolved evidence conflict)");

    expect(compiled.taskSheet).toContain("诊断状态说明：线上运行版本与本地代码仓库存在差异");
    expect(compiled.taskSheet).not.toContain("Source analysis found unresolved evidence conflict");
  });
});
