export const DEFAULT_MAX_MCP_RESPONSE_BYTES = 24 * 1024;

const PRESERVED_CONTROL_KEYS = [
  "runId",
  "revision",
  "status",
  "phaseExecutionId",
  "phaseId",
  "snapshotId",
  "agentDefinitionVersion",
  "inputDigest",
  "expiresAt",
  "bridgeMode",
  "outputSchema",
  "allowedTools",
  "prohibitedActions",
  "nextActions",
  "evidenceRefs"
] as const;

/** 严格限制 MCP 工具响应体积，优先裁剪大列表并始终保留租约/状态机控制字段。 */
export function enforceResponseBudget(payload: unknown, maxBytes = DEFAULT_MAX_MCP_RESPONSE_BYTES): unknown {
  const initialSize = byteLength(payload);
  if (initialSize <= maxBytes) return payload;

  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = { ...(payload as Record<string, unknown>) };
    const listKeys = ["items", "issuePackets", "events", "claims", "tasks", "runtimeEvidence", "evidenceRefs"];
    for (const key of listKeys) {
      const value = record[key];
      if (!Array.isArray(value) || value.length === 0) continue;
      const originalCount = value.length;
      const kept = [...value];
      while (kept.length > 0) {
        kept.pop();
        const candidate: Record<string, unknown> = {
          ...record,
          [key]: kept,
          truncated: true,
          nextCursor: String(kept.length),
          truncationNotice: `Response exceeded ${maxBytes}B budget; returned ${kept.length}/${originalCount} entries from '${key}'. Use perf_get_evidence or nextCursor to fetch remaining items.`
        };
        if (byteLength(candidate) <= maxBytes) {
          return candidate;
        }
      }
    }

    // 处理嵌套在 input 中的大型数组（例如阶段请求的 issuePackets / runtimeEvidence）
    if (record.input && typeof record.input === "object" && !Array.isArray(record.input)) {
      const inputRecord = { ...(record.input as Record<string, unknown>) };
      for (const nestedKey of ["runtimeEvidence", "issuePackets"]) {
        const value = inputRecord[nestedKey];
        if (!Array.isArray(value) || value.length === 0) continue;
        const kept = [...value];
        while (kept.length > 0) {
          kept.pop();
          const candidate: Record<string, unknown> = {
            ...record,
            input: { ...inputRecord, [nestedKey]: kept },
            truncated: true,
            nextCursor: String(kept.length),
            truncationNotice: `Trimmed input.${nestedKey} to fit ${maxBytes}B budget. Use perf_get_evidence to read full evidence.`
          };
          if (byteLength(candidate) <= maxBytes) {
            return candidate;
          }
        }
      }
    }

    // 兜底：保留关键控制字段（如 phaseExecutionId / nextActions / evidenceRefs），摘要化其余大字段
    const preserved: Record<string, unknown> = {
      truncated: true,
      maxResponseBytes: maxBytes,
      originalBytes: initialSize,
      nextCursor: "0",
      truncationNotice: `Response (${initialSize}B) exceeded ${maxBytes}B budget. Use perf_get_evidence with a smaller limit to read details.`
    };
    for (const key of PRESERVED_CONTROL_KEYS) {
      if (record[key] !== undefined) {
        const next = { ...preserved, [key]: record[key] };
        if (byteLength(next) <= maxBytes) {
          preserved[key] = record[key];
        }
      }
    }
    if (byteLength(preserved) <= maxBytes) return preserved;
  }

  return { truncated: true, nextCursor: "0" };
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
