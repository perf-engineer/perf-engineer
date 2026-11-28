import type {
  ArtifactManifest,
  DiagnosticRequest,
  HostCapabilities,
  PhaseLease,
  PolicyViolation,
  RunId,
  RunStatus,
  ScenarioDefinition
} from "@perf-engineer/contracts";

export interface PersistedRun {
  /** PersistedRun 是诊断生命周期的主记录，revision 用于乐观并发控制。 */
  runId: RunId;
  revision: number;
  status: RunStatus;
  request: DiagnosticRequest;
  capabilities: HostCapabilities;
  scenario?: ScenarioDefinition;
  createdAt: string;
  updatedAt: string;
}

export interface RunEvent {
  /** RunEvent 是可回放的审计日志，用于解释一次诊断经历过哪些阶段。 */
  eventId: string;
  runId: RunId;
  revision: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export type OperationStatus = "PENDING" | "RUNNING" | "COMPLETED" | "CANCELLED" | "FAILED" | "INTERRUPTED";

export interface OperationRecord {
  /** OperationRecord 描述长任务进度，支持轮询、取消与进程重启恢复。 */
  operationId: string;
  runId: RunId;
  kind: string;
  status: OperationStatus;
  progress: number;
  ownerInstanceId?: string;
  message?: string;
  startedAt: string;
  updatedAt: string;
}

export interface LeaseRecord {
  /** LeaseRecord 防止多个进程同时推进同一个 run。 */
  leaseKey: string;
  runId: RunId;
  owner: string;
  expiresAt: string;
}

export interface CheckpointRecord {
  /** checkpoint 让 Core 能从阶段边界恢复，而不是从头重跑所有采集。 */
  checkpointId: string;
  runId: RunId;
  revision: number;
  stage: RunStatus;
  state: Record<string, unknown>;
  createdAt: string;
}

export interface RuntimeDataRecord {
  /** RuntimeDataRecord 保存已聚合的运行时诊断数据，供后续源码 phase 和报告复用。 */
  runId: RunId;
  payload: Record<string, unknown>;
  updatedAt: string;
}

export interface PolicyViolationRecord extends PolicyViolation {
  violationId: string;
  runId: RunId;
}

export interface RunStore {
  /** RunStore 是持久化端口，Core 只依赖接口，不绑定具体数据库实现。 */
  createRun(run: PersistedRun): Promise<void>;
  getRun(runId: RunId): Promise<PersistedRun | undefined>;
  updateRun(run: PersistedRun, expectedRevision: number): Promise<boolean>;
  appendEvent(event: RunEvent): Promise<void>;
  listEvents(runId: RunId): Promise<RunEvent[]>;
  saveOperation(operation: OperationRecord): Promise<void>;
  getOperation(operationId: string): Promise<OperationRecord | undefined>;
  listOperations(runId?: RunId, status?: OperationStatus): Promise<OperationRecord[]>;
  savePhaseLease(lease: PhaseLease): Promise<void>;
  getPhaseLease(phaseExecutionId: string): Promise<PhaseLease | undefined>;
  listPhaseLeases(runId: RunId, phaseId?: PhaseLease["phaseId"]): Promise<PhaseLease[]>;
  consumePhaseLease(phaseExecutionId: string): Promise<boolean>;
  cancelActivePhaseLeases(runId: RunId, phaseId: PhaseLease["phaseId"]): Promise<void>;
  appendPolicyViolation(violation: PolicyViolationRecord): Promise<void>;
  listPolicyViolations(runId: RunId): Promise<PolicyViolationRecord[]>;
  saveArtifact(manifest: ArtifactManifest): Promise<void>;
  getArtifact(artifactId: string): Promise<ArtifactManifest | undefined>;
  listArtifacts(before?: string): Promise<ArtifactManifest[]>;
  deleteArtifact(artifactId: string): Promise<void>;
  deleteRun(runId: RunId): Promise<void>;
  saveLease(lease: LeaseRecord): Promise<void>;
  getLease(leaseKey: string): Promise<LeaseRecord | undefined>;
  saveCheckpoint(checkpoint: CheckpointRecord): Promise<void>;
  getLatestCheckpoint(runId: RunId): Promise<CheckpointRecord | undefined>;
  saveRuntimeData(record: RuntimeDataRecord): Promise<void>;
  getRuntimeData(runId: RunId): Promise<RuntimeDataRecord | undefined>;
}
