import type { CoreMethod } from "@perf-engineer/contracts";

export interface McpToolDefinition {
  name: `perf_${string}`;
  coreMethod: CoreMethod;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
  };
}

/** 严格只读的 Perf Engineer MCP 工具清单：统一短前缀 perf_（全量 <= 24 字符以兼容 64 字符上限宿主），绝不暴露写源码/shell/git 工具。 */
export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "perf_negotiate",
    coreMethod: "negotiateCapabilities",
    description: "Negotiate protocol compatibility (v2.x) with Perf Engineer Core.",
    inputSchema: {
      type: "object",
      properties: {
        supportedProtocol: {
          type: "object",
          properties: {
            minimum: { type: "string" },
            maximum: { type: "string" }
          },
          required: ["minimum", "maximum"]
        }
      },
      required: ["supportedProtocol"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_create_run",
    coreMethod: "createRun",
    description: "Create a new read-only performance diagnostic run after verifying host capabilities.",
    inputSchema: {
      type: "object",
      properties: {
        request: {
          type: "object",
          properties: {
            requestedUrl: { type: "string" },
            repositoryPath: { type: "string" },
            loginRequired: { type: "boolean" },
            runMode: { type: "string", enum: ["production", "fixture"] },
            allowedOrigins: { type: "array", items: { type: "string" } },
            requestedBy: { type: "string" }
          },
          required: ["requestedUrl", "repositoryPath", "loginRequired"]
        },
        capabilities: { type: "object" },
        runMode: { type: "string", enum: ["production", "fixture"] }
      },
      required: ["request"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_confirm_scenario",
    coreMethod: "confirmScenario",
    description: "Freeze the diagnostic scenario version before login or baseline measurement.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        expectedRevision: { type: "integer" }
      },
      required: ["runId", "expectedRevision"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_begin_login",
    coreMethod: "beginLogin",
    description: "Open a Core-managed visible browser window with an isolated 0o700 profile for manual user login.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" }
      },
      required: ["runId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_confirm_login",
    coreMethod: "confirmLogin",
    description: "Confirm manual login is complete so Core closes the login window and reuses the isolated profile for measurement.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        expectedRevision: { type: "integer" }
      },
      required: ["runId", "expectedRevision"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_start_measurement",
    coreMethod: "startMeasurement",
    description: "Start asynchronous Lighthouse baseline measurement. Returns operationId immediately; poll via perf_get_operation.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        expectedRevision: { type: "integer" }
      },
      required: ["runId", "expectedRevision"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_get_operation",
    coreMethod: "getOperation",
    description: "Poll status and progress of an asynchronous operation (including restart-interrupted detection).",
    inputSchema: {
      type: "object",
      properties: {
        operationId: { type: "string" }
      },
      required: ["operationId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_cancel_operation",
    coreMethod: "cancelOperation",
    description: "Cancel an in-flight asynchronous measurement operation and mark the run cancelled.",
    inputSchema: {
      type: "object",
      properties: {
        operationId: { type: "string" }
      },
      required: ["operationId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_claim_source_phase",
    coreMethod: "getSourceAnalysisPhaseRequest",
    description: "Claim a single-use Core-issued phase lease for source analysis and receive compact issue packets, Lighthouse 12 diagnostics, and evidence references.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" }
      },
      required: ["runId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_get_sop",
    coreMethod: "getDiagnosticPlaybook",
    description: "Read the built-in first-screen performance diagnostic SOP playbook (full or by section id like dim-1..dim-6).",
    inputSchema: {
      type: "object",
      properties: {
        playbookId: { type: "string" },
        section: { type: "string" }
      }
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_get_evidence",
    coreMethod: "getEvidenceProjection",
    description: "Fetch paginated runtime evidence projections (top-assets, image-audit, script-and-third-party, network-waterfall, network-requests, render-blocking, lcp-breakdown, long-tasks, resource-headers).",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        evidenceId: { type: "string" },
        artifactId: { type: "string" },
        projectionKind: {
          type: "string",
          enum: [
            "top-assets",
            "image-audit",
            "script-and-third-party",
            "network-waterfall",
            "network-requests",
            "render-blocking",
            "lcp-breakdown",
            "long-tasks",
            "resource-headers"
          ]
        },
        cursor: { type: "string" },
        limit: { type: "integer" }
      },
      required: ["runId", "projectionKind"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_read_anchor",
    coreMethod: "readSourceAnchor",
    description: "Read-only helper that returns exact line-range snippet and SHA-256 fileDigest for a file inside the diagnosed repository.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        path: { type: "string" },
        startLine: { type: "integer" },
        endLine: { type: "integer" }
      },
      required: ["runId", "path", "startLine", "endLine"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_submit_claims",
    coreMethod: "submitSourceClaims",
    description: "Submit structured SourceAnalysisResult bound to the Core-issued phaseExecutionId lease for Claim Gate evaluation.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        expectedRevision: { type: "integer" },
        phaseExecutionId: { type: "string" },
        sourceAnalysis: { type: "object" },
        claims: { type: "array", items: { type: "object" } },
        phaseMetadata: { type: "object" }
      },
      required: ["runId", "expectedRevision", "phaseExecutionId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_claim_task_phase",
    coreMethod: "getTaskPlanningPhaseRequest",
    description: "Claim a single-use Core-issued phase lease for task planning and receive compact Claim Gate results.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" }
      },
      required: ["runId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_get_claim_results",
    coreMethod: "getClaimGateResults",
    description: "Read Claim Gate decisions for a run.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" }
      },
      required: ["runId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_submit_tasks",
    coreMethod: "submitTaskProposals",
    description: "Submit structured TaskProposal[] bound to the Core-issued task-planning lease for Task Gate evaluation.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        expectedRevision: { type: "integer" },
        phaseExecutionId: { type: "string" },
        tasks: { type: "array", items: { type: "object" } },
        phaseMetadata: { type: "object" }
      },
      required: ["runId", "expectedRevision", "phaseExecutionId", "tasks"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_get_task_results",
    coreMethod: "getTaskGateResults",
    description: "Read Task Gate decisions for a run.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" }
      },
      required: ["runId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_compile_artifacts",
    coreMethod: "compileArtifacts",
    description: "Run Report Quality Gate and publish report.md, perf-tasks.md, evidence/, and manifest.json outside the diagnosed repository.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        expectedRevision: { type: "integer" },
        outputDirectory: { type: "string" }
      },
      required: ["runId", "expectedRevision"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_get_run",
    coreMethod: "getRun",
    description: "Get current run state, revision, and allowed nextActions.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" }
      },
      required: ["runId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_cancel_run",
    coreMethod: "cancelRun",
    description: "Cancel a diagnostic run and clean up temporary resources.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        expectedRevision: { type: "integer" }
      },
      required: ["runId", "expectedRevision"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_recover_run",
    coreMethod: "recoverRun",
    description: "Recover a paused or interrupted diagnostic run after verifying checkpoint integrity.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        expectedRevision: { type: "integer" },
        capabilities: { type: "object" }
      },
      required: ["runId", "expectedRevision"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_create_retest",
    coreMethod: "createRetest",
    description: "Create a comparable retest run referencing an existing baseline run ID.",
    inputSchema: {
      type: "object",
      properties: {
        baselineRunId: { type: "string" }
      },
      required: ["baselineRunId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_compare_retest",
    coreMethod: "compareRetest",
    description: "Compare a completed retest run against its baseline run under the frozen scenario.",
    inputSchema: {
      type: "object",
      properties: {
        baselineRunId: { type: "string" },
        retestRunId: { type: "string" }
      },
      required: ["baselineRunId", "retestRunId"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  },
  {
    name: "perf_record_violation",
    coreMethod: "recordPolicyViolation",
    description: "Record a read-only policy violation observed or blocked by host hooks during a diagnostic run.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        toolName: { type: "string" },
        category: { type: "string" },
        reason: { type: "string" },
        blocked: { type: "boolean" }
      },
      required: ["runId", "toolName", "category", "reason", "blocked"]
    },
    annotations: { readOnlyHint: true, destructiveHint: false }
  }
] as const;

export const MCP_TOOL_BY_NAME = new Map<string, McpToolDefinition>(MCP_TOOLS.map((tool) => [tool.name, tool]));
