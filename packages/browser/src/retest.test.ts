import { describe, expect, it } from "vitest";
import { createMeasurementId, createScenarioId, type ScenarioDefinition } from "@perf-engineer/contracts";
import { aggregateMeasurements, compareRetest, projectDiagnostics, type BrowserMeasurement } from "./index.js";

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

  it("treats higher performanceScore as improved and avoids false CLS noise regressions", () => {
    const baseline = {
      representative: "median" as const, stabilityVerified: true, sampleCount: 3, measurementIds: ["m1", "m2", "m3"],
      metrics: [
        { metric: "performanceScore", representative: 42, min: 40, max: 45, sampleCount: 3 },
        { metric: "lcpMs", representative: 4500, min: 4300, max: 4700, sampleCount: 3 },
        { metric: "cls", representative: 0, min: 0, max: 0, sampleCount: 3 }
      ]
    };
    const retest = {
      ...baseline, measurementIds: ["m4", "m5", "m6"],
      metrics: [
        { metric: "performanceScore", representative: 85, min: 82, max: 88, sampleCount: 3 },
        { metric: "lcpMs", representative: 2200, min: 2100, max: 2300, sampleCount: 3 },
        { metric: "cls", representative: 0.01, min: 0, max: 0.01, sampleCount: 3 }
      ]
    };
    const result = compareRetest(scenario, { ...scenario, scenarioId: createScenarioId() }, baseline, retest);
    expect(result.conclusion).toBe("PROVEN_IMPROVEMENT");
    expect(result.protectionFailures).toEqual([]);
    expect(result.metrics.find((m) => m.metric === "performanceScore")?.direction).toBe("improved");

    const regressed = {
      ...baseline, measurementIds: ["m7", "m8", "m9"],
      metrics: [
        { metric: "performanceScore", representative: 30, min: 28, max: 32, sampleCount: 3 },
        { metric: "lcpMs", representative: 2200, min: 2100, max: 2300, sampleCount: 3 },
        { metric: "cls", representative: 0.12, min: 0.1, max: 0.14, sampleCount: 3 }
      ]
    };
    const regressedResult = compareRetest(scenario, { ...scenario, scenarioId: createScenarioId() }, baseline, regressed);
    expect(regressedResult.conclusion).toBe("LIMITED_COMPARISON");
    expect(regressedResult.protectionFailures.length).toBe(2);
  });

  it("flags high-variance baseline metrics and projects new LH12 diagnostics with deduplication", () => {
    const mk = (lcpMs: number): BrowserMeasurement => ({
      measurementId: createMeasurementId(), startedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
      finalUrl: "https://example.com", lhr: {}, trace: null, network: [], metrics: { lcpMs }, rawReport: "{}"
    });
    const aggregate = aggregateMeasurements([mk(1000), mk(9000), mk(10000)]);
    expect(aggregate.highVarianceMetrics?.[0]?.metric).toBe("lcpMs");
    expect(aggregate.stabilityVerified).toBe(false);

    // 单样本快 1ms 或改善未超过噪声波动区间，不得宣称 PROVEN_IMPROVEMENT
    const singleBefore = { representative: "single" as const, stabilityVerified: false, sampleCount: 1, measurementIds: ["s1"], metrics: [{ metric: "lcpMs", representative: 3000, min: 3000, max: 3000, sampleCount: 1 }] };
    const singleAfter = { representative: "single" as const, stabilityVerified: false, sampleCount: 1, measurementIds: ["s2"], metrics: [{ metric: "lcpMs", representative: 2999, min: 2999, max: 2999, sampleCount: 1 }] };
    const singleCmp = compareRetest(scenario, { ...scenario, scenarioId: createScenarioId() }, singleBefore, singleAfter);
    expect(singleCmp.conclusion).toBe("LIMITED_COMPARISON");
    expect(singleCmp.uncertaintyReasons?.length).toBeGreaterThan(0);

    const noisyBefore = { representative: "median" as const, stabilityVerified: true, sampleCount: 3, measurementIds: ["n1", "n2", "n3"], metrics: [{ metric: "lcpMs", representative: 3000, min: 2500, max: 3500, sampleCount: 3 }] };
    const noisyAfter = { representative: "median" as const, stabilityVerified: true, sampleCount: 3, measurementIds: ["n4", "n5", "n6"], metrics: [{ metric: "lcpMs", representative: 2700, min: 2400, max: 3000, sampleCount: 3 }] };
    const noisyCmp = compareRetest(scenario, { ...scenario, scenarioId: createScenarioId() }, noisyBefore, noisyAfter);
    expect(noisyCmp.conclusion).toBe("LIMITED_COMPARISON");

    const diagnostics = projectDiagnostics({
      "server-response-time": { title: "Initial server response time was short", score: 0, numericValue: 920, details: { items: [] } },
      "lcp-discovery-insight": { title: "LCP request discovery", score: 0, details: { items: [{ url: "https://example.com/hero.webp" }] } },
      "prioritize-lcp-image": { title: "Preload LCP image", score: 0, details: { items: [{ url: "https://example.com/hero.webp" }] } },
      "unsized-images": { title: "Image elements do not have explicit width and height", score: 0, details: { items: [{ url: "https://example.com/banner.jpg" }] } }
    });
    expect(diagnostics.map((d) => d.auditId)).toEqual(["server-response-time", "lcp-discovery-insight", "unsized-images"]);
  });
});
