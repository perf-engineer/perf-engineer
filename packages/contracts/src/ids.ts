import { randomUUID } from "node:crypto";

/** 用 TypeScript brand 避免把不同业务 ID 当成普通字符串混用。 */
export type Brand<T, Name extends string> = T & { readonly __brand: Name };

export type RunId = Brand<string, "RunId">;
export type ScenarioId = Brand<string, "ScenarioId">;
export type MeasurementId = Brand<string, "MeasurementId">;
export type EvidenceId = Brand<string, "EvidenceId">;
export type ClaimId = Brand<string, "ClaimId">;
export type TaskId = Brand<string, "TaskId">;
export type ArtifactId = Brand<string, "ArtifactId">;
export type OperationId = Brand<string, "OperationId">;

export type StableId =
  | RunId
  | ScenarioId
  | MeasurementId
  | EvidenceId
  | ClaimId
  | TaskId
  | ArtifactId
  | OperationId;

type IdPrefix = "run" | "scenario" | "measurement" | "evidence" | "claim" | "task" | "artifact" | "operation";

/** 所有外部可引用对象都使用稳定前缀，方便报告和日志快速识别类型。 */
const prefixes: Record<IdPrefix, string> = {
  run: "run_",
  scenario: "scn_",
  measurement: "mea_",
  evidence: "evd_",
  claim: "clm_",
  task: "tsk_",
  artifact: "art_",
  operation: "op_"
};

/** 生成不带横杠的 UUID，减少 Markdown、JSON、文件名里的转义噪音。 */
function createId<Id extends StableId>(prefix: IdPrefix): Id {
  return `${prefixes[prefix]}${randomUUID().replaceAll("-", "")}` as Id;
}

export const createRunId = (): RunId => createId<RunId>("run");
export const createScenarioId = (): ScenarioId => createId<ScenarioId>("scenario");
export const createMeasurementId = (): MeasurementId => createId<MeasurementId>("measurement");
export const createEvidenceId = (): EvidenceId => createId<EvidenceId>("evidence");
export const createClaimId = (): ClaimId => createId<ClaimId>("claim");
export const createTaskId = (): TaskId => createId<TaskId>("task");
export const createArtifactId = (): ArtifactId => createId<ArtifactId>("artifact");
export const createOperationId = (): OperationId => createId<OperationId>("operation");
export const createPhaseExecutionId = (): string => `phase_${randomUUID().replaceAll("-", "")}`;

export function hasIdPrefix(value: string, prefix: IdPrefix): boolean {
  return value.startsWith(prefixes[prefix]);
}
