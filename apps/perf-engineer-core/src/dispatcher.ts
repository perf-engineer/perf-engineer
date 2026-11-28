import { parseDiagnosticRequest, parseEvidenceProjectionRequest, parseHostCapabilities } from "@perf-engineer/contracts";
import type { CoreRuntime } from "./runtime.js";

/** JSON-RPC sidecar 与 MCP 服务共享的唯一命令校验和分发入口，保证两条路径行为完全等价。 */
export async function dispatchCoreCommand(runtime: CoreRuntime, method: string, params: Record<string, unknown>): Promise<unknown> {
  validateCoreCommand(method, params);
  switch (method) {
    case "negotiateCapabilities":
      return runtime.negotiateProtocol(params as never);
    case "createRun":
      return runtime.negotiateCapabilities(params as never);
    case "confirmScenario":
      return runtime.confirmScenario(params as never);
    case "beginLogin":
      return runtime.beginLogin(params as never);
    case "confirmLogin":
      return runtime.confirmLogin(params as never);
    case "startMeasurement":
      return runtime.startMeasurement(params as never);
    case "getOperation":
      return runtime.getOperation(params as never);
    case "subscribeEvents":
      return runtime.subscribeEvents(params as never);
    case "cancelOperation":
      return runtime.cancelOperation(params as never);
    case "getSourceAnalysisPhaseRequest":
      return runtime.getSourceAnalysisPhaseRequest(params as never);
    case "getIssuePackets":
      return runtime.getIssuePackets(params as never);
    case "getEvidenceProjection":
      return runtime.getEvidenceProjection(params as never);
    case "getDiagnosticPlaybook":
      return runtime.getDiagnosticPlaybook(params as never);
    case "readSourceAnchor":
      return runtime.readSourceAnchor(params as never);
    case "submitSourceClaims":
      return runtime.submitSourceClaims(params as never);
    case "getTaskPlanningPhaseRequest":
      return runtime.getTaskPlanningPhaseRequest(params as never);
    case "getClaimGateResults":
      return runtime.getClaimGateResults(params as never);
    case "submitTaskProposals":
      return runtime.submitTaskProposals(params as never);
    case "getTaskGateResults":
      return runtime.getTaskGateResults(params as never);
    case "compileArtifacts":
      return runtime.compileArtifacts(params as never);
    case "getRun":
      return runtime.getRun(params as never);
    case "cancelRun":
      return runtime.cancelRun(params as never);
    case "recoverRun":
      return runtime.recoverRun(params as never);
    case "createRetest":
      return runtime.createRetest(params as never);
    case "compareRetest":
      return runtime.compareRetest(params as never);
    case "recordPolicyViolation":
      return runtime.recordPolicyViolation(params as never);
    case "purgeExpiredEvidence":
      return runtime.purgeExpiredEvidence(params as never);
    case "deleteRun":
      return runtime.deleteRun(params as never);
    case "getMetrics":
      return runtime.getMetrics(params as never);
    default:
      throw Object.assign(new Error(`Unsupported core method: ${method}`), { code: -32601 });
  }
}

export function validateCoreCommand(method: string, params: Record<string, unknown>): void {
  const requiresRun = new Set([
    "confirmScenario", "beginLogin", "confirmLogin", "startMeasurement", "getSourceAnalysisPhaseRequest", "getIssuePackets",
    "getEvidenceProjection", "readSourceAnchor", "submitSourceClaims", "getTaskPlanningPhaseRequest", "getClaimGateResults", "submitTaskProposals",
    "getTaskGateResults", "compileArtifacts", "getRun", "subscribeEvents", "cancelRun", "recoverRun", "deleteRun", "recordPolicyViolation"
  ]);
  const requiresRevision = new Set([
    "confirmScenario", "confirmLogin", "startMeasurement", "submitSourceClaims", "submitTaskProposals",
    "compileArtifacts", "cancelRun", "recoverRun"
  ]);
  if (method === "createRun") {
    parseDiagnosticRequest(params.request);
    parseHostCapabilities(params.capabilities);
    return;
  }
  if (method === "negotiateCapabilities") {
    const range = params.supportedProtocol as Record<string, unknown> | undefined;
    if (!range || typeof range.minimum !== "string" || typeof range.maximum !== "string") {
      throw new Error("supportedProtocol.minimum and supportedProtocol.maximum are required");
    }
    return;
  }
  if (requiresRun.has(method) && typeof params.runId !== "string") throw new Error(`${method} requires a runId`);
  if (requiresRevision.has(method) && (!Number.isInteger(params.expectedRevision) || Number(params.expectedRevision) < 0)) {
    throw new Error(`${method} requires a non-negative expectedRevision`);
  }
  if (method === "getEvidenceProjection") {
    parseEvidenceProjectionRequest(params);
    return;
  }
  if (method === "readSourceAnchor") {
    const record = objectRecord(params, "readSourceAnchor params");
    requireStrings(record, ["runId", "path"]);
    if (!Number.isInteger(record.startLine) || Number(record.startLine) < 1 || !Number.isInteger(record.endLine) || Number(record.endLine) < Number(record.startLine)) {
      throw new Error("readSourceAnchor requires valid positive integer startLine <= endLine");
    }
    return;
  }
  if (method === "submitSourceClaims") {
    const record = objectRecord(params, "submitSourceClaims params");
    validateLeaseReference(record, "source-analysis");
    if (record.sourceAnalysis !== undefined) {
      validateSourceAnalysisResult(record.sourceAnalysis);
    } else {
      validateSourceClaims(record.claims);
    }
  }
  if (method === "submitTaskProposals") {
    const record = objectRecord(params, "submitTaskProposals params");
    validateLeaseReference(record, "task-planning");
    validateTaskProposals(record.tasks);
  }
  if (["getOperation", "cancelOperation"].includes(method) && typeof params.operationId !== "string") {
    throw new Error(`${method} requires an operationId`);
  }
  if (["createRetest", "compareRetest"].includes(method) && typeof params.baselineRunId !== "string") {
    throw new Error(`${method} requires a baselineRunId`);
  }
  if (method === "compareRetest" && typeof params.retestRunId !== "string") {
    throw new Error("compareRetest requires a retestRunId");
  }
  if (method === "recordPolicyViolation") {
    const record = objectRecord(params, "recordPolicyViolation params");
    requireStrings(record, ["runId", "toolName", "category", "reason"]);
    if (typeof record.blocked !== "boolean") throw new Error("recordPolicyViolation.blocked must be a boolean");
  }
  if (method === "purgeExpiredEvidence") {
    const policy = params.policy as Record<string, unknown> | undefined;
    if (!policy || ![policy.transientDays, policy.standardDays, policy.restrictedDays].every((value) => typeof value === "number" && value >= 0)) {
      throw new Error("purgeExpiredEvidence requires a non-negative retention policy");
    }
  }
}

function validateLeaseReference(record: Record<string, unknown>, expectedPhase: "source-analysis" | "task-planning"): void {
  const topLeaseId = typeof record.phaseExecutionId === "string" && record.phaseExecutionId.trim() ? record.phaseExecutionId : undefined;
  const meta = record.phaseMetadata;
  if (meta !== undefined) {
    const metaRecord = objectRecord(meta, "AgentPhaseMetadata");
    if (metaRecord.phaseId !== undefined && metaRecord.phaseId !== expectedPhase) {
      throw new Error(`AgentPhaseMetadata.phaseId must be ${expectedPhase}`);
    }
    if (metaRecord.status !== undefined && metaRecord.status !== "completed") {
      throw new Error("AgentPhaseMetadata.status must be completed");
    }
    if (!topLeaseId && (typeof metaRecord.phaseExecutionId !== "string" || !metaRecord.phaseExecutionId.trim())) {
      throw new Error("Missing Core-issued phaseExecutionId lease");
    }
    return;
  }
  if (!topLeaseId) {
    throw new Error("Missing Core-issued phaseExecutionId lease");
  }
}

export function validateSourceAnalysisResult(value: unknown): void {
  const record = objectRecord(value, "SourceAnalysisResult");
  if (!record.coverage || typeof record.coverage !== "object") throw new Error("SourceAnalysisResult.coverage is required");
  if (!Array.isArray(record.issueAnalyses)) throw new Error("SourceAnalysisResult.issueAnalyses must be an array");
  if (!Array.isArray(record.claims)) throw new Error("SourceAnalysisResult.claims must be an array");
  if (!Array.isArray(record.unknowns)) throw new Error("SourceAnalysisResult.unknowns must be an array");
  validateSourceClaims(record.claims);
}

export function validateSourceClaims(value: unknown): void {
  /** SourceClaim 校验只看结构，证据真实性留给 ClaimGate。 */
  if (!Array.isArray(value)) throw new Error("submitSourceClaims requires a structured claims array");
  for (const claim of value) {
    const record = objectRecord(claim, "SourceClaim");
    requireStrings(record, ["claimId", "issueId", "statement", "sourceRole", "whyThisFile", "confidence"]);
    if (!Number.isInteger(record.revision)) throw new Error("SourceClaim.revision must be an integer");
    for (const field of ["locations", "runtimeEvidenceIds", "mappingEvidence", "supportingEvidence", "counterEvidence", "alternatives", "unknowns", "preserveBehaviors", "suggestedChecks", "runtimeUrls", "initiatorChain", "buildOutputMapping", "searchedAlternatives"]) {
      if (!Array.isArray(record[field])) throw new Error(`SourceClaim.${field} must be an array`);
    }
    for (const location of record.locations as unknown[]) {
      const source = objectRecord(location, "SourceClaim location");
      requireStrings(source, ["path", "snippet", "fileDigest"]);
      if (!Number.isInteger(source.startLine) || !Number.isInteger(source.endLine)) throw new Error("SourceClaim location lines must be integers");
    }
  }
}

export function validateTaskProposals(value: unknown): void {
  /** TaskProposal 校验只保证形状完整，任务可信度留给 TaskGate。 */
  if (!Array.isArray(value)) throw new Error("submitTaskProposals requires a structured tasks array");
  const allowedKinds = new Set(["execution", "code-execution", "ops-action", "deploy-action", "investigation"]);
  for (const task of value) {
    const record = objectRecord(task, "TaskProposal");
    requireStrings(record, ["taskId", "kind", "priority", "priorityRationale", "title", "repositorySnapshotId"]);
    if (!allowedKinds.has(String(record.kind))) {
      throw new Error("TaskProposal.kind must be execution, code-execution, ops-action, deploy-action, or investigation");
    }
    for (const field of ["issueIds", "claimIds", "evidenceIds", "currentCodeFacts", "allowedFiles", "prohibitedFiles", "requiredChanges", "preserveBehaviors", "dependencies", "conflicts", "risks", "acceptanceChecks", "stopConditions", "rollbackGuidance", "evidenceLimitations"]) {
      if (!Array.isArray(record[field])) throw new Error(`TaskProposal.${field} must be an array`);
    }
  }
}

function objectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function requireStrings(record: Record<string, unknown>, fields: string[]): void {
  for (const field of fields) {
    if (typeof record[field] !== "string" || !String(record[field]).trim()) {
      throw new Error(`${field} must be a non-empty string`);
    }
  }
}
