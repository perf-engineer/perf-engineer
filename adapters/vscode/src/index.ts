import { CoreSidecarClient, PerfEngineerAdapter, type HostIntegration, type SidecarLaunchOptions } from "@perf-engineer/adapter-sdk";
import { agentDefinitionManifest } from "@perf-engineer/contracts";

export const vscodeRegistration = {
  /** VS Code 适配层声明命令、结果视图和所需宿主服务。 */
  command: "perfEngineer.diagnose",
  view: "perf-engineer.results",
  agentDefinition: agentDefinitionManifest,
  requiredHostServices: ["workspace.fs.readFile", "window.createWebviewPanel", "progress", "cancellation"]
} as const;

/** VS Code 负责展示和宿主服务接入，Core 仍然是诊断事实源。 */
export function createVsCodeAdapter(host: HostIntegration, sidecar: SidecarLaunchOptions): PerfEngineerAdapter {
  if (host.name !== "vscode") throw new Error("VS Code adapter requires a VS Code host integration");
  return new PerfEngineerAdapter(host, new CoreSidecarClient(sidecar));
}
