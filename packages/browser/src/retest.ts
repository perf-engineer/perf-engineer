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
  conclusion: "PROVEN_IMPROVEMENT" | "LIMITED_COMPARISON";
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

  const before = new Map(baseline.metrics.map((metric) => [metric.metric, metric.representative]));
  const metrics = retest.metrics.flatMap((metric) => {
    const previous = before.get(metric.metric);
    if (previous === undefined) return [];
    const delta = metric.representative - previous;
    return [{ metric: metric.metric, baseline: previous, retest: metric.representative, delta, direction: delta < 0 ? "improved" as const : delta > 0 ? "regressed" as const : "unchanged" as const }];
  }).sort((a, b) => a.metric.localeCompare(b.metric));
  const protectionFailures = metrics
    .filter((metric) => metric.delta > 0 && metric.retest > metric.baseline * 1.1)
    .map((metric) => `${metric.metric} regressed by more than 10%`);
  const improvement = metrics.some((metric) => ["lcpMs", "fcpMs", "tbtMs", "speedIndexMs"].includes(metric.metric) && metric.direction === "improved");
  return {
    status: "COMPARABLE",
    scenarioMismatches: [],
    measurements: { baseline: baseline.measurementIds, retest: retest.measurementIds },
    metrics,
    protectionFailures,
    conclusion: improvement && protectionFailures.length === 0 ? "PROVEN_IMPROVEMENT" : "LIMITED_COMPARISON"
  };
}
