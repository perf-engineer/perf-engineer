import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { PROTOCOL_VERSION, type HostCapabilities, type McpClientInfo } from "@perf-engineer/contracts";
import { dispatchCoreCommand, type CoreRuntime, type OperationProgressEvent } from "@perf-engineer/core-app";
import { DEFAULT_MAX_MCP_RESPONSE_BYTES, enforceResponseBudget } from "./budget.js";
import { MCP_TOOLS, MCP_TOOL_BY_NAME } from "./tools.js";

export interface PerfEngineerMcpServerOptions {
  runtime: CoreRuntime;
  maxResponseBytes?: number;
  defaultCapabilities?: Partial<HostCapabilities>;
}

export interface PerfEngineerMcpServerHandle {
  server: Server;
  notifyOperationProgress(event: OperationProgressEvent): Promise<void>;
  getClientInfo(): McpClientInfo | undefined;
}

export const PERF_ENGINEER_MCP_INSTRUCTIONS = [
  "Perf Engineer is a strictly read-only web performance diagnostic MCP server.",
  "Read-only rules during any diagnostic run:",
  "- Never write, edit, create, or delete files inside the diagnosed repository.",
  "- Never run shell, build, test, dependency-install, Git, deployment, or patch commands against the diagnosed repository.",
  "- Never inspect, log, or request browser cookies, localStorage/sessionStorage values, passwords, or auth tokens.",
  "- Never claim performance improved during an initial diagnosis; only a separate comparable retest can establish improvement.",
  "Diagnostic workflow:",
  "1. Collect target URL, local repository path, and whether login is required.",
  "2. Call perf_create_run -> perf_confirm_scenario -> (if login required: perf_begin_login -> perf_confirm_login) -> perf_start_measurement -> poll perf_get_operation.",
  "3. Call perf_claim_source_phase, then perf_get_sop, perf_get_evidence, and perf_read_anchor before calling perf_submit_claims.",
  "4. Call perf_claim_task_phase -> perf_submit_tasks -> perf_compile_artifacts, then stop and report the published artifact paths."
].join("\n");

/** 薄 MCP 适配层：只做参数归一化、预算裁剪、clientInfo 记录与进度桥接，不承载任何诊断判断。 */
export function createPerfEngineerMcpServer(options: PerfEngineerMcpServerOptions): PerfEngineerMcpServerHandle {
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_MCP_RESPONSE_BYTES;
  const server = new Server(
    { name: "perf-engineer", version: PROTOCOL_VERSION },
    {
      capabilities: { tools: {} },
      instructions: PERF_ENGINEER_MCP_INSTRUCTIONS
    }
  );
  const operationProgressTokens = new Map<string, string | number>();

  const getClientInfo = (): McpClientInfo | undefined => {
    const info = server.getClientVersion();
    if (!info?.name) return undefined;
    return {
      name: info.name,
      ...(info.version ? { version: info.version } : {})
    };
  };

  const resolveCapabilities = (provided: unknown): HostCapabilities => {
    const clientInfo = getClientInfo();
    const base: HostCapabilities = {
      agentExecution: true,
      agentPhaseExecution: true,
      toolInvocation: true,
      structuredResults: true,
      controlledSourceRead: true,
      browserCollection: true,
      visibleLoginBrowser: true,
      progressEvents: true,
      cancellation: true,
      artifactOutput: true,
      preToolUseHook: false,
      readOnlyRules: false,
      capabilitiesVersion: PROTOCOL_VERSION,
      hostName: clientInfo?.name ?? "mcp-host",
      ...(clientInfo?.version ? { hostVersion: clientInfo.version } : {}),
      ...(clientInfo ? { clientInfo } : {}),
      ...options.defaultCapabilities
    };
    if (provided && typeof provided === "object" && !Array.isArray(provided)) {
      const overrides = provided as Partial<HostCapabilities>;
      return {
        ...base,
        ...overrides,
        ...(clientInfo ? { clientInfo: overrides.clientInfo ?? clientInfo } : {})
      };
    }
    return base;
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations
    }))
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = MCP_TOOL_BY_NAME.get(request.params.name);
    if (!tool) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: `Unknown Perf Engineer MCP tool: ${request.params.name}` }) }]
      };
    }

    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const clientInfo = getClientInfo();
    const normalizedParams: Record<string, unknown> = { ...args };

    if (tool.coreMethod === "createRun" || tool.coreMethod === "recoverRun") {
      normalizedParams.capabilities = resolveCapabilities(args.capabilities);
    }
    if (
      tool.coreMethod === "createRun" ||
      tool.coreMethod === "getSourceAnalysisPhaseRequest" ||
      tool.coreMethod === "getTaskPlanningPhaseRequest" ||
      tool.coreMethod === "submitSourceClaims" ||
      tool.coreMethod === "submitTaskProposals"
    ) {
      normalizedParams.bridgeMode = "mcp-agent-driven";
      if (clientInfo) normalizedParams.clientInfo = clientInfo;
    }

    try {
      const rawResult = await dispatchCoreCommand(options.runtime, tool.coreMethod, normalizedParams);
      if (tool.coreMethod === "startMeasurement") {
        const progressToken = request.params._meta?.progressToken;
        const opId = (rawResult as { data?: { operationId?: string } } | undefined)?.data?.operationId;
        if (progressToken !== undefined && typeof opId === "string") {
          operationProgressTokens.set(opId, progressToken);
        }
      }
      const budgeted = enforceResponseBudget(rawResult, maxResponseBytes);
      return {
        content: [{ type: "text", text: JSON.stringify(budgeted, null, 2) }]
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "CORE_ERROR";
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: message, code }) }]
      };
    }
  });

  const notifyOperationProgress = async (event: OperationProgressEvent): Promise<void> => {
    const progressToken = operationProgressTokens.get(event.operationId);
    if (progressToken === undefined) return;
    try {
      await server.notification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress: event.progress,
          total: event.total,
          message: event.message
        }
      });
    } catch {
      // 宿主不支持或断开进度通知时静默降级为轮询，不影响后台采集完成。
    } finally {
      if (event.progress >= event.total) {
        operationProgressTokens.delete(event.operationId);
      }
    }
  };

  return { server, notifyOperationProgress, getClientInfo };
}
