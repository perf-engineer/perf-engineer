import type {
  ArtifactId,
  ClaimId,
  EvidenceId,
  MeasurementId,
  RunId,
  ScenarioId,
  TaskId
} from "./ids.js";

/** 跨包共享的核心契约：运行状态、宿主能力、场景、阶段租约、元数据和制品索引。 */
export const CONTRACT_VERSION = "2.0.0";

export type AuthState = "anonymous" | "authenticated";
export type CachePolicy = "cold" | "warm";
export type Sensitivity = "public" | "internal" | "sensitive";
export type RetentionClass = "transient" | "standard" | "restricted";
export type SupportedHostName = "codex" | "cursor" | "vscode" | "antigravity";
export type RunMode = "production" | "fixture";
export type BridgeMode = "mcp-agent-driven" | "adapter-pull";
export type ReadOnlyProtectionLevel =
  | "tool-surface-only"
  | "tool-surface-and-rules"
  | "tool-surface-rules-and-hooks";

export type RunStatus =
  | "CREATED"
  | "CAPABILITY_CHECKING"
  | "WAITING_FOR_LOGIN"
  | "SCENARIO_READY"
  | "MEASURING"
  | "EVIDENCE_READY"
  | "SOURCE_ANALYSIS"
  | "CLAIM_GATING"
  | "TASK_PLANNING"
  | "TASK_GATING"
  | "COMPILING"
  | "QUALITY_GATING"
  | "COMPLETED"
  | "PAUSED"
  | "CANCELLED"
  | "FAILED";

export type DiagnosticCompletion =
  | "full-diagnostic-complete"
  | "investigation-only-complete"
  | "incomplete-source-analysis"
  | "fixture-validation"
  | "blocked-host-capability"
  | "cancelled"
  | "failed";

/** 已废弃的自声明可信来源，保留仅用于兼容历史结构；Core 不再以此作为可信依据。 */
export type AgentPhaseTrustSource = "host-runtime" | "fixture" | "manual-script";

export interface McpClientInfo {
  name: string;
  version?: string;
}

export interface PolicyViolation {
  timestamp: string;
  toolName: string;
  category: string;
  reason: string;
  blocked: boolean;
}

export type PhaseLeaseStatus = "ISSUED" | "CONSUMED" | "EXPIRED" | "CANCELLED";

/** Core 签发的单次阶段租约，用于绑定 run、scenario、仓库快照和 Agent Definition 版本。 */
export interface PhaseLease {
  phaseExecutionId: string;
  runId: RunId;
  phaseId: "source-analysis" | "task-planning";
  scenarioVersion: string;
  snapshotId: string;
  agentDefinitionVersion: string;
  inputDigest: string;
  bridgeMode: BridgeMode;
  issuedAt: string;
  expiresAt: string;
  status: PhaseLeaseStatus;
}

/** 宿主执行一次受控 Agent 阶段后持久化的元数据。 */
export interface AgentPhaseMetadata {
  phaseExecutionId: string;
  phaseId: "source-analysis" | "task-planning";
  status: "completed" | "failed" | "cancelled" | "timed-out";
  /** @deprecated 保留兼容字段，Core 不再以调用方自声明 trustSource 作为可信依据。 */
  trustSource?: AgentPhaseTrustSource;
  bridgeMode?: BridgeMode;
  leaseVerified?: boolean;
  hostName: string;
  hostVersion?: string;
  clientInfo?: McpClientInfo;
  modelId?: string;
  agentDefinitionVersion: string;
  inputDigest: string;
  outputDigest?: string;
  allowedTools: string[];
  readOnlyProtectionLevel?: ReadOnlyProtectionLevel;
  policyViolations?: PolicyViolation[];
  startedAt: string;
  finishedAt: string;
}

export interface EvidenceRefSummary {
  evidenceId: string;
  artifactId?: string;
  kind: string;
  summary: string;
}

/** Core 签发给宿主的阶段请求，内含单次 phaseExecutionId 租约和裁剪后的上下文。 */
export interface RunAgentPhaseRequest<TInput = unknown> {
  runId: RunId;
  phaseExecutionId: string;
  phaseId: AgentPhaseMetadata["phaseId"];
  snapshotId: string;
  agentDefinitionVersion: string;
  inputDigest: string;
  expiresAt: string;
  bridgeMode?: BridgeMode;
  input: TInput;
  evidenceRefs?: EvidenceRefSummary[];
  truncated?: boolean;
  outputSchema: "SourceAnalysisResult" | "TaskPlanningResult";
  allowedTools: string[];
  prohibitedActions: string[];
}

/** 宿主执行阶段后的返回值；metadata 会被绑定到后续 claims/tasks。 */
export interface RunAgentPhaseResult<TOutput = unknown> {
  phaseExecutionId: string;
  status: AgentPhaseMetadata["status"];
  output?: TOutput;
  metadata: Omit<AgentPhaseMetadata, "phaseExecutionId" | "status">;
}

export type EvidenceProjectionKind =
  | "network-requests"
  | "render-blocking"
  | "lcp-breakdown"
  | "long-tasks"
  | "resource-headers"
  | "top-assets"
  | "image-audit"
  | "script-and-third-party"
  | "network-waterfall";

export interface EvidenceProjectionRequest {
  runId: RunId;
  evidenceId?: string;
  artifactId?: string;
  projectionKind: EvidenceProjectionKind;
  cursor?: string;
  limit?: number;
}

export interface EvidenceProjectionResponse<T = unknown> {
  runId: RunId;
  evidenceId?: string;
  artifactId?: string;
  projectionKind: EvidenceProjectionKind;
  items: T[];
  totalCount: number;
  truncated: boolean;
  nextCursor?: string;
  sourceArtifactIds: string[];
}

/** 用户从 Antigravity/Codex/Cursor/VS Code 等入口提交的一次性能诊断请求。 */
export interface DiagnosticRequest {
  requestedUrl: string;
  repositoryPath: string;
  loginRequired: boolean;
  runMode?: RunMode;
  navigationSteps?: NavigationStep[];
  allowedOrigins?: string[];
  requestedBy?: string;
}

export interface NavigationStep {
  kind: "navigate" | "click" | "fill" | "wait" | "assert";
  target?: string;
  value?: string;
  timeoutMs?: number;
}

/** 宿主声明自己能提供哪些能力；缺少必要能力时 Core 必须停止。 */
export interface HostCapabilities {
  agentExecution: boolean;
  toolInvocation: boolean;
  structuredResults: boolean;
  controlledSourceRead: boolean;
  agentPhaseExecution?: boolean;
  browserCollection: boolean;
  visibleLoginBrowser: boolean;
  progressEvents: boolean;
  cancellation: boolean;
  artifactOutput: boolean;
  preToolUseHook?: boolean;
  readOnlyRules?: boolean;
  clientInfo?: McpClientInfo;
  capabilitiesVersion: string;
  hostName: string;
  hostVersion?: string;
}

export interface Viewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
}

export interface DeviceProfile {
  id: string;
  userAgent: string;
  mobile: boolean;
}

export interface NetworkProfile {
  id: string;
  downloadKbps: number;
  uploadKbps: number;
  latencyMs: number;
}

export interface ScenarioDefinition {
  scenarioId: ScenarioId;
  scenarioVersion: string;
  requestedUrl: string;
  allowedOrigins: string[];
  navigationSteps: NavigationStep[];
  authState: AuthState;
  device: DeviceProfile;
  viewport: Viewport;
  network: NetworkProfile;
  cpuSlowdownMultiplier: number;
  cachePolicy: CachePolicy;
  locale: string;
  browserVersion: string;
  lighthouseVersion: string;
}

export interface StructuredError {
  code:
    | "CAPABILITY_MISSING"
    | "AUTH_REQUIRED"
    | "AUTH_EXPIRED"
    | "MEASUREMENT_PARTIAL"
    | "EVIDENCE_INVALID"
    | "REPOSITORY_STALE"
    | "SECURITY_BOUNDARY_VIOLATION"
    | "ARTIFACT_GATE_FAILED"
    | "AGENT_PHASE_MISSING"
    | "PHASE_LEASE_INVALID"
    | "PHASE_LEASE_EXPIRED"
    | "PHASE_LEASE_CONSUMED"
    | "OPERATION_INTERRUPTED"
    | "PROTOCOL_INCOMPATIBLE"
    | "VALIDATION_FAILED";
  stage: RunStatus | "PROTOCOL";
  severity: "info" | "warning" | "error" | "fatal";
  retryable: boolean;
  userAction?: string;
  detailsRef?: EvidenceId | ArtifactId;
  message: string;
}

export interface McpNextAction {
  tool: string;
  requiredParams: string[];
  reason: string;
}

export interface CoreResult<T> {
  protocolVersion: string;
  runId: RunId;
  revision: number;
  status: RunStatus;
  nextAction?: NextAction;
  nextActions?: McpNextAction[];
  data?: T;
  errors: StructuredError[];
}

export interface NextAction {
  kind:
    | "confirm-scenario"
    | "complete-login"
    | "start-measurement"
    | "poll-operation"
    | "run-agent-phase"
    | "submit-source-claims"
    | "submit-task-proposals"
    | "compile-artifacts"
    | "resolve-pause";
  allowedCommands: string[];
}

export interface ArtifactManifest {
  artifactId: ArtifactId;
  digest: string;
  mimeType: string;
  sizeBytes: number;
  sensitivity: Sensitivity;
  retentionClass: RetentionClass;
  producedAt: string;
}

export interface MeasurementSummary {
  measurementIds: MeasurementId[];
  sampleCount: number;
  representative: "median" | "single";
  stabilityVerified: boolean;
}

export interface SourceReference {
  claimId: ClaimId;
  evidenceIds: EvidenceId[];
}

export interface TaskReference {
  taskId: TaskId;
  claimIds: ClaimId[];
  evidenceIds: EvidenceId[];
}

export interface RunContext {
  runId: RunId;
  scenario: ScenarioDefinition;
  request: DiagnosticRequest;
}

/** 按宿主声明能力推导实际达到的分层只读防护等级，绝不夸大未强制执行的能力。 */
export function resolveReadOnlyProtectionLevel(capabilities: HostCapabilities): ReadOnlyProtectionLevel {
  if (capabilities.preToolUseHook && capabilities.readOnlyRules !== false) return "tool-surface-rules-and-hooks";
  if (capabilities.readOnlyRules) return "tool-surface-and-rules";
  return "tool-surface-only";
}
