import type { EvidenceId, ScenarioId } from "@perf-engineer/contracts";

/** 单条运行时观测，必须带阈值和证据 ID 才能升级为 confirmed issue。 */
export type ThresholdSource = "project" | "user" | "reference";

export interface RuntimeObservation {
  observationId: string;
  metric: string;
  observedValue: number;
  unit: string;
  threshold?: number;
  thresholdSource?: ThresholdSource;
  target: string;
  scenarioId: ScenarioId;
  evidenceIds: EvidenceId[];
  reproduction: string;
}

export interface RuntimeIssue {
  issueId: string;
  category: string;
  severity: "P0" | "P1" | "P2" | "P3";
  target: string;
  observations: RuntimeObservation[];
  evidenceIds: EvidenceId[];
  scenarioId: ScenarioId;
  confirmed: boolean;
  limitations: string[];
  causalEvidence?: RuntimeIssueCausalEvidence;
}

/** LCP/FCP/SpeedIndex 的因果证据，不足时必须显式标 unavailable，而不是猜。 */
export type LcpBreakdownStatus = "complete" | "partial" | "unavailable";

export interface DiagnosticBottleneckEvidence {
  auditId: string;
  title: string;
  displayValue?: string;
  wastedBytes?: number;
  wastedMs?: number;
  items: Array<{
    url?: string;
    label?: string;
    totalBytes?: number;
    wastedBytes?: number;
    wastedMs?: number;
    durationMs?: number;
  }>;
}

export interface ClsCausalEvidence {
  shiftElements: Array<{
    selector?: string;
    label?: string;
    score?: number;
  }>;
  unsizedImages: Array<{
    url?: string;
    label?: string;
  }>;
  unavailableReasons: string[];
}

export interface RuntimeIssueCausalEvidence {
  lcp?: LcpCausalEvidence;
  loading?: LoadingMetricEvidence;
  cls?: ClsCausalEvidence;
  diagnostics?: DiagnosticBottleneckEvidence[];
}

export interface LcpCausalEvidence {
  element?: LcpElementEvidence;
  resource?: ResourceEvidence;
  serverResponseMs?: number;
  resourceLoadDelayMs?: number;
  resourceLoadDurationMs?: number;
  elementRenderDelayMs?: number;
  breakdownStatus: LcpBreakdownStatus;
  likelyBottleneck?: "server-response" | "resource-discovery-load" | "render-delay" | "css-blocking" | "main-thread" | "unknown";
  contributingBottlenecks?: Array<"server-response" | "resource-discovery-load" | "render-delay" | "css-blocking" | "main-thread">;
  executionPlanningEligible: boolean;
  unavailableReasons: string[];
}

export interface LcpElementEvidence {
  selector?: string;
  description?: string;
  textExcerpt?: string;
  nodeType?: string;
  boundingBox?: { x?: number; y?: number; width?: number; height?: number };
}

export interface ResourceEvidence {
  url?: string;
  resourceType?: string;
  initiator?: string;
  priority?: string;
  transferSize?: number;
  encodedSize?: number;
  decodedSize?: number;
  timingMs?: { start?: number; end?: number; duration?: number };
  cacheControl?: string;
  contentEncoding?: string;
  status?: number;
  unavailableReason?: string;
}

export interface DocumentTimingEvidence extends ResourceEvidence {
  contentType?: string;
  ttfbMs?: number;
  downloadMs?: number;
}

export interface LoadingMetricEvidence {
  document?: DocumentTimingEvidence;
  renderBlocking: ResourceEvidence[];
  staticDelivery: ResourceEvidence[];
  canDistinguishNetworkFromRenderCost: boolean;
  executionPlanningEligible: boolean;
  unavailableReasons: string[];
}

export class RuntimeIssueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeIssueError";
  }
}

/** 创建 confirmed issue 的唯一入口，保证每个问题都有阈值、证据和复现描述。 */
export function createConfirmedRuntimeIssue(input: Omit<RuntimeIssue, "confirmed" | "evidenceIds">): RuntimeIssue {
  if (!input.target) throw new RuntimeIssueError("Runtime issue requires a concrete target");
  if (input.observations.length === 0) throw new RuntimeIssueError("Runtime issue requires at least one observation");
  const evidenceIds = [...new Set(input.observations.flatMap((observation) => observation.evidenceIds))];
  for (const observation of input.observations) {
    if (observation.scenarioId !== input.scenarioId) throw new RuntimeIssueError("Observation scenario does not match runtime issue scenario");
    if (!observation.target || !Number.isFinite(observation.observedValue) || !observation.reproduction || observation.evidenceIds.length === 0) {
      throw new RuntimeIssueError("Observation is missing target, observed value, evidence, or reproduction details");
    }
    if (observation.threshold === undefined || !observation.thresholdSource) {
      throw new RuntimeIssueError("Confirmed runtime issue requires a threshold and threshold source");
    }
  }
  return { ...input, evidenceIds, confirmed: true };
}

export function scenarioCompatible(a: { scenarioId: ScenarioId }, b: { scenarioId: ScenarioId }): boolean {
  return a.scenarioId === b.scenarioId;
}
