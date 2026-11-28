import type { BridgeMode, CoreResult, DiagnosticRequest, HostCapabilities, McpClientInfo, RunMode, ScenarioDefinition } from "./contracts.js";
import type { RunId } from "./ids.js";

/** Adapter/MCP 与 Core 之间的协议版本；2.0.0 切换为 Core 签发阶段租约模型，只允许同一 major 互通。 */
export const PROTOCOL_VERSION = "2.0.0";

/** Core 对外暴露的命令白名单，JSON-RPC 与 MCP 层只允许这些方法进入运行时。 */
export const coreMethods = [
  "negotiateCapabilities",
  "createRun",
  "confirmScenario",
  "beginLogin",
  "confirmLogin",
  "startMeasurement",
  "getOperation",
  "cancelOperation",
  "getSourceAnalysisPhaseRequest",
  "getIssuePackets",
  "getEvidenceProjection",
  "getDiagnosticPlaybook",
  "readSourceAnchor",
  "submitSourceClaims",
  "getTaskPlanningPhaseRequest",
  "getClaimGateResults",
  "submitTaskProposals",
  "getTaskGateResults",
  "compileArtifacts",
  "getRun",
  "subscribeEvents",
  "cancelRun",
  "recoverRun",
  "createRetest",
  "compareRetest",
  "recordPolicyViolation"
] as const;

export type CoreMethod = (typeof coreMethods)[number];
export type CoreNotification = "run.progress" | "run.status" | "operation.completed";

export interface ProtocolRange {
  minimum: string;
  maximum: string;
}

export interface NegotiationRequest {
  supportedProtocol: ProtocolRange;
  capabilities: HostCapabilities;
}

export interface NegotiationResponse {
  selectedProtocol: string;
  compatible: boolean;
  missingCapabilities: string[];
}

export interface CommandEnvelope<Params> {
  method: CoreMethod;
  requestId: string;
  idempotencyKey: string;
  expectedRevision?: number;
  runId?: RunId;
  params: Params;
}

export type ProtocolResponse<T> = CoreResult<T>;

/** 创建运行时，接入层必须同时提交用户请求和宿主能力声明。 */
export interface CreateRunParams {
  request: DiagnosticRequest;
  capabilities: HostCapabilities;
  runMode?: RunMode;
  bridgeMode?: BridgeMode;
  clientInfo?: McpClientInfo;
}

export interface ConfirmScenarioParams {
  scenario: ScenarioDefinition;
}

/** 用 major 版本做兼容判断，避免新旧协议结构被误混用。 */
export function isCompatibleProtocol(range: ProtocolRange, version = PROTOCOL_VERSION): boolean {
  const [major] = version.split(".");
  const [minimumMajor] = range.minimum.split(".");
  const [maximumMajor] = range.maximum.split(".");
  return major === minimumMajor && major === maximumMajor;
}
