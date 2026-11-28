import { createHash } from "node:crypto";
import { createScenarioId, type DiagnosticRequest, type ScenarioDefinition } from "@perf-engineer/contracts";
import { normalizeTargetUrl } from "@perf-engineer/core";

/** 场景默认值由宿主/产品配置提供，Core 会把它们冻结进 scenarioVersion。 */
export interface ScenarioDefaults {
  device: ScenarioDefinition["device"];
  viewport: ScenarioDefinition["viewport"];
  network: ScenarioDefinition["network"];
  cpuSlowdownMultiplier: number;
  cachePolicy: ScenarioDefinition["cachePolicy"];
  locale: string;
  browserVersion: string;
  lighthouseVersion: string;
}

/** 创建不可变诊断场景；同一场景版本是后续 retest 可比性的前提。 */
export function createScenario(request: DiagnosticRequest, defaults: ScenarioDefaults): ScenarioDefinition {
  const target = normalizeTargetUrl(request.requestedUrl, request.allowedOrigins ? { allowedOrigins: request.allowedOrigins } : {});
  const allowedOrigins = [...new Set(request.allowedOrigins ?? [target.origin])].sort();
  const normalized = {
    requestedUrl: target.toString(),
    allowedOrigins,
    navigationSteps: request.navigationSteps ?? [],
    authState: request.loginRequired ? "authenticated" : "anonymous",
    device: defaults.device,
    viewport: defaults.viewport,
    network: defaults.network,
    cpuSlowdownMultiplier: defaults.cpuSlowdownMultiplier,
    cachePolicy: defaults.cachePolicy,
    locale: defaults.locale,
    browserVersion: defaults.browserVersion,
    lighthouseVersion: defaults.lighthouseVersion
  } as const;
  const scenarioVersion = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
  return { scenarioId: createScenarioId(), scenarioVersion, ...normalized };
}

/** 比较基线和复测场景，任何关键维度不同都不能声明性能改善。 */
export function compareScenarios(
  baseline: ScenarioDefinition,
  candidate: ScenarioDefinition
): { comparable: boolean; mismatches: string[] } {
  const fields: Array<keyof ScenarioDefinition> = [
    "requestedUrl", "allowedOrigins", "navigationSteps", "authState", "device", "viewport", "network",
    "cpuSlowdownMultiplier", "cachePolicy", "locale", "browserVersion", "lighthouseVersion"
  ];
  const mismatches = fields.filter((field) => JSON.stringify(baseline[field]) !== JSON.stringify(candidate[field])).map(String);
  return { comparable: mismatches.length === 0, mismatches };
}
