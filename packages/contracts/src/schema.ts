import type {
  CoreResult,
  DiagnosticRequest,
  EvidenceProjectionKind,
  EvidenceProjectionRequest,
  HostCapabilities,
  ScenarioDefinition,
  StructuredError
} from "./contracts.js";

/** 轻量 JSON Schema/运行时校验层：保护 Adapter 输入，不替代完整业务 Gate。 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface JsonSchema {
  $id: string;
  type: "object";
  required: string[];
  properties: Record<string, JsonSchemaProperty>;
  additionalProperties: boolean;
}

export interface JsonSchemaProperty {
  type?: "string" | "boolean" | "number" | "array" | "object";
  format?: string;
  enum?: readonly string[];
  items?: JsonSchemaProperty;
  required?: string[];
  properties?: Record<string, JsonSchemaProperty>;
}

export class ContractValidationError extends Error {
  constructor(
    message: string,
    readonly issues: string[]
  ) {
    super(message);
    this.name = "ContractValidationError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasString = (record: Record<string, unknown>, key: string): boolean =>
  typeof record[key] === "string" && record[key].trim().length > 0;

const hasBoolean = (record: Record<string, unknown>, key: string): boolean =>
  typeof record[key] === "boolean";

/** 所有 parse* 函数统一在这里抛结构化校验错误。 */
function validation(issues: string[]): void {
  if (issues.length > 0) {
    throw new ContractValidationError("Contract validation failed", issues);
  }
}

/** 用户诊断请求 schema，插件入口、MCP 和 JSON-RPC 层都依赖它做第一层防护。 */
export const diagnosticRequestSchema: JsonSchema = {
  $id: "perf-engineer/diagnostic-request/2.0.0",
  type: "object",
  required: ["requestedUrl", "repositoryPath", "loginRequired"],
  properties: {
    requestedUrl: { type: "string", format: "uri" },
    repositoryPath: { type: "string" },
    loginRequired: { type: "boolean" },
    runMode: { type: "string", enum: ["production", "fixture"] },
    navigationSteps: { type: "array", items: { type: "object" } },
    allowedOrigins: { type: "array", items: { type: "string", format: "uri" } },
    requestedBy: { type: "string" }
  },
  additionalProperties: false
};

/** 宿主能力 schema，缺能力时必须停止，不能偷偷降级成插件自扫仓库。 */
export const hostCapabilitiesSchema: JsonSchema = {
  $id: "perf-engineer/host-capabilities/2.0.0",
  type: "object",
  required: [
    "agentExecution",
    "agentPhaseExecution",
    "toolInvocation",
    "structuredResults",
    "controlledSourceRead",
    "browserCollection",
    "visibleLoginBrowser",
    "progressEvents",
    "cancellation",
    "artifactOutput",
    "capabilitiesVersion",
    "hostName"
  ],
  properties: {
    agentExecution: { type: "boolean" },
    agentPhaseExecution: { type: "boolean" },
    toolInvocation: { type: "boolean" },
    structuredResults: { type: "boolean" },
    controlledSourceRead: { type: "boolean" },
    browserCollection: { type: "boolean" },
    visibleLoginBrowser: { type: "boolean" },
    progressEvents: { type: "boolean" },
    cancellation: { type: "boolean" },
    artifactOutput: { type: "boolean" },
    preToolUseHook: { type: "boolean" },
    readOnlyRules: { type: "boolean" },
    clientInfo: { type: "object" },
    capabilitiesVersion: { type: "string" },
    hostName: { type: "string" },
    hostVersion: { type: "string" }
  },
  additionalProperties: false
};

export const scenarioDefinitionSchema: JsonSchema = {
  $id: "perf-engineer/scenario-definition/1.0.0",
  type: "object",
  required: [
    "scenarioId",
    "scenarioVersion",
    "requestedUrl",
    "allowedOrigins",
    "navigationSteps",
    "authState",
    "device",
    "viewport",
    "network",
    "cpuSlowdownMultiplier",
    "cachePolicy",
    "locale",
    "browserVersion",
    "lighthouseVersion"
  ],
  properties: {
    scenarioId: { type: "string" },
    scenarioVersion: { type: "string" },
    requestedUrl: { type: "string", format: "uri" },
    allowedOrigins: { type: "array", items: { type: "string", format: "uri" } },
    navigationSteps: { type: "array", items: { type: "object" } },
    authState: { type: "string", enum: ["anonymous", "authenticated"] },
    device: { type: "object" },
    viewport: { type: "object" },
    network: { type: "object" },
    cpuSlowdownMultiplier: { type: "number" },
    cachePolicy: { type: "string", enum: ["cold", "warm"] },
    locale: { type: "string" },
    browserVersion: { type: "string" },
    lighthouseVersion: { type: "string" }
  },
  additionalProperties: false
};

export const structuredErrorSchema: JsonSchema = {
  $id: "perf-engineer/structured-error/1.0.0",
  type: "object",
  required: ["code", "stage", "severity", "retryable", "message"],
  properties: {
    code: { type: "string" },
    stage: { type: "string" },
    severity: { type: "string", enum: ["info", "warning", "error", "fatal"] },
    retryable: { type: "boolean" },
    userAction: { type: "string" },
    detailsRef: { type: "string" },
    message: { type: "string" }
  },
  additionalProperties: false
};

export const coreResultSchema: JsonSchema = {
  $id: "perf-engineer/core-result/1.0.0",
  type: "object",
  required: ["protocolVersion", "runId", "revision", "status", "errors"],
  properties: {
    protocolVersion: { type: "string" },
    runId: { type: "string" },
    revision: { type: "number" },
    status: { type: "string" },
    nextAction: { type: "object" },
    data: { type: "object" },
    errors: { type: "array", items: { type: "object" } }
  },
  additionalProperties: false
};

export function parseDiagnosticRequest(value: unknown): DiagnosticRequest {
  const issues: string[] = [];
  if (!isRecord(value)) {
    throw new ContractValidationError("Diagnostic request must be an object", ["value must be an object"]);
  }
  if (!hasString(value, "requestedUrl")) issues.push("requestedUrl must be a non-empty string");
  if (!hasString(value, "repositoryPath")) issues.push("repositoryPath must be a non-empty string");
  if (!hasBoolean(value, "loginRequired")) issues.push("loginRequired must be a boolean");
  if (value.runMode !== undefined && value.runMode !== "production" && value.runMode !== "fixture") {
    issues.push("runMode must be 'production' or 'fixture'");
  }
  validation(issues);
  return value as unknown as DiagnosticRequest;
}

export function parseHostCapabilities(value: unknown): HostCapabilities {
  const requiredBooleanKeys = [
    "agentExecution",
    "agentPhaseExecution",
    "toolInvocation",
    "structuredResults",
    "controlledSourceRead",
    "browserCollection",
    "visibleLoginBrowser",
    "progressEvents",
    "cancellation",
    "artifactOutput"
  ];
  if (!isRecord(value)) {
    throw new ContractValidationError("Host capabilities must be an object", ["value must be an object"]);
  }
  const issues = requiredBooleanKeys
    .filter((key) => !hasBoolean(value, key))
    .map((key) => `${key} must be a boolean`);
  if (value.preToolUseHook !== undefined && !hasBoolean(value, "preToolUseHook")) issues.push("preToolUseHook must be a boolean");
  if (value.readOnlyRules !== undefined && !hasBoolean(value, "readOnlyRules")) issues.push("readOnlyRules must be a boolean");
  if (!hasString(value, "capabilitiesVersion")) issues.push("capabilitiesVersion must be a non-empty string");
  if (!hasString(value, "hostName")) issues.push("hostName must be a non-empty string");
  validation(issues);
  return value as unknown as HostCapabilities;
}

const projectionKinds: readonly EvidenceProjectionKind[] = [
  "network-requests",
  "render-blocking",
  "lcp-breakdown",
  "long-tasks",
  "resource-headers",
  "top-assets",
  "image-audit",
  "script-and-third-party",
  "network-waterfall"
];

export function parseEvidenceProjectionRequest(value: unknown): EvidenceProjectionRequest {
  if (!isRecord(value)) {
    throw new ContractValidationError("Evidence projection request must be an object", ["value must be an object"]);
  }
  const issues: string[] = [];
  if (!hasString(value, "runId")) issues.push("runId must be a non-empty string");
  if (!hasString(value, "evidenceId") && !hasString(value, "artifactId")) {
    issues.push("evidenceId or artifactId must be provided");
  }
  if (!projectionKinds.includes(value.projectionKind as EvidenceProjectionKind)) {
    issues.push(`projectionKind must be one of: ${projectionKinds.join(", ")}`);
  }
  if (value.limit !== undefined && (typeof value.limit !== "number" || !Number.isInteger(value.limit) || value.limit <= 0)) {
    issues.push("limit must be a positive integer");
  }
  validation(issues);
  return value as unknown as EvidenceProjectionRequest;
}

export function parseScenarioDefinition(value: unknown): ScenarioDefinition {
  if (!isRecord(value)) {
    throw new ContractValidationError("Scenario definition must be an object", ["value must be an object"]);
  }
  const requiredStrings = [
    "scenarioId",
    "scenarioVersion",
    "requestedUrl",
    "authState",
    "cachePolicy",
    "locale",
    "browserVersion",
    "lighthouseVersion"
  ];
  const issues = requiredStrings
    .filter((key) => !hasString(value, key))
    .map((key) => `${key} must be a non-empty string`);
  if (!Array.isArray(value.allowedOrigins)) issues.push("allowedOrigins must be an array");
  if (!Array.isArray(value.navigationSteps)) issues.push("navigationSteps must be an array");
  if (!isRecord(value.device)) issues.push("device must be an object");
  if (!isRecord(value.viewport)) issues.push("viewport must be an object");
  if (!isRecord(value.network)) issues.push("network must be an object");
  if (typeof value.cpuSlowdownMultiplier !== "number") issues.push("cpuSlowdownMultiplier must be a number");
  validation(issues);
  return value as unknown as ScenarioDefinition;
}

export function parseStructuredError(value: unknown): StructuredError {
  if (!isRecord(value)) {
    throw new ContractValidationError("Structured error must be an object", ["value must be an object"]);
  }
  const issues = ["code", "stage", "severity", "message"]
    .filter((key) => !hasString(value, key))
    .map((key) => `${key} must be a non-empty string`);
  if (!hasBoolean(value, "retryable")) issues.push("retryable must be a boolean");
  validation(issues);
  return value as unknown as StructuredError;
}

export function parseCoreResult<T>(value: unknown): CoreResult<T> {
  if (!isRecord(value)) {
    throw new ContractValidationError("Core result must be an object", ["value must be an object"]);
  }
  const issues = ["protocolVersion", "runId", "status"]
    .filter((key) => !hasString(value, key))
    .map((key) => `${key} must be a non-empty string`);
  if (typeof value.revision !== "number") issues.push("revision must be a number");
  if (!Array.isArray(value.errors)) issues.push("errors must be an array");
  validation(issues);
  return value as unknown as CoreResult<T>;
}
