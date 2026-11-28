import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { PROTOCOL_VERSION, isCompatibleProtocol, type CommandEnvelope, type CoreMethod, type DiagnosticRequest, type HostCapabilities, type ProtocolRange, type RunAgentPhaseRequest, type RunAgentPhaseResult } from "@perf-engineer/contracts";

export interface SidecarLaunchOptions {
  /** adapter 通过独立 sidecar 启动 Core，插件层保持薄。 */
  executable: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  supportedProtocol?: ProtocolRange;
}

export interface HostIntegration {
  /** HostIntegration 是可选拉模式宿主的最小桥接能力；主流宿主优先走 MCP-first Agent 驱动。 */
  name: "codex" | "cursor" | "vscode" | "antigravity";
  capabilities: HostCapabilities;
  openVisibleLogin(origin: string): Promise<{ confirmed: boolean }>;
  openArtifact(path: string): Promise<void>;
  readRepository(path: string, startLine: number, endLine: number): Promise<string>;
  /** 可选拉模式：源码理解、搜索、施工单草拟交给宿主 Agent Runtime 执行。 */
  runAgentPhase(request: RunAgentPhaseRequest): Promise<RunAgentPhaseResult>;
  emitProgress(event: { runId: string; stage: string; message: string }): void;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class CoreSidecarClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private nextId = 0;

  constructor(private readonly options: SidecarLaunchOptions) {}

  async start(): Promise<void> {
    /** 启动后先协商协议版本，避免新旧 Core/Adapter 混用。 */
    if (this.child && !this.child.killed) return;
    const range = this.options.supportedProtocol ?? { minimum: PROTOCOL_VERSION, maximum: PROTOCOL_VERSION };
    if (!isCompatibleProtocol(range)) throw new Error(`Adapter cannot negotiate Core protocol ${PROTOCOL_VERSION}`);
    const child = spawn(this.options.executable, this.options.args ?? [], {
      env: { ...process.env, ...this.options.env },
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = child;
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => this.receive(line));
    child.once("exit", (code, signal) => this.rejectAll(new Error(`Core sidecar exited (${code ?? "unknown"}/${signal ?? "none"})`)));
    const negotiation = await this.send<{ compatible: boolean }>("negotiateCapabilities", { supportedProtocol: range });
    if (!negotiation.compatible) {
      await this.close();
      throw new Error(`Core sidecar does not support adapter protocol ${PROTOCOL_VERSION}`);
    }
  }

  async request<T>(method: CoreMethod | "recoverRun", params: Record<string, unknown>, runId?: string, expectedRevision?: number, idempotencyKey?: string): Promise<T> {
    await this.start();
    return this.send<T>(method, { ...params, ...(runId ? { runId } : {}), ...(expectedRevision === undefined ? {} : { expectedRevision }) }, idempotencyKey);
  }

  private async send<T>(method: CoreMethod | "recoverRun", params: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
    /** 每个请求都带 idempotencyKey，重试时不重复推进状态机。 */
    const id = `adapter_${++this.nextId}`;
    const envelope: CommandEnvelope<Record<string, unknown>> = {
      method: method as CoreMethod,
      requestId: id,
      idempotencyKey: idempotencyKey ?? `${id}:${method}`,
      ...(typeof params.runId === "string" ? { runId: params.runId as never } : {}),
      ...(typeof params.expectedRevision === "number" ? { expectedRevision: params.expectedRevision } : {}),
      params
    };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, idempotencyKey: envelope.idempotencyKey } })}\n`);
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    child.stdin.end();
    child.kill();
  }

  private receive(line: string): void {
    /** Core 以 JSON-RPC 行协议返回结果，adapter 只做请求/响应匹配。 */
    const message = JSON.parse(line) as { id?: string; result?: unknown; error?: { message?: string } };
    if (!message.id) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message ?? "Core sidecar request failed"));
    else pending.resolve(message.result);
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

export class PerfEngineerAdapter {
  constructor(readonly host: HostIntegration, readonly core: CoreSidecarClient) {}

  async createRun(request: DiagnosticRequest): Promise<unknown> {
    this.host.emitProgress({ runId: "pending", stage: "CAPABILITY_CHECKING", message: "Checking host diagnostic capabilities" });
    return this.core.request("createRun", { request, capabilities: this.host.capabilities });
  }

  async requestLogin(origin: string): Promise<boolean> {
    const result = await this.host.openVisibleLogin(origin);
    return result.confirmed;
  }

  async openPublishedArtifacts(paths: string[]): Promise<void> {
    for (const path of paths) await this.host.openArtifact(path);
  }

  async runAgentPhase(request: RunAgentPhaseRequest): Promise<RunAgentPhaseResult> {
    /** 透传 Core 签发的 phaseExecutionId 租约并记录 adapter-pull 桥接方式，不再伪造 trustSource。 */
    const result = await this.host.runAgentPhase(request);
    return {
      ...result,
      phaseExecutionId: request.phaseExecutionId,
      metadata: {
        ...result.metadata,
        bridgeMode: "adapter-pull",
        hostName: this.host.name
      }
    };
  }
}
