import { createMeasurementId, type ScenarioDefinition } from "@perf-engineer/contracts";
import { redactHeaders, redactText, redactUrl } from "@perf-engineer/core";

export interface DiagnosticAuditItem {
  url?: string;
  label?: string;
  totalBytes?: number;
  wastedBytes?: number;
  wastedMs?: number;
  durationMs?: number;
  scriptingMs?: number;
  scriptParseCompileMs?: number;
  blockingTimeMs?: number;
  cacheLifetimeMs?: number;
  score?: number;
}

export interface DiagnosticAuditSummary {
  auditId: string;
  title: string;
  score: number | null;
  displayValue?: string;
  wastedBytes?: number;
  wastedMs?: number;
  numericValue?: number;
  items: DiagnosticAuditItem[];
}

/** Lighthouse 单次采集结果：保留原始 LHR，也投影出 Core 后续会用的网络、指标和具体瓶颈诊断项。 */
export interface BrowserMeasurement {
  measurementId: ReturnType<typeof createMeasurementId>;
  startedAt: string;
  completedAt: string;
  finalUrl: string;
  lhr: Record<string, unknown>;
  trace: unknown;
  network: NetworkRequest[];
  screenshot?: string;
  metrics: Record<string, number>;
  diagnostics?: DiagnosticAuditSummary[];
  rawReport: string;
}

/** 规整后的网络请求，避免后续分析直接依赖 Chrome DevTools 原始事件格式。 */
export interface NetworkRequest {
  requestId: string;
  url: string;
  method: string;
  initiator?: string;
  priority?: string;
  resourceType?: string;
  protocol?: string;
  status?: number;
  transferSize?: number;
  resourceSize?: number;
  startedAt?: number;
  completedAt?: number;
  requestHeaders: Record<string, string | string[]>;
  responseHeaders: Record<string, string | string[]>;
  /** 仅当来自完整 DevTools 响应事件时为 true；走 network-requests audit 回退时为 false，避免把“未采到响应头”误判为“服务器缺失配置”。 */
  responseHeadersCaptured?: boolean;
}

export interface MeasurementFailure {
  attemptedAt: string;
  message: string;
}

export interface MeasurementBatch {
  successful: BrowserMeasurement[];
  failures: MeasurementFailure[];
}

export interface MetricAggregate {
  metric: string;
  representative: number;
  min: number;
  max: number;
  sampleCount: number;
}

export interface HighVarianceMetric {
  metric: string;
  spreadRatio: number;
  min: number;
  max: number;
  representative: number;
}

export interface MeasurementAggregate {
  representative: "median" | "single";
  stabilityVerified: boolean;
  sampleCount: number;
  metrics: MetricAggregate[];
  measurementIds: string[];
  highVarianceMetrics?: HighVarianceMetric[];
}

export interface LighthouseRunnerOptions {
  chromePath?: string;
  userDataDir?: string;
  extraChromeFlags?: string[];
}

/** 封装 Lighthouse/Chrome 启动和采集，Core 只关心结构化测量结果。 */
export class LighthouseRunner {
  constructor(private readonly options: LighthouseRunnerOptions = {}) {}

  async collect(scenario: ScenarioDefinition, options?: { signal?: AbortSignal }): Promise<BrowserMeasurement> {
    if (options?.signal?.aborted) {
      throw createAbortError("Measurement cancelled before Chrome launch");
    }
    const startedAt = new Date().toISOString();
    const chromeLauncher = await import("chrome-launcher");
    const lighthouseModule = await import("lighthouse");
    const chrome = await chromeLauncher.launch({
      ...(this.options.chromePath ? { chromePath: this.options.chromePath } : {}),
      chromeFlags: [
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        `--window-size=${scenario.viewport.width},${scenario.viewport.height}`,
        ...(scenario.requestedUrl.startsWith("http://") ? ["--disable-features=HttpsFirstBalancedModeAutoEnable,HttpsUpgrades"] : []),
        ...(scenario.cachePolicy === "cold" ? ["--disable-application-cache"] : []),
        ...(this.options.extraChromeFlags ?? [])
      ],
      ...(this.options.userDataDir ? { userDataDir: this.options.userDataDir } : {})
    });
    const onAbort = (): void => {
      void chrome.kill();
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (options?.signal?.aborted) {
        throw createAbortError("Measurement cancelled");
      }
      const lighthouse = lighthouseModule.default;
      // 这里使用 simulate throttling，让同一冻结场景在不同机器上更接近可比。
      const result = await lighthouse(scenario.requestedUrl, {
        port: chrome.port,
        output: "json",
        onlyCategories: ["performance"],
        formFactor: scenario.device.mobile ? "mobile" : "desktop",
        screenEmulation: {
          mobile: scenario.device.mobile,
          width: scenario.viewport.width,
          height: scenario.viewport.height,
          deviceScaleFactor: scenario.viewport.deviceScaleFactor,
          disabled: false
        },
        throttlingMethod: "simulate",
        throttling: {
          rttMs: scenario.network.latencyMs,
          throughputKbps: scenario.network.downloadKbps,
          requestLatencyMs: scenario.network.latencyMs,
          downloadThroughputKbps: scenario.network.downloadKbps,
          uploadThroughputKbps: scenario.network.uploadKbps,
          cpuSlowdownMultiplier: scenario.cpuSlowdownMultiplier
        }
      });
      if (options?.signal?.aborted) {
        throw createAbortError("Measurement cancelled");
      }
      if (!result?.lhr || typeof result.report !== "string") throw new Error("Lighthouse did not return a JSON report");
      const lhr = result.lhr as unknown as Record<string, unknown>;
      const runtimeError = lhr.runtimeError as { code?: unknown; message?: unknown } | undefined;
      if (runtimeError && typeof runtimeError.code === "string" && runtimeError.code !== "NO_ERROR") {
        throw new Error(`Lighthouse runtime error (${runtimeError.code}): ${String(runtimeError.message ?? "Page load failed")}`);
      }
      const artifacts = result.artifacts as unknown as Record<string, unknown> | undefined;
      const audits = lhr.audits as Record<string, Record<string, unknown>> | undefined;
      const metrics = projectMetrics(lhr, audits);
      if (Object.keys(metrics).length === 0) {
        throw new Error("Lighthouse returned no performance metrics");
      }
      const screenshot = projectScreenshot(audits);
      const devtoolsNetwork = projectNetwork(artifacts?.DevtoolsLog ?? artifacts?.["devtoolsLogs"]);
      const network = devtoolsNetwork.length > 0 ? devtoolsNetwork : projectNetwork(audits?.["network-requests"]?.details);
      return {
        measurementId: createMeasurementId(),
        startedAt,
        completedAt: new Date().toISOString(),
        finalUrl: redactUrl(String(lhr.finalUrl ?? scenario.requestedUrl)),
        lhr,
        trace: artifacts?.Trace ?? null,
        network,
        ...(screenshot ? { screenshot } : {}),
        metrics,
        diagnostics: projectDiagnostics(audits),
        rawReport: redactText(result.report)
      };
    } finally {
      options?.signal?.removeEventListener("abort", onAbort);
      await chrome.kill();
    }
  }
}

export interface CollectBaselineHooks {
  signal?: AbortSignal;
  onProgress?: (progress: { completed: number; target: number; attempts: number; failures: number }) => void | Promise<void>;
}

/** 默认最多尝试 5 次、取 3 次成功样本，支持 AbortSignal 取消与逐样本进度回调。 */
export async function collectBaseline(
  scenario: ScenarioDefinition,
  collect: (scenario: ScenarioDefinition, signal?: AbortSignal) => Promise<BrowserMeasurement>,
  successfulRunTarget = 3,
  maximumAttempts = 5,
  hooks?: CollectBaselineHooks
): Promise<MeasurementBatch> {
  const successful: BrowserMeasurement[] = [];
  const failures: MeasurementFailure[] = [];
  while (successful.length < successfulRunTarget && successful.length + failures.length < maximumAttempts) {
    if (hooks?.signal?.aborted) {
      throw createAbortError("Measurement cancelled");
    }
    try {
      successful.push(await collect(scenario, hooks?.signal));
    } catch (error) {
      if (hooks?.signal?.aborted || isAbortError(error)) {
        throw createAbortError("Measurement cancelled");
      }
      failures.push({ attemptedAt: new Date().toISOString(), message: error instanceof Error ? error.message : String(error) });
    }
    await hooks?.onProgress?.({
      completed: successful.length,
      target: successfulRunTarget,
      attempts: successful.length + failures.length,
      failures: failures.length
    });
  }
  return { successful, failures };
}

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** 将多次 Lighthouse 结果聚合为报告用代表值；当前使用中位数而非最好值。 */
export function aggregateMeasurements(measurements: BrowserMeasurement[]): MeasurementAggregate {
  if (measurements.length === 0) throw new Error("Cannot aggregate an empty measurement set");
  const values = new Map<string, number[]>();
  for (const measurement of measurements) {
    for (const [metric, value] of Object.entries(measurement.metrics)) {
      if (!Number.isFinite(value)) continue;
      const current = values.get(metric) ?? [];
      current.push(value);
      values.set(metric, current);
    }
  }
  const metrics = [...values.entries()].map(([metric, samples]) => {
    const sorted = [...samples].sort((a, b) => a - b);
    return {
      metric,
      representative: median(sorted),
      min: sorted[0] ?? 0,
      max: sorted.at(-1) ?? 0,
      sampleCount: sorted.length
    };
  }).sort((a, b) => a.metric.localeCompare(b.metric));
  const highVarianceMetrics: HighVarianceMetric[] = metrics
    .filter((item) =>
      item.sampleCount >= 3
      && ["lcpMs", "fcpMs", "tbtMs", "speedIndexMs"].includes(item.metric)
      && item.representative >= 200
      && (item.max - item.min) / item.representative > 0.35
    )
    .map((item) => ({
      metric: item.metric,
      spreadRatio: Number(((item.max - item.min) / item.representative).toFixed(2)),
      min: item.min,
      max: item.max,
      representative: item.representative
    }));
  return {
    representative: measurements.length === 1 ? "single" : "median",
    stabilityVerified: measurements.length >= 3 && highVarianceMetrics.length === 0,
    sampleCount: measurements.length,
    metrics,
    measurementIds: measurements.map((measurement) => measurement.measurementId),
    ...(highVarianceMetrics.length > 0 ? { highVarianceMetrics } : {})
  };
}

/** 从 Lighthouse categories 和 audits 中抽 Core 关心的关键性能指标（含总分 0-100）。 */
function projectMetrics(lhr: Record<string, unknown>, audits: Record<string, Record<string, unknown>> | undefined): Record<string, number> {
  const result: Record<string, number> = {};
  const categories = lhr.categories as Record<string, { score?: unknown }> | undefined;
  const perfScore = categories?.performance?.score;
  if (typeof perfScore === "number" && Number.isFinite(perfScore)) {
    result.performanceScore = Math.round(perfScore * 100);
  }
  if (!audits) return result;
  const mapping: Record<string, string> = {
    fcpMs: "first-contentful-paint",
    lcpMs: "largest-contentful-paint",
    cls: "cumulative-layout-shift",
    tbtMs: "total-blocking-time",
    speedIndexMs: "speed-index"
  };
  for (const [metric, auditId] of Object.entries(mapping)) {
    const numeric = audits[auditId]?.numericValue;
    if (typeof numeric === "number" && Number.isFinite(numeric)) {
      result[metric] = numeric;
    }
  }
  return result;
}

const KEY_DIAGNOSTIC_AUDITS = [
  "server-response-time",
  "redirects",
  "lcp-discovery-insight",
  "prioritize-lcp-image",
  "uses-text-compression",
  "render-blocking-insight",
  "render-blocking-resources",
  "network-dependency-tree-insight",
  "critical-request-chains",
  "font-display-insight",
  "font-display",
  "unused-javascript",
  "unused-css-rules",
  "duplicated-javascript",
  "cache-insight",
  "uses-long-cache-ttl",
  "image-delivery-insight",
  "offscreen-images",
  "modern-image-formats",
  "uses-responsive-images",
  "uses-optimized-images",
  "unsized-images",
  "bootup-time",
  "third-party-summary",
  "mainthread-work-breakdown",
  "forced-reflow-insight",
  "dom-size",
  "uses-rel-preconnect",
  "legacy-javascript",
  "uses-http2",
  "layout-shift-elements"
] as const;

/** 提取 Lighthouse 12 具体瓶颈诊断项（TTFB、重定向、LCP 发现、压缩、缓存、字体、图片全链路、无用/重复 JS、第三方脚本、主线程、重排、DOM 规模、建连、HTTP/2、CLS 元素）。 */
export function projectDiagnostics(audits: Record<string, Record<string, unknown>> | undefined): DiagnosticAuditSummary[] {
  if (!audits) return [];
  const results: DiagnosticAuditSummary[] = [];
  const seenLogical = new Set<string>();
  for (const auditId of KEY_DIAGNOSTIC_AUDITS) {
    const audit = audits[auditId];
    if (!audit) continue;
    const score = typeof audit.score === "number" ? audit.score : null;
    const mode = String(audit.scoreDisplayMode ?? "");
    if (score === 1 || mode === "notApplicable" || mode === "manual") continue;
    // insight 与旧 audit 去重（优先保留 LH12 insight，若不存在则回退旧 audit）
    const logicalKey = auditId === "render-blocking-resources" || auditId === "render-blocking-insight" ? "render-blocking"
      : auditId === "uses-long-cache-ttl" || auditId === "cache-insight" ? "cache"
      : auditId === "prioritize-lcp-image" || auditId === "lcp-discovery-insight" ? "lcp-discovery"
      : auditId === "critical-request-chains" || auditId === "network-dependency-tree-insight" ? "network-dependency"
      : auditId === "font-display" || auditId === "font-display-insight" ? "font-display"
      : auditId;
    if (seenLogical.has(logicalKey)) continue;
    seenLogical.add(logicalKey);

    const details = audit.details as Record<string, unknown> | undefined;
    const metricSavings = audit.metricSavings as Record<string, unknown> | undefined;
    const rawItems = extractAuditItems(details);
    const items: DiagnosticAuditItem[] = rawItems.slice(0, 12).map((item) => {
      const node = item.node as Record<string, unknown> | undefined;
      const entity = item.entity as Record<string, unknown> | string | undefined;
      const entityText = typeof entity === "string" ? entity : typeof entity?.text === "string" ? entity.text : undefined;
      const url = typeof item.url === "string" ? redactUrl(item.url) : undefined;
      const label = typeof item.groupLabel === "string" ? item.groupLabel
        : typeof item.label === "string" ? item.label
        : entityText
        ?? (typeof node?.selector === "string" ? node.selector
          : typeof node?.nodeLabel === "string" ? node.nodeLabel
          : typeof item.statistic === "string" ? item.statistic
          : undefined);
      const totalBytes = finiteNumber(item.totalBytes ?? item.transferSize);
      const wastedBytes = finiteNumber(item.wastedBytes);
      const wastedMs = finiteNumber(item.wastedMs);
      const durationMs = finiteNumber(item.duration ?? item.total ?? item.mainThreadTime);
      const scriptingMs = finiteNumber(item.scripting);
      const scriptParseCompileMs = finiteNumber(item.scriptParseCompile);
      const blockingTimeMs = finiteNumber(item.blockingTime);
      const cacheLifetimeMs = finiteNumber(item.cacheLifetimeMs);
      const itemScore = finiteNumber(item.score);
      return {
        ...(url ? { url } : {}),
        ...(label ? { label } : {}),
        ...(totalBytes === undefined ? {} : { totalBytes }),
        ...(wastedBytes === undefined ? {} : { wastedBytes }),
        ...(wastedMs === undefined ? {} : { wastedMs }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(scriptingMs === undefined ? {} : { scriptingMs }),
        ...(scriptParseCompileMs === undefined ? {} : { scriptParseCompileMs }),
        ...(blockingTimeMs === undefined ? {} : { blockingTimeMs }),
        ...(cacheLifetimeMs === undefined ? {} : { cacheLifetimeMs }),
        ...(itemScore === undefined ? {} : { score: itemScore })
      };
    }).filter((item) => Object.keys(item).length > 0);

    const overallBytes = finiteNumber(details?.overallSavingsBytes)
      ?? sumNumbers(items.map((item) => item.wastedBytes))
      ?? parseSavingsBytesFromDisplay(audit.displayValue);
    const overallMs = finiteNumber(details?.overallSavingsMs)
      ?? finiteNumber(metricSavings?.FCP)
      ?? finiteNumber(metricSavings?.LCP)
      ?? parseSavingsMsFromDisplay(audit.displayValue);
    const numericValue = finiteNumber(audit.numericValue);
    const displayValue = typeof audit.displayValue === "string" && audit.displayValue.trim() ? audit.displayValue.trim() : undefined;

    results.push({
      auditId,
      title: String(audit.title ?? auditId),
      score,
      ...(displayValue ? { displayValue } : {}),
      ...(overallBytes === undefined ? {} : { wastedBytes: overallBytes }),
      ...(overallMs === undefined ? {} : { wastedMs: overallMs }),
      ...(numericValue === undefined ? {} : { numericValue }),
      items
    });
  }
  return results;
}

function extractAuditItems(details: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
  if (!details) return [];
  if (Array.isArray(details.items)) {
    const first = details.items[0] as Record<string, unknown> | undefined;
    if (details.type === "list" && first && Array.isArray(first.items)) {
      return (details.items as Array<Record<string, unknown>>).flatMap((section) =>
        Array.isArray(section.items) ? (section.items as Array<Record<string, unknown>>) : []
      );
    }
    return details.items as Array<Record<string, unknown>>;
  }
  return [];
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sumNumbers(values: Array<number | undefined>): number | undefined {
  const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return nums.length > 0 ? nums.reduce((acc, v) => acc + v, 0) : undefined;
}

function parseSavingsBytesFromDisplay(display: unknown): number | undefined {
  if (typeof display !== "string") return undefined;
  const kib = display.match(/([\d,.]+)\s*KiB/i);
  if (kib) return Math.round(Number(kib[1]!.replaceAll(",", "")) * 1024);
  const mib = display.match(/([\d,.]+)\s*MiB/i);
  if (mib) return Math.round(Number(mib[1]!.replaceAll(",", "")) * 1024 * 1024);
  return undefined;
}

function parseSavingsMsFromDisplay(display: unknown): number | undefined {
  if (typeof display !== "string") return undefined;
  const ms = display.match(/([\d,.]+)\s*ms/i);
  if (ms) return Math.round(Number(ms[1]!.replaceAll(",", "")));
  const sec = display.match(/([\d,.]+)\s*s\b/i);
  if (sec) return Math.round(Number(sec[1]!.replaceAll(",", "")) * 1000);
  return undefined;
}

function projectScreenshot(audits: Record<string, Record<string, unknown>> | undefined): string | undefined {
  const details = audits?.["final-screenshot"]?.details as Record<string, unknown> | undefined;
  const data = details?.data;
  return typeof data === "string" && data.startsWith("data:image/") ? data : undefined;
}

/** 尽量把 DevToolsLog 或 network-requests audit 规整成同一种网络表。 */
function projectNetwork(logs: unknown): NetworkRequest[] {
  const root = logs as Record<string, unknown> | undefined;
  if (Array.isArray(root?.items)) return projectNetworkAuditItems(root.items as Array<Record<string, unknown>>);
  const entries = Array.isArray(logs)
    ? logs as Array<Record<string, unknown>>
    : root?.defaultPass as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(entries)) return [];
  const requests = new Map<string, NetworkRequest>();
  for (const entry of entries) {
    if (entry.method === "Network.requestWillBeSent") {
      const params = entry.params as Record<string, unknown>;
      const request = params.request as Record<string, unknown> | undefined;
      const requestId = String(params.requestId ?? "");
      if (!requestId || !request) continue;
      const priority = typeof request.initialPriority === "string" ? request.initialPriority : undefined;
      const startedAt = typeof params.timestamp === "number" ? params.timestamp : undefined;
      requests.set(requestId, {
        requestId,
        url: redactUrl(String(request.url ?? "")),
        method: String(request.method ?? "GET"),
        initiator: redactText(JSON.stringify(params.initiator ?? {})),
        ...(priority ? { priority } : {}),
        ...(startedAt === undefined ? {} : { startedAt }),
        requestHeaders: redactHeaders((request.headers ?? {}) as Record<string, string | string[] | undefined>),
        responseHeaders: {}
      });
    }
    if (entry.method === "Network.responseReceived") {
      const params = entry.params as Record<string, unknown>;
      const existing = requests.get(String(params.requestId ?? ""));
      const response = params.response as Record<string, unknown> | undefined;
      if (!existing || !response) continue;
      if (typeof response.status === "number") existing.status = response.status;
      if (typeof response.protocol === "string" && response.protocol) existing.protocol = response.protocol;
      if (typeof params.type === "string" && params.type) existing.resourceType = params.type;
      existing.responseHeaders = redactHeaders((response.headers ?? {}) as Record<string, string | string[] | undefined>);
      existing.responseHeadersCaptured = true;
    }
    if (entry.method === "Network.loadingFinished") {
      const params = entry.params as Record<string, unknown>;
      const existing = requests.get(String(params.requestId ?? ""));
      if (!existing) continue;
      if (typeof params.timestamp === "number") existing.completedAt = params.timestamp;
      if (typeof params.encodedDataLength === "number") existing.transferSize = params.encodedDataLength;
    }
  }
  return [...requests.values()];
}

function projectNetworkAuditItems(items: Array<Record<string, unknown>>): NetworkRequest[] {
  return items.flatMap((item, index) => {
    const url = typeof item.url === "string" ? item.url : undefined;
    if (!url) return [];
    const mimeType = typeof item.mimeType === "string" ? item.mimeType : undefined;
    const status = typeof item.statusCode === "number" ? item.statusCode : undefined;
    const transferSize = typeof item.transferSize === "number" ? item.transferSize : undefined;
    const resourceSize = typeof item.resourceSize === "number" ? item.resourceSize : undefined;
    const protocol = typeof item.protocol === "string" && item.protocol ? item.protocol : undefined;
    const startedAt = typeof item.startTime === "number" ? item.startTime / 1000 : undefined;
    const completedAt = typeof item.endTime === "number" ? item.endTime / 1000 : undefined;
    const resourceType = typeof item.resourceType === "string" ? item.resourceType : undefined;
    return [{
      requestId: `audit_network_${index}`,
      url: redactUrl(url),
      method: "GET",
      ...(resourceType ? { initiator: redactText(`network-requests:${resourceType}`), resourceType } : {}),
      ...(protocol ? { protocol } : {}),
      ...(status === undefined ? {} : { status }),
      ...(transferSize === undefined ? {} : { transferSize }),
      ...(resourceSize === undefined ? {} : { resourceSize }),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(completedAt === undefined ? {} : { completedAt }),
      requestHeaders: {},
      responseHeaders: mimeType ? { "content-type": mimeType } : {},
      responseHeadersCaptured: false
    }];
  });
}

function median(sorted: number[]): number {
  const index = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[index - 1] ?? 0) + (sorted[index] ?? 0)) / 2 : (sorted[index] ?? 0);
}
