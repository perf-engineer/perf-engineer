import { describe, expect, it } from "vitest";
import { createEvidenceId, createRunId, createScenarioId } from "@perf-engineer/contracts";
import { EvidenceGraph, EvidenceGraphError } from "./index.js";

/** 证据图测试保护同 run、同 scenario 的上游证据约束。 */
describe("EvidenceGraph", () => {
  it("requires valid same-scenario upstream evidence", () => {
    const graph = new EvidenceGraph();
    const runId = createRunId();
    const scenarioId = createScenarioId();
    const measurementId = createEvidenceId();
    graph.addNode({ id: measurementId, runId, scenarioId, type: "Measurement", schemaVersion: "1", revision: 0, producer: "test", upstreamIds: [], payload: {} });
    expect(() => graph.addNode({ id: createEvidenceId(), runId, scenarioId: createScenarioId(), type: "Observation", schemaVersion: "1", revision: 0, producer: "test", upstreamIds: [measurementId], payload: {} })).toThrow(EvidenceGraphError);
    expect(() => graph.addNode({ id: createEvidenceId(), runId, scenarioId, type: "Observation", schemaVersion: "1", revision: 0, producer: "test", upstreamIds: ["missing"], payload: {} })).toThrow(EvidenceGraphError);
  });
});
