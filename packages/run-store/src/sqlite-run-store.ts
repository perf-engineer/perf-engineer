import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ArtifactManifest, PhaseLease, RunId } from "@perf-engineer/contracts";
import type {
  CheckpointRecord,
  LeaseRecord,
  OperationRecord,
  OperationStatus,
  PersistedRun,
  PolicyViolationRecord,
  RunEvent,
  RunStore,
  RuntimeDataRecord
} from "./types.js";

const now = (): string => new Date().toISOString();

/** SQLite 实现适合本地插件/MCP 服务：轻量、可恢复、无需外部服务。 */
export class SqliteRunStore implements RunStore {
  readonly database: DatabaseSync;

  constructor(databasePath: string) {
    mkdirSync(dirname(databasePath), { recursive: true });
    this.database = new DatabaseSync(databasePath);
    /** WAL 降低读写互相阻塞的概率，方便宿主轮询进度。 */
    this.database.exec("PRAGMA journal_mode = WAL;");
    this.migrate();
  }

  private migrate(): void {
    /** 迁移保持幂等，服务每次启动都可以安全执行。 */
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        status TEXT NOT NULL,
        request_json TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        scenario_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS run_events_by_run ON run_events(run_id, revision);
      CREATE TABLE IF NOT EXISTS scenarios (
        scenario_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        scenario_version TEXT NOT NULL,
        scenario_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS graph_nodes (
        node_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        digest TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS gate_decisions (
        decision_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        gate_type TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        progress REAL NOT NULL,
        owner_instance_id TEXT,
        message TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS operations_by_run_status ON operations(run_id, status);
      CREATE TABLE IF NOT EXISTS phase_leases (
        phase_execution_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        phase_id TEXT NOT NULL,
        scenario_version TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        agent_definition_version TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        bridge_mode TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS phase_leases_by_run_phase ON phase_leases(run_id, phase_id, status);
      CREATE TABLE IF NOT EXISTS policy_violations (
        violation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        category TEXT NOT NULL,
        reason TEXT NOT NULL,
        blocked INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS policy_violations_by_run ON policy_violations(run_id, timestamp);
      CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT PRIMARY KEY,
        manifest_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS leases (
        lease_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS checkpoints (
        checkpoint_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        stage TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS checkpoints_by_run ON checkpoints(run_id, revision DESC);
      CREATE TABLE IF NOT EXISTS runtime_data (
        run_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // 兼容旧版数据库文件：补齐 operations.owner_instance_id 列。
    const opColumns = this.database.prepare("PRAGMA table_info(operations)").all() as Array<{ name: string }>;
    if (!opColumns.some((column) => column.name === "owner_instance_id")) {
      this.database.exec("ALTER TABLE operations ADD COLUMN owner_instance_id TEXT;");
    }
  }

  async createRun(run: PersistedRun): Promise<void> {
    this.database.prepare(`
      INSERT INTO runs(run_id, revision, status, request_json, capabilities_json, scenario_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      run.runId,
      run.revision,
      run.status,
      JSON.stringify(run.request),
      JSON.stringify(run.capabilities),
      run.scenario ? JSON.stringify(run.scenario) : null,
      run.createdAt,
      run.updatedAt
    );
  }

  async getRun(runId: RunId): Promise<PersistedRun | undefined> {
    const row = this.database.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as Record<string, unknown> | undefined;
    return row ? this.toRun(row) : undefined;
  }

  async updateRun(run: PersistedRun, expectedRevision: number): Promise<boolean> {
    /** expectedRevision 是状态机防并发覆盖的关键保护。 */
    const result = this.database.prepare(`
      UPDATE runs
      SET revision = ?, status = ?, request_json = ?, capabilities_json = ?, scenario_json = ?, updated_at = ?
      WHERE run_id = ? AND revision = ?
    `).run(
      run.revision,
      run.status,
      JSON.stringify(run.request),
      JSON.stringify(run.capabilities),
      run.scenario ? JSON.stringify(run.scenario) : null,
      run.updatedAt,
      run.runId,
      expectedRevision
    );
    return result.changes === 1;
  }

  async appendEvent(event: RunEvent): Promise<void> {
    this.database.prepare(`
      INSERT INTO run_events(event_id, run_id, revision, type, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(event.eventId, event.runId, event.revision, event.type, JSON.stringify(event.payload), event.createdAt);
  }

  async listEvents(runId: RunId): Promise<RunEvent[]> {
    const rows = this.database.prepare("SELECT * FROM run_events WHERE run_id = ? ORDER BY revision ASC").all(runId) as Record<string, unknown>[];
    return rows.map((row) => ({
      eventId: String(row.event_id),
      runId: row.run_id as RunId,
      revision: Number(row.revision),
      type: String(row.type),
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      createdAt: String(row.created_at)
    }));
  }

  async saveOperation(operation: OperationRecord): Promise<void> {
    this.database.prepare(`
      INSERT INTO operations(operation_id, run_id, kind, status, progress, owner_instance_id, message, started_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET status = excluded.status, progress = excluded.progress,
      owner_instance_id = COALESCE(excluded.owner_instance_id, operations.owner_instance_id),
      message = excluded.message, updated_at = excluded.updated_at
    `).run(
      operation.operationId,
      operation.runId,
      operation.kind,
      operation.status,
      operation.progress,
      operation.ownerInstanceId ?? null,
      operation.message ?? null,
      operation.startedAt,
      operation.updatedAt
    );
  }

  async getOperation(operationId: string): Promise<OperationRecord | undefined> {
    const row = this.database.prepare("SELECT * FROM operations WHERE operation_id = ?").get(operationId) as Record<string, unknown> | undefined;
    return row ? this.toOperation(row) : undefined;
  }

  async listOperations(runId?: RunId, status?: OperationStatus): Promise<OperationRecord[]> {
    let rows: Record<string, unknown>[];
    if (runId && status) {
      rows = this.database.prepare("SELECT * FROM operations WHERE run_id = ? AND status = ? ORDER BY started_at DESC").all(runId, status) as Record<string, unknown>[];
    } else if (runId) {
      rows = this.database.prepare("SELECT * FROM operations WHERE run_id = ? ORDER BY started_at DESC").all(runId) as Record<string, unknown>[];
    } else if (status) {
      rows = this.database.prepare("SELECT * FROM operations WHERE status = ? ORDER BY started_at DESC").all(status) as Record<string, unknown>[];
    } else {
      rows = this.database.prepare("SELECT * FROM operations ORDER BY started_at DESC").all() as Record<string, unknown>[];
    }
    return rows.map((row) => this.toOperation(row));
  }

  async savePhaseLease(lease: PhaseLease): Promise<void> {
    this.database.prepare(`
      INSERT INTO phase_leases(
        phase_execution_id, run_id, phase_id, scenario_version, snapshot_id,
        agent_definition_version, input_digest, bridge_mode, issued_at, expires_at, status
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(phase_execution_id) DO UPDATE SET
        status = excluded.status,
        expires_at = excluded.expires_at
    `).run(
      lease.phaseExecutionId,
      lease.runId,
      lease.phaseId,
      lease.scenarioVersion,
      lease.snapshotId,
      lease.agentDefinitionVersion,
      lease.inputDigest,
      lease.bridgeMode,
      lease.issuedAt,
      lease.expiresAt,
      lease.status
    );
  }

  async getPhaseLease(phaseExecutionId: string): Promise<PhaseLease | undefined> {
    const row = this.database.prepare("SELECT * FROM phase_leases WHERE phase_execution_id = ?").get(phaseExecutionId) as Record<string, unknown> | undefined;
    return row ? this.toPhaseLease(row) : undefined;
  }

  async listPhaseLeases(runId: RunId, phaseId?: PhaseLease["phaseId"]): Promise<PhaseLease[]> {
    const rows = (phaseId
      ? this.database.prepare("SELECT * FROM phase_leases WHERE run_id = ? AND phase_id = ? ORDER BY issued_at DESC").all(runId, phaseId)
      : this.database.prepare("SELECT * FROM phase_leases WHERE run_id = ? ORDER BY issued_at DESC").all(runId)) as Record<string, unknown>[];
    return rows.map((row) => this.toPhaseLease(row));
  }

  async consumePhaseLease(phaseExecutionId: string): Promise<boolean> {
    const result = this.database.prepare(`
      UPDATE phase_leases
      SET status = 'CONSUMED'
      WHERE phase_execution_id = ? AND status = 'ISSUED'
    `).run(phaseExecutionId);
    return result.changes === 1;
  }

  async cancelActivePhaseLeases(runId: RunId, phaseId: PhaseLease["phaseId"]): Promise<void> {
    this.database.prepare(`
      UPDATE phase_leases
      SET status = 'CANCELLED'
      WHERE run_id = ? AND phase_id = ? AND status = 'ISSUED'
    `).run(runId, phaseId);
  }

  async appendPolicyViolation(violation: PolicyViolationRecord): Promise<void> {
    this.database.prepare(`
      INSERT INTO policy_violations(violation_id, run_id, timestamp, tool_name, category, reason, blocked)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(violation_id) DO NOTHING
    `).run(
      violation.violationId,
      violation.runId,
      violation.timestamp,
      violation.toolName,
      violation.category,
      violation.reason,
      violation.blocked ? 1 : 0
    );
  }

  async listPolicyViolations(runId: RunId): Promise<PolicyViolationRecord[]> {
    const rows = this.database.prepare("SELECT * FROM policy_violations WHERE run_id = ? ORDER BY timestamp ASC").all(runId) as Record<string, unknown>[];
    return rows.map((row) => ({
      violationId: String(row.violation_id),
      runId: row.run_id as RunId,
      timestamp: String(row.timestamp),
      toolName: String(row.tool_name),
      category: String(row.category),
      reason: String(row.reason),
      blocked: Number(row.blocked) === 1
    }));
  }

  async saveArtifact(manifest: ArtifactManifest): Promise<void> {
    this.database.prepare(`
      INSERT INTO artifacts(artifact_id, manifest_json, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(artifact_id) DO UPDATE SET manifest_json = excluded.manifest_json, created_at = excluded.created_at
    `).run(manifest.artifactId, JSON.stringify(manifest), now());
  }

  async getArtifact(artifactId: string): Promise<ArtifactManifest | undefined> {
    const row = this.database.prepare("SELECT manifest_json FROM artifacts WHERE artifact_id = ?").get(artifactId) as Record<string, unknown> | undefined;
    return row ? JSON.parse(String(row.manifest_json)) as ArtifactManifest : undefined;
  }

  async listArtifacts(before?: string): Promise<ArtifactManifest[]> {
    const rows = (before
      ? this.database.prepare("SELECT manifest_json FROM artifacts WHERE created_at < ? ORDER BY created_at ASC").all(before)
      : this.database.prepare("SELECT manifest_json FROM artifacts ORDER BY created_at ASC").all()) as Record<string, unknown>[];
    return rows.map((row) => JSON.parse(String(row.manifest_json)) as ArtifactManifest);
  }

  async deleteArtifact(artifactId: string): Promise<void> {
    this.database.prepare("DELETE FROM artifacts WHERE artifact_id = ?").run(artifactId);
  }

  async deleteRun(runId: RunId): Promise<void> {
    /** 删除 run 时把关联表放进同一事务，避免留下半残状态。 */
    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const table of ["run_events", "scenarios", "graph_nodes", "gate_decisions", "operations", "phase_leases", "policy_violations", "leases", "checkpoints", "runtime_data"]) {
        this.database.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId);
      }
      this.database.prepare("DELETE FROM runs WHERE run_id = ?").run(runId);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  async saveLease(lease: LeaseRecord): Promise<void> {
    this.database.prepare(`
      INSERT INTO leases(lease_key, run_id, owner, expires_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(lease_key) DO UPDATE SET run_id = excluded.run_id, owner = excluded.owner, expires_at = excluded.expires_at
    `).run(lease.leaseKey, lease.runId, lease.owner, lease.expiresAt);
  }

  async getLease(leaseKey: string): Promise<LeaseRecord | undefined> {
    const row = this.database.prepare("SELECT * FROM leases WHERE lease_key = ?").get(leaseKey) as Record<string, unknown> | undefined;
    return row
      ? { leaseKey: String(row.lease_key), runId: row.run_id as RunId, owner: String(row.owner), expiresAt: String(row.expires_at) }
      : undefined;
  }

  async saveCheckpoint(checkpoint: CheckpointRecord): Promise<void> {
    this.database.prepare(`
      INSERT INTO checkpoints(checkpoint_id, run_id, revision, stage, state_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      checkpoint.checkpointId,
      checkpoint.runId,
      checkpoint.revision,
      checkpoint.stage,
      JSON.stringify(checkpoint.state),
      checkpoint.createdAt
    );
  }

  async getLatestCheckpoint(runId: RunId): Promise<CheckpointRecord | undefined> {
    const row = this.database.prepare("SELECT * FROM checkpoints WHERE run_id = ? ORDER BY revision DESC LIMIT 1").get(runId) as Record<string, unknown> | undefined;
    return row
      ? {
          checkpointId: String(row.checkpoint_id),
          runId: row.run_id as RunId,
          revision: Number(row.revision),
          stage: row.stage as CheckpointRecord["stage"],
          state: JSON.parse(String(row.state_json)) as Record<string, unknown>,
          createdAt: String(row.created_at)
        }
      : undefined;
  }

  async saveRuntimeData(record: RuntimeDataRecord): Promise<void> {
    this.database.prepare(`
      INSERT INTO runtime_data(run_id, payload_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at
    `).run(record.runId, JSON.stringify(record.payload), record.updatedAt);
  }

  async getRuntimeData(runId: RunId): Promise<RuntimeDataRecord | undefined> {
    const row = this.database.prepare("SELECT * FROM runtime_data WHERE run_id = ?").get(runId) as Record<string, unknown> | undefined;
    return row ? { runId: row.run_id as RunId, payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>, updatedAt: String(row.updated_at) } : undefined;
  }

  close(): void {
    this.database.close();
  }

  private toOperation(row: Record<string, unknown>): OperationRecord {
    return {
      operationId: String(row.operation_id),
      runId: row.run_id as RunId,
      kind: String(row.kind),
      status: row.status as OperationStatus,
      progress: Number(row.progress),
      ...(row.owner_instance_id === null || row.owner_instance_id === undefined ? {} : { ownerInstanceId: String(row.owner_instance_id) }),
      ...(row.message === null || row.message === undefined ? {} : { message: String(row.message) }),
      startedAt: String(row.started_at),
      updatedAt: String(row.updated_at)
    };
  }

  private toPhaseLease(row: Record<string, unknown>): PhaseLease {
    return {
      phaseExecutionId: String(row.phase_execution_id),
      runId: row.run_id as RunId,
      phaseId: row.phase_id as PhaseLease["phaseId"],
      scenarioVersion: String(row.scenario_version),
      snapshotId: String(row.snapshot_id),
      agentDefinitionVersion: String(row.agent_definition_version),
      inputDigest: String(row.input_digest),
      bridgeMode: row.bridge_mode as PhaseLease["bridgeMode"],
      issuedAt: String(row.issued_at),
      expiresAt: String(row.expires_at),
      status: row.status as PhaseLease["status"]
    };
  }

  private toRun(row: Record<string, unknown>): PersistedRun {
    /** 数据库只存 JSON 字符串，边界处集中反序列化成领域模型。 */
    return {
      runId: row.run_id as RunId,
      revision: Number(row.revision),
      status: row.status as PersistedRun["status"],
      request: JSON.parse(String(row.request_json)) as PersistedRun["request"],
      capabilities: JSON.parse(String(row.capabilities_json)) as PersistedRun["capabilities"],
      ...(row.scenario_json === null ? {} : { scenario: JSON.parse(String(row.scenario_json)) as NonNullable<PersistedRun["scenario"]> }),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }
}
