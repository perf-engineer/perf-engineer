import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { HostCapabilities } from "../../contracts/src/index.js";
import type { GuidanceLock } from "../../guidance/src/index.js";
import { DEFAULT_MAX_MCP_RESPONSE_BYTES, createPerfEngineerMcpServer, type PerfEngineerMcpServerHandle } from "../../mcp-server/src/index.js";
import { CoreRuntime, type OperationProgressEvent } from "../../../apps/perf-engineer-core/src/runtime.js";
import { SUPPORTED_CLIENTS, installForClient, isSupportedClient } from "./installer.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function printHelp(): void {
  process.stdout.write(`@perf-engineer/web — Web 首屏性能只读诊断与施工单工具

用法:
  npx -y @perf-engineer/web                       启动 Stdio MCP 服务（供 AI 客户端连接）
  npx -y @perf-engineer/web install <client>      一键安装到指定 AI 客户端（默认用户全局，不修改当前仓库）

支持的客户端 (<client>):
  ${SUPPORTED_CLIENTS.join(" | ")}

install 可选参数:
  --project       安装到当前项目目录（写入仓库内隐藏配置目录，适用于团队共享）
  --dir <path>    指定目标项目目录（配合 --project）或 Antigravity 插件目录
  --global        安装到用户全局目录（已是默认行为，保留用于兼容）
  --dry-run       仅预览将写入的文件和后续步骤，不实际写盘

其他参数:
  -v, --version   显示版本号
  -h, --help      显示帮助
`);
}

function parseInstallFlags(args: string[]): { targetDir?: string; project: boolean; global: boolean; dryRun: boolean } {
  let targetDir: string | undefined;
  let project = false;
  let global = false;
  let dryRun = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--project") {
      project = true;
    } else if (arg === "--global") {
      global = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--dir") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--dir 需要传入目录路径");
      }
      targetDir = resolve(next);
      i += 1;
    } else if (arg.startsWith("--dir=")) {
      const value = arg.slice("--dir=".length);
      if (!value) throw new Error("--dir= 不能为空");
      targetDir = resolve(value);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return { ...(targetDir ? { targetDir } : {}), project, global, dryRun };
}

async function resolveGuidanceLock(): Promise<GuidanceLock | undefined> {
  const candidates = [
    join(packageRoot, "playbooks", "guidance.lock.json"),
    join(packageRoot, "..", "guidance", "guidance.lock.json")
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return JSON.parse(await readFile(candidate, "utf8")) as GuidanceLock;
    }
  }
  return undefined;
}

async function startMcpServer(): Promise<void> {
  const dataDirectory = process.env.PERF_ENGINEER_DATA_DIR ?? join(homedir(), ".perf-engineer", "data");
  const stateDirectory = process.env.PERF_ENGINEER_STATE_DIR ?? join(homedir(), ".perf-engineer");
  const skillRoot = process.env.PERF_ENGINEER_SKILL_ROOT;
  const maxResponseBytes = process.env.PERF_ENGINEER_MAX_MCP_RESPONSE_BYTES
    ? Number.parseInt(process.env.PERF_ENGINEER_MAX_MCP_RESPONSE_BYTES, 10)
    : DEFAULT_MAX_MCP_RESPONSE_BYTES;

  const guidanceLock = skillRoot ? await resolveGuidanceLock() : undefined;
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
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "serve" || cmd === "mcp") {
    await startMcpServer();
    return;
  }

  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "-v" || cmd === "--version") {
    const pkg = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { version?: string };
    process.stdout.write(`@perf-engineer/web v${pkg.version ?? "0.1.0"}\n`);
    return;
  }

  if (cmd === "install") {
    const clientArg = args[1];
    if (!clientArg || !isSupportedClient(clientArg)) {
      process.stderr.write(`请指定支持的客户端：${SUPPORTED_CLIENTS.join(" | ")}\n`);
      printHelp();
      process.exitCode = 1;
      return;
    }
    try {
      const options = parseInstallFlags(args.slice(2));
      const result = await installForClient(clientArg, options);
      const prefix = result.dryRun ? "[dry-run 预览] " : "";
      const scopeLabel = result.scope === "project" ? "项目级" : "用户全局";
      process.stdout.write(`${prefix}已完成 ${result.client} ${scopeLabel}安装（目录：${result.targetRoot}）\n\n写入文件：\n`);
      for (const file of result.writtenFiles) {
        process.stdout.write(`  - ${file}\n`);
      }
      process.stdout.write(`\n下一步：\n`);
      for (const step of result.nextSteps) {
        process.stdout.write(`  ${step}\n`);
      }
    } catch (error) {
      process.stderr.write(`安装失败：${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
    return;
  }

  process.stderr.write(`未知命令：${cmd}\n\n`);
  printHelp();
  process.exitCode = 1;
}

await main();
