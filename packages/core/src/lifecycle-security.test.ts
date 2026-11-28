import { describe, expect, it } from "vitest";
import type { HostCapabilities, RunId } from "@perf-engineer/contracts";
import type { RunStore } from "@perf-engineer/run-store";
import { DiagnosticRunService, InvalidRunTransitionError, normalizeTargetUrl, redactUrl } from "./index.js";

/** 生命周期和安全测试保护能力缺失停止、非法状态跳转和 URL 安全边界。 */
const capabilities: HostCapabilities = {
  agentExecution: true, toolInvocation: true, structuredResults: true, controlledSourceRead: true,
  browserCollection: true, visibleLoginBrowser: true, progressEvents: true, cancellation: true,
  artifactOutput: true, capabilitiesVersion: "1", hostName: "test"
};

function memoryStore(): RunStore {
  const runs = new Map<RunId, any>();
  const events: any[] = [];
  return {
    async createRun(run) { runs.set(run.runId, run); }, async getRun(id) { return runs.get(id); },
    async updateRun(run, expected) { const current = runs.get(run.runId); if (!current || current.revision !== expected) return false; runs.set(run.runId, run); return true; },
    async appendEvent(event) { events.push(event); }, async listEvents() { return events; },
    async saveOperation() {}, async getOperation() { return undefined; }, async listOperations() { return []; },
    async savePhaseLease() {}, async getPhaseLease() { return undefined; }, async listPhaseLeases() { return []; },
    async consumePhaseLease() { return true; }, async cancelActivePhaseLeases() {},
    async appendPolicyViolation() {}, async listPolicyViolations() { return []; },
    async saveArtifact() {}, async getArtifact() { return undefined; },
    async listArtifacts() { return []; }, async deleteArtifact() {}, async deleteRun() {}, async saveLease() {}, async getLease() { return undefined; },
    async saveCheckpoint() {}, async getLatestCheckpoint() { return undefined; }, async saveRuntimeData() {}, async getRuntimeData() { return undefined; }
  };
}

describe("run lifecycle and security", () => {
  it("blocks a missing host capability before scenario collection", async () => {
    const service = new DiagnosticRunService(memoryStore());
    const result = await service.createRun({ requestedUrl: "https://example.com", repositoryPath: "/repo", loginRequired: false }, { ...capabilities, browserCollection: false });
    expect(result.status).toBe("FAILED");
    expect(result.errors[0]?.code).toBe("CAPABILITY_MISSING");
  });

  it("rejects an illegal lifecycle jump", async () => {
    const service = new DiagnosticRunService(memoryStore());
    const result = await service.createRun({ requestedUrl: "https://example.com", repositoryPath: "/repo", loginRequired: false }, capabilities);
    await expect(service.advance(result.runId, result.revision, "MEASURING", "bad.jump")).rejects.toBeInstanceOf(InvalidRunTransitionError);
  });

  it("rejects loopback and non-web URLs", () => {
    expect(() => normalizeTargetUrl("http://127.0.0.1:3000")).toThrow();
    expect(() => normalizeTargetUrl("file:///etc/passwd")).toThrow();
    expect(normalizeTargetUrl("https://example.com/path#fragment").toString()).toBe("https://example.com/path");
  });

  it("redacts sensitive query params and falls back safely for non-URL labels", () => {
    expect(redactUrl("https://example.com/callback?token=secret&page=1")).toBe("https://example.com/callback?token=%5BREDACTED%5D&page=1");
    expect(redactUrl("Unattributable")).toBe("Unattributable");
    expect(redactUrl("")).toBe("");
  });
});
