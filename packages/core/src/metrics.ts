/** 内存指标收集器，用于记录阶段耗时和门禁结果；后续可替换为真实 metrics sink。 */
export interface MetricPoint {
  name: string;
  value: number;
  labels: Record<string, string>;
  timestamp: string;
}

export class DiagnosticMetrics {
  private readonly points: MetricPoint[] = [];
  private readonly stageStarts = new Map<string, number>();

  startStage(runId: string, stage: string): void {
    this.stageStarts.set(`${runId}:${stage}`, Date.now());
  }

  finishStage(runId: string, stage: string, outcome: "completed" | "failed" | "cancelled" = "completed"): void {
    const key = `${runId}:${stage}`;
    const startedAt = this.stageStarts.get(key);
    if (startedAt === undefined) return;
    // 阶段开始缺失时不伪造耗时，避免监控数据误导。
    this.stageStarts.delete(key);
    this.record("diagnostic_stage_duration_ms", Date.now() - startedAt, { runId, stage, outcome });
  }

  recordMeasurement(runId: string, sampleCount: number, stable: boolean): void {
    this.record("measurement_sample_count", sampleCount, { runId });
    this.record("measurement_stability_verified", stable ? 1 : 0, { runId });
  }

  recordGate(runId: string, gate: "claim" | "task" | "report", outcome: string, count = 1): void {
    this.record("diagnostic_gate_result", count, { runId, gate, outcome });
  }

  recordAdapterDifference(host: string, difference: string): void {
    this.record("adapter_difference", 1, { host, difference });
  }

  list(runId?: string): MetricPoint[] {
    return this.points.filter((point) => !runId || point.labels.runId === runId).map((point) => ({ ...point, labels: { ...point.labels } }));
  }

  private record(name: string, value: number, labels: Record<string, string>): void {
    this.points.push({ name, value, labels, timestamp: new Date().toISOString() });
  }
}
