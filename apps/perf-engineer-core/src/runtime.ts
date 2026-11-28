import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  PROTOCOL_VERSION,
  agentDefinitionManifest,
  createArtifactId,
  createEvidenceId,
  createOperationId,
  createPhaseExecutionId,
  parseDiagnosticRequest,
  parseEvidenceProjectionRequest,
  parseHostCapabilities,
  resolveReadOnlyProtectionLevel,
  type AgentPhaseMetadata,
  type BridgeMode,
  type CoreResult,
  type DiagnosticCompletion,
  type DiagnosticRequest,
  type EvidenceProjectionRequest,
  type EvidenceProjectionResponse,
  type EvidenceRefSummary,
  type HostCapabilities,
  type McpClientInfo,
  type PhaseLease,
  type PolicyViolation,
  type RunAgentPhaseRequest,
  type RunId,
  type RunMode,
  type ScenarioDefinition
} from "@perf-engineer/contracts";
import { ClaimGate, createRepositorySnapshot, type ClaimGateDecision, type SourceAnalysisResult, type SourceClaim } from "@perf-engineer/attribution";
import {
  BrowserSessionBroker,
  CoreVisibleLoginLauncher,
  LighthouseRunner,
  aggregateMeasurements,
  collectBaseline,
  compareRetest,
  createScenario,
  detectVisibleBrowserCapability,
  isAbortError,
  type BrowserMeasurement,
  type NetworkRequest,
  type ScenarioDefaults,
  type VisibleBrowserCapability,
  type VisibleLoginHost
} from "@perf-engineer/browser";
import { DiagnosticMetrics, DiagnosticRunService, LocalRepositoryEvidencePort, RedactedDiagnosticLogger } from "@perf-engineer/core";
import { EvidenceGraph, createConfirmedRuntimeIssue, type ClsCausalEvidence, type DocumentTimingEvidence, type LcpCausalEvidence, type LoadingMetricEvidence, type ResourceEvidence, type RuntimeIssue, type RuntimeIssueCausalEvidence } from "@perf-engineer/evidence";
import { PinnedPerformanceGuidanceProvider, formatPlaybookSummary, loadDiagnosticPlaybook, type GuidanceLock } from "@perf-engineer/guidance";
import { TaskGate, type TaskGateDecision, type TaskProposal } from "@perf-engineer/planning";
import { compileArtifacts, evaluateReportQuality, publishArtifacts, type EvidenceIndexItem, type ImportantIssueDisposition, type RuntimeEvidenceSummary } from "@perf-engineer/reporting";
import { ContentAddressedArtifactStore, SqliteRunStore, purgeExpiredArtifacts, type OperationRecord, type RetentionPolicy } from "@perf-engineer/run-store";
import { ActiveRunRegistry } from "./active-runs.js";
import { validateSourceAnalysisResult, validateSourceClaims, validateTaskProposals } from "./dispatcher.js";
import { computeNextActions } from "./next-actions.js";

interface RunData {
  /** RunData 是内存态工作集；关键节点会同步到 RunStore 以支持恢复。 */
  graph: EvidenceGraph;
  measurements: BrowserMeasurement[];
  issues: RuntimeIssue[];
  claims: SourceClaim[];
  sourceAnalysis: SourceAnalysisResult | undefined;
  phaseMetadata: AgentPhaseMetadata[];
  runtimeEvidence: RuntimeEvidenceSummary[];
  claimDecisions: ClaimGateDecision[];
  tasks: TaskProposal[];
  taskDecisions: TaskGateDecision[];
  artifacts: Array<{ artifactId: string; digest: string }>;
  loginSessionId?: string;
  loginProfileDirectory?: string;
}

function emptyRunData(): RunData {
  return {
    graph: new EvidenceGraph(),
    measurements: [],
    issues: [],
    claims: [],
    sourceAnalysis: undefined,
    phaseMetadata: [],
    runtimeEvidence: [],
    claimDecisions: [],
    tasks: [],
    taskDecisions: [],
    artifacts: []
  };
}

export interface OperationProgressEvent {
  operationId: string;
  runId: RunId;
  progress: number;
  total: number;
  message: string;
}

export interface CoreRuntimeOptions {
  /** dataDirectory 存放 run 数据库、原始产物和最终 report/tasks。 */
  dataDirectory: string;
  /** 可选：外接锁定版 web-quality-skills 根目录；未提供时默认使用仓库内置的 first-screen-sop。 */
  skillRoot?: string;
  guidanceLock?: GuidanceLock;
  scenarioDefaults: ScenarioDefaults;
  stateDirectory?: string;
  instanceId?: string;
  phaseLeaseTtlMs?: number;
  successfulSampleTarget?: number;
  maximumSampleAttempts?: number;
  collector?: (scenario: ScenarioDefinition, options: { userDataDir?: string; signal?: AbortSignal }) => Promise<BrowserMeasurement>;
  visibleLoginLauncher?: VisibleLoginHost;
  checkVisibleBrowser?: () => Promise<VisibleBrowserCapability>;
  onOperationProgress?: (event: OperationProgressEvent) => void;
}

interface ActiveOperationHandle {
  controller: AbortController;
  promise: Promise<void>;
}

const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;

export class CoreRuntime {
  /** CoreRuntime 是主编排器：它管理状态、租约、异步采集、门禁和发布，但不直接理解业务源码。 */
  readonly instanceId: string;
  readonly activeRuns: ActiveRunRegistry;
  private readonly store: SqliteRunStore;
  private readonly artifacts: ContentAddressedArtifactStore;
  private readonly runs = new Map<RunId, RunData>();
  private readonly activeOperations = new Map<string, ActiveOperationHandle>();
  private readonly service: DiagnosticRunService;
  private readonly guidance?: PinnedPerformanceGuidanceProvider;
  private readonly sessionBroker: BrowserSessionBroker;
  private readonly metrics = new DiagnosticMetrics();
  private readonly logger = new RedactedDiagnosticLogger();

  constructor(private readonly options: CoreRuntimeOptions) {
    this.instanceId = options.instanceId ?? `inst_${randomUUID().replaceAll("-", "")}`;
    this.store = new SqliteRunStore(join(options.dataDirectory, "runs.sqlite"));
    this.artifacts = new ContentAddressedArtifactStore(join(options.dataDirectory, "artifacts"));
    this.service = new DiagnosticRunService(this.store);
    if (options.skillRoot && options.guidanceLock) {
      this.guidance = new PinnedPerformanceGuidanceProvider(options.guidanceLock);
    }
    this.sessionBroker = new BrowserSessionBroker(
      join(options.dataDirectory, "login-profiles"),
      options.visibleLoginLauncher ?? new CoreVisibleLoginLauncher()
    );
    this.activeRuns = new ActiveRunRegistry(
      options.stateDirectory ?? process.env.PERF_ENGINEER_STATE_DIR ?? join(options.dataDirectory, "state")
    );
  }

  async close(): Promise<void> {
    for (const handle of this.activeOperations.values()) {
      handle.controller.abort();
    }
    await Promise.allSettled([...this.activeOperations.values()].map((handle) => handle.promise));
    this.activeOperations.clear();
    this.store.close();
  }

  /** 测试或同步编排器可等待指定异步操作完成，不改变 startMeasurement 的非阻塞语义。 */
  async waitForOperation(operationId: string): Promise<OperationRecord | undefined> {
    const active = this.activeOperations.get(operationId);
    if (active) await active.promise;
    return this.store.getOperation(operationId);
  }

  async negotiateCapabilities(params: {
    request: DiagnosticRequest;
    capabilities: HostCapabilities;
    runMode?: RunMode;
    bridgeMode?: BridgeMode;
    clientInfo?: McpClientInfo;
  }): Promise<CoreResult<{ runnable: boolean; missingCapabilities: string[]; readOnlyProtectionLevel: ReturnType<typeof resolveReadOnlyProtectionLevel>; runMode: RunMode }>> {
    /** createRun 阶段先做能力检查；需要登录时由 Core 预检本机带界面浏览器能力。 */
    const parsedRequest = parseDiagnosticRequest(params.request);
    const runMode: RunMode = parsedRequest.runMode ?? params.runMode ?? "production";
    const normalizedRequest: DiagnosticRequest = { ...parsedRequest, runMode };
    const parsedCapabilities = parseHostCapabilities(params.capabilities);
    const mergedCapabilities: HostCapabilities = {
      ...parsedCapabilities,
      ...(params.clientInfo ? { clientInfo: params.clientInfo } : {})
    };
    if (normalizedRequest.loginRequired) {
      const visibleCheck = await (this.options.checkVisibleBrowser ?? detectVisibleBrowserCapability)();
      if (!visibleCheck.available) {
        mergedCapabilities.visibleLoginBrowser = false;
      }
    }

    const result = await this.service.createRun(normalizedRequest, mergedCapabilities);
    this.metrics.startStage(result.runId, "CAPABILITY_CHECKING");
    this.logger.record({ runId: result.runId, stage: "CAPABILITY_CHECKING", event: result.data?.runnable ? "capability.accepted" : "capability.rejected" });
    if (result.data?.runnable) {
      await this.activeRuns.register({
        runId: result.runId,
        repositoryPath: normalizedRequest.repositoryPath,
        pid: process.pid,
        expiresAt: new Date(Date.now() + this.leaseTtlMs()).toISOString()
      });
      await this.writeCheckpoint(result.runId);
    }
    return this.withNextActions({
      ...result,
      data: {
        runnable: result.data?.runnable ?? false,
        missingCapabilities: result.data?.missingCapabilities ?? [],
        readOnlyProtectionLevel: resolveReadOnlyProtectionLevel(mergedCapabilities),
        runMode
      }
    });
  }

  negotiateProtocol(params: { supportedProtocol: { minimum: string; maximum: string } }): { selectedProtocol: string; compatible: boolean; missingCapabilities: string[] } {
    /** 协议只按主版本兼容，避免 1.x 与 2.x 混用。 */
    const compatible = params.supportedProtocol.minimum.split(".")[0] === PROTOCOL_VERSION.split(".")[0]
      && params.supportedProtocol.maximum.split(".")[0] === PROTOCOL_VERSION.split(".")[0];
    return { selectedProtocol: PROTOCOL_VERSION, compatible, missingCapabilities: [] };
  }

  async confirmScenario(params: { runId: RunId; expectedRevision: number }): Promise<CoreResult<{ scenario: ScenarioDefinition }>> {
    /** 场景冻结后，后续采集、源码分析、施工单都必须引用同一个 scenarioVersion。 */
    const run = await this.requireRun(params.runId);
    const scenario = createScenario(run.request, this.options.scenarioDefaults);
    this.runs.set(params.runId, emptyRunData());
    await this.persistRunData(params.runId);
    const result = await this.service.confirmScenario(params.runId, params.expectedRevision, scenario);
    this.metrics.finishStage(params.runId, "CAPABILITY_CHECKING");
    this.metrics.startStage(params.runId, result.status);
    await this.writeCheckpoint(params.runId);
    return this.withNextActions(result);
  }

  async beginLogin(params: { runId: RunId }): Promise<CoreResult<{ sessionId: string; status: string; instructions: string }>> {
    /** 由 Core 自己打开独立 0o700 profile 的带界面浏览器窗口；无图形环境时以宿主能力缺失停止。 */
    const run = await this.requireRun(params.runId);
    if (!run.scenario) throw new Error("Scenario has not been confirmed");
    if (run.status !== "WAITING_FOR_LOGIN") {
      throw new Error(`Cannot begin visible login in run status ${run.status}`);
    }
    const visibleCheck = await (this.options.checkVisibleBrowser ?? detectVisibleBrowserCapability)();
    if (!visibleCheck.available) {
      const failed = await this.service.advance(params.runId, run.revision, "FAILED", "login.blocked.host-capability", {
        reason: visibleCheck.reason ?? "Visible login browser unavailable"
      });
      await this.activeRuns.unregister(params.runId);
      return this.withNextActions({
        ...failed,
        data: { sessionId: "", status: "blocked-host-capability", instructions: visibleCheck.reason ?? "Visible login browser unavailable" },
        errors: [{
          code: "CAPABILITY_MISSING",
          stage: "WAITING_FOR_LOGIN",
          severity: "fatal",
          retryable: false,
          userAction: "Run Perf Engineer in an environment with a visible browser window for authenticated targets.",
          message: `Missing required capability visibleLoginBrowser: ${visibleCheck.reason ?? "No GUI display available"}`
        }]
      });
    }
    const session = await this.sessionBroker.beginVisibleLogin(run.scenario.requestedUrl);
    const data = await this.requireData(params.runId);
    data.loginSessionId = session.sessionId;
    data.loginProfileDirectory = session.profileDirectory;
    await this.persistRunData(params.runId);
    return this.withNextActions({
      protocolVersion: PROTOCOL_VERSION,
      runId: params.runId,
      revision: run.revision,
      status: run.status,
      data: {
        sessionId: session.sessionId,
        status: session.status,
        instructions: "A visible browser window has been opened with an isolated profile. Complete login manually, then confirm login."
      },
      errors: []
    });
  }

  async confirmLogin(params: { runId: RunId; expectedRevision: number }): Promise<CoreResult<undefined>> {
    const data = await this.requireData(params.runId);
    if (data.loginSessionId && this.sessionBroker.get(data.loginSessionId)?.status === "WAITING_FOR_LOGIN") {
      const confirmed = await this.sessionBroker.confirmLogin(data.loginSessionId);
      data.loginProfileDirectory = confirmed.profileDirectory;
      await this.persistRunData(params.runId);
    }
    const result = await this.service.advance(params.runId, params.expectedRevision, "SCENARIO_READY", "login.confirmed");
    this.metrics.startStage(params.runId, "SCENARIO_READY");
    await this.writeCheckpoint(params.runId);
    return this.withNextActions(result);
  }

  async startMeasurement(params: { runId: RunId; expectedRevision: number }): Promise<CoreResult<{ operationId: string; operationStatus: "RUNNING" }>> {
    /** 测量改为非阻塞异步任务：立即返回 operationId 和 nextActions，后台执行并推送进度。 */
    const run = await this.requireRun(params.runId);
    if (!run.scenario) throw new Error("Scenario has not been confirmed");
    const measuring = await this.service.advance(params.runId, params.expectedRevision, "MEASURING", "measurement.started");
    this.metrics.finishStage(params.runId, "SCENARIO_READY");
    this.metrics.startStage(params.runId, "MEASURING");
    const operationId = createOperationId();
    const startedAt = new Date().toISOString();
    await this.store.saveOperation({
      operationId,
      runId: params.runId,
      kind: "measurement",
      status: "RUNNING",
      progress: 0,
      ownerInstanceId: this.instanceId,
      message: "Starting baseline Lighthouse measurement",
      startedAt,
      updatedAt: startedAt
    });
    const controller = new AbortController();
    const promise = this.runMeasurementBackground(params.runId, operationId, run.scenario, startedAt, controller.signal)
      .finally(() => {
        this.activeOperations.delete(operationId);
      });
    this.activeOperations.set(operationId, { controller, promise });

    return {
      ...measuring,
      data: { operationId, operationStatus: "RUNNING" },
      nextActions: computeNextActions("MEASURING", { runId: params.runId, revision: measuring.revision, operationId, operationStatus: "RUNNING" })
    };
  }

  private async runMeasurementBackground(
    runId: RunId,
    operationId: string,
    scenario: ScenarioDefinition,
    startedAt: string,
    signal: AbortSignal
  ): Promise<void> {
    try {
      const data = await this.requireData(runId);
      const targetSamples = this.options.successfulSampleTarget ?? 3;
      const maxAttempts = this.options.maximumSampleAttempts ?? 5;
      const collectFn = this.options.collector
        ? (scn: ScenarioDefinition, abortSignal?: AbortSignal) => this.options.collector!(scn, { ...(data.loginProfileDirectory ? { userDataDir: data.loginProfileDirectory } : {}), ...(abortSignal ? { signal: abortSignal } : {}) })
        : (scn: ScenarioDefinition, abortSignal?: AbortSignal) => {
            const runner = new LighthouseRunner(data.loginProfileDirectory ? { userDataDir: data.loginProfileDirectory } : {});
            return runner.collect(scn, abortSignal ? { signal: abortSignal } : undefined);
          };

      const batch = await collectBaseline(scenario, collectFn, targetSamples, maxAttempts, {
        signal,
        onProgress: async ({ completed, target, attempts, failures }) => {
          const progress = Math.min(0.95, Number((completed / Math.max(1, target)).toFixed(2)));
          const message = `Collected ${completed}/${target} successful samples (attempts=${attempts}, failures=${failures})`;
          await this.store.saveOperation({
            operationId,
            runId,
            kind: "measurement",
            status: "RUNNING",
            progress,
            ownerInstanceId: this.instanceId,
            message,
            startedAt,
            updatedAt: new Date().toISOString()
          });
          this.options.onOperationProgress?.({ operationId, runId, progress: completed, total: target, message });
        }
      });

      const latestOperation = await this.store.getOperation(operationId);
      if (signal.aborted || latestOperation?.status === "CANCELLED") {
        await this.markMeasurementCancelled(runId, operationId, startedAt);
        return;
      }

      if (batch.successful.length === 0) {
        throw new Error(`No successful Lighthouse measurements: ${batch.failures.map((failure) => failure.message).join(" | ") || "no failure detail was recorded"}`);
      }

      const aggregate = aggregateMeasurements(batch.successful);
      data.measurements.push(...batch.successful);
      for (const measurement of batch.successful) {
        /** 原始 Lighthouse JSON 作为 artifact 保存，永远不内联在 MCP 响应中。 */
        const reportArtifact = await this.artifacts.save(measurement.rawReport, { mimeType: "application/json", sensitivity: "internal", retentionClass: "standard" });
        await this.store.saveArtifact(reportArtifact.manifest);
        data.artifacts.push({ artifactId: reportArtifact.manifest.artifactId, digest: reportArtifact.manifest.digest });
        const evidenceId = createEvidenceId();
        data.graph.addNode({
          id: evidenceId,
          runId,
          scenarioId: scenario.scenarioId,
          type: "Measurement",
          schemaVersion: "1.0.0",
          revision: 0,
          producer: "lighthouse-runner",
          upstreamIds: [],
          payload: { measurementId: measurement.measurementId, artifactId: reportArtifact.manifest.artifactId, metrics: measurement.metrics }
        });
      }
      data.issues.push(...createIssues(runId, scenario, data.graph, aggregate.metrics, batch.successful));
      data.runtimeEvidence = createRuntimeEvidenceSummaries(data.issues, batch.successful);
      await this.persistRunData(runId);
      this.metrics.recordMeasurement(runId, aggregate.sampleCount, aggregate.stabilityVerified);

      const postCheck = await this.store.getOperation(operationId);
      if (signal.aborted || postCheck?.status === "CANCELLED") {
        await this.markMeasurementCancelled(runId, operationId, startedAt);
        return;
      }

      const completedAt = new Date().toISOString();
      await this.store.saveOperation({
        operationId,
        runId,
        kind: "measurement",
        status: "COMPLETED",
        progress: 1,
        ownerInstanceId: this.instanceId,
        message: `Completed ${batch.successful.length} baseline measurements`,
        startedAt,
        updatedAt: completedAt
      });
      this.options.onOperationProgress?.({ operationId, runId, progress: targetSamples, total: targetSamples, message: "Baseline measurement completed" });
      const current = await this.requireRun(runId);
      if (current.status === "MEASURING") {
        await this.service.advance(runId, current.revision, "EVIDENCE_READY", "measurement.completed", { operationId, aggregate, failures: batch.failures });
      }
      this.metrics.finishStage(runId, "MEASURING");
      this.metrics.startStage(runId, "SOURCE_ANALYSIS");
      await this.writeCheckpoint(runId);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        await this.markMeasurementCancelled(runId, operationId, startedAt);
        return;
      }
      const current = await this.store.getRun(runId);
      const timestamp = new Date().toISOString();
      await this.store.saveOperation({
        operationId,
        runId,
        kind: "measurement",
        status: "FAILED",
        progress: 0,
        ownerInstanceId: this.instanceId,
        message: error instanceof Error ? error.message : String(error),
        startedAt,
        updatedAt: timestamp
      });
      if (current && current.status === "MEASURING") {
        await this.service.advance(runId, current.revision, "FAILED", "measurement.failed", { operationId, message: error instanceof Error ? error.message : String(error) });
      }
      await this.cleanupRunResources(runId);
      this.metrics.finishStage(runId, "MEASURING", "failed");
      if (current) await this.writeCheckpoint(runId);
    }
  }

  private async markMeasurementCancelled(runId: RunId, operationId: string, startedAt: string): Promise<void> {
    await this.store.saveOperation({
      operationId,
      runId,
      kind: "measurement",
      status: "CANCELLED",
      progress: 0,
      ownerInstanceId: this.instanceId,
      message: "Cancelled by host",
      startedAt,
      updatedAt: new Date().toISOString()
    });
    const current = await this.store.getRun(runId);
    if (current && current.status === "MEASURING") {
      await this.service.advance(runId, current.revision, "CANCELLED", "operation.cancelled", { operationId });
    }
    await this.cleanupRunResources(runId);
    this.metrics.finishStage(runId, "MEASURING", "cancelled");
    if (current) await this.writeCheckpoint(runId);
  }

  async getIssuePackets(params: { runId: RunId }): Promise<unknown> {
    return this.buildCompactIssuePackets(params.runId);
  }

  async getEvidenceProjection(params: EvidenceProjectionRequest): Promise<EvidenceProjectionResponse> {
    /** 按稳定 evidenceId 或 artifactId 分页返回证据投影，拒绝跨运行或未知引用。 */
    const parsed = parseEvidenceProjectionRequest(params);
    await this.requireRun(parsed.runId);
    const data = await this.requireData(parsed.runId);
    const nodes = data.graph.listNodes(parsed.runId);
    const artifactIds = new Set(data.artifacts.map((item) => item.artifactId));

    if (parsed.evidenceId) {
      const node = nodes.find((candidate) => candidate.id === parsed.evidenceId);
      if (!node) {
        throw new Error(`Evidence ${parsed.evidenceId} does not belong to run ${parsed.runId} or has expired`);
      }
    }
    if (parsed.artifactId) {
      if (!artifactIds.has(parsed.artifactId)) {
        throw new Error(`Artifact ${parsed.artifactId} does not belong to run ${parsed.runId} or has expired`);
      }
      const stored = await this.store.getArtifact(parsed.artifactId);
      if (!stored) {
        throw new Error(`Artifact ${parsed.artifactId} has expired or was purged`);
      }
    }

    const offset = parsed.cursor ? Number.parseInt(parsed.cursor, 10) : 0;
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error(`Invalid pagination cursor: ${parsed.cursor}`);
    }
    const limit = Math.min(parsed.limit ?? 20, 100);
    const representative = selectRepresentativeMeasurement(data.measurements);
    const allItems = projectEvidenceItems(parsed.projectionKind, data, representative);
    if (offset > allItems.length && allItems.length > 0) {
      throw new Error(`Pagination cursor ${offset} is out of range (totalCount=${allItems.length})`);
    }
    const page = allItems.slice(offset, offset + limit);
    const truncated = offset + page.length < allItems.length;
    return {
      runId: parsed.runId,
      ...(parsed.evidenceId ? { evidenceId: parsed.evidenceId } : {}),
      ...(parsed.artifactId ? { artifactId: parsed.artifactId } : {}),
      projectionKind: parsed.projectionKind,
      items: page,
      totalCount: allItems.length,
      truncated,
      ...(truncated ? { nextCursor: String(offset + page.length) } : {}),
      sourceArtifactIds: data.artifacts.map((item) => item.artifactId)
    };
  }

  async readSourceAnchor(params: {
    runId: RunId;
    path: string;
    startLine: number;
    endLine: number;
  }): Promise<{ path: string; startLine: number; endLine: number; snippet: string; fileDigest: string }> {
    /** 仅在已批准的被诊断仓库边界内只读提取代码片段与 SHA-256 指纹，供纯只读宿主 Agent 构造可验证 Claim 锚点。 */
    const run = await this.requireRun(params.runId);
    const repository = new LocalRepositoryEvidencePort(run.request.repositoryPath);
    const resolvedPath = resolve(run.request.repositoryPath, params.path);
    const snippet = await repository.readRange(resolvedPath, params.startLine, params.endLine);
    const fileDigest = await repository.digestFile(resolvedPath);
    return {
      path: resolvedPath,
      startLine: params.startLine,
      endLine: params.endLine,
      snippet,
      fileDigest
    };
  }

  async getDiagnosticPlaybook(params: {
    playbookId?: string;
    section?: string;
  } = {}): Promise<unknown> {
    /** 按需返回内置首屏深度排查 SOP Playbook（支持按章节读取以遵守 24 KiB MCP 预算）。 */
    const playbook = await loadDiagnosticPlaybook(params.playbookId);
    if (params.section) {
      const needle = params.section.trim().toLowerCase();
      const matched = playbook.sections.find(
        (s) => s.id.toLowerCase() === needle || s.heading.toLowerCase().includes(needle)
      );
      if (!matched) {
        return {
          ...formatPlaybookSummary(playbook),
          error: `Unknown playbook section '${params.section}'. Available sections: ${playbook.sections.map((s) => s.id).join(", ")}`
        };
      }
      return {
        playbookId: playbook.id,
        version: playbook.version,
        integrityDigest: playbook.integrityDigest,
        section: matched
      };
    }
    return {
      ...formatPlaybookSummary(playbook),
      content: playbook.content
    };
  }

  async getSourceAnalysisPhaseRequest(params: {
    runId: RunId;
    bridgeMode?: BridgeMode;
    clientInfo?: McpClientInfo;
  }): Promise<RunAgentPhaseRequest & { nextActions: ReturnType<typeof computeNextActions> }> {
    /** 签发单次 source-analysis 阶段租约并返回受体积约束的紧凑问题包和证据引用。 */
    const run = await this.requireRun(params.runId);
    if (!run.scenario) throw new Error("Scenario unavailable");
    if (!run.capabilities.agentPhaseExecution) throw new Error("Host does not support Agent phase execution");
    const data = await this.requireData(params.runId);
    const phase = agentDefinitionManifest.phases.find((candidate) => candidate.id === "source-analysis");
    if (!phase) throw new Error("Agent definition is missing source-analysis phase");

    const snapshotId = `snapshot_${params.runId}`;
    const issuePackets = await this.buildCompactIssuePackets(params.runId);
    const evidenceRefs = buildEvidenceRefs(params.runId, data);
    const representative = selectRepresentativeMeasurement(data.measurements);
    const compactDiagnostics = (representative?.diagnostics ?? []).map((diag) => ({
      auditId: diag.auditId,
      title: diag.title,
      ...(diag.displayValue ? { displayValue: diag.displayValue } : {}),
      ...(diag.wastedBytes === undefined ? {} : { wastedBytes: diag.wastedBytes }),
      ...(diag.wastedMs === undefined ? {} : { wastedMs: diag.wastedMs }),
      items: diag.items.slice(0, 5)
    }));
    const playbookSummary = formatPlaybookSummary(await loadDiagnosticPlaybook());
    const input = {
      runContext: {
        runId: params.runId,
        revision: run.revision,
        scenario: run.scenario,
        request: {
          requestedUrl: run.request.requestedUrl,
          repositoryPath: run.request.repositoryPath,
          loginRequired: run.request.loginRequired,
          runMode: run.request.runMode ?? "production"
        }
      },
      repositorySnapshot: createRepositorySnapshot(run.request.repositoryPath, run.scenario.scenarioId, [run.request.repositoryPath], {}, { snapshotId }),
      diagnosticPlaybook: {
        ...playbookSummary,
        fetchTool: "perf_get_sop",
        instruction: "Call perf_get_sop before concluding source analysis, inspect every SOP dimension using deep perf_get_evidence projections + local repo files, and populate sourceAnalysis.sopChecklist."
      },
      issuePackets,
      diagnostics: compactDiagnostics,
      runtimeEvidence: data.runtimeEvidence.map((item) => ({ ...item, facts: item.facts.slice(0, 6) })),
      availableProjections: [
        "top-assets",
        "image-audit",
        "script-and-third-party",
        "network-waterfall",
        "network-requests",
        "render-blocking",
        "lcp-breakdown",
        "long-tasks",
        "resource-headers"
      ],
      requiredCoverage: [
        "project type candidates",
        "package/build config files",
        "application entry files",
        "route or page files for the tested URL",
        "style/font/image/resource references",
        "deployment/static asset configuration candidates",
        "searched but rejected alternatives"
      ]
    };

    const lease = await this.issuePhaseLease({
      runId: params.runId,
      phaseId: "source-analysis",
      scenarioVersion: run.scenario.scenarioVersion,
      snapshotId,
      inputDigest: digestValue(input),
      bridgeMode: params.bridgeMode ?? "mcp-agent-driven",
      repositoryPath: run.request.repositoryPath
    });

    return {
      runId: params.runId,
      phaseExecutionId: lease.phaseExecutionId,
      phaseId: "source-analysis",
      snapshotId,
      agentDefinitionVersion: agentDefinitionManifest.definitionVersion,
      inputDigest: lease.inputDigest,
      expiresAt: lease.expiresAt,
      bridgeMode: lease.bridgeMode,
      input,
      evidenceRefs,
      truncated: false,
      outputSchema: "SourceAnalysisResult",
      allowedTools: phase.allowedTools,
      prohibitedActions: phase.prohibitedActions,
      nextActions: computeNextActions("SOURCE_ANALYSIS", { runId: params.runId, revision: run.revision })
    };
  }

  async getTaskPlanningPhaseRequest(params: {
    runId: RunId;
    bridgeMode?: BridgeMode;
    clientInfo?: McpClientInfo;
  }): Promise<RunAgentPhaseRequest & { nextActions: ReturnType<typeof computeNextActions> }> {
    /** 签发单次 task-planning 阶段租约，向宿主提供 ClaimGate 结果与规则。 */
    const run = await this.requireRun(params.runId);
    if (!run.scenario) throw new Error("Scenario unavailable");
    if (!run.capabilities.agentPhaseExecution) throw new Error("Host does not support Agent phase execution");
    const data = await this.requireData(params.runId);
    const phase = agentDefinitionManifest.phases.find((candidate) => candidate.id === "task-planning");
    if (!phase) throw new Error("Agent definition is missing task-planning phase");
    const snapshotId = `snapshot_${params.runId}`;
    const snapshot = createRepositorySnapshot(
      run.request.repositoryPath,
      run.scenario.scenarioId,
      [run.request.repositoryPath],
      Object.fromEntries(data.claims.flatMap((claim) => claim.locations.map((location) => [location.path, location.fileDigest]))),
      { snapshotId }
    );
    const hasVerifiedMapping = data.claimDecisions.some((decision) => decision.status === "accepted" && decision.evidenceLevel === "verified-source-mapping");
    /** 任务规划输入只传精简摘要与文件指纹，避免回传完整 coverage/snippet 触发 24 KiB 截断。 */
    const compactIssues = data.issues.map((issue) => ({
      issueId: issue.issueId,
      category: issue.category,
      severity: issue.severity,
      observedValue: issue.observations[0]?.observedValue,
      threshold: issue.observations[0]?.threshold,
      evidenceIds: issue.evidenceIds
    }));
    const compactClaims = data.claims.map((claim) => ({
      claimId: claim.claimId,
      issueId: claim.issueId,
      scope: claim.scope ?? "live-runtime",
      title: claim.title,
      statement: claim.statement,
      estimatedImpact: claim.estimatedImpact,
      locations: claim.locations.map((loc) => ({ path: loc.path, startLine: loc.startLine, endLine: loc.endLine, fileDigest: loc.fileDigest })),
      runtimeEvidenceIds: claim.runtimeEvidenceIds
    }));
    const input = {
      runContext: {
        runId: params.runId,
        revision: run.revision,
        requestedUrl: run.request.requestedUrl,
        repositoryPath: run.request.repositoryPath,
        scenarioVersion: run.scenario.scenarioVersion,
        runMode: run.request.runMode ?? "production"
      },
      repositorySnapshot: snapshot,
      versionParity: data.sourceAnalysis?.versionParity,
      issues: compactIssues,
      claims: compactClaims,
      claimGateResults: data.claimDecisions.map((d) => ({ claimId: d.claimId, status: d.status, evidenceLevel: d.evidenceLevel, reasons: d.reasons })),
      planningRules: {
        executionTasksAllowed: hasVerifiedMapping,
        supportedKinds: ["code-execution", "ops-action", "deploy-action", "investigation"],
        localCodeTasksRequireAcceptedLocalOrRuntimeClaim: true,
        opsAndDeployTasksDoNotModifyRepositoryFiles: true,
        singleTaskAcceptanceMustNotRequireLighthouseRerun: true
      }
    };

    const lease = await this.issuePhaseLease({
      runId: params.runId,
      phaseId: "task-planning",
      scenarioVersion: run.scenario.scenarioVersion,
      snapshotId,
      inputDigest: digestValue(input),
      bridgeMode: params.bridgeMode ?? "mcp-agent-driven",
      repositoryPath: run.request.repositoryPath
    });

    return {
      runId: params.runId,
      phaseExecutionId: lease.phaseExecutionId,
      phaseId: "task-planning",
      snapshotId,
      agentDefinitionVersion: agentDefinitionManifest.definitionVersion,
      inputDigest: lease.inputDigest,
      expiresAt: lease.expiresAt,
      bridgeMode: lease.bridgeMode,
      input,
      evidenceRefs: buildEvidenceRefs(params.runId, data),
      truncated: false,
      outputSchema: "TaskPlanningResult",
      allowedTools: phase.allowedTools,
      prohibitedActions: phase.prohibitedActions,
      nextActions: computeNextActions("TASK_PLANNING", { runId: params.runId, revision: run.revision })
    };
  }

  async submitSourceClaims(params: {
    runId: RunId;
    expectedRevision: number;
    phaseExecutionId?: string;
    claims?: SourceClaim[];
    sourceAnalysis?: SourceAnalysisResult;
    phaseMetadata?: Partial<AgentPhaseMetadata>;
    clientInfo?: McpClientInfo;
  }): Promise<CoreResult<undefined>> {
    /** 必须校验 Core 签发且未消费的 source-analysis 租约；payload 结构非法时保持租约未消费。 */
    const run = await this.requireRun(params.runId);
    if (!run.scenario) throw new Error("Scenario unavailable");
    const data = await this.requireData(params.runId);
    const leaseId = params.phaseExecutionId ?? params.phaseMetadata?.phaseExecutionId;
    const lease = await this.verifyPhaseLease(leaseId, params.runId, "source-analysis", run.scenario.scenarioVersion, `snapshot_${params.runId}`);

    // 结构校验必须在消费租约前完成，确保非结构化/畸形输出不消耗租约。
    if (params.sourceAnalysis !== undefined) {
      validateSourceAnalysisResult(params.sourceAnalysis);
    } else if (params.claims !== undefined && params.claims.length > 0) {
      validateSourceClaims(params.claims);
    } else {
      throw new Error("submitSourceClaims requires a structured SourceAnalysisResult or non-empty claims array");
    }

    const consumed = await this.store.consumePhaseLease(lease.phaseExecutionId);
    if (!consumed) {
      throw Object.assign(new Error(`Phase lease ${lease.phaseExecutionId} was already consumed`), { code: "PHASE_LEASE_CONSUMED" });
    }

    const violations = await this.syncViolations(params.runId);
    const canonicalMetadata = this.buildCanonicalPhaseMetadata(lease, run.capabilities, params.phaseMetadata, params.clientInfo, params.sourceAnalysis ?? params.claims, violations);

    await this.service.advance(params.runId, params.expectedRevision, "SOURCE_ANALYSIS", "source-analysis.started");
    data.phaseMetadata.push(canonicalMetadata);
    if (params.sourceAnalysis) data.sourceAnalysis = params.sourceAnalysis;
    const repository = new LocalRepositoryEvidencePort(run.request.repositoryPath);
    const claims = params.sourceAnalysis?.claims ?? params.claims ?? [];
    const digests: Record<string, string> = {};
    for (const claim of claims) {
      for (const location of claim.locations) {
        try {
          digests[location.path] = await repository.digestFile(location.path);
        } catch {
          // 单个锚点不可读时不终止整个分析，由 ClaimGate 给出 rejected/stale 原因。
        }
      }
    }
    const snapshot = createRepositorySnapshot(run.request.repositoryPath, run.scenario.scenarioId, [run.request.repositoryPath], digests, { snapshotId: `snapshot_${params.runId}` });
    const gate = new ClaimGate(repository, data.graph);
    const decisions = await Promise.all(claims.map((claim) => gate.evaluate(claim, snapshot)));
    data.claims.push(...claims);
    data.claimDecisions.push(...decisions);
    await this.persistRunData(params.runId);
    const current = await this.requireRun(params.runId);
    await this.service.advance(params.runId, current.revision, "CLAIM_GATING", "claims.gated", { accepted: decisions.filter((decision) => decision.status === "accepted").length });
    this.metrics.recordGate(params.runId, "claim", "accepted", decisions.filter((decision) => decision.status === "accepted").length);
    this.metrics.recordGate(params.runId, "claim", "rejected", decisions.filter((decision) => decision.status !== "accepted").length);
    this.metrics.finishStage(params.runId, "SOURCE_ANALYSIS");
    const gated = await this.requireRun(params.runId);
    const result = await this.service.advance(params.runId, gated.revision, "TASK_PLANNING", "task-planning.ready");
    this.metrics.startStage(params.runId, "TASK_PLANNING");
    await this.writeCheckpoint(params.runId);
    return this.withNextActions(result);
  }

  async submitTaskProposals(params: {
    runId: RunId;
    expectedRevision: number;
    phaseExecutionId?: string;
    tasks: TaskProposal[];
    phaseMetadata?: Partial<AgentPhaseMetadata>;
    clientInfo?: McpClientInfo;
  }): Promise<CoreResult<undefined>> {
    /** 必须校验 Core 签发且未消费的 task-planning 租约；非法 payload 不消费租约。 */
    const run = await this.requireRun(params.runId);
    if (!run.scenario) throw new Error("Scenario unavailable");
    const data = await this.requireData(params.runId);
    const leaseId = params.phaseExecutionId ?? params.phaseMetadata?.phaseExecutionId;
    const lease = await this.verifyPhaseLease(leaseId, params.runId, "task-planning", run.scenario.scenarioVersion, `snapshot_${params.runId}`);

    validateTaskProposals(params.tasks);

    const consumed = await this.store.consumePhaseLease(lease.phaseExecutionId);
    if (!consumed) {
      throw Object.assign(new Error(`Phase lease ${lease.phaseExecutionId} was already consumed`), { code: "PHASE_LEASE_CONSUMED" });
    }

    const violations = await this.syncViolations(params.runId);
    const canonicalMetadata = this.buildCanonicalPhaseMetadata(lease, run.capabilities, params.phaseMetadata, params.clientInfo, params.tasks, violations);
    data.phaseMetadata.push(canonicalMetadata);

    const snapshot = createRepositorySnapshot(
      run.request.repositoryPath,
      run.scenario.scenarioId,
      [run.request.repositoryPath],
      Object.fromEntries(data.claims.flatMap((claim) => claim.locations.map((location) => [location.path, location.fileDigest]))),
      { snapshotId: `snapshot_${params.runId}` }
    );
    const gate = new TaskGate();
    const context = {
      confirmedIssueIds: new Set(data.issues.filter((issue) => issue.confirmed).map((issue) => issue.issueId)),
      claimDecisions: new Map(data.claimDecisions.map((decision) => [decision.claimId, decision])),
      claimIssueIds: new Map(data.claims.map((claim) => [claim.claimId, claim.issueId])),
      claimScopes: new Map(data.claims.flatMap((claim) => (claim.scope ? [[claim.claimId, claim.scope] as const] : []))),
      snapshot,
      existingTasks: data.tasks
    };
    const decisions = params.tasks.map((task) => gate.evaluate(task, context));
    data.tasks.push(...params.tasks);
    data.taskDecisions.push(...decisions);
    await this.persistRunData(params.runId);
    const current = await this.requireRun(params.runId);
    const result = await this.service.advance(params.runId, current.revision, "TASK_GATING", "tasks.gated", { accepted: decisions.filter((decision) => decision.status === "accepted").length });
    this.metrics.recordGate(params.runId, "task", "accepted", decisions.filter((decision) => decision.status === "accepted").length);
    this.metrics.recordGate(params.runId, "task", "rejected", decisions.filter((decision) => decision.status !== "accepted").length);
    this.metrics.finishStage(params.runId, "TASK_PLANNING");
    await this.writeCheckpoint(params.runId);
    return this.withNextActions(result);
  }

  async recordPolicyViolation(params: {
    runId: RunId;
    toolName: string;
    category: string;
    reason: string;
    blocked: boolean;
    timestamp?: string;
  }): Promise<{ recorded: boolean; totalViolations: number }> {
    await this.requireRun(params.runId);
    await this.store.appendPolicyViolation({
      violationId: `viol_${randomUUID().replaceAll("-", "")}`,
      runId: params.runId,
      timestamp: params.timestamp ?? new Date().toISOString(),
      toolName: params.toolName,
      category: params.category,
      reason: params.reason,
      blocked: params.blocked
    });
    const all = await this.store.listPolicyViolations(params.runId);
    return { recorded: true, totalViolations: all.length };
  }

  async compileArtifacts(params: { runId: RunId; expectedRevision: number; outputDirectory?: string }): Promise<CoreResult<Record<string, unknown>>> {
    /** 发布阶段先同步策略违规、跑 ReportQualityGate，再写 report/tasks，并披露客户端与只读防护等级。 */
    const run = await this.requireRun(params.runId);
    if (!run.scenario) throw new Error("Scenario unavailable");
    const data = await this.requireData(params.runId);
    const aggregate = aggregateMeasurements(data.measurements);
    const guidance = await this.loadActiveGuidance();
    const runMode: RunMode = run.request.runMode ?? "production";
    const violations = await this.syncViolations(params.runId);
    const protectionLevel = resolveReadOnlyProtectionLevel(run.capabilities);
    const issueDispositions = classifyIssueDispositions(data);
    const diagnosticCompletion = classifyCompletion(data, runMode);
    const completionDowngradeReasons = getCompletionDowngradeReasons(data, issueDispositions, runMode);
    const input = {
      runId: params.runId,
      createdAt: run.createdAt,
      scenario: run.scenario,
      capabilities: run.capabilities,
      guidance,
      aggregate,
      evidenceIndex: createEvidenceIndex(params.runId, data.graph, data.runtimeEvidence),
      runtimeEvidence: data.runtimeEvidence,
      sourceAnalysis: data.sourceAnalysis,
      phaseMetadata: data.phaseMetadata,
      diagnosticCompletion,
      runMode,
      ...(run.capabilities.clientInfo ? { clientInfo: run.capabilities.clientInfo } : {}),
      readOnlyProtectionLevel: protectionLevel,
      policyViolations: violations,
      issues: data.issues,
      claims: data.claims,
      claimDecisions: data.claimDecisions,
      tasks: data.tasks,
      taskDecisions: data.taskDecisions,
      issueDispositions,
      completionDowngradeReasons,
      limitations: aggregate.stabilityVerified ? [] : ["Single measurement; stability is not verified."]
    };
    const outputDirectory = params.outputDirectory ?? join(this.options.dataDirectory, "runs", params.runId);
    if (isInside(run.request.repositoryPath, outputDirectory)) throw new Error("Diagnostic artifacts cannot be published inside the repository being diagnosed");
    await mkdir(resolve(outputDirectory), { recursive: true, mode: 0o700 });
    const representative = selectRepresentativeMeasurement(data.measurements);
    const evidenceFiles = await writeEvidenceBundle(outputDirectory, {
      aggregate,
      network: representative?.network ?? [],
      diagnostics: representative?.diagnostics ?? [],
      ...(representative?.screenshot ? { screenshot: representative.screenshot } : {})
    });
    const inputWithEvidence = {
      ...input,
      repositoryPath: run.request.repositoryPath,
      diagnostics: representative?.diagnostics ?? [],
      evidenceFiles
    };
    const quality = evaluateReportQuality(inputWithEvidence);
    this.metrics.recordGate(params.runId, "report", quality.accepted ? "accepted" : "rejected");
    if (!quality.accepted) throw new Error(`Report Quality Gate failed: ${quality.reasons.join("; ")}`);
    const artifacts = compileArtifacts(inputWithEvidence);
    const published = await publishArtifacts(outputDirectory, artifacts, {
      runId: params.runId,
      artifactId: createArtifactId(),
      diagnosticCompletion: input.diagnosticCompletion,
      phaseExecutionIds: input.phaseMetadata.map((phase) => phase.phaseExecutionId),
      evidenceCount: input.evidenceIndex.length,
      runtimeEvidenceCount: input.runtimeEvidence.length,
      evidenceFiles,
      reportSchemaVersion: "3.0.0",
      publishedAt: new Date().toISOString()
    });
    const current = await this.requireRun(params.runId);
    await this.service.advance(params.runId, current.revision, "COMPILING", "artifacts.compiled");
    const compiling = await this.requireRun(params.runId);
    await this.service.advance(params.runId, compiling.revision, "QUALITY_GATING", "quality.accepted");
    const qualityGating = await this.requireRun(params.runId);
    const result = await this.service.advance(params.runId, qualityGating.revision, "COMPLETED", "artifacts.published", { ...published });
    await this.cleanupRunResources(params.runId);
    await this.writeCheckpoint(params.runId);
    return this.withNextActions({
      ...result,
      data: {
        ...published,
        diagnosticCompletion,
        runMode,
        readOnlyProtectionLevel: protectionLevel,
        policyViolationCount: violations.length
      }
    });
  }

  async getRun(params: { runId: RunId }): Promise<unknown> {
    await this.reconcileInterruptedOperations(params.runId);
    const run = await this.service.getRun(params.runId);
    const operations = await this.store.listOperations(params.runId);
    const latestOp = operations[0];
    return this.withNextActions(run, latestOp);
  }

  async getOperation(params: { operationId: string }): Promise<unknown> {
    const operation = await this.store.getOperation(params.operationId);
    if (!operation) return undefined;
    const reconciled = await this.reconcileOperation(operation);
    const run = await this.store.getRun(reconciled.runId);
    return {
      ...reconciled,
      ...(run ? { runStatus: run.status, runRevision: run.revision, nextActions: computeNextActions(run.status, { runId: run.runId, revision: run.revision, operationId: reconciled.operationId, operationStatus: reconciled.status }) } : {})
    };
  }

  async subscribeEvents(params: { runId: RunId; afterRevision?: number }): Promise<unknown> {
    const events = await this.store.listEvents(params.runId);
    return events.filter((event) => event.revision > (params.afterRevision ?? -1));
  }

  async cancelOperation(params: { operationId: string }): Promise<unknown> {
    const operation = await this.store.getOperation(params.operationId);
    if (!operation) throw new Error(`Unknown operation: ${params.operationId}`);
    if (["COMPLETED", "FAILED", "CANCELLED", "INTERRUPTED"].includes(operation.status)) return operation;
    const active = this.activeOperations.get(params.operationId);
    if (active) {
      active.controller.abort();
      await active.promise.catch(() => {});
    } else {
      await this.markMeasurementCancelled(operation.runId, operation.operationId, operation.startedAt);
    }
    const updated = await this.store.getOperation(params.operationId);
    const run = await this.store.getRun(operation.runId);
    return {
      ...updated,
      ...(run ? { runStatus: run.status, runRevision: run.revision, nextActions: computeNextActions(run.status) } : {})
    };
  }

  async getClaimGateResults(params: { runId: RunId }): Promise<unknown> {
    return (await this.requireData(params.runId)).claimDecisions;
  }

  async getTaskGateResults(params: { runId: RunId }): Promise<unknown> {
    return (await this.requireData(params.runId)).taskDecisions;
  }

  async cancelRun(params: { runId: RunId; expectedRevision: number }): Promise<CoreResult<undefined>> {
    const ops = await this.store.listOperations(params.runId, "RUNNING");
    for (const op of ops) {
      this.activeOperations.get(op.operationId)?.controller.abort();
      await this.store.saveOperation({ ...op, status: "CANCELLED", message: "Run cancelled by host", updatedAt: new Date().toISOString() });
    }
    const result = await this.service.advance(params.runId, params.expectedRevision, "CANCELLED", "run.cancelled");
    await this.cleanupRunResources(params.runId);
    return this.withNextActions(result);
  }

  async recoverRun(params: { runId: RunId; expectedRevision: number; capabilities: HostCapabilities }): Promise<CoreResult<undefined>> {
    /** 恢复时先清理重启前中断的 RUNNING 操作，再校验能力、场景、仓库根和 artifact 摘要。 */
    await this.reconcileInterruptedOperations(params.runId);
    const run = await this.requireRun(params.runId);
    const checkpoint = await this.store.getLatestCheckpoint(params.runId);
    if (!checkpoint) throw new Error("Cannot recover a run without a persisted checkpoint");
    if (!run.scenario) throw new Error("Cannot recover a run without its frozen scenario");
    const capabilities = parseHostCapabilities(params.capabilities);
    if (capabilityDigest(capabilities) !== String(checkpoint.state.capabilityDigest)) {
      throw new Error("Cannot recover: host capabilities changed since the checkpoint");
    }
    if (checkpoint.state.protocolVersion !== PROTOCOL_VERSION || checkpoint.state.scenarioVersion !== run.scenario.scenarioVersion) {
      throw new Error("Cannot recover: protocol or frozen scenario no longer matches the checkpoint");
    }
    const repository = new LocalRepositoryEvidencePort(run.request.repositoryPath);
    const state = await repository.getRepositoryState(run.request.repositoryPath);
    if (state.root !== checkpoint.state.repositoryRoot) throw new Error("Cannot recover: repository root changed since the checkpoint");
    for (const artifact of (checkpoint.state.artifacts as Array<{ artifactId: string; digest: string }> ?? [])) {
      const stored = await this.store.getArtifact(artifact.artifactId);
      if (!stored || stored.digest !== artifact.digest) throw new Error(`Cannot recover: artifact ${artifact.artifactId} is missing or invalid`);
    }
    await this.requireData(params.runId);
    let revision = run.revision;
    if (run.status !== "PAUSED" && run.status !== "FAILED") {
      const paused = await this.service.advance(params.runId, revision, "PAUSED", "run.recovery.paused");
      revision = paused.revision;
    }
    const target = run.request.loginRequired ? "WAITING_FOR_LOGIN" : "SCENARIO_READY";
    const result = await this.service.advance(params.runId, revision, target, "run.recovered", { checkpointId: checkpoint.checkpointId, recoveryMode: "recollect-runtime-evidence" });
    await this.activeRuns.register({
      runId: params.runId,
      repositoryPath: run.request.repositoryPath,
      pid: process.pid,
      expiresAt: new Date(Date.now() + this.leaseTtlMs()).toISOString()
    });
    await this.writeCheckpoint(params.runId);
    return this.withNextActions(result);
  }

  async createRetest(params: { baselineRunId: RunId }): Promise<unknown> {
    const baseline = await this.requireRun(params.baselineRunId);
    if (!baseline.scenario) throw new Error("Baseline run has no frozen scenario");
    const created = await this.service.createRun({
      ...baseline.request,
      requestedBy: `${baseline.request.requestedBy ?? "unknown"}:retest:${baseline.runId}`
    }, baseline.capabilities);
    if (!created.data?.runnable) return this.withNextActions(created);
    const newRunId = created.runId;
    const copiedScenario: ScenarioDefinition = {
      ...baseline.scenario,
      scenarioId: createScenario({ ...baseline.request, requestedUrl: baseline.scenario.requestedUrl }, this.options.scenarioDefaults).scenarioId
    };
    this.runs.set(newRunId, emptyRunData());
    await this.persistRunData(newRunId);
    return this.withNextActions(await this.service.confirmScenario(newRunId, created.revision, copiedScenario));
  }

  async compareRetest(params: { baselineRunId: RunId; retestRunId: RunId }): Promise<unknown> {
    const baseline = await this.requireRun(params.baselineRunId);
    const retest = await this.requireRun(params.retestRunId);
    if (!baseline.scenario || !retest.scenario) throw new Error("Both baseline and retest must have frozen scenarios");
    const baselineData = await this.requireData(params.baselineRunId);
    const retestData = await this.requireData(params.retestRunId);
    const baselineAggregate = baselineData.measurements.length ? aggregateMeasurements(baselineData.measurements) : undefined;
    const retestAggregate = retestData.measurements.length ? aggregateMeasurements(retestData.measurements) : undefined;
    return compareRetest(baseline.scenario, retest.scenario, baselineAggregate, retestAggregate);
  }

  async purgeExpiredEvidence(params: { policy: RetentionPolicy }): Promise<unknown> {
    return purgeExpiredArtifacts(this.store, this.artifacts, params.policy);
  }

  async deleteRun(params: { runId: RunId }): Promise<void> {
    await this.cleanupRunResources(params.runId);
    await this.store.deleteRun(params.runId);
    this.runs.delete(params.runId);
  }

  async getMetrics(params: { runId?: RunId }): Promise<unknown> {
    return this.metrics.list(params.runId);
  }

  private async issuePhaseLease(input: {
    runId: RunId;
    phaseId: PhaseLease["phaseId"];
    scenarioVersion: string;
    snapshotId: string;
    inputDigest: string;
    bridgeMode: BridgeMode;
    repositoryPath: string;
  }): Promise<PhaseLease> {
    await this.store.cancelActivePhaseLeases(input.runId, input.phaseId);
    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + this.leaseTtlMs()).toISOString();
    const lease: PhaseLease = {
      phaseExecutionId: createPhaseExecutionId(),
      runId: input.runId,
      phaseId: input.phaseId,
      scenarioVersion: input.scenarioVersion,
      snapshotId: input.snapshotId,
      agentDefinitionVersion: agentDefinitionManifest.definitionVersion,
      inputDigest: input.inputDigest,
      bridgeMode: input.bridgeMode,
      issuedAt,
      expiresAt,
      status: "ISSUED"
    };
    await this.store.savePhaseLease(lease);
    await this.activeRuns.register({
      runId: input.runId,
      repositoryPath: input.repositoryPath,
      pid: process.pid,
      expiresAt
    });
    return lease;
  }

  private async verifyPhaseLease(
    phaseExecutionId: string | undefined,
    runId: RunId,
    phaseId: PhaseLease["phaseId"],
    scenarioVersion: string,
    snapshotId: string
  ): Promise<PhaseLease> {
    if (!phaseExecutionId) {
      throw Object.assign(new Error(`Missing Core-issued phase lease for ${phaseId}`), { code: "PHASE_LEASE_INVALID" });
    }
    const lease = await this.store.getPhaseLease(phaseExecutionId);
    if (!lease) {
      throw Object.assign(new Error(`Unknown phase lease: ${phaseExecutionId} (caller-supplied IDs are not accepted)`), { code: "PHASE_LEASE_INVALID" });
    }
    if (lease.runId !== runId || lease.phaseId !== phaseId) {
      throw Object.assign(new Error(`Phase lease ${phaseExecutionId} does not match run ${runId} / phase ${phaseId}`), { code: "PHASE_LEASE_INVALID" });
    }
    if (lease.status === "CONSUMED") {
      throw Object.assign(new Error(`Phase lease ${phaseExecutionId} has already been consumed`), { code: "PHASE_LEASE_CONSUMED" });
    }
    if (lease.status !== "ISSUED") {
      throw Object.assign(new Error(`Phase lease ${phaseExecutionId} is ${lease.status}`), { code: "PHASE_LEASE_INVALID" });
    }
    if (Date.now() > Date.parse(lease.expiresAt)) {
      await this.store.savePhaseLease({ ...lease, status: "EXPIRED" });
      throw Object.assign(new Error(`Phase lease ${phaseExecutionId} expired at ${lease.expiresAt}`), { code: "PHASE_LEASE_EXPIRED" });
    }
    if (lease.scenarioVersion !== scenarioVersion || lease.snapshotId !== snapshotId || lease.agentDefinitionVersion !== agentDefinitionManifest.definitionVersion) {
      throw Object.assign(new Error(`Phase lease ${phaseExecutionId} no longer matches current scenario, snapshot, or agent definition`), { code: "PHASE_LEASE_INVALID" });
    }
    return lease;
  }

  private buildCanonicalPhaseMetadata(
    lease: PhaseLease,
    capabilities: HostCapabilities,
    submitted: Partial<AgentPhaseMetadata> | undefined,
    clientInfo: McpClientInfo | undefined,
    output: unknown,
    violations: PolicyViolation[]
  ): AgentPhaseMetadata {
    const resolvedClient = clientInfo ?? submitted?.clientInfo ?? capabilities.clientInfo;
    const phaseDef = agentDefinitionManifest.phases.find((candidate) => candidate.id === lease.phaseId);
    const finishedAt = new Date().toISOString();
    return {
      phaseExecutionId: lease.phaseExecutionId,
      phaseId: lease.phaseId,
      status: "completed",
      bridgeMode: lease.bridgeMode,
      leaseVerified: true,
      hostName: capabilities.hostName,
      ...(capabilities.hostVersion ? { hostVersion: capabilities.hostVersion } : {}),
      ...(resolvedClient ? { clientInfo: resolvedClient } : {}),
      ...(submitted?.modelId ? { modelId: submitted.modelId } : {}),
      agentDefinitionVersion: lease.agentDefinitionVersion,
      inputDigest: lease.inputDigest,
      outputDigest: digestValue(output),
      allowedTools: phaseDef?.allowedTools ?? [],
      readOnlyProtectionLevel: resolveReadOnlyProtectionLevel(capabilities),
      policyViolations: violations,
      startedAt: lease.issuedAt,
      finishedAt
    };
  }

  private async reconcileInterruptedOperations(runId: RunId): Promise<void> {
    const runningOps = await this.store.listOperations(runId, "RUNNING");
    for (const op of runningOps) {
      await this.reconcileOperation(op);
    }
  }

  private async reconcileOperation(operation: OperationRecord): Promise<OperationRecord> {
    if (operation.status !== "RUNNING") return operation;
    if (!operation.ownerInstanceId || operation.ownerInstanceId === this.instanceId) return operation;
    if (this.activeOperations.has(operation.operationId)) return operation;
    const interrupted: OperationRecord = {
      ...operation,
      status: "INTERRUPTED",
      message: "Operation interrupted by process restart; uncommitted partial samples discarded.",
      updatedAt: new Date().toISOString()
    };
    await this.store.saveOperation(interrupted);
    const run = await this.store.getRun(operation.runId);
    if (run && run.status === "MEASURING") {
      await this.service.advance(run.runId, run.revision, "SCENARIO_READY", "operation.interrupted", {
        operationId: operation.operationId,
        previousOwnerInstanceId: operation.ownerInstanceId
      });
    }
    return interrupted;
  }

  private async syncViolations(runId: RunId): Promise<PolicyViolation[]> {
    const fileViolations = await this.activeRuns.readViolations(runId);
    const existing = await this.store.listPolicyViolations(runId);
    const seen = new Set(existing.map((item) => `${item.timestamp}:${item.toolName}:${item.reason}`));
    for (const violation of fileViolations) {
      const key = `${violation.timestamp}:${violation.toolName}:${violation.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await this.store.appendPolicyViolation({
        violationId: `viol_${createHash("sha256").update(`${runId}:${key}`).digest("hex").slice(0, 24)}`,
        runId,
        ...violation
      });
    }
    return (await this.store.listPolicyViolations(runId)).map(({ timestamp, toolName, category, reason, blocked }) => ({
      timestamp,
      toolName,
      category,
      reason,
      blocked
    }));
  }

  private async cleanupRunResources(runId: RunId): Promise<void> {
    await this.activeRuns.unregister(runId);
    const data = this.runs.get(runId);
    if (data?.loginSessionId) {
      await this.sessionBroker.cleanup(data.loginSessionId);
      delete data.loginSessionId;
      delete data.loginProfileDirectory;
    }
  }

  private withNextActions<T>(result: CoreResult<T>, latestOp?: OperationRecord): CoreResult<T> {
    return {
      ...result,
      nextActions: computeNextActions(result.status, {
        runId: result.runId,
        revision: result.revision,
        ...(latestOp ? { operationId: latestOp.operationId, operationStatus: latestOp.status } : {})
      })
    };
  }

  private leaseTtlMs(): number {
    return this.options.phaseLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  }

  private async loadActiveGuidance(): Promise<{ provider: string; version: string; integrityDigest: string; instructions: string }> {
    /** 优先使用显式配置的外部锁定 skill；未配置时开箱使用内置首屏排查 SOP Playbook。 */
    if (this.guidance && this.options.skillRoot) {
      return this.guidance.load(this.options.skillRoot);
    }
    const playbook = await loadDiagnosticPlaybook();
    return {
      provider: `perf-engineer/${playbook.id}`,
      version: playbook.version,
      integrityDigest: playbook.integrityDigest,
      instructions: playbook.content
    };
  }

  private async buildCompactIssuePackets(runId: RunId): Promise<unknown[]> {
    /** 紧凑问题包只包含摘要、关键指标和稳定证据 ID，严禁内联原始 Lighthouse JSON 或大体积网络瀑布。 */
    const run = await this.requireRun(runId);
    if (!run.scenario) throw new Error("Scenario unavailable");
    const data = await this.requireData(runId);
    const guidance = await this.loadActiveGuidance();
    return data.issues.map((issue) => ({
      issue: {
        issueId: issue.issueId,
        category: issue.category,
        severity: issue.severity,
        target: issue.target,
        scenarioId: issue.scenarioId,
        confirmed: issue.confirmed,
        evidenceIds: issue.evidenceIds,
        limitations: issue.limitations,
        observations: issue.observations
      },
      scenarioId: run.scenario!.scenarioId,
      evidenceIndex: issue.evidenceIds.map((evidenceId) => ({
        evidenceId,
        type: "measurement",
        summary: data.runtimeEvidence.find((item) => item.issueId === issue.issueId || item.evidenceId === evidenceId)?.summary ?? "Browser measurement evidence"
      })),
      causalEvidence: compactCausalEvidence(issue.causalEvidence),
      executionPlanningEligible: isIssueExecutionPlanningEligible(issue),
      runtimeEvidence: data.runtimeEvidence.filter((item) => item.issueId === issue.issueId).map((item) => ({ ...item, facts: item.facts.slice(0, 6) })),
      guidance: { provider: guidance.provider, version: guidance.version, integrityDigest: guidance.integrityDigest }
    }));
  }

  private async requireRun(runId: RunId) {
    const run = await this.store.getRun(runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    return run;
  }

  private async requireData(runId: RunId): Promise<RunData> {
    /** 先读内存，没有时从 runtime_data 恢复 EvidenceGraph 和阶段输出。 */
    const data = this.runs.get(runId);
    if (data) return data;
    const stored = await this.store.getRuntimeData(runId);
    if (!stored) throw new Error(`Runtime evidence is unavailable for ${runId}`);
    const payload = stored.payload as Record<string, unknown>;
    const graph = new EvidenceGraph();
    const graphData = payload.graph as { nodes?: Array<Record<string, unknown>>; edges?: Array<{ from: string; to: string; type: "OBSERVED_IN" | "TARGETS" | "SUPPORTED_BY" | "MAPS_TO" | "PROPOSES_CHANGE_FOR" | "COMPILED_AS" }> } | undefined;
    for (const node of graphData?.nodes ?? []) {
      graph.addNode({
        id: String(node.id), runId: node.runId as RunId, scenarioId: node.scenarioId as ScenarioDefinition["scenarioId"], type: node.type as never,
        schemaVersion: String(node.schemaVersion), revision: Number(node.revision), producer: String(node.producer), upstreamIds: node.upstreamIds as string[], payload: node.payload as Record<string, unknown>
      });
    }
    for (const edge of graphData?.edges ?? []) graph.addEdge(edge);
    const restored: RunData = {
      graph,
      measurements: (payload.measurements ?? []) as RunData["measurements"],
      issues: (payload.issues ?? []) as RuntimeIssue[],
      claims: (payload.claims ?? []) as SourceClaim[],
      sourceAnalysis: payload.sourceAnalysis as SourceAnalysisResult | undefined,
      phaseMetadata: (payload.phaseMetadata ?? []) as AgentPhaseMetadata[],
      runtimeEvidence: (payload.runtimeEvidence ?? []) as RuntimeEvidenceSummary[],
      claimDecisions: (payload.claimDecisions ?? []) as ClaimGateDecision[],
      tasks: (payload.tasks ?? []) as TaskProposal[],
      taskDecisions: (payload.taskDecisions ?? []) as TaskGateDecision[],
      artifacts: (payload.artifacts ?? []) as RunData["artifacts"],
      ...(typeof payload.loginSessionId === "string" ? { loginSessionId: payload.loginSessionId } : {}),
      ...(typeof payload.loginProfileDirectory === "string" ? { loginProfileDirectory: payload.loginProfileDirectory } : {})
    };
    this.runs.set(runId, restored);
    return restored;
  }

  private async persistRunData(runId: RunId): Promise<void> {
    /** 每个关键阶段后持久化工作集，保证进程重启后可恢复。 */
    const data = this.runs.get(runId);
    if (!data) return;
    await this.store.saveRuntimeData({
      runId,
      payload: {
        graph: { nodes: data.graph.listNodes(runId), edges: data.graph.listEdges() },
        measurements: data.measurements.map((m) => ({ ...m, rawReport: "", trace: null, screenshot: undefined })),
        issues: data.issues,
        claims: data.claims,
        sourceAnalysis: data.sourceAnalysis,
        phaseMetadata: data.phaseMetadata,
        runtimeEvidence: data.runtimeEvidence,
        claimDecisions: data.claimDecisions,
        tasks: data.tasks,
        taskDecisions: data.taskDecisions,
        artifacts: data.artifacts,
        ...(data.loginSessionId ? { loginSessionId: data.loginSessionId } : {}),
        ...(data.loginProfileDirectory ? { loginProfileDirectory: data.loginProfileDirectory } : {})
      },
      updatedAt: new Date().toISOString()
    });
  }

  private async writeCheckpoint(runId: RunId): Promise<void> {
    /** checkpoint 只记录恢复所需的不可变边界，不保存大体积原始报告内容。 */
    const run = await this.requireRun(runId);
    const repository = new LocalRepositoryEvidencePort(run.request.repositoryPath);
    const state = await repository.getRepositoryState(run.request.repositoryPath);
    const data = this.runs.get(runId);
    await this.store.saveCheckpoint({
      checkpointId: `${runId}:${run.revision}`,
      runId,
      revision: run.revision,
      stage: run.status,
      state: {
        protocolVersion: PROTOCOL_VERSION,
        scenarioVersion: run.scenario?.scenarioVersion,
        repositoryRoot: state.root,
        capabilityDigest: capabilityDigest(run.capabilities),
        artifacts: data?.artifacts ?? []
      },
      createdAt: new Date().toISOString()
    });
  }
}

function buildEvidenceRefs(runId: RunId, data: RunData): EvidenceRefSummary[] {
  return data.graph.listNodes(runId).map((node) => {
    const artifactId = typeof node.payload.artifactId === "string" ? node.payload.artifactId : undefined;
    return {
      evidenceId: node.id,
      ...(artifactId ? { artifactId } : {}),
      kind: node.type,
      summary: summarizeNode(node.type)
    };
  });
}

function compactCausalEvidence(causalEvidence: RuntimeIssueCausalEvidence | undefined): RuntimeIssueCausalEvidence | undefined {
  if (!causalEvidence) return undefined;
  return {
    ...(causalEvidence.lcp ? { lcp: causalEvidence.lcp } : {}),
    ...(causalEvidence.loading
      ? {
          loading: {
            ...causalEvidence.loading,
            renderBlocking: causalEvidence.loading.renderBlocking.slice(0, 5),
            staticDelivery: causalEvidence.loading.staticDelivery.slice(0, 5)
          }
        }
      : {})
  };
}

function projectEvidenceItems(
  kind: EvidenceProjectionRequest["projectionKind"],
  data: RunData,
  representative?: BrowserMeasurement
): unknown[] {
  const network = representative?.network ?? [];
  switch (kind) {
    case "network-requests":
      return network.map((req) => projectResourceEvidence(req));
    case "render-blocking":
      return selectRenderBlockingRequests(representative).requests.map(projectResourceEvidence);
    case "lcp-breakdown":
      return data.issues
        .filter((issue) => issue.causalEvidence?.lcp)
        .map((issue) => ({ issueId: issue.issueId, lcp: issue.causalEvidence!.lcp }));
    case "long-tasks": {
      const audits = representative ? getAudits(representative) : undefined;
      const longTasksDetails = audits?.["long-tasks"]?.details as { items?: unknown[] } | undefined;
      if (Array.isArray(longTasksDetails?.items) && longTasksDetails.items.length > 0) {
        return longTasksDetails.items;
      }
      return network.filter((req) => resourceKind(req) === "script").map(projectResourceEvidence);
    }
    case "resource-headers":
      return network.map((req) => ({
        url: req.url,
        resourceType: resourceKind(req),
        protocol: req.protocol ?? "unknown",
        status: req.status,
        transferSize: req.transferSize,
        responseHeadersCaptured: req.responseHeadersCaptured !== false,
        cacheControl: resolveHeaderStatus(req, "cache-control"),
        contentEncoding: resolveHeaderStatus(req, "content-encoding"),
        contentType: headerValue(req.responseHeaders, "content-type") ?? "unknown"
      }));
    case "top-assets": {
      const totalBytes = network.reduce((sum, req) => sum + (req.transferSize ?? 0), 0);
      return [...network]
        .sort((a, b) => (b.transferSize ?? 0) - (a.transferSize ?? 0))
        .map((req) => ({
          url: req.url,
          fileName: basename(req.url),
          resourceType: resourceKind(req),
          transferSize: req.transferSize ?? 0,
          ...(req.resourceSize === undefined ? {} : { resourceSize: req.resourceSize }),
          sharePct: totalBytes > 0 ? Number((((req.transferSize ?? 0) / totalBytes) * 100).toFixed(1)) : 0,
          protocol: req.protocol ?? "unknown",
          cacheControl: resolveHeaderStatus(req, "cache-control"),
          contentEncoding: resolveHeaderStatus(req, "content-encoding")
        }));
    }
    case "image-audit": {
      const imageDiagnostics = (representative?.diagnostics ?? []).filter((d) =>
        ["image-delivery-insight", "offscreen-images", "modern-image-formats", "uses-responsive-images", "uses-optimized-images", "unsized-images"].includes(d.auditId)
      );
      const imageRequests = network
        .filter((req) => resourceKind(req) === "image")
        .sort((a, b) => (b.transferSize ?? 0) - (a.transferSize ?? 0))
        .map((req) => ({
          kind: "image-request",
          url: req.url,
          fileName: basename(req.url),
          transferSize: req.transferSize ?? 0,
          contentType: headerValue(req.responseHeaders, "content-type") ?? "unknown",
          cacheControl: headerValue(req.responseHeaders, "cache-control") ?? "missing",
          startedAt: req.startedAt,
          completedAt: req.completedAt
        }));
      return [
        ...imageDiagnostics.map((d) => ({ kind: "image-diagnostic", ...d })),
        ...imageRequests
      ];
    }
    case "script-and-third-party": {
      const scriptDiagnostics = (representative?.diagnostics ?? []).filter((d) =>
        ["bootup-time", "third-party-summary", "unused-javascript", "duplicated-javascript", "legacy-javascript", "dom-size", "mainthread-work-breakdown", "forced-reflow-insight"].includes(d.auditId)
      );
      const topScripts = network
        .filter((req) => resourceKind(req) === "script")
        .sort((a, b) => (b.transferSize ?? 0) - (a.transferSize ?? 0))
        .map((req) => ({
          kind: "script-request",
          url: req.url,
          fileName: basename(req.url),
          transferSize: req.transferSize ?? 0,
          ...(req.resourceSize === undefined ? {} : { resourceSize: req.resourceSize }),
          contentEncoding: headerValue(req.responseHeaders, "content-encoding") ?? "missing",
          cacheControl: headerValue(req.responseHeaders, "cache-control") ?? "missing"
        }));
      return [
        ...scriptDiagnostics.map((d) => ({ kind: "script-diagnostic", ...d })),
        ...topScripts
      ];
    }
    case "network-waterfall": {
      const primaryOrigin = safeOrigin(representative?.finalUrl);
      const originStats = new Map<string, { origin: string; isCrossOrigin: boolean; requestCount: number; totalBytes: number; protocols: Set<string> }>();
      const urlCounts = new Map<string, number>();
      const apiRequests: unknown[] = [];

      for (const req of network) {
        urlCounts.set(req.url, (urlCounts.get(req.url) ?? 0) + 1);
        const origin = safeOrigin(req.url);
        if (origin) {
          const entry = originStats.get(origin) ?? {
            origin,
            isCrossOrigin: Boolean(primaryOrigin && origin !== primaryOrigin),
            requestCount: 0,
            totalBytes: 0,
            protocols: new Set<string>()
          };
          entry.requestCount += 1;
          entry.totalBytes += req.transferSize ?? 0;
          if (req.protocol) entry.protocols.add(req.protocol);
          originStats.set(origin, entry);
        }
        const rt = (req.resourceType ?? "").toLowerCase();
        const ct = headerValue(req.responseHeaders, "content-type") ?? "";
        if (rt === "xhr" || rt === "fetch" || /application\/json/i.test(ct)) {
          apiRequests.push({
            kind: "api-request",
            url: req.url,
            method: req.method,
            status: req.status,
            transferSize: req.transferSize ?? 0,
            startedAt: req.startedAt,
            completedAt: req.completedAt,
            durationMs: req.startedAt !== undefined && req.completedAt !== undefined ? Math.round(Math.max(0, req.completedAt - req.startedAt) * 1000) : undefined,
            contentEncoding: headerValue(req.responseHeaders, "content-encoding") ?? "missing"
          });
        }
      }

      const duplicateRequests = [...urlCounts.entries()]
        .filter(([, count]) => count > 1)
        .map(([url, count]) => ({ kind: "duplicate-request", url, count }));
      const domains = [...originStats.values()]
        .sort((a, b) => b.totalBytes - a.totalBytes)
        .map((d) => ({
          kind: "origin-summary",
          origin: d.origin,
          isCrossOrigin: d.isCrossOrigin,
          requestCount: d.requestCount,
          totalBytes: d.totalBytes,
          protocols: [...d.protocols]
        }));
      const preconnectDiag = (representative?.diagnostics ?? [])
        .filter((d) => ["uses-rel-preconnect", "server-response-time", "redirects", "network-dependency-tree-insight", "critical-request-chains", "font-display-insight", "font-display"].includes(d.auditId))
        .map((d) => ({ kind: "network-diagnostic", ...d }));
      return [...domains, ...duplicateRequests, ...preconnectDiag, ...apiRequests];
    }
  }
}

function isInside(parent: string, candidate: string): boolean {
  /** 防止输出目录落在被诊断仓库内部。 */
  const path = relative(resolve(parent), resolve(candidate));
  return path === "" || (!path.startsWith("..") && !path.includes(`..${process.platform === "win32" ? "\\\\" : "/"}`));
}

function capabilityDigest(capabilities: HostCapabilities): string {
  return createHash("sha256").update(JSON.stringify(capabilities, Object.keys(capabilities).sort())).digest("hex");
}

function createIssues(runId: RunId, scenario: ScenarioDefinition, graph: EvidenceGraph, metrics: Array<{ metric: string; representative: number }>, measurements: BrowserMeasurement[] = []): RuntimeIssue[] {
  /** 运行时 issue 按每个指标各自对应的中位数测量样本生成因果证据，避免跨样本张冠李戴。 */
  const thresholds: Record<string, number> = { fcpMs: 1800, lcpMs: 2500, cls: 0.1, tbtMs: 200, speedIndexMs: 3400 };
  return metrics.flatMap((metric) => {
    const threshold = thresholds[metric.metric];
    if (threshold === undefined || metric.representative <= threshold) return [];
    const evidenceId = createEvidenceId();
    const metricRepresentative = selectRepresentativeMeasurementForMetric(measurements, metric.metric);
    const causalEvidence = metricRepresentative ? createCausalEvidence(metric.metric, metricRepresentative) : undefined;
    graph.addNode({ id: evidenceId, runId, scenarioId: scenario.scenarioId, type: "Observation", schemaVersion: "1.0.0", revision: 0, producer: "observation-rule", upstreamIds: [], payload: { metric, threshold, causalEvidence, ...(metricRepresentative ? { measurementId: metricRepresentative.measurementId } : {}) } });
    return [createConfirmedRuntimeIssue({
      issueId: `issue_${metric.metric}`,
      category: metric.metric,
      severity: metric.representative > threshold * 1.5 ? "P0" : "P1",
      target: metric.metric,
      observations: [{ observationId: `obs_${metric.metric}`, metric: metric.metric, observedValue: metric.representative, unit: metric.metric === "cls" ? "score" : "ms", threshold, thresholdSource: "reference", target: metric.metric, scenarioId: scenario.scenarioId, evidenceIds: [evidenceId], reproduction: "Repeat the frozen diagnostic scenario." }],
      scenarioId: scenario.scenarioId,
      limitations: causalEvidenceLimitations(causalEvidence),
      ...(causalEvidence ? { causalEvidence } : {})
    })];
  });
}

function classifyCompletion(data: RunData, runMode: RunMode): DiagnosticCompletion {
  /** 完成度分类依据 runMode、Core 阶段租约、源码覆盖和既有门禁，不再信任自声明 trustSource。 */
  if (runMode === "fixture") return "fixture-validation";
  const dispositions = classifyIssueDispositions(data);
  const importantIssues = data.issues.filter(isImportantIssue);
  const hasSourcePhase = data.phaseMetadata.some((phase) => phase.phaseId === "source-analysis" && phase.status === "completed");
  const hasVerifiedLeaseSourcePhase = data.phaseMetadata.some(
    (phase) => phase.phaseId === "source-analysis" && phase.status === "completed" && phase.leaseVerified === true && Boolean(phase.phaseExecutionId)
  );
  const hasCoverage = Boolean(data.sourceAnalysis?.coverage);
  const hasOutcomeForEveryImportantIssue = importantIssues.every((issue) => data.sourceAnalysis?.issueAnalyses.some((analysis) => analysis.issueId === issue.issueId));
  if (!hasSourcePhase || !hasVerifiedLeaseSourcePhase || !hasCoverage || !hasOutcomeForEveryImportantIssue) return "incomplete-source-analysis";
  if (dispositions.some((item) => item.disposition === "incomplete-evidence")) return "incomplete-source-analysis";
  if (dispositions.some((item) => item.disposition === "investigation-required")) return "investigation-only-complete";
  if (importantIssues.length > 0 && dispositions.every((item) => item.disposition === "execution-ready")) return "full-diagnostic-complete";
  return "investigation-only-complete";
}

function classifyIssueDispositions(data: RunData): Array<{ issueId: string; disposition: ImportantIssueDisposition; reasons: string[] }> {
  /** 每个重要 issue 独立分类，避免某个 issue 有任务就把整份报告抬高。 */
  return data.issues.filter(isImportantIssue).map((issue) => {
    const reasons: string[] = [];
    const analysis = data.sourceAnalysis?.issueAnalyses.find((item) => item.issueId === issue.issueId);
    if (!analysis) {
      return { issueId: issue.issueId, disposition: "incomplete-evidence", reasons: ["Missing source-analysis disposition for important issue"] };
    }
    if (analysis.outcome === "unknown") reasons.push("Source analysis outcome is unknown");
    if (analysis.outcome === "manual-check") reasons.push("Source analysis requires manual check");
    if (analysis.outcome === "candidate") reasons.push("Source analysis only found candidates");
    if (analysis.outcome === "conflict") reasons.push("Source analysis found unresolved evidence conflict");
    const claimDecisions = analysis.claimIds.map((claimId) => data.claimDecisions.find((decision) => decision.claimId === claimId));
    const hasAcceptedVerifiedClaim = claimDecisions.some((decision) => decision?.status === "accepted" && decision.evidenceLevel === "verified-source-mapping");
    const acceptedExecutionTask = data.tasks.some((task) => {
      const decision = data.taskDecisions.find((candidate) => candidate.taskId === task.taskId);
      const actionable = ["execution", "code-execution", "ops-action", "deploy-action"].includes(task.kind);
      return actionable && task.issueIds.includes(issue.issueId) && decision?.status === "accepted";
    });
    if (analysis.outcome !== "verified") {
      return { issueId: issue.issueId, disposition: analysis.outcome === "unknown" ? "incomplete-evidence" : "investigation-required", reasons };
    }
    if (!hasAcceptedVerifiedClaim) reasons.push("No accepted claim with issue-specific causal evidence");
    if (!acceptedExecutionTask) reasons.push("No accepted execution task covers this issue");
    if (reasons.length > 0) return { issueId: issue.issueId, disposition: "incomplete-evidence", reasons };
    return { issueId: issue.issueId, disposition: "execution-ready", reasons: [] };
  });
}

function getCompletionDowngradeReasons(
  data: RunData,
  dispositions: Array<{ issueId: string; disposition: ImportantIssueDisposition; reasons: string[] }>,
  runMode: RunMode
): string[] {
  const reasons: string[] = [];
  if (runMode === "fixture") reasons.push("Run was declared as fixture/development validation and cannot produce full-diagnostic-complete");
  const sourcePhases = data.phaseMetadata.filter((phase) => phase.phaseId === "source-analysis");
  if (!sourcePhases.some((phase) => phase.status === "completed")) reasons.push("Missing completed source-analysis phase metadata");
  if (!sourcePhases.some((phase) => phase.status === "completed" && phase.leaseVerified === true)) {
    reasons.push("Source-analysis phase lacks a Core-verified phase lease");
  }
  if (!data.sourceAnalysis?.coverage) reasons.push("Missing repository discovery coverage");
  for (const disposition of dispositions) {
    if (disposition.disposition !== "execution-ready") reasons.push(`${disposition.issueId}: ${disposition.disposition} (${disposition.reasons.join("; ") || "no reason recorded"})`);
  }
  return [...new Set(reasons)];
}

function isImportantIssue(issue: RuntimeIssue): boolean {
  return issue.confirmed && ["P0", "P1"].includes(issue.severity);
}

function createCausalEvidence(metric: string, measurement: BrowserMeasurement): RuntimeIssueCausalEvidence | undefined {
  const diagnostics = measurement.diagnostics ?? [];
  if (metric === "lcpMs") {
    return { lcp: createLcpEvidence(measurement), ...(diagnostics.length > 0 ? { diagnostics } : {}) };
  }
  if (metric === "fcpMs" || metric === "speedIndexMs") {
    return { loading: createLoadingEvidence(measurement), ...(diagnostics.length > 0 ? { diagnostics } : {}) };
  }
  if (metric === "cls") {
    return { cls: createClsEvidence(measurement), ...(diagnostics.length > 0 ? { diagnostics } : {}) };
  }
  return diagnostics.length > 0 ? { diagnostics } : undefined;
}

function createClsEvidence(measurement: BrowserMeasurement): ClsCausalEvidence {
  const diagnostics = measurement.diagnostics ?? [];
  const shiftDiag = diagnostics.find((d) => d.auditId === "layout-shift-elements");
  const unsizedDiag = diagnostics.find((d) => d.auditId === "unsized-images");
  const shiftElements = (shiftDiag?.items ?? []).slice(0, 8).map((item) => ({
    ...(item.label ? { label: item.label, selector: item.label } : {}),
    ...(item.score === undefined ? {} : { score: item.score })
  }));
  const unsizedImages = (unsizedDiag?.items ?? []).slice(0, 8).map((item) => ({
    ...(item.url ? { url: item.url } : {}),
    ...(item.label ? { label: item.label } : {})
  }));
  const unavailableReasons: string[] = [];
  if (shiftElements.length === 0 && unsizedImages.length === 0) {
    unavailableReasons.push("No layout shift element details available in Lighthouse artifacts");
  }
  return { shiftElements, unsizedImages, unavailableReasons };
}

function createLcpEvidence(measurement: BrowserMeasurement): LcpCausalEvidence {
  /** 适配 Lighthouse 12 的 largest-contentful-paint-element 与 lcp-breakdown-insight 结构。 */
  const audits = getAudits(measurement);
  const element = projectLcpElement(audits?.["largest-contentful-paint-element"], audits?.["lcp-breakdown-insight"]);
  const phases = projectLcpPhases(audits?.["largest-contentful-paint-element"], audits?.["lcp-breakdown-insight"]);
  const resource = findLikelyLcpResource(element, measurement.network, audits);
  const serverResponseMs = phases.serverResponseMs ?? getAuditNumericValue(audits?.["server-response-time"]);
  const resourceLoadDelayMs = phases.resourceLoadDelayMs;
  const resourceLoadDurationMs = phases.resourceLoadDurationMs ?? resource?.timingMs?.duration;
  const elementRenderDelayMs = phases.elementRenderDelayMs;
  const isTextLcp = Boolean(element && !resource?.url && elementRenderDelayMs !== undefined);

  const unavailableReasons: string[] = [];
  if (!element) unavailableReasons.push("LCP element identity unavailable in Lighthouse artifacts");
  if (!isTextLcp && !resource?.url) unavailableReasons.push("LCP candidate resource URL unavailable");
  if (serverResponseMs === undefined) unavailableReasons.push("Server response timing unavailable");
  if (elementRenderDelayMs === undefined) unavailableReasons.push("Element render delay unavailable in Lighthouse LCP breakdown");

  const completeForText = Boolean(element && serverResponseMs !== undefined && elementRenderDelayMs !== undefined);
  const completeForMedia = Boolean(element && resource?.url && serverResponseMs !== undefined && resourceLoadDurationMs !== undefined);
  const executionPlanningEligible = completeForText || completeForMedia;
  const breakdownStatus = executionPlanningEligible ? "complete" : (element || serverResponseMs !== undefined) ? "partial" : "unavailable";

  const bottlenecks = inferLcpBottlenecks(serverResponseMs, resourceLoadDelayMs, resourceLoadDurationMs, elementRenderDelayMs);
  const result: LcpCausalEvidence = {
    resource: resource ?? {
      unavailableReason: isTextLcp
        ? "LCP element is a text node (no image resource); bottleneck is server response or render delay"
        : "No image/font/resource request could be tied to the LCP element"
    },
    breakdownStatus,
    likelyBottleneck: bottlenecks.primary,
    ...(bottlenecks.contributing.length > 0 ? { contributingBottlenecks: bottlenecks.contributing } : {}),
    executionPlanningEligible,
    unavailableReasons: [...new Set(unavailableReasons)]
  };
  if (element) result.element = element;
  if (serverResponseMs !== undefined) result.serverResponseMs = serverResponseMs;
  if (resourceLoadDelayMs !== undefined) result.resourceLoadDelayMs = resourceLoadDelayMs;
  if (resourceLoadDurationMs !== undefined) result.resourceLoadDurationMs = resourceLoadDurationMs;
  if (elementRenderDelayMs !== undefined) result.elementRenderDelayMs = elementRenderDelayMs;
  return result;
}

function isPreCompressedAsset(request: NetworkRequest): boolean {
  const kind = resourceKind(request);
  if (kind === "image") return true;
  if (kind === "font") {
    const lowerUrl = request.url.toLowerCase();
    const ct = (headerValue(request.responseHeaders, "content-type") ?? "").toLowerCase();
    return lowerUrl.includes(".woff2") || ct.includes("woff2");
  }
  return false;
}

function resolveHeaderStatus(request: NetworkRequest, name: string): string {
  const value = headerValue(request.responseHeaders, name);
  if (value) return value;
  return request.responseHeadersCaptured === false ? "unavailable" : "missing";
}

function selectRenderBlockingRequests(measurement?: BrowserMeasurement): { requests: NetworkRequest[]; verified: boolean } {
  if (!measurement) return { requests: [], verified: false };
  const audits = getAudits(measurement);
  const rawAudit = audits?.["render-blocking-insight"] ?? audits?.["render-blocking-resources"];
  const blockingDiag = (measurement.diagnostics ?? []).find(
    (d) => d.auditId === "render-blocking-insight" || d.auditId === "render-blocking-resources"
  );
  if (rawAudit || blockingDiag) {
    const blockingUrls = new Set((blockingDiag?.items ?? []).map((item) => item.url).filter((u): u is string => Boolean(u)));
    if (blockingUrls.size === 0) return { requests: [], verified: true };
    return { requests: measurement.network.filter((req) => blockingUrls.has(req.url)), verified: true };
  }
  // 缺少 Lighthouse render-blocking 审计时，不把普通脚本充作阻塞资源，仅保留样式表候选
  const cssOnly = measurement.network.filter((request) => resourceKind(request) === "css");
  return { requests: cssOnly, verified: false };
}

function createLoadingEvidence(measurement: BrowserMeasurement): LoadingMetricEvidence {
  const document = measurement.network.find((request) => resourceKind(request) === "document");
  const blockingSelection = selectRenderBlockingRequests(measurement);
  const renderBlocking = blockingSelection.requests
    .slice(0, 20)
    .map(projectResourceEvidence);
  const headersUnavailable = measurement.network.length > 0 && measurement.network.every((req) => req.responseHeadersCaptured === false);
  const staticDelivery = measurement.network
    .filter((request) => request.responseHeadersCaptured !== false)
    .filter((request) => ["css", "script", "font", "image"].includes(resourceKind(request)))
    .filter((request) => {
      const missingCache = !headerValue(request.responseHeaders, "cache-control");
      const missingEncoding = !isPreCompressedAsset(request) && !headerValue(request.responseHeaders, "content-encoding");
      return missingCache || missingEncoding;
    })
    .slice(0, 20)
    .map(projectResourceEvidence);
  const unavailableReasons: string[] = [];
  if (!document) unavailableReasons.push("Document request timing unavailable");
  if (renderBlocking.length === 0) {
    unavailableReasons.push(
      blockingSelection.verified
        ? "Lighthouse confirmed no render-blocking stylesheet/script resources"
        : "Render-blocking audit unavailable in Lighthouse artifacts"
    );
  }
  if (headersUnavailable) {
    unavailableReasons.push("Response headers were not captured (fallback network audit lacks Cache-Control/Content-Encoding)");
  }
  const canDistinguishNetworkFromRenderCost = Boolean(document && renderBlocking.length > 0);
  if (!canDistinguishNetworkFromRenderCost) unavailableReasons.push("Evidence cannot distinguish network delivery from client rendering cost");
  const result: LoadingMetricEvidence = {
    renderBlocking,
    staticDelivery,
    canDistinguishNetworkFromRenderCost,
    executionPlanningEligible: canDistinguishNetworkFromRenderCost,
    unavailableReasons
  };
  if (document) result.document = projectDocumentEvidence(document);
  return result;
}

function projectLcpElement(
  lcpAudit: Record<string, unknown> | undefined,
  insightAudit?: Record<string, unknown>
): LcpCausalEvidence["element"] | undefined {
  const candidates = [lcpAudit, insightAudit];
  for (const audit of candidates) {
    const details = audit?.details as Record<string, unknown> | undefined;
    const items = details?.items as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(items)) continue;
    for (const entry of items) {
      // Lighthouse 12: details.type === "list", items may contain a node directly or a nested table with items[0].node
      const directNode = entry.type === "node" ? entry : (entry.node as Record<string, unknown> | undefined);
      const nestedItems = Array.isArray(entry.items) ? (entry.items as Array<Record<string, unknown>>) : [];
      const nestedNode = nestedItems[0]?.node as Record<string, unknown> | undefined;
      const node = directNode ?? nestedNode;
      if (!node) continue;
      const selector = stringValue(node.selector ?? entry.selector);
      const description = stringValue(node.nodeLabel ?? node.path ?? entry.nodeLabel);
      const textExcerpt = stringValue(node.snippet ?? entry.snippet);
      if (!selector && !description && !textExcerpt) continue;
      const bounding = (node.boundingRect ?? entry.boundingRect) as Record<string, unknown> | undefined;
      const projected: NonNullable<LcpCausalEvidence["element"]> = {
        ...(selector ? { selector } : {}),
        ...(description ? { description } : {}),
        ...(textExcerpt ? { textExcerpt } : {}),
        nodeType: "element"
      };
      if (bounding) {
        const x = numberValue(bounding.left);
        const y = numberValue(bounding.top);
        const width = numberValue(bounding.width);
        const height = numberValue(bounding.height);
        projected.boundingBox = {
          ...(x === undefined ? {} : { x }),
          ...(y === undefined ? {} : { y }),
          ...(width === undefined ? {} : { width }),
          ...(height === undefined ? {} : { height })
        };
      }
      return projected;
    }
  }
  return undefined;
}

function projectLcpPhases(
  lcpAudit: Record<string, unknown> | undefined,
  insightAudit?: Record<string, unknown>
): { serverResponseMs?: number; resourceLoadDelayMs?: number; resourceLoadDurationMs?: number; elementRenderDelayMs?: number } {
  const result: { serverResponseMs?: number; resourceLoadDelayMs?: number; resourceLoadDurationMs?: number; elementRenderDelayMs?: number } = {};
  for (const audit of [insightAudit, lcpAudit]) {
    const details = audit?.details as Record<string, unknown> | undefined;
    const sections = Array.isArray(details?.items) ? (details.items as Array<Record<string, unknown>>) : [];
    for (const section of sections) {
      const rows = Array.isArray(section.items) ? (section.items as Array<Record<string, unknown>>) : [section];
      for (const row of rows) {
        const key = String(row.subpart ?? row.phase ?? row.label ?? "").toLowerCase();
        const ms = numberValue(row.duration ?? row.timing);
        if (ms === undefined) continue;
        if (key.includes("ttfb") || key.includes("first byte") || key.includes("firstbyte")) result.serverResponseMs ??= ms;
        else if (key.includes("loaddelay") || key.includes("load delay")) result.resourceLoadDelayMs ??= ms;
        else if (key.includes("loadduration") || key.includes("load duration") || key.includes("load time")) result.resourceLoadDurationMs ??= ms;
        else if (key.includes("renderdelay") || key.includes("render delay")) result.elementRenderDelayMs ??= ms;
      }
    }
  }
  return result;
}

function extractLcpResourceUrlFromAudits(audits: Record<string, Record<string, unknown>> | undefined): string | undefined {
  if (!audits) return undefined;
  for (const auditId of ["lcp-discovery-insight", "prioritize-lcp-image", "lcp-breakdown-insight"]) {
    const details = audits[auditId]?.details as Record<string, unknown> | undefined;
    const items = Array.isArray(details?.items) ? (details.items as Array<Record<string, unknown>>) : [];
    for (const entry of items) {
      if (typeof entry.url === "string" && entry.url.trim()) return entry.url.trim();
      const nested = Array.isArray(entry.items) ? (entry.items as Array<Record<string, unknown>>) : [];
      for (const row of nested) {
        if (typeof row.url === "string" && row.url.trim()) return row.url.trim();
      }
    }
  }
  return undefined;
}

function findLikelyLcpResource(
  element: LcpCausalEvidence["element"] | undefined,
  requests: NetworkRequest[],
  audits?: Record<string, Record<string, unknown>>
): ResourceEvidence | undefined {
  const exactUrl = extractLcpResourceUrlFromAudits(audits);
  if (exactUrl) {
    const exactMatch = requests.find((request) => request.url === exactUrl)
      ?? requests.find((request) => basename(request.url) === basename(exactUrl));
    if (exactMatch) return projectResourceEvidence(exactMatch);
  }
  if (!element) return undefined;
  const snippet = `${element?.selector ?? ""} ${element?.description ?? ""} ${element?.textExcerpt ?? ""}`;
  const resource = requests.find((request) => resourceKind(request) === "image" && snippet.includes(basename(request.url)))
    ?? requests.find((request) => resourceKind(request) === "font" && snippet.includes(basename(request.url)));
  return resource ? projectResourceEvidence(resource) : undefined;
}

function projectDocumentEvidence(request: NetworkRequest): DocumentTimingEvidence {
  const start = request.startedAt;
  const end = request.completedAt;
  const duration = start !== undefined && end !== undefined ? Math.max(0, end - start) * 1000 : undefined;
  const contentType = headerValue(request.responseHeaders, "content-type");
  return {
    ...projectResourceEvidence(request),
    ...(contentType === undefined ? {} : { contentType }),
    ...(duration === undefined ? {} : { downloadMs: duration })
  };
}

function projectResourceEvidence(request: NetworkRequest): ResourceEvidence {
  const start = request.startedAt;
  const end = request.completedAt;
  const duration = start !== undefined && end !== undefined ? Math.max(0, end - start) * 1000 : undefined;
  return {
    url: request.url,
    resourceType: resourceKind(request),
    ...(request.initiator ? { initiator: request.initiator } : {}),
    ...(request.priority ? { priority: request.priority } : {}),
    ...(request.transferSize === undefined ? {} : { transferSize: request.transferSize, encodedSize: request.transferSize }),
    ...(request.status === undefined ? {} : { status: request.status }),
    ...(start === undefined && end === undefined && duration === undefined ? {} : { timingMs: { ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }), ...(duration === undefined ? {} : { duration }) } }),
    cacheControl: resolveHeaderStatus(request, "cache-control"),
    contentEncoding: resolveHeaderStatus(request, "content-encoding")
  };
}

function getAudits(measurement: BrowserMeasurement): Record<string, Record<string, unknown>> | undefined {
  return measurement.lhr.audits as Record<string, Record<string, unknown>> | undefined;
}

function getAuditNumericValue(audit: Record<string, unknown> | undefined): number | undefined {
  return typeof audit?.numericValue === "number" ? audit.numericValue : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function inferLcpBottlenecks(
  serverResponseMs?: number,
  resourceLoadDelayMs?: number,
  resourceLoadDurationMs?: number,
  elementRenderDelayMs?: number
): {
  primary: NonNullable<LcpCausalEvidence["likelyBottleneck"]>;
  contributing: NonNullable<LcpCausalEvidence["contributingBottlenecks"]>;
} {
  const discoveryAndLoadMs = (resourceLoadDelayMs ?? 0) + (resourceLoadDurationMs ?? 0);
  const candidates: Array<{ kind: "server-response" | "resource-discovery-load" | "render-delay"; ms: number; threshold: number }> = [
    ...(serverResponseMs !== undefined ? [{ kind: "server-response" as const, ms: serverResponseMs, threshold: 600 }] : []),
    ...(resourceLoadDelayMs !== undefined || resourceLoadDurationMs !== undefined
      ? [{ kind: "resource-discovery-load" as const, ms: discoveryAndLoadMs, threshold: 800 }]
      : []),
    ...(elementRenderDelayMs !== undefined ? [{ kind: "render-delay" as const, ms: elementRenderDelayMs, threshold: 500 }] : [])
  ].filter((item) => item.ms > item.threshold);
  if (candidates.length === 0) return { primary: "unknown", contributing: [] };
  candidates.sort((a, b) => b.ms - a.ms);
  return {
    primary: candidates[0]!.kind,
    contributing: candidates.map((item) => item.kind)
  };
}

async function writeEvidenceBundle(
  outputDirectory: string,
  payload: { aggregate: unknown; network: NetworkRequest[]; diagnostics: unknown[]; screenshot?: string }
): Promise<{ summaryPath: string; networkPath: string; diagnosticsPath: string; screenshotPath?: string }> {
  const evidenceDir = join(resolve(outputDirectory), "evidence");
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
  const summaryPath = join(evidenceDir, "measurement-summary.json");
  const networkPath = join(evidenceDir, "network.json");
  const diagnosticsPath = join(evidenceDir, "diagnostics.json");
  await writeFile(summaryPath, JSON.stringify(payload.aggregate, null, 2), { mode: 0o600 });
  await writeFile(networkPath, JSON.stringify(payload.network, null, 2), { mode: 0o600 });
  await writeFile(diagnosticsPath, JSON.stringify(payload.diagnostics, null, 2), { mode: 0o600 });
  let screenshotPath: string | undefined;
  if (payload.screenshot && payload.screenshot.startsWith("data:image/")) {
    const base64 = payload.screenshot.split(",")[1];
    if (base64) {
      screenshotPath = join(evidenceDir, "screenshot.png");
      await writeFile(screenshotPath, Buffer.from(base64, "base64"), { mode: 0o600 });
    }
  }
  return { summaryPath, networkPath, diagnosticsPath, ...(screenshotPath ? { screenshotPath } : {}) };
}

function causalEvidenceLimitations(causalEvidence: RuntimeIssueCausalEvidence | undefined): string[] {
  if (!causalEvidence) return [];
  return [
    ...(causalEvidence.lcp?.unavailableReasons ?? []),
    ...(causalEvidence.loading?.unavailableReasons ?? [])
  ];
}

function createEvidenceIndex(runId: RunId, graph: EvidenceGraph, runtimeEvidence: RuntimeEvidenceSummary[]): EvidenceIndexItem[] {
  return graph.listNodes(runId).map((node) => {
    const related = runtimeEvidence.find((item) => item.evidenceId === node.id);
    const artifactId = typeof node.payload.artifactId === "string" ? node.payload.artifactId : undefined;
    return {
      evidenceId: node.id,
      type: node.type,
      artifactPath: artifactId ? `artifact:${artifactId}` : "derived evidence",
      summary: related?.summary ?? summarizeNode(node.type)
    };
  });
}

function selectRepresentativeMeasurement(measurements: BrowserMeasurement[]): BrowserMeasurement | undefined {
  return selectRepresentativeMeasurementForMetric(measurements, "lcpMs");
}

function selectRepresentativeMeasurementForMetric(measurements: BrowserMeasurement[], metric: string): BrowserMeasurement | undefined {
  if (measurements.length === 0) return undefined;
  const withMetric = measurements.filter((m) => Number.isFinite(m.metrics[metric]));
  const valid = (withMetric.length > 0 ? withMetric : measurements).filter(
    (m) => Object.keys(m.metrics).length > 0 && (m.network.length > 0 || (m.diagnostics?.length ?? 0) > 0)
  );
  const pool = valid.length > 0 ? valid : (withMetric.length > 0 ? withMetric : measurements);
  const sorted = [...pool].sort((a, b) => {
    const scoreA = a.metrics[metric] ?? a.metrics.lcpMs ?? a.metrics.fcpMs ?? a.metrics.speedIndexMs ?? 0;
    const scoreB = b.metrics[metric] ?? b.metrics.lcpMs ?? b.metrics.fcpMs ?? b.metrics.speedIndexMs ?? 0;
    return scoreA - scoreB;
  });
  return sorted[Math.floor(sorted.length / 2)];
}

function createRuntimeEvidenceSummaries(issues: RuntimeIssue[], measurements: BrowserMeasurement[]): RuntimeEvidenceSummary[] {
  if (measurements.length === 0) return [];
  return issues.flatMap<RuntimeEvidenceSummary>((issue) => {
    const metric = issue.observations[0]?.metric ?? issue.category;
    const representative = selectRepresentativeMeasurementForMetric(measurements, metric);
    if (!representative) return [];
    const observed = issue.observations[0]?.observedValue;
    const threshold = issue.observations[0]?.threshold;
    const evidenceId = issue.evidenceIds[0] ?? "";
    const requests = representative.network;
    const assetFacts = summarizeImportantRequests(requests);
    const staticFacts = summarizeStaticDelivery(requests);
    const metricFact = metric === "cls"
      ? `${metric}=${observed !== undefined ? observed.toFixed(2) : "n/a"} threshold=${threshold !== undefined ? threshold.toFixed(2) : "n/a"}`
      : `${metric}=${formatMs(observed)} threshold=${formatMs(threshold)}`;
    if (metric === "lcpMs") {
      return [{
        evidenceId,
        issueId: issue.issueId,
        category: "lcp" as const,
        target: issue.target,
        summary: "LCP exceeded the reference threshold under the frozen scenario.",
        facts: [metricFact, ...summarizeLcpEvidence(issue), ...assetFacts.slice(0, 5), ...staticFacts.slice(0, 4)]
      }];
    }
    if (metric === "fcpMs" || metric === "speedIndexMs") {
      return [{
        evidenceId,
        issueId: issue.issueId,
        category: metric === "fcpMs" ? "render-blocking" as const : "static-delivery" as const,
        target: issue.target,
        summary: `${metric} exceeded the reference threshold; first-visit rendering is delayed.`,
        facts: [metricFact, ...summarizeLoadingEvidence(issue), ...assetFacts.slice(0, 5), ...staticFacts.slice(0, 5)]
      }];
    }
    if (metric === "tbtMs") {
      return [{
        evidenceId,
        issueId: issue.issueId,
        category: "main-thread" as const,
        target: issue.target,
        summary: "Main-thread blocking exceeded the configured threshold.",
        facts: [metricFact, ...summarizeScripts(requests).slice(0, 5)]
      }];
    }
    return [{
      evidenceId,
      issueId: issue.issueId,
      category: "metric" as const,
      target: issue.target,
      summary: `${metric} exceeded the configured threshold.`,
      facts: [metricFact]
    }];
  });
}

function isIssueExecutionPlanningEligible(issue: RuntimeIssue): boolean {
  if (issue.category === "lcpMs") return Boolean(issue.causalEvidence?.lcp?.executionPlanningEligible);
  if (issue.category === "fcpMs" || issue.category === "speedIndexMs") return Boolean(issue.causalEvidence?.loading?.executionPlanningEligible);
  return true;
}

function summarizeLcpEvidence(issue: RuntimeIssue): string[] {
  const lcp = issue.causalEvidence?.lcp;
  if (!lcp) return ["LCP causal evidence unavailable"];
  return [
    `lcpBreakdownStatus=${lcp.breakdownStatus}`,
    `lcpLikelyBottleneck=${lcp.likelyBottleneck ?? "unknown"}`,
    `lcpElement=${lcp.element?.selector ?? lcp.element?.description ?? "unavailable"}`,
    `lcpResource=${lcp.resource?.url ? basename(lcp.resource.url) : "unavailable"}`,
    `lcpExecutionPlanningEligible=${lcp.executionPlanningEligible}`,
    ...lcp.unavailableReasons.map((reason) => `lcpUnavailable=${reason}`)
  ];
}

function summarizeLoadingEvidence(issue: RuntimeIssue): string[] {
  const loading = issue.causalEvidence?.loading;
  if (!loading) return ["Loading causal evidence unavailable"];
  return [
    `document=${loading.document?.url ? basename(loading.document.url) : "unavailable"}`,
    `renderBlockingCandidates=${loading.renderBlocking.length}`,
    `staticDeliveryFindings=${loading.staticDelivery.length}`,
    `canDistinguishNetworkFromRenderCost=${loading.canDistinguishNetworkFromRenderCost}`,
    `loadingExecutionPlanningEligible=${loading.executionPlanningEligible}`,
    ...loading.unavailableReasons.map((reason) => `loadingUnavailable=${reason}`)
  ];
}

function summarizeImportantRequests(requests: NetworkRequest[]): string[] {
  return requests
    .filter((request) => ["document", "css", "script", "font", "image"].includes(resourceKind(request)))
    .sort((a, b) => (b.transferSize ?? 0) - (a.transferSize ?? 0))
    .slice(0, 8)
    .map((request) => `${resourceKind(request)} ${basename(request.url)} status=${request.status ?? "unknown"} transfer=${request.transferSize ?? "unknown"}B`);
}

function summarizeStaticDelivery(requests: NetworkRequest[]): string[] {
  return requests
    .filter((request) => ["css", "script", "font"].includes(resourceKind(request)))
    .slice(0, 8)
    .map((request) => {
      const cache = headerValue(request.responseHeaders, "cache-control") ?? "missing-cache-control";
      const encoding = headerValue(request.responseHeaders, "content-encoding") ?? "missing-content-encoding";
      return `${resourceKind(request)} ${basename(request.url)} cache=${cache} encoding=${encoding}`;
    });
}

function summarizeScripts(requests: NetworkRequest[]): string[] {
  return requests
    .filter((request) => resourceKind(request) === "script")
    .sort((a, b) => (b.transferSize ?? 0) - (a.transferSize ?? 0))
    .map((request) => `script ${basename(request.url)} transfer=${request.transferSize ?? "unknown"}B initiator=${request.initiator ? "captured" : "unknown"}`);
}

function resourceKind(request: NetworkRequest): string {
  const url = request.url.split("?")[0] ?? request.url;
  const contentType = headerValue(request.responseHeaders, "content-type") ?? "";
  if (/network-requests:stylesheet/i.test(request.initiator ?? "")) return "css";
  if (/network-requests:script/i.test(request.initiator ?? "")) return "script";
  if (/network-requests:font/i.test(request.initiator ?? "")) return "font";
  if (/network-requests:image/i.test(request.initiator ?? "")) return "image";
  if (/network-requests:document/i.test(request.initiator ?? "")) return "document";
  if (/text\/html/i.test(contentType) || /\/$/.test(url)) return "document";
  if (/\.css$/i.test(url) || /text\/css/i.test(contentType)) return "css";
  if (/\.(m?js|jsx|tsx?)$/i.test(url) || /javascript/i.test(contentType)) return "script";
  if (/\.(woff2?|ttf|otf)$/i.test(url) || /font/i.test(contentType)) return "font";
  if (/\.(png|jpe?g|webp|avif|gif|svg)$/i.test(url) || /^image\//i.test(contentType)) return "image";
  return "other";
}

function headerValue(headers: Record<string, string | string[]>, name: string): string | undefined {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  if (!entry) return undefined;
  const value = entry[1];
  return Array.isArray(value) ? value.join(", ") : value;
}

function safeOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function basename(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname.split("/").filter(Boolean).at(-1) ?? parsed.hostname;
  } catch {
    return url.split("/").filter(Boolean).at(-1) ?? url;
  }
}

function formatMs(value: number | undefined): string {
  return value === undefined ? "unknown" : `${Math.round(value)}ms`;
}

function summarizeNode(type: string): string {
  if (type === "Measurement") return "Raw browser measurement artifact with Lighthouse metrics.";
  if (type === "Observation") return "Derived runtime observation from aggregated measurements.";
  return "Evidence node.";
}

function digestValue(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
