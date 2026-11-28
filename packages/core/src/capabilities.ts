import type { DiagnosticRequest, HostCapabilities, StructuredError } from "@perf-engineer/contracts";

/** 完整诊断的最小宿主能力；缺任何一个都不能降级成插件自行补。 */
const requiredCapabilities: Array<keyof HostCapabilities> = [
  "agentExecution",
  "agentPhaseExecution",
  "toolInvocation",
  "structuredResults",
  "controlledSourceRead",
  "browserCollection",
  "progressEvents",
  "cancellation",
  "artifactOutput"
];

export interface CapabilityAssessment {
  runnable: boolean;
  missing: string[];
  errors: StructuredError[];
}

/** 能力评估是运行入口第一道门：登录页需要额外可见浏览器能力。 */
export function assessCapabilities(request: DiagnosticRequest, capabilities: HostCapabilities): CapabilityAssessment {
  const missing = requiredCapabilities.filter((name) => !capabilities[name]).map(String);
  if (request.loginRequired && !capabilities.visibleLoginBrowser) missing.push("visibleLoginBrowser");
  return {
    runnable: missing.length === 0,
    missing,
    errors: missing.length === 0
      ? []
      : [{
          code: "CAPABILITY_MISSING",
          stage: "CAPABILITY_CHECKING",
          severity: "fatal",
          retryable: false,
          userAction: "Use a host that provides every required diagnostic capability.",
          message: `Missing required host capabilities: ${missing.join(", ")}`
        }]
  };
}

/** 每个状态允许的命令，用来约束 Adapter 不能乱跳流程。 */
export const commandCapabilities: Record<string, string[]> = {
  CAPABILITY_CHECKING: ["negotiateCapabilities", "createRun", "cancelRun"],
  WAITING_FOR_LOGIN: ["confirmLogin", "cancelRun"],
  SCENARIO_READY: ["startMeasurement", "cancelRun"],
  MEASURING: ["getOperation", "cancelOperation", "cancelRun"],
  EVIDENCE_READY: ["getSourceAnalysisPhaseRequest", "getIssuePackets", "submitSourceClaims", "cancelRun"],
  SOURCE_ANALYSIS: ["submitSourceClaims", "cancelRun"],
  CLAIM_GATING: ["getClaimGateResults", "cancelRun"],
  TASK_PLANNING: ["getTaskPlanningPhaseRequest", "submitTaskProposals", "cancelRun"],
  TASK_GATING: ["getTaskGateResults", "compileArtifacts", "cancelRun"],
  COMPILING: ["getOperation", "cancelRun"],
  QUALITY_GATING: ["getOperation", "cancelRun"],
  PAUSED: ["confirmScenario", "confirmLogin", "cancelRun"],
  CREATED: ["negotiateCapabilities", "cancelRun"],
  COMPLETED: [],
  CANCELLED: [],
  FAILED: []
};

export const prohibitedDiagnosticActions = ["repository.write", "git", "shell", "dependency.install", "deploy", "patch.apply"];
