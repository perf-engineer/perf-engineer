import { redactText } from "./security.js";

/** 诊断日志只保留脱敏后的阶段事件，不能泄露 Cookie、Authorization 等字段。 */
export interface DiagnosticLogEvent {
  timestamp: string;
  runId: string;
  stage: string;
  event: string;
  fields: Record<string, string | number | boolean | undefined>;
}

export class RedactedDiagnosticLogger {
  private readonly events: DiagnosticLogEvent[] = [];

  record(event: Omit<DiagnosticLogEvent, "timestamp" | "fields"> & { fields?: DiagnosticLogEvent["fields"] }): void {
    this.events.push({
      ...event,
      timestamp: new Date().toISOString(),
      fields: Object.fromEntries(Object.entries(event.fields ?? {}).map(([key, value]) => [key, typeof value === "string" ? redactText(value) : value]))
    });
  }

  list(runId: string): DiagnosticLogEvent[] {
    return this.events.filter((event) => event.runId === runId).map((event) => ({ ...event, fields: { ...event.fields } }));
  }
}
