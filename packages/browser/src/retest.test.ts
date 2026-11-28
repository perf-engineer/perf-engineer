import { describe, expect, it } from "vitest";
import { createScenarioId, type ScenarioDefinition } from "@perf-engineer/contracts";
import { compareRetest } from "./index.js";

/** 复测测试保护“只有同场景、不同样本、无保护指标回退才能证明改善”。 */
const scenario: ScenarioDefinition = {
  scenarioId: createScenarioId(), scenarioVersion: "v1", requestedUrl: "https://example.com", allowedOrigins: ["https://example.com"], navigationSteps: [], authState: "anonymous",
  device: { id: "desktop", userAgent: "test", mobile: false }, viewport: { width: 1440, height: 900, deviceScaleFactor: 1 }, network: { id: "4g", downloadKbps: 1600, uploadKbps: 750, latencyMs: 150 },
  cpuSlowdownMultiplier: 4, cachePolicy: "cold", locale: "en", browserVersion: "1", lighthouseVersion: "1"
};

describe("retest comparison", () => {
  it("only proves improvement for comparable distinct measurements without protected regressions", () => {
    const baseline = { representative: "median" as const, stabilityVerified: true, sampleCount: 3, measurementIds: ["m1", "m2", "m3"], metrics: [{ metric: "lcpMs", representative: 3000, min: 2800, max: 3200, sampleCount: 3 }, { metric: "cls", representative: 0.05, min: 0.04, max: 0.06, sampleCount: 3 }] };
    const retest = { ...baseline, measurementIds: ["m4", "m5", "m6"], metrics: [{ metric: "lcpMs", representative: 2100, min: 2000, max: 2200, sampleCount: 3 }, { metric: "cls", representative: 0.05, min: 0.04, max: 0.06, sampleCount: 3 }] };
    expect(compareRetest(scenario, { ...scenario, scenarioId: createScenarioId() }, baseline, retest).conclusion).toBe("PROVEN_IMPROVEMENT");
    expect(compareRetest(scenario, { ...scenario, requestedUrl: "https://other.example.com" }, baseline, retest).status).toBe("SCENARIO_MISMATCH");
  });
});
