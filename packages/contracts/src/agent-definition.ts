/** Agent Definition 是宿主运行 Agent 的“说明书”，不包含任何宿主私有实现。 */
export interface AgentDefinitionManifest {
  definitionVersion: string;
  protocolRange: {
    minimum: string;
    maximum: string;
  };
  requiredCapabilities: string[];
  phases: AgentPhase[];
  outputSchemas: string[];
}

/** 每个阶段限制允许工具和禁止动作，防止源码分析阶段变成自由写代码。 */
export interface AgentPhase {
  id: "source-analysis" | "task-planning";
  objective: string;
  allowedTools: string[];
  prohibitedActions: string[];
  requiredOutput: "SourceAnalysisResult" | "TaskPlanningResult";
}

/** 当前产品只有一个逻辑 Agent，分 source-analysis 和 task-planning 两个阶段运行。 */
export const agentDefinitionManifest: AgentDefinitionManifest = {
  definitionVersion: "2.0.0",
  protocolRange: { minimum: "2.0.0", maximum: "2.0.0" },
  requiredCapabilities: ["agentExecution", "agentPhaseExecution", "toolInvocation", "structuredResults", "controlledSourceRead"],
  phases: [
    {
      id: "source-analysis",
      objective: "Use host-native repository search/read tools to produce repository discovery coverage and map confirmed runtime issues to verifiable source locations.",
      allowedTools: ["repository.search", "repository.read", "perf_get_sop", "perf_get_evidence", "perf_read_anchor", "perf.getIssuePackets"],
      prohibitedActions: ["repository.write", "git", "shell", "dependency.install", "deploy", "patch.apply"],
      requiredOutput: "SourceAnalysisResult"
    },
    {
      id: "task-planning",
      objective: "Create bounded execution or investigation plans from Claim Gate decisions, runtime evidence summaries, and the repository snapshot.",
      allowedTools: ["repository.read", "perf_get_sop", "perf_get_evidence", "perf_read_anchor", "perf.getClaimGateResults"],
      prohibitedActions: ["repository.write", "git", "shell", "dependency.install", "deploy", "patch.apply"],
      requiredOutput: "TaskPlanningResult"
    }
  ],
  outputSchemas: ["source-analysis-result.schema.json", "task-planning-result.schema.json"]
};
