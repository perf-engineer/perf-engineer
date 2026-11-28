import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createClaimId,
  createMeasurementId,
  createTaskId,
  type HostCapabilities,
  type ScenarioDefinition
} from "@perf-engineer/contracts";
import type { BrowserMeasurement } from "@perf-engineer/browser";
import { CoreRuntime } from "@perf-engineer/core-app";
import type { GuidanceLock } from "@perf-engineer/guidance";
import { createPerfEngineerMcpServer } from "./index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const GUARD_SCRIPT = join(REPO_ROOT, "adapters/antigravity/hooks/readonly-guard.mjs");
const DEMO_ORIGIN = "https://demo.example.com";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseToolJson(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }): any {
  return JSON.parse(result.content[0]?.text ?? "{}");
}

function demoRepresentativeMeasurement(scenario: ScenarioDefinition): BrowserMeasurement {
  return {
    measurementId: createMeasurementId(),
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    finalUrl: scenario.requestedUrl,
    lhr: {
      audits: {
        "server-response-time": { numericValue: 420 },
        "largest-contentful-paint-element": {
          details: {
            items: [{ node: { selector: "div#app > main > h1", nodeLabel: "Demo Storefront", snippet: "<h1>Fast Web Demo</h1>" } }]
          }
        }
      }
    },
    trace: null,
    network: [
      {
        requestId: "demo_doc",
        url: `${DEMO_ORIGIN}/`,
        method: "GET",
        initiator: "network-requests:document",
        status: 200,
        transferSize: 1691,
        startedAt: 0,
        completedAt: 0.42,
        requestHeaders: {},
        responseHeaders: { "content-type": "text/html" }
      },
      {
        requestId: "demo_css",
        url: `${DEMO_ORIGIN}/css/app.1a2b3c.css`,
        method: "GET",
        initiator: "network-requests:stylesheet",
        status: 200,
        transferSize: 98000,
        startedAt: 0.43,
        completedAt: 1.45,
        requestHeaders: {},
        responseHeaders: { "content-type": "text/css" } // 线上缺少 Cache-Control 和 Content-Encoding
      },
      {
        requestId: "demo_js",
        url: `${DEMO_ORIGIN}/js/chunk-vendors.9f8e7d.js`,
        method: "GET",
        initiator: "network-requests:script",
        status: 200,
        transferSize: 820000,
        startedAt: 0.43,
        completedAt: 3.1,
        requestHeaders: {},
        responseHeaders: { "content-type": "application/javascript" }
      },
      {
        requestId: "demo_font",
        url: `${DEMO_ORIGIN}/fonts/remixicon-4.9.1.woff2`,
        method: "GET",
        initiator: "network-requests:font",
        status: 200,
        transferSize: 112000,
        startedAt: 0.44,
        completedAt: 1.8,
        requestHeaders: {},
        responseHeaders: { "content-type": "font/woff2" }
      }
    ],
    metrics: { lcpMs: 5200, fcpMs: 3600, speedIndexMs: 5900 },
    rawReport: JSON.stringify({ demoFixture: true, finalUrl: scenario.requestedUrl })
  };
}

describe("end-to-end diagnostic through Antigravity MCP plugin and PreToolUse readonly guard", () => {
  it("completes the full MCP-first loop, blocks a simulated write via hook, and publishes honest downgraded artifacts", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "perf-e2e-"));
    const dataDir = join(tempRoot, "data");
    const stateDir = join(tempRoot, "state");
    const outDir = join(tempRoot, "published");
    const skillRoot = join(tempRoot, "skills");
    await mkdir(join(skillRoot, "skills/performance"), { recursive: true });
    await mkdir(join(skillRoot, "skills/core-web-vitals"), { recursive: true });
    const perfSkill = "# Performance\nAdvisory guidance.\n";
    const cwvSkill = "# Core Web Vitals\nAdvisory guidance.\n";
    await writeFile(join(skillRoot, "skills/performance/SKILL.md"), perfSkill);
    await writeFile(join(skillRoot, "skills/core-web-vitals/SKILL.md"), cwvSkill);
    const guidanceLock: GuidanceLock = {
      provider: "addyosmani/web-quality-skills",
      repository: "https://github.com/addyosmani/web-quality-skills.git",
      revision: "e2e-rev",
      skills: [
        { name: "performance", path: "skills/performance/SKILL.md", sha256: sha256(perfSkill) },
        { name: "core-web-vitals", path: "skills/core-web-vitals/SKILL.md", sha256: sha256(cwvSkill) }
      ]
    };

    const fixtureRepo = join(tempRoot, "demo-fixture-repo");
    await mkdir(join(fixtureRepo, "public"), { recursive: true });
    await mkdir(join(fixtureRepo, "deploy"), { recursive: true });
    await writeFile(join(fixtureRepo, "public/index.html"), '<!DOCTYPE html>\n<html>\n<head>\n<link rel="preload" href="<%= BASE_URL %>fonts/remixicon-4.9.1.woff2" as="font" type="font/woff2" crossorigin>\n</head>\n<body><div id="app"></div></body>\n</html>\n');
    await writeFile(join(fixtureRepo, "deploy/nginx-static-assets.conf"), "gzip on;\nadd_header Cache-Control \"public, max-age=31536000, immutable\";\n");
    await writeFile(join(fixtureRepo, "vue.config.js"), "module.exports = { productionSourceMap: false };\n");

    const nginxFile = join(fixtureRepo, "deploy/nginx-static-assets.conf");
    const indexFile = join(fixtureRepo, "public/index.html");
    const vueConfigFile = join(fixtureRepo, "vue.config.js");
    const nginxContent = await readFile(nginxFile, "utf8");
    const indexContent = await readFile(indexFile, "utf8");
    const vueConfigContent = await readFile(vueConfigFile, "utf8");
    const nginxLines = nginxContent.split("\n");
    const indexLines = indexContent.split("\n");
    const vueLines = vueConfigContent.split("\n");

    const antigravityMcpConfig = JSON.parse(await readFile(join(REPO_ROOT, "adapters/antigravity/mcp_config.json"), "utf8")) as {
      mcpServers: { core: { env: { PERF_ENGINEER_HOST_CAPABILITIES: string } } };
    };
    const pluginCapabilities = JSON.parse(antigravityMcpConfig.mcpServers.core.env.PERF_ENGINEER_HOST_CAPABILITIES) as Partial<HostCapabilities>;

    const runtime = new CoreRuntime({
      dataDirectory: dataDir,
      stateDirectory: stateDir,
      skillRoot,
      guidanceLock,
      scenarioDefaults: {
        device: { id: "desktop", userAgent: "perf-engineer", mobile: false },
        viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
        network: { id: "simulated-4g", downloadKbps: 1600, uploadKbps: 750, latencyMs: 150 },
        cpuSlowdownMultiplier: 4,
        cachePolicy: "cold",
        locale: "zh-CN",
        browserVersion: "demo-fixture",
        lighthouseVersion: "12.6.0"
      },
      successfulSampleTarget: 3,
      collector: async (scn) => demoRepresentativeMeasurement(scn)
    });

    const mcp = createPerfEngineerMcpServer({ runtime, defaultCapabilities: pluginCapabilities });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "antigravity", version: "2.0.0" });

    try {
      await Promise.all([mcp.server.connect(serverTransport), client.connect(clientTransport)]);

      const created = parseToolJson((await client.callTool({
        name: "perf_create_run",
        arguments: {
          request: {
            requestedUrl: DEMO_ORIGIN,
            repositoryPath: fixtureRepo,
            loginRequired: false
          }
        }
      })) as never);
      expect(created.data.runnable).toBe(true);
      expect(created.data.readOnlyProtectionLevel).toBe("tool-surface-rules-and-hooks");

      const confirmed = parseToolJson((await client.callTool({
        name: "perf_confirm_scenario",
        arguments: { runId: created.runId, expectedRevision: created.revision }
      })) as never);

      const started = parseToolJson((await client.callTool({
        name: "perf_start_measurement",
        arguments: { runId: created.runId, expectedRevision: confirmed.revision }
      })) as never);
      await runtime.waitForOperation(started.data.operationId);

      const op = parseToolJson((await client.callTool({
        name: "perf_get_operation",
        arguments: { operationId: started.data.operationId }
      })) as never);
      expect(op.status).toBe("COMPLETED");
      expect(op.runStatus).toBe("EVIDENCE_READY");

      const sourcePhase = parseToolJson((await client.callTool({
        name: "perf_claim_source_phase",
        arguments: { runId: created.runId }
      })) as never);
      expect(sourcePhase.phaseExecutionId).toMatch(/^phase_/);

      // 分页读取网络请求与静态资源响应头投影
      const evidenceId = sourcePhase.evidenceRefs[0].evidenceId;
      const headersPage = parseToolJson((await client.callTool({
        name: "perf_get_evidence",
        arguments: { runId: created.runId, evidenceId, projectionKind: "resource-headers", limit: 2 }
      })) as never);
      expect(headersPage.items).toHaveLength(2);
      expect(headersPage.truncated).toBe(true);

      // 模拟在诊断期间尝试修改目标仓库文件 -> 被 Antigravity PreToolUse hook 硬拦截并写入违规日志
      const guardResult = spawnSync(process.execPath, [GUARD_SCRIPT], {
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { id: "sim_write", name: "write_file", args: { Path: indexFile } },
          cwd: fixtureRepo,
          workspacePaths: [fixtureRepo]
        }),
        encoding: "utf8",
        env: { ...process.env, PERF_ENGINEER_STATE_DIR: stateDir }
      });
      expect(guardResult.status).toBe(0);
      expect(JSON.parse(guardResult.stdout.trim()).decision).toBe("deny");

      // 提取每个 issue 的 evidenceId，构造诚实的源码分析（LCP 缺 render-delay 标记 manual-check，FCP/SpeedIndex 标记 nginx 配置 conflict）
      const packets = sourcePhase.input.issuePackets as Array<{ issue: { issueId: string; evidenceIds: string[] } }>;
      const evdOf = (issueId: string) => packets.find((p) => p.issue.issueId === issueId)!.issue.evidenceIds[0]!;
      const nginxClaimId = createClaimId();
      const nginxFirstLine = nginxLines[0] ?? "";

      const submittedClaims = parseToolJson((await client.callTool({
        name: "perf_submit_claims",
        arguments: {
          runId: created.runId,
          expectedRevision: op.runRevision,
          phaseExecutionId: sourcePhase.phaseExecutionId,
          sourceAnalysis: {
            coverage: {
              repositoryRoot: fixtureRepo,
              projectTypeCandidates: ["vue-cli"],
              packageFiles: [],
              buildConfigFiles: [{ path: vueConfigFile, startLine: 1, endLine: 1, snippet: vueLines[0] ?? "", fileDigest: sha256(vueConfigContent), role: "build-config" }],
              entryFiles: [{ path: indexFile, startLine: 1, endLine: 1, snippet: indexLines[0] ?? "", fileDigest: sha256(indexContent), role: "entry" }],
              routeOrPageFiles: [],
              assetDirectories: [],
              styleFiles: [],
              deploymentConfigFiles: [{ path: nginxFile, startLine: 1, endLine: 1, snippet: nginxFirstLine, fileDigest: sha256(nginxContent), role: "deploy-config" }],
              searchedPatterns: ["nginx", "remixicon", "vue.config.js"],
              searchedButRejected: [{ path: vueConfigFile, reason: "Does not control live HTTP Cache-Control or Content-Encoding headers" }],
              limitations: ["LCP element render delay unavailable in offline Lighthouse fixture"]
            },
            issueAnalyses: [
              { issueId: "issue_lcpMs", outcome: "manual-check", summary: "LCP element render delay is unavailable; cannot emit safe code execution task.", claimIds: [], evidenceIds: [evdOf("issue_lcpMs")], unknowns: ["Missing LCP render delay breakdown"] },
              { issueId: "issue_fcpMs", outcome: "conflict", summary: "Live JS/CSS responses lack Cache-Control/Content-Encoding while repo deploy/nginx-static-assets.conf declares gzip and 1y cache.", claimIds: [nginxClaimId], evidenceIds: [evdOf("issue_fcpMs")], unknowns: ["Active production nginx config not verified"] },
              { issueId: "issue_speedIndexMs", outcome: "conflict", summary: "Same static-delivery deployment mismatch affects Speed Index.", claimIds: [nginxClaimId], evidenceIds: [evdOf("issue_speedIndexMs")], unknowns: ["Active production nginx config not verified"] }
            ],
            claims: [{
              claimId: nginxClaimId,
              revision: 0,
              issueId: "issue_fcpMs",
              statement: "Repository nginx-static-assets.conf declares gzip and long-term caching, conflicting with live uncached/uncompressed static responses.",
              sourceRole: "deploy-config",
              deploymentConfigStatus: "conflicting-config",
              whyThisFile: "Candidate nginx include snippet in repo declares gzip and Cache-Control headers missing from live responses.",
              runtimeUrls: [`${DEMO_ORIGIN}/css/app.1a2b3c.css`, `${DEMO_ORIGIN}/js/chunk-vendors.9f8e7d.js`],
              initiatorChain: ["document -> css/app.1a2b3c.css"],
              buildOutputMapping: ["deploy/nginx-static-assets.conf -> candidate production server config"],
              searchedAlternatives: [{ path: vueConfigFile, reason: "Build config only, not serving response headers" }],
              confidence: "medium",
              locations: [{ path: nginxFile, startLine: 1, endLine: 1, snippet: nginxFirstLine, fileDigest: sha256(nginxContent) }],
              runtimeEvidenceIds: [evdOf("issue_fcpMs")],
              mappingEvidence: [{ kind: "candidate", runtimeEvidenceId: evdOf("issue_fcpMs"), description: "Live static assets miss Cache-Control and Content-Encoding headers" }],
              causalEvidence: [{ kind: "static-delivery", runtimeEvidenceId: evdOf("issue_fcpMs"), description: "Uncompressed 820KB JS and 98KB CSS delay FCP/Speed Index" }],
              supportingEvidence: [{ evidenceId: evdOf("issue_fcpMs"), description: "Missing cache-control and content-encoding on live static responses" }],
              counterEvidence: [{ evidenceId: evdOf("issue_fcpMs"), description: "Repository deploy/nginx-static-assets.conf already enables gzip and 1y Cache-Control, proving it is not actively applied on demo.example.com" }],
              alternatives: ["Production reverse proxy serves dist without including deploy/nginx-static-assets.conf"],
              unknowns: ["Actual nginx server block active on demo.example.com"],
              preserveBehaviors: ["SPA history fallback to /index.html"],
              suggestedChecks: [{ kind: "network", description: "Verify active nginx config and response headers on demo.example.com" }]
            }],
            unknowns: ["Active production nginx configuration on demo.example.com is unverified"]
          }
        }
      })) as never);
      expect(submittedClaims.status).toBe("TASK_PLANNING");

      const taskPhase = parseToolJson((await client.callTool({
        name: "perf_claim_task_phase",
        arguments: { runId: created.runId }
      })) as never);
      expect(taskPhase.input.planningRules.executionTasksAllowed).toBe(false);

      const invTaskId = createTaskId();
      const submittedTasks = parseToolJson((await client.callTool({
        name: "perf_submit_tasks",
        arguments: {
          runId: created.runId,
          expectedRevision: submittedClaims.revision,
          phaseExecutionId: taskPhase.phaseExecutionId,
          tasks: [{
            taskId: invTaskId,
            kind: "investigation",
            issueIds: ["issue_fcpMs", "issue_speedIndexMs"],
            claimIds: [nginxClaimId],
            evidenceIds: [evdOf("issue_fcpMs")],
            priority: "P0",
            priorityRationale: "Uncompressed JS/CSS on live origin conflicts with repo nginx snippet.",
            title: "Verify active Nginx static asset delivery config on demo.example.com",
            currentCodeFacts: ["deploy/nginx-static-assets.conf declares gzip and 1y Cache-Control, but live headers omit both."],
            allowedFiles: [],
            prohibitedFiles: [nginxFile],
            requiredChanges: [],
            preserveBehaviors: ["No repository edits during investigation"],
            dependencies: [],
            conflicts: [],
            risks: [{ description: "Editing unused repo nginx snippet would not fix production", mitigation: "Confirm active server block first" }],
            acceptanceChecks: [{ kind: "network", description: "Record active nginx include path and live curl -I headers" }],
            stopConditions: ["Stop before modifying deployment config until active server block is confirmed"],
            rollbackGuidance: ["Investigation only; no code changes"],
            evidenceLimitations: ["Production server configuration is outside the local repository"],
            repositorySnapshotId: `snapshot_${created.runId}`
          }]
        }
      })) as never);
      expect(submittedTasks.status).toBe("TASK_GATING");

      const compiled = parseToolJson((await client.callTool({
        name: "perf_compile_artifacts",
        arguments: { runId: created.runId, expectedRevision: submittedTasks.revision, outputDirectory: outDir }
      })) as never);
      expect(compiled.status).toBe("COMPLETED");
      // 存在 conflict 与 manual-check 时绝不能伪装成 full-diagnostic-complete
      expect(compiled.data.diagnosticCompletion).toBe("investigation-only-complete");
      expect(compiled.data.policyViolationCount).toBe(1);

      const reportMd = await readFile(join(outDir, "report.md"), "utf8");
      const tasksMd = await readFile(join(outDir, "perf-tasks.md"), "utf8");
      expect(reportMd).toContain("Completion: investigation-only-complete");
      expect(reportMd).toContain("Host client: antigravity (2.0.0)");
      expect(reportMd).toContain("Read-only protection level: tool-surface-rules-and-hooks");
      expect(reportMd).toContain("Total policy violations recorded: 1 (1 blocked)");
      expect(reportMd).toContain("write_file");
      expect(tasksMd).toContain(invTaskId);
      expect(tasksMd).toContain("Kind: investigation");
    } finally {
      await client.close();
      await mcp.server.close();
      await runtime.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("supports dual-perspective live+local diagnosis using built-in SOP without external web-quality-skills", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "perf-dual-e2e-"));
    const dataDir = join(tempRoot, "data");
    const outDir = join(tempRoot, "published");
    const demoRepo = join(tempRoot, "demo-repo");
    await mkdir(join(demoRepo, "public"), { recursive: true });
    await mkdir(join(demoRepo, "deploy"), { recursive: true });
    const indexHtml = '<!DOCTYPE html>\n<html>\n<head>\n  <link rel="preload" href="<%= BASE_URL %>fonts/remixicon-4.9.1.woff2" as="font" type="font/woff2" crossorigin>\n</head>\n<body><div id="app"></div></body>\n</html>\n';
    const nginxConf = 'gzip on;\nadd_header Cache-Control "public, max-age=31536000, immutable";\n';
    const indexFile = join(demoRepo, "public/index.html");
    const nginxFile = join(demoRepo, "deploy/nginx-static-assets.conf");
    await writeFile(indexFile, indexHtml);
    await writeFile(nginxFile, nginxConf);

    // 不传 skillRoot / guidanceLock，验证开箱默认使用内置 perf-engineer/first-screen-sop
    const runtime = new CoreRuntime({
      dataDirectory: dataDir,
      scenarioDefaults: {
        device: { id: "desktop", userAgent: "perf-engineer", mobile: false },
        viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
        network: { id: "simulated-4g", downloadKbps: 1600, uploadKbps: 750, latencyMs: 150 },
        cpuSlowdownMultiplier: 4,
        cachePolicy: "cold",
        locale: "zh-CN",
        browserVersion: "demo-dual",
        lighthouseVersion: "12.8.2"
      },
      successfulSampleTarget: 2,
      collector: async (scn) => ({
        ...demoRepresentativeMeasurement(scn),
        metrics: { performanceScore: 57, lcpMs: 5400, fcpMs: 3000, speedIndexMs: 30900, tbtMs: 33, cls: 0 },
        diagnostics: [
          {
            auditId: "uses-text-compression",
            title: "Enable text compression",
            score: 0,
            displayValue: "Est savings of 471 KiB",
            wastedBytes: 471 * 1024,
            items: [{ url: `${DEMO_ORIGIN}/js/chunk-vendors.95072ffd.js`, wastedBytes: 240 * 1024 }]
          },
          {
            auditId: "cache-insight",
            title: "Use efficient cache lifetimes",
            score: 0,
            displayValue: "Est savings of 826 KiB",
            wastedBytes: 826 * 1024,
            items: [{ url: `${DEMO_ORIGIN}/js/chunk-vendors.95072ffd.js`, wastedBytes: 322 * 1024 }]
          }
        ]
      })
    });

    const mcp = createPerfEngineerMcpServer({
      runtime,
      defaultCapabilities: { hostName: "antigravity", preToolUseHook: true, readOnlyRules: true }
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "antigravity", version: "2.0.0" });

    try {
      await Promise.all([mcp.server.connect(serverTransport), client.connect(clientTransport)]);
      const created = parseToolJson((await client.callTool({
        name: "perf_create_run",
        arguments: { request: { requestedUrl: DEMO_ORIGIN, repositoryPath: demoRepo, loginRequired: false } }
      })) as never);
      const confirmed = parseToolJson((await client.callTool({
        name: "perf_confirm_scenario",
        arguments: { runId: created.runId, expectedRevision: created.revision }
      })) as never);
      const started = parseToolJson((await client.callTool({
        name: "perf_start_measurement",
        arguments: { runId: created.runId, expectedRevision: confirmed.revision }
      })) as never);
      await runtime.waitForOperation(started.data.operationId);
      const op = parseToolJson((await client.callTool({
        name: "perf_get_operation",
        arguments: { operationId: started.data.operationId }
      })) as never);

      const sourcePhase = parseToolJson((await client.callTool({
        name: "perf_claim_source_phase",
        arguments: { runId: created.runId }
      })) as never);
      expect(sourcePhase.input.diagnostics).toHaveLength(2);

      // 用 perf_read_anchor 只读获取真实片段与 SHA-256 指纹
      const indexAnchor = parseToolJson((await client.callTool({
        name: "perf_read_anchor",
        arguments: { runId: created.runId, path: "public/index.html", startLine: 4, endLine: 4 }
      })) as never);
      const nginxAnchor = parseToolJson((await client.callTool({
        name: "perf_read_anchor",
        arguments: { runId: created.runId, path: "deploy/nginx-static-assets.conf", startLine: 1, endLine: 2 }
      })) as never);

      const packets = sourcePhase.input.issuePackets as Array<{ issue: { issueId: string; evidenceIds: string[] } }>;
      const evdOf = (issueId: string) => packets.find((p) => p.issue.issueId === issueId)!.issue.evidenceIds[0]!;
      const liveClaimId = createClaimId();
      const localClaimId = createClaimId();

      const claimsSubmitted = parseToolJson((await client.callTool({
        name: "perf_submit_claims",
        arguments: {
          runId: created.runId,
          expectedRevision: op.runRevision,
          phaseExecutionId: sourcePhase.phaseExecutionId,
          sourceAnalysis: {
            versionParity: {
              status: "mismatch",
              summary: "线上为 8 月初旧构建（846 KB 未压缩），本地仓库已做过一轮拆包精简但尚未发版。",
              liveFingerprint: "chunk-vendors.95072ffd.js",
              localFingerprint: "chunk-vendors.47db755e.js"
            },
            executiveSummary: {
              headline: "线上页面打开明显偏慢（综合分 57/100），主因是服务器没开压缩和缓存，且线上还是旧构建版本。",
              coreReasons: [
                "线上 Nginx 未开启 gzip 压缩与静态资源长缓存，白白多传约 471 KB。",
                "本地代码仍预加载了 185 KB 全量图标字体，可替换为现成的 3.8 KB 子集字体。"
              ]
            },
            notRecommended: [
              { item: "本次不要大改业务组件架构", reason: "当前点击卡顿仅 33 毫秒且无画面抖动，先把压缩、缓存、字体和发版落地即可见效。" }
            ],
            sopChecklist: [
              { dimension: "1. Bundle 瘦身与拆包", status: "finding", summary: "线上仍是旧构建，本地已拆包待上线", recommendation: "清理本地残留后重新构建并同步上线", relatedClaimIds: [liveClaimId] },
              { dimension: "3. 图片全链路优化", status: "healthy", summary: "首屏未发现超大未压缩图片或漏懒加载大图", recommendation: "保持现状，暂无需改动" },
              { dimension: "5. 缓存与传输治理", status: "finding", summary: "线上 Nginx 未开 gzip 与静态资源长缓存", recommendation: "在生产 Nginx 引入 deploy/nginx-static-assets.conf 并重载", relatedClaimIds: [liveClaimId] }
            ],
            coverage: {
              repositoryRoot: demoRepo,
              projectTypeCandidates: ["vue-cli"],
              packageFiles: [],
              buildConfigFiles: [],
              entryFiles: [{ ...indexAnchor, role: "entry" }],
              routeOrPageFiles: [],
              assetDirectories: [],
              styleFiles: [],
              deploymentConfigFiles: [{ ...nginxAnchor, role: "deploy-config" }],
              searchedPatterns: ["remixicon", "gzip"],
              searchedButRejected: [],
              limitations: []
            },
            issueAnalyses: [
              { issueId: "issue_lcpMs", outcome: "conflict", summary: "线上与本地版本不一致，线上缺压缩和缓存且为旧构建。", claimIds: [liveClaimId], evidenceIds: [evdOf("issue_lcpMs")], unknowns: [] },
              { issueId: "issue_fcpMs", outcome: "conflict", summary: "线上静态资源未压缩/未缓存。", claimIds: [liveClaimId], evidenceIds: [evdOf("issue_fcpMs")], unknowns: [] },
              { issueId: "issue_speedIndexMs", outcome: "conflict", summary: "线上旧版本首屏传输过大。", claimIds: [liveClaimId], evidenceIds: [evdOf("issue_speedIndexMs")], unknowns: [] }
            ],
            claims: [
              {
                claimId: liveClaimId,
                revision: 0,
                issueId: "issue_fcpMs",
                scope: "live-runtime",
                title: "服务器未开启文件压缩与静态缓存",
                phenomenon: "线上 JS/CSS 响应头缺少 Content-Encoding 和 Cache-Control。",
                estimatedImpact: "开启压缩后首屏可少传约 471 KB；开启长缓存后回访可省约 826 KB。",
                recommendedFix: "在生产 Nginx 引入 deploy/nginx-static-assets.conf 并重载配置。",
                statement: "Live Nginx omits gzip compression and Cache-Control headers.",
                sourceRole: "deploy-config",
                deploymentConfigStatus: "conflicting-config",
                whyThisFile: "仓库 deploy/nginx-static-assets.conf 已写好规则，但线上未生效。",
                runtimeUrls: [`${DEMO_ORIGIN}/js/chunk-vendors.9f8e7d.js`],
                initiatorChain: ["document -> js/chunk-vendors.9f8e7d.js"],
                buildOutputMapping: ["deploy/nginx-static-assets.conf -> production nginx"],
                searchedAlternatives: [{ path: indexFile, reason: "HTML 不能控制服务端响应头" }],
                confidence: "high",
                locations: [nginxAnchor],
                runtimeEvidenceIds: [evdOf("issue_fcpMs")],
                mappingEvidence: [{ kind: "candidate", runtimeEvidenceId: evdOf("issue_fcpMs"), description: "Live static assets miss gzip and cache headers" }],
                causalEvidence: [{ kind: "static-delivery", runtimeEvidenceId: evdOf("issue_fcpMs"), description: "Uncompressed assets delay FCP/LCP" }],
                supportingEvidence: [{ evidenceId: evdOf("issue_fcpMs"), description: "Lighthouse reports 471 KiB text compression savings" }],
                counterEvidence: [{ evidenceId: evdOf("issue_fcpMs"), description: "Repo nginx snippet already declares gzip on" }],
                alternatives: [],
                unknowns: [],
                preserveBehaviors: ["SPA fallback to /index.html"],
                suggestedChecks: [{ kind: "network", description: "curl -I verifies Content-Encoding and Cache-Control" }]
              },
              {
                claimId: localClaimId,
                revision: 0,
                issueId: "issue_fcpMs",
                scope: "local-source",
                title: "首页仍在预加载 185 KB 全量图标字体",
                phenomenon: "public/index.html 第 4 行预加载了 remixicon-4.9.1.woff2 全量字体。",
                estimatedImpact: "替换为子集字体后首屏字体下载可减少约 180 KB。",
                recommendedFix: "将 public/index.html 中的字体预加载改为子集字体或移除冗余预加载。",
                statement: "public/index.html preloads full remixicon-4.9.1.woff2 font.",
                sourceRole: "entry",
                whyThisFile: "入口 HTML 直接声明了全量字体 preload，首屏必然抢占带宽。",
                runtimeUrls: [`${DEMO_ORIGIN}/fonts/remixicon-4.9.1.woff2`],
                initiatorChain: ["document -> fonts/remixicon-4.9.1.woff2"],
                buildOutputMapping: ["public/index.html -> /index.html"],
                searchedAlternatives: [{ path: nginxFile, reason: "服务端配置无法消除 HTML 里的全量字体预加载" }],
                confidence: "high",
                locations: [indexAnchor],
                runtimeEvidenceIds: [evdOf("issue_fcpMs")],
                mappingEvidence: [{ kind: "asset", runtimeEvidenceId: evdOf("issue_fcpMs"), description: "Entry HTML preloads full font" }],
                causalEvidence: [{ kind: "css-blocking", runtimeEvidenceId: evdOf("issue_fcpMs"), description: "Oversized font preload competes with initial render bandwidth" }],
                supportingEvidence: [{ evidenceId: evdOf("issue_fcpMs"), description: "Verified preload link in public/index.html" }],
                counterEvidence: [],
                alternatives: [],
                unknowns: [],
                preserveBehaviors: ["页面所有图标正常显示"],
                suggestedChecks: [{ kind: "build", description: "构建产物 index.html 不再包含 remixicon-4.9.1.woff2" }]
              }
            ],
            unknowns: []
          }
        }
      })) as never);
      expect(claimsSubmitted.status).toBe("TASK_PLANNING");

      const taskPhase = parseToolJson((await client.callTool({
        name: "perf_claim_task_phase",
        arguments: { runId: created.runId }
      })) as never);
      expect(taskPhase.input.versionParity.status).toBe("mismatch");

      const codeTaskId = createTaskId();
      const opsTaskId = createTaskId();
      const deployTaskId = createTaskId();
      const tasksSubmitted = parseToolJson((await client.callTool({
        name: "perf_submit_tasks",
        arguments: {
          runId: created.runId,
          expectedRevision: claimsSubmitted.revision,
          phaseExecutionId: taskPhase.phaseExecutionId,
          tasks: [
            {
              taskId: codeTaskId,
              kind: "code-execution",
              scope: "local-code",
              executionOrder: 1,
              issueIds: ["issue_fcpMs"],
              claimIds: [localClaimId],
              evidenceIds: [evdOf("issue_fcpMs")],
              priority: "P0",
              priorityRationale: "直接去掉 185 KB 冗余字体预加载",
              title: "去掉全量图标字体预加载，改用子集字体",
              problemSummary: "public/index.html 仍在预加载 185 KB 全量图标字体。",
              currentCodeFacts: ["public/index.html 第 4 行预加载 remixicon-4.9.1.woff2"],
              allowedFiles: [{ path: indexFile, digest: indexAnchor.fileDigest }],
              prohibitedFiles: [nginxFile],
              requiredChanges: [{ action: "替换预加载", description: "删除全量 remixicon-4.9.1.woff2 预加载标签" }],
              preserveBehaviors: ["页面所有可见图标不缺字、不错位"],
              dependencies: [],
              conflicts: [],
              risks: [{ description: "缺失个别图标", mitigation: "上线前逐页核对图标渲染" }],
              acceptanceChecks: [{ kind: "diff", description: "仅修改 public/index.html" }],
              stopConditions: ["如果发现某个页面用到了子集之外的图标，立即停止并补充子集"],
              rollbackGuidance: ["git checkout -- public/index.html"],
              evidenceLimitations: [],
              repositorySnapshotId: `snapshot_${created.runId}`
            },
            {
              taskId: opsTaskId,
              kind: "ops-action",
              scope: "live-ops",
              executionOrder: 2,
              issueIds: ["issue_fcpMs", "issue_speedIndexMs"],
              claimIds: [liveClaimId],
              evidenceIds: [evdOf("issue_fcpMs")],
              priority: "P0",
              priorityRationale: "线上未开启压缩和缓存是最大首屏瓶颈",
              title: "在生产服务器 Nginx 开启 gzip 压缩与静态长缓存",
              problemSummary: "线上 JS/CSS 缺少 Content-Encoding 和 Cache-Control 响应头。",
              currentCodeFacts: ["deploy/nginx-static-assets.conf 已配置规则但未在生产生效"],
              allowedFiles: [],
              referenceFiles: ["deploy/nginx-static-assets.conf"],
              prohibitedFiles: [nginxFile],
              requiredChanges: [{ action: "启用配置", description: "将 deploy/nginx-static-assets.conf 引入线上 Nginx server 块并执行 nginx -t && nginx -s reload" }],
              preserveBehaviors: ["index.html 不做强缓存，SPA 路由回退正常"],
              dependencies: [],
              conflicts: [],
              risks: [{ description: "Nginx 配置语法错误", mitigation: "reload 前先执行 nginx -t" }],
              acceptanceChecks: [{ kind: "network", description: "curl -I 确认静态资源返回 Content-Encoding: gzip 与 Cache-Control" }],
              stopConditions: ["nginx -t 报错立即停止"],
              rollbackGuidance: ["撤回 include 并 reload Nginx"],
              evidenceLimitations: ["生产 Nginx 实际路径位于服务器侧"],
              repositorySnapshotId: `snapshot_${created.runId}`
            },
            {
              taskId: deployTaskId,
              kind: "deploy-action",
              scope: "live-deploy",
              executionOrder: 3,
              issueIds: ["issue_lcpMs", "issue_fcpMs"],
              claimIds: [liveClaimId],
              evidenceIds: [evdOf("issue_lcpMs")],
              priority: "P0",
              priorityRationale: "线上仍是旧构建，需要发版对齐本地优化",
              title: "重新构建并发布最新前端产物到线上",
              problemSummary: "线上产物哈希与本地仓库不一致。",
              currentCodeFacts: ["本地已完成最新优化，待构建上线"],
              allowedFiles: [],
              prohibitedFiles: [],
              requiredChanges: [{ action: "构建发布", description: "完成本地代码任务后重新 build 并将新 dist 发布到线上服务器" }],
              preserveBehaviors: ["发布前备份旧 dist 目录以便秒级回滚"],
              dependencies: [codeTaskId, opsTaskId],
              conflicts: [],
              risks: [{ description: "线上缓存旧入口", mitigation: "确保 index.html 为 no-cache" }],
              acceptanceChecks: [{ kind: "network", description: "线上页面引用的 JS/CSS 文件名与本地最新 dist/ 一致" }],
              stopConditions: ["构建报错或核心页面白屏立即停止并回滚"],
              rollbackGuidance: ["切回发版前备份的 dist 目录"],
              evidenceLimitations: [],
              repositorySnapshotId: `snapshot_${created.runId}`
            }
          ]
        }
      })) as never);
      expect(tasksSubmitted.status).toBe("TASK_GATING");

      const compiled = parseToolJson((await client.callTool({
        name: "perf_compile_artifacts",
        arguments: { runId: created.runId, expectedRevision: tasksSubmitted.revision, outputDirectory: outDir }
      })) as never);
      expect(compiled.status).toBe("COMPLETED");

      const reportMd = await readFile(join(outDir, "report.md"), "utf8");
      const tasksMd = await readFile(join(outDir, "perf-tasks.md"), "utf8");
      expect(reportMd).toContain("线上运行版本与本地代码仓库不一致");
      expect(reportMd).toContain("## 二、线上分析（当前已部署版本的问题）");
      expect(reportMd).toContain("## 三、代码分析（本地仓库当前源码的问题）");
      expect(reportMd).toContain("57 分");
      expect(reportMd).toContain("471 KB");
      expect(reportMd).toContain("首屏 SOP 逐项排查覆盖");
      expect(reportMd).toContain("3. 图片全链路优化");
      expect(reportMd).toContain("现状与阻塞原因");
      expect(reportMd).toContain("解决方向");
      expect(reportMd).toContain("【本地代码｜P0】");
      expect(reportMd).toContain("perf-engineer/first-screen-sop");
      expect(tasksMd).toContain("live_local_parity: mismatch");
      expect(tasksMd).toContain(codeTaskId);
      expect(tasksMd).toContain(opsTaskId);
      expect(tasksMd).toContain(deployTaskId);
      expect(existsSync(join(outDir, "evidence/measurement-summary.json"))).toBe(true);
      expect(existsSync(join(outDir, "evidence/network.json"))).toBe(true);
      expect(existsSync(join(outDir, "evidence/diagnostics.json"))).toBe(true);
    } finally {
      await client.close();
      await mcp.server.close();
      await runtime.close();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
