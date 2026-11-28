import { CoreSidecarClient, PerfEngineerAdapter, type HostIntegration, type SidecarLaunchOptions } from "@perf-engineer/adapter-sdk";
import { agentDefinitionManifest } from "@perf-engineer/contracts";

export const codexRegistration = {
  /** Codex 通过 @perf-engineer 入口触发诊断，源码 phase 交给宿主 Agent Runtime。 */
  mention: "@perf-engineer",
  agentDefinition: agentDefinitionManifest,
  toolPolicy: {
    repository: "read-only",
    prohibited: ["repository.write", "git", "shell", "dependency.install", "deploy", "patch.apply"]
  }
} as const;

/** 绑定统一 Agent 定义到 Codex，但不复制 Core 诊断逻辑。 */
export function createCodexAdapter(host: HostIntegration, sidecar: SidecarLaunchOptions): PerfEngineerAdapter {
  if (host.name !== "codex") throw new Error("Codex adapter requires a Codex host integration");
  return new PerfEngineerAdapter(host, new CoreSidecarClient(sidecar));
}
