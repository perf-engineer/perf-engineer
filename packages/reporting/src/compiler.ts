import type {
  AgentPhaseMetadata,
  DiagnosticCompletion,
  HostCapabilities,
  McpClientInfo,
  PolicyViolation,
  ReadOnlyProtectionLevel,
  RunMode,
  ScenarioDefinition
} from "@perf-engineer/contracts";
import { resolveReadOnlyProtectionLevel } from "@perf-engineer/contracts";
import type { ClaimGateDecision, SourceAnalysisResult, SourceClaim } from "@perf-engineer/attribution";
import type { DiagnosticAuditSummary, MeasurementAggregate } from "@perf-engineer/browser";
import type { RuntimeIssue } from "@perf-engineer/evidence";
import type { TaskGateDecision, TaskProposal } from "@perf-engineer/planning";

/** 重要 issue 的交付状态：能施工、只能调查、或证据不足。 */
export type ImportantIssueDisposition = "execution-ready" | "investigation-required" | "incomplete-evidence";

export interface EvidenceIndexItem {
  evidenceId: string;
  type: string;
  artifactPath: string;
  summary?: string;
}

export interface RuntimeEvidenceSummary {
  evidenceId: string;
  issueId?: string;
  category: "metric" | "request" | "render-blocking" | "lcp" | "static-delivery" | "main-thread";
  target: string;
  summary: string;
  facts: string[];
}

export interface PublishedEvidenceFiles {
  summaryPath: string;
  networkPath: string;
  diagnosticsPath: string;
  screenshotPath?: string;
}

export interface ReportInput {
  /** ReportInput 汇总一个诊断 run 的所有可发布材料，compiler 不再读取外部状态。 */
  runId: string;
  createdAt: string;
  repositoryPath?: string;
  scenario: ScenarioDefinition;
  capabilities: HostCapabilities;
  guidance: { provider: string; version: string; integrityDigest: string };
  aggregate: MeasurementAggregate;
  diagnostics?: DiagnosticAuditSummary[];
  evidenceFiles?: PublishedEvidenceFiles;
  evidenceIndex: EvidenceIndexItem[];
  runtimeEvidence: RuntimeEvidenceSummary[];
  sourceAnalysis: SourceAnalysisResult | undefined;
  phaseMetadata: AgentPhaseMetadata[];
  diagnosticCompletion: DiagnosticCompletion;
  issues: RuntimeIssue[];
  claims: SourceClaim[];
  claimDecisions: ClaimGateDecision[];
  tasks: TaskProposal[];
  taskDecisions: TaskGateDecision[];
  issueDispositions?: Array<{ issueId: string; disposition: ImportantIssueDisposition; reasons: string[] }>;
  completionDowngradeReasons?: string[];
  runMode?: RunMode;
  clientInfo?: McpClientInfo;
  readOnlyProtectionLevel?: ReadOnlyProtectionLevel;
  policyViolations?: PolicyViolation[];
  limitations: string[];
}

export interface CompiledArtifacts {
  /** report 给人看（去黑话、分线上/本地）；taskSheet 人机双可读（顶部 YAML 校验头 + 结构化任务卡）。 */
  report: string;
  taskSheet: string;
}

/** 编译阶段只接受已经过 Gate 过滤的数据，不在这里编造新的源码结论。 */
export function compileArtifacts(input: ReportInput): CompiledArtifacts {
  const acceptedTasks = sortTasksForExecution(
    input.tasks.filter((task) => input.taskDecisions.some((decision) => decision.taskId === task.taskId && decision.status === "accepted"))
  );
  return {
    report: compileReport(input, acceptedTasks),
    taskSheet: compileTaskSheet(input, acceptedTasks)
  };
}

function compileReport(input: ReportInput, acceptedTasks: TaskProposal[]): string {
  const repoPath = input.repositoryPath ?? input.sourceAnalysis?.coverage.repositoryRoot ?? "未提供";
  const parity = input.sourceAnalysis?.versionParity;
  const deviceLabel = input.scenario.device.mobile ? "移动端" : "桌面端";
  const dateLabel = input.createdAt.slice(0, 10);
  const sampleDesc = input.aggregate.stabilityVerified
    ? `实测 ${input.aggregate.sampleCount} 次取中位数`
    : input.aggregate.sampleCount >= 3
      ? `实测 ${input.aggregate.sampleCount} 次取中位数（样本波动较大，稳定性未验证）`
      : `单次/少量测量（${input.aggregate.sampleCount} 次，稳定性未验证）`;
  const varianceLine = input.aggregate.highVarianceMetrics?.length
    ? `\n- **波动提醒**：⚠️ 多次采样存在较大波动（${input.aggregate.highVarianceMetrics.map((m) => `${m.metric} 区间 ${formatMetricValue(m.metric, m.min)}–${formatMetricValue(m.metric, m.max)}`).join("、")}），复测时建议保持相同网络环境并关注区间变化。`
    : "";

  const parityLine = parity?.status === "mismatch"
    ? `- **版本提醒**：⚠️ **线上运行版本与本地代码仓库不一致**（${parity.summary}）。下面把“线上问题”和“本地代码问题”分开列出。`
    : parity?.status === "matched"
      ? `- **版本一致性**：✅ 线上产物与本地仓库一致（${parity.summary}）。`
      : `- **版本一致性**：尚未核验线上与本地构建哈希是否一致。`;

  // 一、一句话结论 + 核心原因 + 人话实测表
  const metricsMap = new Map(input.aggregate.metrics.map((m) => [m.metric, m]));
  const headline = input.sourceAnalysis?.executiveSummary?.headline ?? buildDefaultHeadline(metricsMap);
  const coreReasons = input.sourceAnalysis?.executiveSummary?.coreReasons?.length
    ? input.sourceAnalysis.executiveSummary.coreReasons
    : buildDefaultCoreReasons(input);
  const speedRows = buildHumanSpeedTable(metricsMap);

  // 二、线上分析（已部署版本）
  const liveClaims = input.claims.filter((c) => !c.scope || c.scope === "live-runtime" || c.scope === "both");
  const liveSection = buildLiveSection(input, liveClaims, acceptedTasks);

  // 三、代码分析（本地仓库当前源码）
  const localClaims = input.claims.filter((c) => c.scope === "local-source" || c.scope === "both");
  const localSection = buildLocalSection(input, localClaims, acceptedTasks);

  // 四、本次不建议动的地方
  const notRecommendedItems = input.sourceAnalysis?.notRecommended?.length
    ? input.sourceAnalysis.notRecommended
    : (input.sourceAnalysis?.coverage.searchedButRejected ?? []).map((item) => ({ item: `\`${item.path}\``, reason: item.reason }));
  const notRecommendedSection = notRecommendedItems.length > 0
    ? notRecommendedItems.map((entry) => `- **${entry.item}**：${entry.reason}`).join("\n")
    : "- 暂无额外排除项；请严格按施工单范围改动，避免无关重构。";

  // 可选：首屏 SOP 逐项排查覆盖表（查过什么、发现问题还是确认健康 + 解决方向，一目了然）
  const sopChecklist = input.sourceAnalysis?.sopChecklist ?? [];
  const sopChecklistBlock = sopChecklist.length > 0
    ? `\n### 首屏 SOP 逐项排查覆盖\n\n| 排查维度 | 结论 | 排查现状 | 解决方向 |\n| --- | --- | --- | --- |\n${sopChecklist.map((item) => `| ${item.dimension} | ${sopStatusLabel(item.status)} | ${item.summary} | ${resolveSopRecommendation(item, input, acceptedTasks)} |`).join("\n")}\n`
    : "";

  // 五、建议推进顺序与复测目标（面向人阅读，不暴露内部蛇形任务变量名）
  const orderSteps = acceptedTasks.length > 0
    ? acceptedTasks.map((task, idx) => `${idx + 1}. **【${taskScopeLabel(task)}｜${task.priority}】${task.title}**`).join("\n")
    : "1. 当前没有通过门禁的可执行任务，请先按上方调查线索核实线上与本地环境后重跑诊断。";

  // 附录：保留完整机器审计追溯信息，折叠收拢不喧宾夺主
  const appendix = compileAuditAppendix(input);

  return `# 性能诊断报告

- **测试地址**：\`${input.scenario.requestedUrl}\`
- **对应代码仓库**：\`${repoPath}\`
- **测试条件**：${deviceLabel}模拟 ${input.scenario.network.id} 网络，${sampleDesc}（${dateLabel}）${varianceLine}
${parityLine}

---

## 一、一句话结论

${headline}

${coreReasons.length > 0 ? `核心原因：\n${coreReasons.map((r, i) => `${i + 1}. ${r}`).join("\n")}` : ""}

### 当前实测速度（${input.aggregate.representative === "median" ? `${input.aggregate.sampleCount} 次中位数` : "单次实测"}）

| 用户体验指标 | 现在耗时/得分 | 合格线 | 结论 |
| --- | ---: | ---: | --- |
${speedRows}

---

## 二、线上分析（当前已部署版本的问题）

> 以下问题来自对 \`${input.scenario.requestedUrl}\` 的真实浏览器测速。

${liveSection}

---

## 三、代码分析（本地仓库当前源码的问题）

> 以下问题来自直接检查 \`${repoPath}\` 当前代码。即使立刻发版，这些问题依然存在。

${localSection}

---

## 四、本次不建议动的地方

${notRecommendedSection}
${sopChecklistBlock}
---

## 五、建议推进顺序与复测目标

${orderSteps}

全部完成后，用 Perf Engineer 对同一页面发起一次同场景复测，验证是否达到：**综合性能分 ≥ 85、FCP ≤ 1.8 秒、LCP ≤ 2.5 秒、Speed Index ≤ 3.4 秒、TBT ≤ 200 毫秒、CLS ≤ 0.10**。

> 注：本次诊断全程只读代码，未做任何源码修改，也不代表性能已经改善。详细原始数据与审计记录见下方附录及 \`manifest.json\`。

---

${appendix}
`;
}

function compileTaskSheet(input: ReportInput, acceptedTasks: TaskProposal[]): string {
  const repoPath = input.repositoryPath ?? input.sourceAnalysis?.coverage.repositoryRoot ?? "unknown";
  const parityStatus = input.sourceAnalysis?.versionParity?.status ?? "unknown";
  const executionOrder = acceptedTasks.map((t) => t.taskId);
  const downgradeReasons = input.completionDowngradeReasons ?? deriveCompletionDowngradeReasons(input);

  const taskCards = acceptedTasks.length > 0
    ? acceptedTasks.map((task) => compileTaskCard(task, input)).join("\n\n---\n\n")
    : "## 暂无通过门禁的施工任务\n\n当前没有任务满足证据与安全边界要求，请先根据诊断报告补齐缺失证据或核实部署环境。";

  return `# 性能优化施工单

> 给执行者（AI Agent 或开发者）：严格按下方顺序执行，**只修改每个任务「允许修改的文件」列出的文件**，不要顺手重构无关代码。每完成一项，运行对应的「验收方式」并记录结果。

\`\`\`yaml
# 机器校验头（执行前请核对，防止基于过期代码施工）
baseline_run_id: ${input.runId}
scenario_version: ${input.scenario.scenarioVersion}
diagnostic_completion: ${input.diagnosticCompletion}
target_url: ${input.scenario.requestedUrl}
repository: ${repoPath}
live_local_parity: ${parityStatus}
execution_order: [${executionOrder.join(", ")}]
\`\`\`

${formatTaskSheetStatusNotice(input, downgradeReasons)}
---

${taskCards}

---

## 统一低成本检查（每个任务完成后）

- [ ] 核对 \`git diff\`，确认没有改动任务范围外的文件或业务逻辑。
- [ ] 运行任务指定的低成本校验（类型检查 / 构建 / 截图 / \`curl -I\` 响应头），如实记录未运行项。
- [ ] 不把构建通过当作性能改善证明；单个任务不需要重跑 Lighthouse。

## 整批完成后复测

全部相关 P0/P1 任务完成并部署后，使用基线运行 \`${input.runId}\` 发起一次同场景可比复测，验证核心指标是否达标。
`;
}

function compileTaskCard(task: TaskProposal, input: ReportInput): string {
  const scopeTag = taskScopeLabel(task);
  const isOpsOrDeploy = task.kind === "ops-action" || task.kind === "deploy-action";
  const claimLines = new Map<string, string>();
  for (const claim of input.claims) {
    for (const loc of claim.locations) {
      claimLines.set(loc.path, `第 ${loc.startLine}–${loc.endLine} 行`);
    }
  }

  const allowedSection = isOpsOrDeploy
    ? (task.referenceFiles?.length
      ? `- **参考配置（只读参考，勿盲改）**：\n${task.referenceFiles.map((f) => `  - \`${f}\``).join("\n")}`
      : "- **参考配置**：无（不直接修改业务仓库代码）")
    : (task.allowedFiles.length > 0
      ? `- **允许修改的文件**：\n${task.allowedFiles.map((f) => `  - \`${f.path}\`（指纹：\`sha256:${f.digest.slice(0, 12)}...\`${claimLines.get(f.path) ? `，${claimLines.get(f.path)}` : ""}）`).join("\n")}`
      : "- **允许修改的文件**：无（仅调查，不得改代码）");

  const prohibitedSection = task.prohibitedFiles.length > 0 || task.preserveBehaviors.length > 0
    ? [
        ...task.prohibitedFiles.map((f) => `  - 不要修改 \`${f}\``),
        ...task.preserveBehaviors.map((b) => `  - 必须保留：${b}`)
      ].join("\n")
    : "  - 不要改动无关业务逻辑、接口字段和路由结构";

  const changesSection = task.requiredChanges.length > 0
    ? task.requiredChanges.map((c) => `  - [ ] ${c.action ? `**${c.action}**：` : ""}${c.description}`).join("\n")
    : "  - [ ] 仅做核查与记录，不得修改源码。";

  const acceptanceSection = task.acceptanceChecks.length > 0
    ? task.acceptanceChecks.map((c) => `  - [ ] [${c.kind}] ${c.description}`).join("\n")
    : "  - [ ] 记录核查结果。";

  const stopSection = task.stopConditions.length > 0
    ? task.stopConditions.join("；")
    : "若目标文件指纹已变化或证据不足，立即停止并上报。";

  const rollbackSection = task.rollbackGuidance.length > 0
    ? task.rollbackGuidance.join("；")
    : "仅回滚本任务涉及的文件改动。";

  const problemLine = task.problemSummary
    ?? (task.currentCodeFacts.length > 0 ? task.currentCodeFacts.join(" ") : task.priorityRationale);

  return `## ${task.taskId}（${scopeTag}｜${task.priority}）：${task.title}

- **解决什么问题**：${problemLine}
- **关联元数据**：Kind: ${task.kind} | 问题: ${task.issueIds.join(", ") || "local-source"} | 主张: ${task.claimIds.join(", ") || "none"} | 证据: ${task.evidenceIds.join(", ") || "none"} | 快照: \`${task.repositorySnapshotId}\`
${allowedSection}
- **禁止触碰与必须保留**：
${prohibitedSection}
- **具体怎么改**：
${changesSection}
- **验收方式（低成本，不需重跑 Lighthouse）**：
${acceptanceSection}
- **何时停止**：${stopSection}
- **回滚方式**：${rollbackSection}`;
}

function buildDefaultHeadline(metrics: Map<string, MeasurementAggregate["metrics"][number]>): string {
  const score = metrics.get("performanceScore")?.representative;
  const fcp = metrics.get("fcpMs")?.representative;
  const lcp = metrics.get("lcpMs")?.representative;
  const si = metrics.get("speedIndexMs")?.representative;
  const parts: string[] = [];
  if (score !== undefined) parts.push(`综合性能分 **${Math.round(score)} / 100**`);
  if (fcp !== undefined) parts.push(`用户需等 **${formatSeconds(fcp)}** 才看到第一点内容`);
  if (lcp !== undefined) parts.push(`**${formatSeconds(lcp)}** 才看到主内容`);
  if (si !== undefined) parts.push(`**${formatSeconds(si)}** 整屏视觉才稳定`);
  return parts.length > 0
    ? `当前页面实测：${parts.join("，")}。`
    : "已完成冻结场景下的基线性能采集，核心指标见下表。";
}

function buildDefaultCoreReasons(input: ReportInput): string[] {
  const reasons: string[] = [];
  for (const diag of (input.diagnostics ?? []).slice(0, 3)) {
    const impact = MEASURED_COST_AUDIT_IDS.has(diag.auditId) ? formatDiagnosticImpact(diag) : formatDiagnosticSavings(diag);
    reasons.push(`**${translateAuditTitle(diag.auditId, diag.title)}**${impact ? `（${impact}）` : ""}`);
  }
  if (reasons.length === 0) {
    for (const claim of input.claims.slice(0, 3)) {
      reasons.push(claim.title ? `**${claim.title}**：${claim.statement}` : claim.statement);
    }
  }
  return reasons;
}

function buildHumanSpeedTable(metrics: Map<string, MeasurementAggregate["metrics"][number]>): string {
  const rows: string[] = [];
  const score = metrics.get("performanceScore");
  if (score) {
    const val = Math.round(score.representative);
    rows.push(`| 综合性能分 | ${val} 分 | ≥ 85 分 | ${val >= 85 ? "✅ 达标" : val >= 70 ? "⚠️ 接近" : "❌ 偏低"} |`);
  }
  const fcp = metrics.get("fcpMs");
  if (fcp) {
    rows.push(`| 看到第一点内容（FCP） | ${formatSeconds(fcp.representative)} | ≤ 1.8 秒 | ${fcp.representative <= 1800 ? "✅ 正常" : fcp.representative <= 2500 ? "⚠️ 偏慢" : "❌ 太慢"} |`);
  }
  const lcp = metrics.get("lcpMs");
  if (lcp) {
    rows.push(`| 主内容显示出来（LCP） | ${formatSeconds(lcp.representative)} | ≤ 2.5 秒 | ${lcp.representative <= 2500 ? "✅ 正常" : lcp.representative <= 4000 ? "⚠️ 偏慢" : "❌ 太慢"} |`);
  }
  const si = metrics.get("speedIndexMs");
  if (si) {
    rows.push(`| 页面视觉完整呈现（Speed Index） | ${formatSeconds(si.representative)} | ≤ 3.4 秒 | ${si.representative <= 3400 ? "✅ 正常" : si.representative <= 5800 ? "⚠️ 偏慢" : "❌ 严重卡顿"} |`);
  }
  const tbt = metrics.get("tbtMs");
  if (tbt) {
    rows.push(`| 页面点击卡顿（TBT） | ${Math.round(tbt.representative)} 毫秒 | ≤ 200 毫秒 | ${tbt.representative <= 200 ? "✅ 正常" : tbt.representative <= 600 ? "⚠️ 偏高" : "❌ 卡顿"} |`);
  }
  const cls = metrics.get("cls");
  if (cls) {
    rows.push(`| 画面乱跳（CLS） | ${cls.representative.toFixed(2)} | ≤ 0.10 | ${cls.representative <= 0.1 ? "✅ 正常" : cls.representative <= 0.25 ? "⚠️ 轻微抖动" : "❌ 明显抖动"} |`);
  }
  return rows.join("\n") || "| 暂无指标 | - | - | - |";
}

function buildLiveSection(input: ReportInput, liveClaims: SourceClaim[], acceptedTasks: TaskProposal[]): string {
  const blocks: string[] = [];
  if (liveClaims.length > 0) {
    liveClaims.forEach((claim, idx) => {
      const relatedTask = acceptedTasks.find((t) => t.claimIds.includes(claim.claimId));
      const taskOrder = relatedTask ? acceptedTasks.indexOf(relatedTask) + 1 : 0;
      const issue = input.issues.find((i) => i.issueId === claim.issueId);
      const sev = issue?.severity ?? relatedTask?.priority ?? "P1";
      const title = claim.title ?? claim.statement;
      blocks.push([
        `### 【线上-${idx + 1}】${title}（${sev}）`,
        `- **现象**：${claim.phenomenon ?? claim.statement}`,
        ...(claim.estimatedImpact ? [`- **预计收益**：${claim.estimatedImpact}`] : []),
        `- **原因**：${claim.whyThisFile ?? claim.statement}`,
        `- **解法**：${claim.recommendedFix ?? (relatedTask ? `${relatedTask.title}` : "见下方施工单")}${relatedTask ? `（见施工单第 ${taskOrder} 项）` : ""}`
      ].join("\n"));
    });
  } else if (input.issues.length > 0) {
    input.issues.forEach((issue, idx) => {
      const analysis = input.sourceAnalysis?.issueAnalyses.find((a) => a.issueId === issue.issueId);
      const obs = issue.observations[0];
      blocks.push([
        `### 【线上-${idx + 1}】${issue.category} 超出阈值（${issue.severity}）`,
        `- **现象**：实测 ${obs ? formatMetricValue(obs.metric, obs.observedValue) : "超标"}（参考阈值 ${obs?.threshold ?? "未知"}）。`,
        `- **分析**：${analysis?.summary ?? "尚未定位到具体源码或部署根因。"}`
      ].join("\n"));
    });
  }

  // LCP 元素拆解人话说明
  const lcpIssue = input.issues.find((i) => i.causalEvidence?.lcp);
  if (lcpIssue?.causalEvidence?.lcp) {
    const lcp = lcpIssue.causalEvidence.lcp;
    const elem = lcp.element?.description || lcp.element?.selector || "未识别";
    const selectorSuffix = lcp.element?.selector && lcp.element.selector !== elem
      ? `（选择器 \`${lcp.element.selector}\`）`
      : "";
    const parts = [
      lcp.serverResponseMs !== undefined ? `服务端响应 ${Math.round(lcp.serverResponseMs)}ms` : null,
      lcp.resourceLoadDelayMs !== undefined ? `资源发现延迟 ${Math.round(lcp.resourceLoadDelayMs)}ms` : null,
      lcp.resourceLoadDurationMs !== undefined ? `资源下载 ${Math.round(lcp.resourceLoadDurationMs)}ms` : null,
      lcp.elementRenderDelayMs !== undefined ? `元素渲染延迟 ${Math.round(lcp.elementRenderDelayMs)}ms` : null
    ].filter(Boolean);
    blocks.push(`> **首屏最大内容（LCP）拆解**：页面最大元素为 \`${elem}\`${selectorSuffix}；阶段耗时：${parts.join(" / ") || "暂无完整拆解"}。`);
  }

  // Lighthouse 实测瓶颈清单（给出具体现状与阻塞原因，避免只列文件名和“-”）
  const diagnostics = input.diagnostics ?? [];
  if (diagnostics.length > 0) {
    const diagRows = diagnostics.map((diag) => {
      const statusReason = describeDiagnosticStatus(diag);
      const savings = formatDiagnosticImpact(diag);
      const topTargets = diag.items
        .map((item) => item.url ? shortAssetName(basename(item.url)) : item.label)
        .filter(Boolean)
        .slice(0, 3)
        .join("、") || "-";
      return `| ${translateAuditTitle(diag.auditId, diag.title)} | ${statusReason} | ${savings} | ${topTargets} |`;
    }).join("\n");
    blocks.push(`#### 线上浏览器实测瓶颈明细\n\n| 瓶颈项 | 现状与阻塞原因 | 预计可省 / 实测规模 | 涉及主要资源 |\n| --- | --- | --- | --- |\n${diagRows}`);
  }

  return blocks.join("\n\n") || "本次线上实测未发现显著超出参考阈值的性能瓶颈。";
}

function buildLocalSection(input: ReportInput, localClaims: SourceClaim[], acceptedTasks: TaskProposal[]): string {
  if (localClaims.length === 0) {
    const unknowns = input.sourceAnalysis?.unknowns ?? [];
    if (unknowns.length > 0) {
      return `本次未形成独立的本地代码修改结论，待确认项：\n${unknowns.map((u) => `- ${u.reason}`).join("\n")}`;
    }
    return "本次源码分析未发现独立于线上问题的本地仓库瓶颈。";
  }
  return localClaims.map((claim, idx) => {
    const relatedTask = acceptedTasks.find((t) => t.claimIds.includes(claim.claimId));
    const taskOrder = relatedTask ? acceptedTasks.indexOf(relatedTask) + 1 : 0;
    const sev = relatedTask?.priority ?? (claim.confidence === "high" ? "P0" : "P1");
    const locations = claim.locations.map((loc) => `\`${loc.path}:${loc.startLine}-${loc.endLine}\``).join("、");
    return [
      `### 【本地-${idx + 1}】${claim.title ?? claim.statement}（${sev}）`,
      `- **位置**：${locations}`,
      `- **问题**：${claim.phenomenon ?? claim.statement}`,
      ...(claim.estimatedImpact ? [`- **预计收益**：${claim.estimatedImpact}`] : []),
      `- **解法**：${claim.recommendedFix ?? (relatedTask ? relatedTask.title : "见施工单")}${relatedTask ? `（见施工单第 ${taskOrder} 项）` : ""}`
    ].join("\n");
  }).join("\n\n");
}

function compileAuditAppendix(input: ReportInput): string {
  const protectionLevel = input.readOnlyProtectionLevel ?? resolveReadOnlyProtectionLevel(input.capabilities);
  const clientInfo = input.clientInfo ?? input.capabilities.clientInfo;
  const clientLabel = clientInfo ? `${clientInfo.name}${clientInfo.version ? ` (${clientInfo.version})` : ""}` : `${input.capabilities.hostName}${input.capabilities.hostVersion ? ` (${input.capabilities.hostVersion})` : ""}`;
  const violations = input.policyViolations ?? input.phaseMetadata.flatMap((phase) => phase.policyViolations ?? []);
  const downgradeReasons = input.completionDowngradeReasons ?? deriveCompletionDowngradeReasons(input);
  const phaseRows = input.phaseMetadata
    .map((phase) => `| ${phase.phaseId} | ${phase.status} | ${phase.bridgeMode ?? "unknown"} | ${phase.leaseVerified ? "verified" : "unverified"} | ${phase.readOnlyProtectionLevel ?? "unknown"} | ${phase.hostName} | ${phase.agentDefinitionVersion} | ${phase.phaseExecutionId} |`)
    .join("\n");
  const violationRows = violations
    .map((v) => `| ${v.timestamp} | ${v.toolName} | ${v.category} | ${v.blocked ? "blocked" : "observed"} | ${v.reason} |`)
    .join("\n");
  const evidenceFilesSection = input.evidenceFiles
    ? [
        `- 聚合指标：\`${input.evidenceFiles.summaryPath}\``,
        `- 网络请求：\`${input.evidenceFiles.networkPath}\``,
        `- 瓶颈诊断：\`${input.evidenceFiles.diagnosticsPath}\``,
        ...(input.evidenceFiles.screenshotPath ? [`- 首屏截图：\`${input.evidenceFiles.screenshotPath}\``] : [])
      ].join("\n")
    : "- 未导出额外 evidence 文件。";

  return `<details>
<summary>附录：诊断审计与追溯信息（供复核与自动化门禁使用）</summary>

- Completion: ${input.diagnosticCompletion}
- Run mode: ${input.runMode ?? "production"}
- Run ID: ${input.runId}
- Scenario version: ${input.scenario.scenarioVersion}
- Host client: ${clientLabel}
- Read-only protection level: ${protectionLevel}
- Total policy violations recorded: ${violations.length} (${violations.filter((v) => v.blocked).length} blocked)
- Guidance provider: ${input.guidance.provider} @ ${input.guidance.version} (${input.guidance.integrityDigest})
- Downgrade reasons: ${downgradeReasons.join("; ") || "None"}

### 证据文件
${evidenceFilesSection}

### Host Agent Phases
| Phase | Status | Bridge Mode | Lease | Protection Level | Host | Agent Definition | Execution |
| --- | --- | --- | --- | --- | --- | --- | --- |
${phaseRows || "| - | - | - | - | - | - | - | None |"}

### Policy Violations
| Timestamp | Tool | Category | Action | Reason |
| --- | --- | --- | --- | --- |
${violationRows || "| - | - | - | - | No policy violations recorded. |"}

</details>`;
}

function sortTasksForExecution(tasks: TaskProposal[]): TaskProposal[] {
  const kindRank: Record<TaskProposal["kind"], number> = {
    "code-execution": 1,
    execution: 1,
    "ops-action": 2,
    "deploy-action": 3,
    investigation: 4
  };
  return [...tasks].sort((a, b) => {
    const orderA = a.executionOrder ?? Number.MAX_SAFE_INTEGER;
    const orderB = b.executionOrder ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return (kindRank[a.kind] - kindRank[b.kind]) || a.priority.localeCompare(b.priority) || a.taskId.localeCompare(b.taskId);
  });
}

function taskScopeLabel(task: TaskProposal): string {
  if (task.scope === "local-code" || task.kind === "code-execution" || task.kind === "execution") return "本地代码";
  if (task.scope === "live-ops" || task.kind === "ops-action") return "线上运维";
  if (task.scope === "live-deploy" || task.kind === "deploy-action") return "线上发版";
  return "需确认";
}

function sopStatusLabel(status: "finding" | "healthy" | "not-applicable" | "needs-verification"): string {
  if (status === "finding") return "⚠️ 发现问题";
  if (status === "healthy") return "✅ 已查健康";
  if (status === "not-applicable") return "➖ 不适用";
  return "🔎 待核实";
}

function resolveSopRecommendation(
  item: NonNullable<NonNullable<ReportInput["sourceAnalysis"]>["sopChecklist"]>[number],
  input: ReportInput,
  acceptedTasks: TaskProposal[]
): string {
  if (item.recommendation?.trim()) return item.recommendation.trim();
  if (item.relatedClaimIds?.length) {
    const matchedTask = acceptedTasks.find((t) => t.claimIds.some((cid) => item.relatedClaimIds!.includes(cid)));
    if (matchedTask) return matchedTask.title;
    const matchedClaim = input.claims.find((c) => item.relatedClaimIds!.includes(c.claimId));
    if (matchedClaim?.recommendedFix) return matchedClaim.recommendedFix;
  }
  if (item.status === "healthy" || item.status === "not-applicable") return "保持现状，暂无需改动";
  return "见上方对应问题分析与施工单";
}

function describeDiagnosticStatus(diag: DiagnosticAuditSummary): string {
  const count = diag.items.length;
  const totalBytes = diag.items.reduce((sum, i) => sum + (i.totalBytes ?? 0), 0);
  const sumDurationMs = diag.items.reduce((sum, i) => sum + (i.wastedMs ?? i.durationMs ?? i.blockingTimeMs ?? 0), 0);
  const totalKbText = totalBytes > 0 ? `${Math.round(totalBytes / 1024)} KB` : "";
  const durText = sumDurationMs > 0 ? formatMsHuman(sumDurationMs) : (diag.numericValue ? formatMsHuman(diag.numericValue) : "");

  switch (diag.auditId) {
    case "server-response-time":
      return `主文档服务端首字节响应（TTFB）偏慢${diag.numericValue ? `（约 ${formatMsHuman(diag.numericValue)}）` : ""}，直接推迟所有后续资源发现与绘制`;
    case "redirects":
      return `入口页面存在多次 HTTP 重定向，白白增加额外网络往返耗时`;
    case "lcp-discovery-insight":
    case "prioritize-lcp-image":
      return `LCP 主图未被浏览器尽早发现或缺少高优先级声明（如 fetchpriority="high"），或误用了懒加载`;
    case "network-dependency-tree-insight":
    case "critical-request-chains":
      return `关键首屏资源存在较深的串行请求依赖链，拉长了首屏整体加载时间`;
    case "font-display-insight":
    case "font-display":
      return `自定义 Web 字体加载期间可能阻塞文字渲染（FOIT），建议配置 font-display: swap/optional`;
    case "image-delivery-insight":
      return `${count || "多"} 张图片存在格式、压缩或分辨率冗余${totalKbText ? `（当前体积 ${totalKbText}）` : ""}，可显著减少图片传输体积`;
    case "unsized-images":
      return `${count || "多"} 张图片缺少显式 width/height 或稳定宽高比，加载完成前后易触发布局偏移（CLS）`;
    case "forced-reflow-insight":
      return `脚本在首屏执行期间触发了强制同步布局（Forced Reflow），增加主线程样式与排版开销`;
    case "render-blocking-insight":
    case "render-blocking-resources":
      return `首屏渲染前同步加载 ${count || "多"} 个资源${totalKbText ? `（总体积 ${totalKbText}）` : ""}${durText ? `，阻塞耗时约 ${durText}` : ""}，浏览器必须等它们下载执行完才开始绘制`;
    case "uses-text-compression":
      return `${count || "多"} 个文本资源未开启 gzip/brotli 压缩${totalKbText ? `（当前原始传输 ${totalKbText}）` : ""}，弱网下载耗时成倍放大`;
    case "unused-javascript":
      return `首屏加载的 ${count || "多"} 个 JS 脚本中包含大量非当前页面代码${totalKbText ? `（总计 ${totalKbText}）` : ""}，下载和解析白白拖慢首屏`;
    case "unused-css-rules":
      return `首屏阻塞样式表中包含大量未命中当前页面的规则${totalKbText ? `（总计 ${totalKbText}）` : ""}，阻塞首次绘制`;
    case "duplicated-javascript":
      return `多个 JS 产物中重复打包了相同模块，造成重复下载与解析`;
    case "cache-insight":
    case "uses-long-cache-ttl":
      return `${count || "多"} 个静态资源未设长缓存（TTL=0），用户每次回访都要重新向服务器拉取`;
    case "offscreen-images":
      return `${count || "多"} 张首屏下方/不可见图片在首屏时就提前下载，抢占关键 JS/CSS 带宽`;
    case "modern-image-formats":
      return `${count || "多"} 张图片仍用传统 PNG/JPG 格式，体积比 WebP/AVIF 明显偏大`;
    case "uses-responsive-images":
      return `${count || "多"} 张图片原图分辨率远高于页面实际展示宽度，白白多传像素`;
    case "uses-optimized-images":
      return `${count || "多"} 张静态图片未充分压缩，存在无损/有损压缩空间`;
    case "bootup-time": {
      const bootupMs = diag.numericValue ?? (sumDurationMs > 0 ? sumDurationMs : undefined);
      return `脚本解析、编译与执行耗时偏高${bootupMs ? `（累计 ${formatMsHuman(bootupMs)}）` : ""}，直接推迟页面可交互与首屏渲染`;
    }
    case "third-party-summary": {
      const totalMainThreadMs = diag.items.reduce((sum, i) => sum + (i.durationMs ?? 0), 0);
      const sumBlockingMs = diag.items.reduce((sum, i) => sum + (i.blockingTimeMs ?? 0), 0);
      const blockingMs = diag.numericValue ?? (sumBlockingMs > 0 ? sumBlockingMs : undefined);
      const mainText = totalMainThreadMs > 0 ? `占用主线程约 ${formatMsHuman(totalMainThreadMs)}` : "";
      const blockText = blockingMs && blockingMs > 0 ? `阻塞 ${formatMsHuman(blockingMs)}` : "";
      const detail = mainText && blockText
        ? `${mainText}（${blockText}）`
        : mainText || (blockText ? `在首屏加载执行（${blockText}）` : "在首屏加载执行");
      return `第三方服务脚本${detail}，与核心业务代码争夺带宽和 CPU`;
    }
    case "mainthread-work-breakdown": {
      const mainThreadMs = diag.numericValue ?? (sumDurationMs > 0 ? sumDurationMs : undefined);
      return `首屏主线程累计忙碌${mainThreadMs ? `约 ${formatMsHuman(mainThreadMs)}` : ""}，主要消耗在脚本执行与样式布局计算`;
    }
    case "dom-size": {
      const nodeCountText = diag.numericValue !== undefined && diag.numericValue > 0
        ? `当前页面共 ${Math.round(diag.numericValue).toLocaleString("en-US")} 个 DOM 节点`
        : diag.displayValue
          ? `当前页面共 ${diag.displayValue}`
          : "页面 DOM 节点数偏高";
      return `${nodeCountText}，会放大样式匹配与重排耗时`;
    }
    case "uses-rel-preconnect":
      return `${count || "多"} 个关键跨域域名未在 <head> 提前建连，首屏请求需额外等待 DNS/TCP/TLS 握手`;
    case "legacy-javascript":
      return `向现代浏览器下发了旧版语法兼容 polyfill，额外增加 JS 下载与执行开销`;
    case "uses-http2":
      return `静态资源仍走 HTTP/1.1 协议，受限于单域名 6 并发连接容易发生请求排队`;
    case "layout-shift-elements":
      return `首屏加载过程中存在元素位置跳变，影响视觉稳定性`;
    default:
      return diag.displayValue ? `实测状态：${diag.displayValue}` : "超出参考阈值，影响首屏加载或主线程响应";
  }
}

function formatMsHuman(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} 秒` : `${Math.round(ms)} 毫秒`;
}

function shortAssetName(name: string): string {
  if (name.length <= 36) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : "";
  return `${name.slice(0, 22)}...${ext}`;
}

function translateAuditTitle(auditId: string, fallback: string): string {
  const map: Record<string, string> = {
    "server-response-time": "服务端首字节响应（TTFB）偏慢",
    "redirects": "入口存在多余重定向跳转",
    "lcp-discovery-insight": "LCP 主图发现过晚或缺少高优先级加载",
    "prioritize-lcp-image": "LCP 主图发现过晚或缺少高优先级加载",
    "network-dependency-tree-insight": "关键首屏资源存在过长串行依赖链",
    "critical-request-chains": "关键首屏资源存在过长串行依赖链",
    "font-display-insight": "Web 字体加载阻塞首屏文字渲染",
    "font-display": "Web 字体加载阻塞首屏文字渲染",
    "image-delivery-insight": "首屏图片传输体积与格式待优化",
    "unsized-images": "图片缺少显式宽高导致布局偏移风险",
    "forced-reflow-insight": "首屏存在强制同步布局（Forced Reflow）",
    "uses-text-compression": "未开启文本压缩（gzip/brotli）",
    "render-blocking-insight": "阻塞首屏渲染的资源",
    "render-blocking-resources": "阻塞首屏渲染的资源",
    "unused-javascript": "首屏存在未使用的 JavaScript",
    "unused-css-rules": "首屏存在未使用的 CSS",
    "duplicated-javascript": "打包产物存在重复 JavaScript 模块",
    "cache-insight": "静态资源缺少浏览器缓存策略",
    "uses-long-cache-ttl": "静态资源缺少浏览器缓存策略",
    "offscreen-images": "首屏外图片未做懒加载",
    "modern-image-formats": "图片未使用 WebP/AVIF 现代格式",
    "uses-responsive-images": "图片原图尺寸远大于实际展示宽度",
    "uses-optimized-images": "静态图片未充分压缩",
    "bootup-time": "脚本解析与执行耗时过高",
    "third-party-summary": "第三方/非核心脚本占用首屏主线程与带宽",
    "mainthread-work-breakdown": "主线程执行耗时过高",
    "dom-size": "首屏 DOM 节点规模偏大",
    "uses-rel-preconnect": "关键跨域域名缺少 preconnect 提前建连",
    "legacy-javascript": "向现代浏览器下发了旧版 JS polyfill",
    "uses-http2": "未使用 HTTP/2 协议",
    "layout-shift-elements": "导致画面抖动的布局偏移元素"
  };
  return map[auditId] ?? fallback;
}

const MEASURED_COST_AUDIT_IDS = new Set([
  "bootup-time",
  "third-party-summary",
  "mainthread-work-breakdown",
  "dom-size",
  "server-response-time",
  "forced-reflow-insight"
]);

function formatDiagnosticImpact(diag: DiagnosticAuditSummary): string {
  if (diag.auditId === "server-response-time") {
    const ms = diag.numericValue ?? diag.wastedMs;
    return ms !== undefined && ms > 0 ? `TTFB 耗时 ${formatMsHuman(ms)}` : (diag.displayValue || "服务端响应偏慢");
  }
  if (diag.auditId === "forced-reflow-insight") {
    const ms = diag.numericValue ?? diag.wastedMs;
    return ms !== undefined && ms > 0 ? `重排耗时 ${formatMsHuman(ms)}` : (diag.displayValue || "存在强制重排");
  }
  if (diag.auditId === "bootup-time") {
    const ms = diag.numericValue ?? diag.wastedMs;
    return ms !== undefined && ms > 0 ? `脚本执行耗时 ${formatMsHuman(ms)}` : (diag.displayValue || "脚本耗时偏高");
  }
  if (diag.auditId === "third-party-summary") {
    const sumBlockingMs = diag.items.reduce((sum, i) => sum + (i.blockingTimeMs ?? 0), 0);
    const blockingMs = diag.numericValue ?? (sumBlockingMs > 0 ? sumBlockingMs : undefined) ?? diag.wastedMs;
    return blockingMs !== undefined && blockingMs > 0
      ? `主线程阻塞 ${formatMsHuman(blockingMs)}`
      : (diag.displayValue || "第三方占用主线程");
  }
  if (diag.auditId === "mainthread-work-breakdown") {
    const ms = diag.numericValue ?? diag.wastedMs;
    return ms !== undefined && ms > 0 ? `主线程总耗时 ${formatMsHuman(ms)}` : (diag.displayValue || "主线程耗时偏高");
  }
  if (diag.auditId === "dom-size") {
    if (diag.numericValue !== undefined && diag.numericValue > 0) {
      return `${Math.round(diag.numericValue).toLocaleString("en-US")} 个节点`;
    }
    return diag.displayValue || "节点数偏高";
  }

  const savings = formatDiagnosticSavings(diag);
  if (savings) return savings;
  if (diag.auditId === "render-blocking-insight" || diag.auditId === "render-blocking-resources") {
    return "解析阻塞（未单独量化耗时）";
  }
  return diag.displayValue || "超出阈值（见现状）";
}

function formatDiagnosticSavings(diag: DiagnosticAuditSummary): string {
  if (MEASURED_COST_AUDIT_IDS.has(diag.auditId)) return "";
  const parts: string[] = [];
  if (diag.wastedBytes !== undefined && diag.wastedBytes > 0) parts.push(`可省体积 ${Math.round(diag.wastedBytes / 1024)} KB`);
  const ms = diag.wastedMs ?? (diag.items.reduce((sum, i) => sum + (i.wastedMs ?? 0), 0) || undefined);
  if (ms !== undefined && ms > 0) parts.push(`可省耗时 ${formatMsHuman(ms)}`);
  return parts.join(" / ");
}

function formatTaskSheetStatusNotice(input: ReportInput, downgradeReasons: string[]): string {
  if (downgradeReasons.length === 0) return "";
  if (input.sourceAnalysis?.versionParity?.status === "mismatch") {
    return "> 诊断状态说明：线上运行版本与本地代码仓库存在差异，已将「线上运维 / 线上发版」任务与「本地代码」任务拆分；请严格按顺序先完成线上核对/运维项，切勿将本地仓库直接覆盖上线。\n";
  }
  const replacements: Array<[string, string]> = [
    ["Source analysis found unresolved evidence conflict", "线上与本地证据存在冲突"],
    ["No accepted execution task covers this issue", "暂无通过门禁的可执行任务覆盖"],
    ["Missing source-analysis disposition", "缺少源码归因结论"],
    ["Source-analysis outcome is unknown", "源码归因尚不明确"],
    ["Source-analysis outcome is", "源码归因状态为"],
    ["investigation-required", "需进一步核实"],
    ["incomplete-evidence", "证据待补齐"],
    ["issue_lcpMs", "LCP"],
    ["issue_speedIndexMs", "Speed Index"],
    ["issue_tbtMs", "TBT"],
    ["issue_fcpMs", "FCP"],
    ["issue_cls", "CLS"]
  ];
  const localizedReasons = downgradeReasons.map((reason) => {
    let text = reason;
    for (const [pattern, replacement] of replacements) {
      text = text.replaceAll(pattern, replacement);
    }
    return text;
  });
  return `> 诊断状态说明：${localizedReasons.join("；")}\n`;
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} 秒`;
}

function formatMetricValue(metric: string, value: number): string {
  if (metric === "cls") return value.toFixed(2);
  if (metric === "performanceScore") return `${Math.round(value)} 分`;
  return value >= 1000 ? `${(value / 1000).toFixed(2)} 秒` : `${Math.round(value)} 毫秒`;
}

function basename(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname.split("/").filter(Boolean).at(-1) ?? parsed.hostname;
  } catch {
    return url.split("/").filter(Boolean).at(-1) ?? url;
  }
}

function importantIssueDispositions(input: ReportInput): Array<{ issueId: string; disposition: ImportantIssueDisposition; reasons: string[] }> {
  if (input.issueDispositions) return input.issueDispositions;
  return input.issues.filter((issue) => issue.confirmed && ["P0", "P1"].includes(issue.severity)).map((issue) => {
    const analysis = input.sourceAnalysis?.issueAnalyses.find((item) => item.issueId === issue.issueId);
    if (!analysis) return { issueId: issue.issueId, disposition: "incomplete-evidence", reasons: ["Missing source-analysis disposition"] };
    if (analysis.outcome !== "verified") return { issueId: issue.issueId, disposition: analysis.outcome === "unknown" ? "incomplete-evidence" : "investigation-required", reasons: [`Source-analysis outcome is ${analysis.outcome}`] };
    const hasTask = input.tasks.some((task) => {
      const decision = input.taskDecisions.find((candidate) => candidate.taskId === task.taskId);
      const actionable = ["execution", "code-execution", "ops-action", "deploy-action"].includes(task.kind);
      return actionable && task.issueIds.includes(issue.issueId) && decision?.status === "accepted";
    });
    return hasTask
      ? { issueId: issue.issueId, disposition: "execution-ready", reasons: [] }
      : { issueId: issue.issueId, disposition: "incomplete-evidence", reasons: ["No accepted execution task covers this issue"] };
  });
}

function deriveCompletionDowngradeReasons(input: ReportInput): string[] {
  if (input.diagnosticCompletion === "full-diagnostic-complete") return [];
  return importantIssueDispositions(input)
    .filter((item) => item.disposition !== "execution-ready")
    .map((item) => `${item.issueId}: ${item.disposition}${item.reasons.length ? ` (${item.reasons.join("; ")})` : ""}`);
}
