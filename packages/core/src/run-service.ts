import { PROTOCOL_VERSION, createRunId, type CoreResult, type DiagnosticRequest, type HostCapabilities, type RunId, type RunStatus, type ScenarioDefinition } from "@perf-engineer/contracts";
import type { PersistedRun, RunStore } from "@perf-engineer/run-store";
import { assessCapabilities, commandCapabilities } from "./capabilities.js";
import { transition } from "./state-machine.js";

/** 运行服务只管理状态、revision 和事件，不做 Lighthouse 或源码分析。 */
export class RevisionConflictError extends Error {
  constructor(readonly runId: RunId, readonly expected: number, readonly actual: number) {
    super(`Run ${runId} revision conflict: expected ${expected}, actual ${actual}`);
  }
}

export class DiagnosticRunService {
  constructor(private readonly store: RunStore, private readonly clock: () => Date = () => new Date()) {}

  async createRun(request: DiagnosticRequest, capabilities: HostCapabilities): Promise<CoreResult<{ runnable: boolean; missingCapabilities: string[] }>> {
    const runId = createRunId();
    const timestamp = this.clock().toISOString();
    const assessment = assessCapabilities(request, capabilities);
    // 能力不足时直接失败，避免后续代码用本地模拟结果冒充完整诊断。
    const status: RunStatus = assessment.runnable ? "CAPABILITY_CHECKING" : "FAILED";
    const run: PersistedRun = {
      runId,
      revision: 0,
      status,
      request,
      capabilities,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    await this.store.createRun(run);
    await this.store.appendEvent({
      eventId: `${runId}:0`,
      runId,
      revision: 0,
      type: "run.created",
      payload: { status, missingCapabilities: assessment.missing },
      createdAt: timestamp
    });
    return this.result(run, { runnable: assessment.runnable, missingCapabilities: assessment.missing }, assessment.errors);
  }

  async advance(runId: RunId, expectedRevision: number, target: RunStatus, eventType: string, payload: Record<string, unknown> = {}): Promise<CoreResult<undefined>> {
    const current = await this.requireRun(runId);
    if (current.revision !== expectedRevision) throw new RevisionConflictError(runId, expectedRevision, current.revision);
    // revision 是乐观锁，防止两个宿主动作同时推进同一个 run。
    const status = transition(current.status, target);
    const updated: PersistedRun = { ...current, status, revision: current.revision + 1, updatedAt: this.clock().toISOString() };
    const changed = await this.store.updateRun(updated, expectedRevision);
    if (!changed) throw new RevisionConflictError(runId, expectedRevision, current.revision);
    await this.store.appendEvent({
      eventId: `${runId}:${updated.revision}`,
      runId,
      revision: updated.revision,
      type: eventType,
      payload,
      createdAt: updated.updatedAt
    });
    return this.result(updated, undefined, []);
  }

  async confirmScenario(runId: RunId, expectedRevision: number, scenario: ScenarioDefinition): Promise<CoreResult<{ scenario: ScenarioDefinition }>> {
    const current = await this.requireRun(runId);
    if (current.revision !== expectedRevision) throw new RevisionConflictError(runId, expectedRevision, current.revision);
    const target: RunStatus = current.request.loginRequired ? "WAITING_FOR_LOGIN" : "SCENARIO_READY";
    const status = current.status === "CAPABILITY_CHECKING" ? transition(current.status, target) : current.status;
    const updated: PersistedRun = { ...current, status, scenario, revision: current.revision + 1, updatedAt: this.clock().toISOString() };
    const changed = await this.store.updateRun(updated, expectedRevision);
    if (!changed) throw new RevisionConflictError(runId, expectedRevision, current.revision);
    await this.store.appendEvent({
      eventId: `${runId}:${updated.revision}`,
      runId,
      revision: updated.revision,
      type: "scenario.confirmed",
      payload: { scenarioId: scenario.scenarioId, scenarioVersion: scenario.scenarioVersion },
      createdAt: updated.updatedAt
    });
    return this.result(updated, { scenario }, []);
  }

  async getRun(runId: RunId): Promise<CoreResult<PersistedRun>> {
    const run = await this.requireRun(runId);
    return this.result(run, run, []);
  }

  private async requireRun(runId: RunId): Promise<PersistedRun> {
    const run = await this.store.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    return run;
  }

  private result<T>(run: PersistedRun, data: T | undefined, errors: CoreResult<T>["errors"]): CoreResult<T> {
    const allowedCommands = commandCapabilities[run.status] ?? [];
    return {
      protocolVersion: PROTOCOL_VERSION,
      runId: run.runId,
      revision: run.revision,
      status: run.status,
      ...(allowedCommands.length > 0 ? { nextAction: { kind: this.nextActionKind(run.status), allowedCommands } } : {}),
      ...(data === undefined ? {} : { data }),
      errors
    };
  }

  private nextActionKind(status: RunStatus): CoreResult<unknown>["nextAction"] extends infer Next ? Next extends { kind: infer Kind } ? Kind : never : never {
    const actions: Partial<Record<RunStatus, string>> = {
      WAITING_FOR_LOGIN: "complete-login",
      SCENARIO_READY: "start-measurement",
      EVIDENCE_READY: "run-agent-phase",
      SOURCE_ANALYSIS: "submit-source-claims",
      TASK_PLANNING: "run-agent-phase",
      TASK_GATING: "compile-artifacts",
      PAUSED: "resolve-pause"
    };
    return (actions[status] ?? "confirm-scenario") as CoreResult<unknown>["nextAction"] extends infer Next ? Next extends { kind: infer Kind } ? Kind : never : never;
  }
}
