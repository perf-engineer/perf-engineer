import { createInterface } from "node:readline";
import { dispatchCoreCommand } from "./dispatcher.js";
import type { CoreRuntime } from "./runtime.js";

interface JsonRpcRequest {
  /** Core sidecar 使用 JSON-RPC 行协议，adapter 每行发送一个请求。 */
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcError {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

export async function serveJsonRpc(runtime: CoreRuntime): Promise<void> {
  /** stdin/stdout 协议让 Core 能被可选拉模式宿主复用，并与 MCP 共享同一命令分发器。 */
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const completed = new Map<string, { method: string; serializedParams: string; result: unknown }>();
  for await (const line of input) {
    if (!line.trim()) continue;
    void handleLine(runtime, line, completed);
  }
}

async function handleLine(runtime: CoreRuntime, line: string, completed: Map<string, { method: string; serializedParams: string; result: unknown }>): Promise<void> {
  /** idempotencyKey 保证 adapter 重试不会重复推进状态机。 */
  let request: JsonRpcRequest | undefined;
  try {
    request = JSON.parse(line) as JsonRpcRequest;
    if (request.jsonrpc !== "2.0" || !request.method) throw new Error("Expected a JSON-RPC 2.0 method request");
    const params = request.params ?? {};
    const idempotencyKey = typeof params.idempotencyKey === "string" ? params.idempotencyKey : undefined;
    const serializedParams = JSON.stringify(params);
    const prior = idempotencyKey ? completed.get(idempotencyKey) : undefined;
    if (prior && (prior.method !== request.method || prior.serializedParams !== serializedParams)) {
      throw new Error(`Idempotency key ${idempotencyKey} was reused for a different command`);
    }
    const result = prior ? prior.result : await dispatchCoreCommand(runtime, request.method, params);
    if (idempotencyKey && !prior) completed.set(idempotencyKey, { method: request.method, serializedParams, result });
    if (request.id !== undefined) write({ jsonrpc: "2.0", id: request.id, result });
  } catch (error) {
    if (request?.id !== undefined) write({ jsonrpc: "2.0", id: request.id, error: toJsonRpcError(error) });
  }
}

function write(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function toJsonRpcError(error: unknown): JsonRpcError {
  /** 内部异常统一转换成 JSON-RPC error，避免 sidecar 直接崩掉。 */
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "number"
    ? error.code
    : -32000;
  return { code, message };
}
