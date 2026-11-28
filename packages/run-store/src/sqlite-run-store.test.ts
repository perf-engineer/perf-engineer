import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createOperationId, createPhaseExecutionId, createRunId, type PhaseLease } from "@perf-engineer/contracts";
import { SqliteRunStore } from "./sqlite-run-store.js";

describe("SqliteRunStore phase leases, operations, and policy violations", () => {
  it("persists and atomically consumes phase leases and cancels superseded ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "perf-run-store-"));
    const store = new SqliteRunStore(join(dir, "store.db"));
    try {
      const runId = createRunId();
      const first: PhaseLease = {
        phaseExecutionId: createPhaseExecutionId(),
        runId,
        phaseId: "source-analysis",
        scenarioVersion: "scn-v1",
        snapshotId: "snap-1",
        agentDefinitionVersion: "2.0.0",
        inputDigest: "in-1",
        bridgeMode: "mcp-agent-driven",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        status: "ISSUED"
      };
      await store.savePhaseLease(first);
      expect(await store.getPhaseLease(first.phaseExecutionId)).toEqual(first);

      await store.cancelActivePhaseLeases(runId, "source-analysis");
      expect((await store.getPhaseLease(first.phaseExecutionId))?.status).toBe("CANCELLED");

      const second: PhaseLease = { ...first, phaseExecutionId: createPhaseExecutionId(), status: "ISSUED" };
      await store.savePhaseLease(second);
      expect(await store.consumePhaseLease(second.phaseExecutionId)).toBe(true);
      expect(await store.consumePhaseLease(second.phaseExecutionId)).toBe(false);
      expect((await store.getPhaseLease(second.phaseExecutionId))?.status).toBe("CONSUMED");
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("tracks operation ownerInstanceId, INTERRUPTED status, and policy violations across restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "perf-run-store-"));
    const dbPath = join(dir, "store.db");
    const runId = createRunId();
    const operationId = createOperationId();
    const firstStore = new SqliteRunStore(dbPath);
    try {
      await firstStore.saveOperation({
        operationId,
        runId,
        kind: "measurement",
        status: "RUNNING",
        progress: 0.33,
        ownerInstanceId: "instance-a",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      await firstStore.appendPolicyViolation({
        violationId: "v1",
        runId,
        timestamp: new Date().toISOString(),
        toolName: "write_file",
        category: "repository.write",
        reason: "Blocked write during read-only run",
        blocked: true
      });
    } finally {
      firstStore.close();
    }

    const restartedStore = new SqliteRunStore(dbPath);
    try {
      const running = await restartedStore.listOperations(runId, "RUNNING");
      expect(running).toHaveLength(1);
      expect(running[0]!.ownerInstanceId).toBe("instance-a");
      await restartedStore.saveOperation({ ...running[0]!, status: "INTERRUPTED", updatedAt: new Date().toISOString() });
      expect((await restartedStore.getOperation(operationId))?.status).toBe("INTERRUPTED");
      const violations = await restartedStore.listPolicyViolations(runId);
      expect(violations).toHaveLength(1);
      expect(violations[0]!.toolName).toBe("write_file");
    } finally {
      restartedStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
