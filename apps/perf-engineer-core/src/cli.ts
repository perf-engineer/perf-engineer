#!/usr/bin/env node
/** Core sidecar CLI 入口：加载锁定 guidance、创建 Runtime，并启动 JSON-RPC 服务。 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { GuidanceLock } from "@perf-engineer/guidance";
import { serveJsonRpc } from "./json-rpc.js";
import { CoreRuntime } from "./runtime.js";

const projectRoot = resolve(import.meta.dirname, "../../..");
const dataDirectory = process.env.PERF_ENGINEER_DATA_DIR ?? join(process.cwd(), ".perf-engineer");
const skillRoot = process.env.PERF_ENGINEER_SKILL_ROOT;
const guidanceLock = skillRoot
  ? (JSON.parse(await readFile(join(projectRoot, "packages/guidance/guidance.lock.json"), "utf8")) as GuidanceLock)
  : undefined;

const runtime = new CoreRuntime({
  dataDirectory,
  ...(skillRoot && guidanceLock ? { skillRoot, guidanceLock } : {}),
  scenarioDefaults: {
    device: { id: "desktop", userAgent: "perf-engineer", mobile: false },
    viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
    network: { id: "simulated-4g", downloadKbps: 1600, uploadKbps: 750, latencyMs: 150 },
    cpuSlowdownMultiplier: 4,
    cachePolicy: "cold",
    locale: "zh-CN",
    browserVersion: "host-provided",
    lighthouseVersion: "host-provided"
  }
});
await serveJsonRpc(runtime);
