import type { McpNextAction, RunId, RunStatus } from "@perf-engineer/contracts";
import type { OperationStatus } from "@perf-engineer/run-store";

export interface NextActionContext {
  runId?: RunId;
  revision?: number;
  operationId?: string;
  operationStatus?: OperationStatus;
}

/** 确定性计算 Core 状态机允许的下一步 MCP 工具动作，宿主 Agent 无需死记状态流即可推进诊断。 */
export function computeNextActions(status: RunStatus, context: NextActionContext = {}): McpNextAction[] {
  switch (status) {
    case "CREATED":
    case "CAPABILITY_CHECKING":
      return [
        {
          tool: "perf_confirm_scenario",
          requiredParams: ["runId", "expectedRevision"],
          reason: "Freeze the diagnostic scenario before measurement or login."
        },
        cancelAction()
      ];
    case "WAITING_FOR_LOGIN":
      return [
        {
          tool: "perf_begin_login",
          requiredParams: ["runId"],
          reason: "Open a visible browser window with an isolated profile for user login."
        },
        {
          tool: "perf_confirm_login",
          requiredParams: ["runId", "expectedRevision"],
          reason: "Confirm the user finished logging in so measurement can reuse the session profile."
        },
        cancelAction()
      ];
    case "SCENARIO_READY":
      return [
        {
          tool: "perf_start_measurement",
          requiredParams: ["runId", "expectedRevision"],
          reason: "Start asynchronous Lighthouse baseline measurement."
        },
        cancelAction()
      ];
    case "MEASURING":
      if (context.operationStatus === "INTERRUPTED") {
        return [
          {
            tool: "perf_start_measurement",
            requiredParams: ["runId", "expectedRevision"],
            reason: "Previous measurement was interrupted by a restart; re-run baseline measurement."
          },
          cancelAction()
        ];
      }
      return [
        {
          tool: "perf_get_operation",
          requiredParams: ["operationId"],
          reason: "Poll asynchronous measurement progress and wait for completion."
        },
        {
          tool: "perf_cancel_operation",
          requiredParams: ["operationId"],
          reason: "Cancel the running measurement operation."
        }
      ];
    case "EVIDENCE_READY":
      return [
        {
          tool: "perf_claim_source_phase",
          requiredParams: ["runId"],
          reason: "Claim a Core-issued source-analysis phase lease and receive compact issue packets."
        },
        {
          tool: "perf_get_evidence",
          requiredParams: ["runId", "evidenceId", "projectionKind"],
          reason: "Inspect paginated runtime evidence projections by evidenceId or artifactId."
        },
        cancelAction()
      ];
    case "SOURCE_ANALYSIS":
      return [
        {
          tool: "perf_submit_claims",
          requiredParams: ["runId", "expectedRevision", "phaseExecutionId", "sourceAnalysis"],
          reason: "Submit structured SourceAnalysisResult bound to the claimed phaseExecutionId lease."
        },
        {
          tool: "perf_get_evidence",
          requiredParams: ["runId", "evidenceId", "projectionKind"],
          reason: "Fetch additional paginated runtime evidence during source analysis."
        },
        cancelAction()
      ];
    case "CLAIM_GATING":
      return [
        {
          tool: "perf_get_claim_results",
          requiredParams: ["runId"],
          reason: "Inspect Claim Gate decisions."
        },
        cancelAction()
      ];
    case "TASK_PLANNING":
      return [
        {
          tool: "perf_claim_task_phase",
          requiredParams: ["runId"],
          reason: "Claim a Core-issued task-planning phase lease with Claim Gate decisions."
        },
        {
          tool: "perf_submit_tasks",
          requiredParams: ["runId", "expectedRevision", "phaseExecutionId", "tasks"],
          reason: "Submit structured TaskProposal[] bound to the claimed task-planning lease."
        },
        cancelAction()
      ];
    case "TASK_GATING":
      return [
        {
          tool: "perf_compile_artifacts",
          requiredParams: ["runId", "expectedRevision"],
          reason: "Run Report Quality Gate and publish report.md and perf-tasks.md."
        },
        {
          tool: "perf_get_task_results",
          requiredParams: ["runId"],
          reason: "Inspect Task Gate decisions before compiling artifacts."
        },
        cancelAction()
      ];
    case "COMPILING":
    case "QUALITY_GATING":
      return [
        {
          tool: "perf_get_run",
          requiredParams: ["runId"],
          reason: "Check artifact compilation and quality gate status."
        }
      ];
    case "PAUSED":
      return [
        {
          tool: "perf_recover_run",
          requiredParams: ["runId", "expectedRevision", "capabilities"],
          reason: "Validate persisted checkpoint and resume the run."
        },
        cancelAction()
      ];
    case "COMPLETED":
      return [
        {
          tool: "perf_get_run",
          requiredParams: ["runId"],
          reason: "Inspect final run status and published artifact locations."
        },
        {
          tool: "perf_create_retest",
          requiredParams: ["baselineRunId"],
          reason: "Create a comparable retest run against this baseline after implementation."
        }
      ];
    case "CANCELLED":
    case "FAILED":
      return [];
  }
}

function cancelAction(): McpNextAction {
  return {
    tool: "perf_cancel_run",
    requiredParams: ["runId", "expectedRevision"],
    reason: "Cancel this diagnostic run."
  };
}
