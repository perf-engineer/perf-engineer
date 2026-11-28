import { CoreSidecarClient, PerfEngineerAdapter, type HostIntegration, type SidecarLaunchOptions } from "@perf-engineer/adapter-sdk";
import { agentDefinitionManifest } from "@perf-engineer/contracts";

export const cursorRegistration = {
  /** Cursor 适配层只注册入口和 sidecar 权威，具体诊断仍由 Core 编排。 */
  command: "perf-engineer.diagnose",
  chatMention: "@perf-engineer",
  agentDefinition: agentDefinitionManifest,
  coreAuthority: "sidecar-only"
} as const;

/** Cursor 只映射 UI 与宿主工具，诊断决策仍留在 Core。 */
export function createCursorAdapter(host: HostIntegration, sidecar: SidecarLaunchOptions): PerfEngineerAdapter {
  if (host.name !== "cursor") throw new Error("Cursor adapter requires a Cursor host integration");
  return new PerfEngineerAdapter(host, new CoreSidecarClient(sidecar));
}
