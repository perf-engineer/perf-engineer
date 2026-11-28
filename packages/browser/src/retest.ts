import type { ScenarioDefinition } from "@perf-engineer/contracts";
import { compareScenarios } from "./scenario.js";
import type { MeasurementAggregate } from "./collector.js";

/** 复测只负责比较，不负责证明单个任务成功；成功声明必须基于可比场景。 */
export type RetestComparisonStatus =
  | "COMPARABLE"
  | "SCENARIO_MISMATCH"
  | "BASELINE_INSUFFICIENT"
  | "RETEST_INSUFFICIENT"
  | "MEASUREMENT_FAILED";

export interface MetricComparison {
  metric: string;
  baseline: number;
  retest: number;
  delta: number;
  direction: "improved" | "regressed" | "unchanged";
}

export interface RetestComparison {
  status: RetestComparisonStatus;
  scenarioMismatches: string[];
  measurements: { baseline: string[]; retest: string[] };
  metrics: MetricComparison[];
  protectionFailures: string[];
  uncertaintyReasons?: string[];
  conclusion: "PROVEN_IMPROVEMENT" | "LIMITED_COMPARISON";
}

const HIGHER_IS_BETTER_METRICS = new Set(["performanceScore"]);

function isMetricImproved(metric: string, baseline: number, retest: number): boolean {
  const delta = retest - baseline;
  return HIGHER_IS_BETTER_METRICS.has(metric) ? delta > 0 : delta < 0;
}

function isMetricRegressed(metric: string, baseline: number, retest: number): boolean {
  const delta = retest - baseline;
  return HIGHER_IS_BETTER_METRICS.has(metric) ? delta < 0 : delta > 0;
}

function checkProtectionRegression(metric: MetricComparison): string | undefined {
  if (metric.direction !== "regressed") return undefined;
  if (HIGHER_IS_BETTER_METRICS.has(metric.metric)) {
    const drop = metric.baseline - metric.retest;
    if (drop > 5) return `${metric.metric} regressed by ${Math.round(drop)} points`;
    return undefined;
  }
  if (metric.metric === "cls") {
    if (metric.retest - metric.baseline > 0.02 && metric.retest > 0.05) {
      return `cls regressed by ${(metric.retest - metric.baseline).toFixed(2)}`;
    }
    return undefined;
  }
  if (metric.delta > 50 && metric.retest > metric.baseline * 1.1) {
    return `${metric.metric} regressed by more than 10%`;
  }
  return undefined;
}

function isMeaningfulImprovement(
  metric: MetricComparison,
  baselineRange?: { min: number; max: number },
  retestRange?: { min: number; max: number }
): boolean {
  if (metric.direction !== "improved") return false;
  const gain = Math.abs(metric.delta);
  const baselineHalfSpread = baselineRange ? (baselineRange.max - baselineRange.min) / 2 : 0;
  const retestHalfSpread = retestRange ? (retestRange.max - retestRange.min) / 2 : 0;
  const noiseFloor = Math.max(baselineHalfSpread, retestHalfSpread);
  if (noiseFloor > 0 && gain <= noiseFloor) return false;
  if (metric.metric === "performanceScore") return metric.retest - metric.baseline >= 3;
  if (metric.metric === "cls") return metric.baseline - metric.retest >= 0.02;
  if (["lcpMs", "fcpMs", "tbtMs", "speedIndexMs"].includes(metric.metric)) {
    return gain >= 50 || (metric.baseline > 0 && gain / metric.baseline >= 0.05);
  }
  return false;
}

/** 将 baseline/retest 聚合指标逐项比较，并阻止场景不一致或样本缺失的成功声明。 */
export function compareRetest(
  baselineScenario: ScenarioDefinition,
  retestScenario: ScenarioDefinition,
  baseline?: MeasurementAggregate,
  retest?: MeasurementAggregate
): RetestComparison {
  const scenario = compareScenarios(baselineScenario, retestScenario);
  const empty = (status: RetestComparisonStatus, protectionFailures: string[] = []): RetestComparison => ({
    status,
    scenarioMismatches: scenario.mismatches,
    measurements: { baseline: baseline?.measurementIds ?? [], retest: retest?.measurementIds ?? [] },
    metrics: [],
    protectionFailures,
    conclusion: "LIMITED_COMPARISON"
  });
  if (!scenario.comparable) return empty("SCENARIO_MISMATCH");
  if (!baseline || baseline.sampleCount === 0) return empty("BASELINE_INSUFFICIENT");
  if (!retest || retest.sampleCount === 0) return empty("RETEST_INSUFFICIENT");
  if (baseline.measurementIds.some((id) => retest.measurementIds.includes(id))) return empty("MEASUREMENT_FAILED", ["Baseline and retest must reference distinct measurements."]);

  const beforeMap = new Map(baseline.metrics.map((metric) => [metric.metric, metric]));
  const afterMap = new Map(retest.metrics.map((metric) => [metric.metric, metric]));
  const metrics = retest.metrics.flatMap((metric) => {
    const previous = beforeMap.get(metric.metric);
    if (!previous) return [];
    const delta = metric.representative - previous.representative;
    const direction = isMetricImproved(metric.metric, previous.representative, metric.representative)
      ? "improved" as const
      : isMetricRegressed(metric.metric, previous.representative, metric.representative)
        ? "regressed" as const
        : "unchanged" as const;
    return [{ metric: metric.metric, baseline: previous.representative, retest: metric.representative, delta, direction }];
  }).sort((a, b) => a.metric.localeCompare(b.metric));
  const protectionFailures = metrics
    .map(checkProtectionRegression)
    .filter((item): item is string => Boolean(item));
  const uncertaintyReasons: string[] = [];
  if (baseline.sampleCount < 3 || !baseline.stabilityVerified) {
    uncertaintyReasons.push("Baseline stability is not verified (fewer than 3 samples or high variance).");
  }
  if (retest.sampleCount < 3 || !retest.stabilityVerified) {
    uncertaintyReasons.push("Retest stability is not verified (fewer than 3 samples or high variance).");
  }
  const improvement = metrics.some((metric) =>
    isMeaningfulImprovement(metric, beforeMap.get(metric.metric), afterMap.get(metric.metric))
  );
  if (!improvement && metrics.some((m) => m.direction === "improved")) {
    uncertaintyReasons.push("Observed metric improvement did not exceed measurement variability or minimum significance threshold.");
  }
  return {
    status: "COMPARABLE",
    scenarioMismatches: [],
    measurements: { baseline: baseline.measurementIds, retest: retest.measurementIds },
    metrics,
    protectionFailures,
    ...(uncertaintyReasons.length > 0 ? { uncertaintyReasons } : {}),
    conclusion: improvement && protectionFailures.length === 0 && uncertaintyReasons.length === 0
      ? "PROVEN_IMPROVEMENT"
      : "LIMITED_COMPARISON"
  };
}
