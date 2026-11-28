import type { CheckSpec, EvidenceLevel } from "@perf-engineer/attribution";
import type { ClaimId, EvidenceId, TaskId } from "@perf-engineer/contracts";

/** TaskKind 区分本地改代码、线上运维配置、线上发版对齐和纯调查四类任务（保留 execution 兼容旧契约）。 */
export type TaskKind = "execution" | "code-execution" | "ops-action" | "deploy-action" | "investigation";
export type TaskScope = "local-code" | "live-ops" | "live-deploy" | "investigation";
export type TaskPriority = "P0" | "P1" | "P2" | "P3";

export interface FileReference {
  /** allowedFiles 必须带 digest，执行前可确认文件没有漂移。 */
  path: string;
  digest: string;
}

export interface ChangeIntent {
  action: string;
  description: string;
}

export interface RiskSpec {
  description: string;
  mitigation: string;
}

export interface TaskProposal {
  taskId: TaskId;
  kind: TaskKind;
  /** 任务所属端：本地代码 / 线上运维 / 线上发版 / 调查。 */
  scope?: TaskScope;
  /** 建议执行序号（越小越先执行）。 */
  executionOrder?: number;
  /** 面向人的一句话问题背景。 */
  problemSummary?: string;
  /** 只读参考文件（如 deploy/nginx-static-assets.conf，供 ops-action 引用）。 */
  referenceFiles?: string[];
  /** issueIds/claimIds/evidenceIds 构成施工单的证据闭环。 */
  issueIds: string[];
  claimIds: ClaimId[];
  evidenceIds: EvidenceId[];
  priority: TaskPriority;
  priorityRationale: string;
  title: string;
  currentCodeFacts: string[];
  /** 施工范围采用允许清单，避免 Agent 或开发者越界改无关文件。 */
  allowedFiles: FileReference[];
  prohibitedFiles: string[];
  requiredChanges: ChangeIntent[];
  preserveBehaviors: string[];
  dependencies: TaskId[];
  conflicts: TaskId[];
  risks: RiskSpec[];
  /** 单任务验收只允许低成本检查，不把 Lighthouse 复测塞进每张任务卡。 */
  acceptanceChecks: CheckSpec[];
  stopConditions: string[];
  rollbackGuidance: string[];
  evidenceLimitations: string[];
  /** 绑定源码快照，确保施工单和当时分析的仓库版本一致。 */
  repositorySnapshotId: string;
}

export interface TaskGateDecision {
  /** TaskGateDecision 是任务发布前的质量门禁结果。 */
  taskId: TaskId;
  status: "accepted" | "rejected" | "needs-input" | "stale";
  reasons: string[];
  evidenceLevel: EvidenceLevel;
}
