import type { RunStatus } from "@perf-engineer/contracts";

/** Core 运行状态机：任何阶段跳转都必须走这张表。 */
const transitions: Record<RunStatus, RunStatus[]> = {
  CREATED: ["CAPABILITY_CHECKING", "CANCELLED", "FAILED"],
  CAPABILITY_CHECKING: ["WAITING_FOR_LOGIN", "SCENARIO_READY", "FAILED", "CANCELLED"],
  WAITING_FOR_LOGIN: ["SCENARIO_READY", "PAUSED", "FAILED", "CANCELLED"],
  SCENARIO_READY: ["MEASURING", "PAUSED", "CANCELLED", "FAILED"],
  MEASURING: ["EVIDENCE_READY", "SCENARIO_READY", "PAUSED", "FAILED", "CANCELLED"],
  EVIDENCE_READY: ["SOURCE_ANALYSIS", "PAUSED", "FAILED", "CANCELLED"],
  SOURCE_ANALYSIS: ["CLAIM_GATING", "PAUSED", "FAILED", "CANCELLED"],
  CLAIM_GATING: ["TASK_PLANNING", "SOURCE_ANALYSIS", "PAUSED", "FAILED", "CANCELLED"],
  TASK_PLANNING: ["TASK_GATING", "PAUSED", "FAILED", "CANCELLED"],
  TASK_GATING: ["TASK_PLANNING", "COMPILING", "PAUSED", "FAILED", "CANCELLED"],
  COMPILING: ["QUALITY_GATING", "PAUSED", "FAILED", "CANCELLED"],
  QUALITY_GATING: ["COMPLETED", "PAUSED", "FAILED", "CANCELLED"],
  PAUSED: ["WAITING_FOR_LOGIN", "SCENARIO_READY", "MEASURING", "SOURCE_ANALYSIS", "TASK_PLANNING", "CANCELLED", "FAILED"],
  COMPLETED: [],
  CANCELLED: [],
  FAILED: ["WAITING_FOR_LOGIN", "SCENARIO_READY", "CANCELLED"]
};

/** 非法跳转直接抛错，避免报告阶段绕过前置门禁。 */
export class InvalidRunTransitionError extends Error {
  constructor(readonly from: RunStatus, readonly to: RunStatus) {
    super(`Cannot transition diagnostic run from ${from} to ${to}`);
  }
}

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return transitions[from].includes(to);
}

export function transition(from: RunStatus, to: RunStatus): RunStatus {
  if (!canTransition(from, to)) throw new InvalidRunTransitionError(from, to);
  return to;
}

export function allowedTransitions(status: RunStatus): RunStatus[] {
  return [...transitions[status]];
}
