#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { HostCapabilities } from "@perf-engineer/contracts";
import { CoreRuntime, type OperationProgressEvent } from "@perf-engineer/core-app";
import type { GuidanceLock } from "@perf-engineer/guidance";
import { DEFAULT_MAX_MCP_RESPONSE_BYTES } from "./budget.js";
import { createPerfEngineerMcpServer, type PerfEngineerMcpServerHandle } from "./server.js";

const projectRoot = resolve(import.meta.dirname, "../../..");
const dataDirectory = process.env.PERF_ENGINEER_DATA_DIR ?? join(homedir(), ".perf-engineer", "data");
const stateDirectory = process.env.PERF_ENGINEER_STATE_DIR ?? join(homedir(), ".perf-engineer");
const skillRoot = process.env.PERF_ENGINEER_SKILL_ROOT;
const maxResponseBytes = process.env.PERF_ENGINEER_MAX_MCP_RESPONSE_BYTES
  ? Number.parseInt(process.env.PERF_ENGINEER_MAX_MCP_RESPONSE_BYTES, 10)
  : DEFAULT_MAX_MCP_RESPONSE_BYTES;

const guidanceLock = skillRoot
  ? (JSON.parse(await readFile(join(projectRoot, "packages/guidance/guidance.lock.json"), "utf8")) as GuidanceLock)
  : undefined;
const defaultCapabilities = process.env.PERF_ENGINEER_HOST_CAPABILITIES
  ? (JSON.parse(process.env.PERF_ENGINEER_HOST_CAPABILITIES) as Partial<HostCapabilities>)
  : undefined;

let mcpHandle: PerfEngineerMcpServerHandle | undefined;
const runtime = new CoreRuntime({
  dataDirectory,
  stateDirectory,
  ...(skillRoot && guidanceLock ? { skillRoot, guidanceLock } : {}),
  scenarioDefaults: {
    device: { id: "desktop", userAgent: "perf-engineer", mobile: false },
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
    network: { id: "simulated-4g", downloadKbps: 1600, uploadKbps: 750, latencyMs: 150 },
    cpuSlowdownMultiplier: 4,
    cachePolicy: "cold",
    locale: "zh-CN",
    browserVersion: "core-managed",
    lighthouseVersion: "12.6.0"
  },
  onOperationProgress: (event: OperationProgressEvent) => {
    void mcpHandle?.notifyOperationProgress(event);
  }
});

mcpHandle = createPerfEngineerMcpServer({
  runtime,
  maxResponseBytes: Number.isFinite(maxResponseBytes) && maxResponseBytes > 0 ? maxResponseBytes : DEFAULT_MAX_MCP_RESPONSE_BYTES,
  ...(defaultCapabilities ? { defaultCapabilities } : {})
});

const transport = new StdioServerTransport();
await mcpHandle.server.connect(transport);
