import type { ReportInput } from "./compiler.js";

/** ReportQualityGate 是发布前最后一道闸：防止“看起来像报告”的低证据输出被标成完整诊断。 */
export interface QualityGateResult {
  accepted: boolean;
  reasons: string[];
}

export function evaluateReportQuality(input: ReportInput): QualityGateResult {
  const reasons: string[] = [];
  const evidenceIds = new Set(input.evidenceIndex.map((item) => item.evidenceId));
  const importantIssues = input.issues.filter((issue) => issue.confirmed && ["P0", "P1"].includes(issue.severity));
  const hasSourcePhase = input.phaseMetadata.some((phase) => phase.phaseId === "source-analysis" && phase.status === "completed");
  const hasVerifiedLeaseSourcePhase = input.phaseMetadata.some(
    (phase) => phase.phaseId === "source-analysis" && phase.status === "completed" && phase.leaseVerified === true && Boolean(phase.phaseExecutionId)
  );
  const acceptedVerifiedClaims = input.claimDecisions.filter((decision) => decision.status === "accepted" && decision.evidenceLevel === "verified-source-mapping");
  /** disposition 是报告质量的核心：每个重要 issue 都必须明确能施工还是只能调查。 */
  const dispositions = input.issueDispositions ?? importantIssues.map((issue) => {
    const analysis = input.sourceAnalysis?.issueAnalyses.find((item) => item.issueId === issue.issueId);
    if (!analysis) return { issueId: issue.issueId, disposition: "incomplete-evidence" as const, reasons: ["Missing source-analysis disposition"] };
    if (analysis.outcome !== "verified") return { issueId: issue.issueId, disposition: analysis.outcome === "unknown" ? "incomplete-evidence" as const : "investigation-required" as const, reasons: [`Source-analysis outcome is ${analysis.outcome}`] };
    const acceptedExecutionTask = input.tasks.some((task) => {
      const decision = input.taskDecisions.find((candidate) => candidate.taskId === task.taskId);
      const actionable = ["execution", "code-execution", "ops-action", "deploy-action"].includes(task.kind);
      return actionable && task.issueIds.includes(issue.issueId) && decision?.status === "accepted";
    });
    return acceptedExecutionTask
      ? { issueId: issue.issueId, disposition: "execution-ready" as const, reasons: [] }
      : { issueId: issue.issueId, disposition: "incomplete-evidence" as const, reasons: ["No accepted execution task covers this issue"] };
  });
  for (const issue of input.issues) {
    /** 所有 issue 必须能追到 Evidence Index，避免报告里出现孤立结论。 */
    if (!issue.confirmed) reasons.push(`Issue is not confirmed: ${issue.issueId}`);
    for (const evidenceId of issue.evidenceIds) if (!evidenceIds.has(evidenceId)) reasons.push(`Issue references missing evidence: ${issue.issueId}/${evidenceId}`);
  }
  for (const issue of importantIssues) {
    const hasRuntimeSummary = input.runtimeEvidence.some((item) => item.issueId === issue.issueId || issue.evidenceIds.includes(item.evidenceId as never));
    const hasSourceOutcome = input.sourceAnalysis?.issueAnalyses.some((item) => item.issueId === issue.issueId) ?? false;
    if (!hasRuntimeSummary) reasons.push(`Important issue lacks concrete runtime evidence summary: ${issue.issueId}`);
    if (input.diagnosticCompletion === "full-diagnostic-complete" && !hasSourceOutcome) reasons.push(`Full diagnostic issue lacks source analysis outcome: ${issue.issueId}`);
  }
  if (input.diagnosticCompletion === "full-diagnostic-complete") {
    /** 完整诊断必须由 Core 租约验证通过的源码分析阶段产出，且不能是 fixture 验证运行。 */
    if (input.runMode === "fixture") reasons.push("Fixture/validation runs cannot be marked full-diagnostic-complete");
    if (!hasSourcePhase) reasons.push("Full diagnostic requires completed host source-analysis phase metadata");
    if (!hasVerifiedLeaseSourcePhase) reasons.push("Full diagnostic requires Core-issued verified phase lease for source-analysis");
    if (!input.sourceAnalysis?.coverage) reasons.push("Full diagnostic requires repository discovery coverage");
    if (acceptedVerifiedClaims.length === 0) reasons.push("Full diagnostic requires at least one accepted verified source mapping");
    for (const disposition of dispositions) {
      if (disposition.disposition !== "execution-ready") reasons.push(`Full diagnostic issue is not execution-ready: ${disposition.issueId} (${disposition.reasons.join("; ") || "no reason recorded"})`);
    }
    for (const issue of importantIssues) {
      /** P0/P1 的 LCP/loading 类问题必须携带可用于施工规划的拆解证据。 */
      const lcp = issue.causalEvidence?.lcp;
      const loading = issue.causalEvidence?.loading;
      if (issue.category === "lcpMs" && (!lcp || !lcp.executionPlanningEligible)) {
        reasons.push(`Full diagnostic LCP issue lacks execution-planning eligible causal evidence: ${issue.issueId}`);
      }
      if ((issue.category === "fcpMs" || issue.category === "speedIndexMs") && (!loading || !loading.executionPlanningEligible)) {
        reasons.push(`Full diagnostic loading issue lacks execution-planning eligible document/render-blocking evidence: ${issue.issueId}`);
      }
    }
    if (input.evidenceIndex.some((item) => importantIssues.some((issue) => issue.evidenceIds.includes(item.evidenceId as never)) && /stored in artifact store/i.test(item.artifactPath) && !item.summary)) {
      reasons.push("Full diagnostic cannot use generic evidence index entries for important issues");
    }
  }
  if (input.diagnosticCompletion === "full-diagnostic-complete" && input.completionDowngradeReasons && input.completionDowngradeReasons.length > 0) {
    reasons.push("Full diagnostic cannot contain completion downgrade reasons");
  }
  if (input.diagnosticCompletion === "investigation-only-complete" && input.taskDecisions.some((decision) => {
    /** investigation-only 可以交付调查结论，但不能发布会改代码的 execution 任务。 */
    const task = input.tasks.find((candidate) => candidate.taskId === decision.taskId);
    if (decision.status !== "accepted" || task?.kind !== "execution") return false;
    return task.issueIds.some((issueId) => dispositions.find((disposition) => disposition.issueId === issueId)?.disposition !== "execution-ready");
  })) {
    reasons.push("Investigation-only output cannot publish execution tasks for issues that are not execution-ready");
  }
  for (const claim of input.claims) {
    /** Claim 没有门禁结果就不能算被系统接受。 */
    if (!input.claimDecisions.some((candidate) => candidate.claimId === claim.claimId)) {
      reasons.push(`Claim has no gate decision: ${claim.claimId}`);
    }
    if (input.diagnosticCompletion === "full-diagnostic-complete") {
      if (!claim.whyThisFile?.trim()) reasons.push(`Claim lacks relevance explanation: ${claim.claimId}`);
      if (!claim.searchedAlternatives || claim.searchedAlternatives.length === 0) reasons.push(`Claim lacks searched alternatives: ${claim.claimId}`);
    }
  }
  for (const task of input.tasks) {
    const decision = input.taskDecisions.find((candidate) => candidate.taskId === task.taskId);
    if (decision?.status === "accepted") {
      const isCode = task.kind === "execution" || task.kind === "code-execution";
      const isOpsOrDeploy = task.kind === "ops-action" || task.kind === "deploy-action";
      if ((isCode || isOpsOrDeploy) && task.requiredChanges.length === 0) reasons.push(`Published actionable task lacks concrete steps: ${task.taskId}`);
      if (isOpsOrDeploy && task.allowedFiles.length > 0) reasons.push(`Published ${task.kind} task cannot prescribe direct repository edits: ${task.taskId}`);
      if (task.kind === "investigation" && (task.requiredChanges.length > 0 || task.allowedFiles.length > 0)) {
        reasons.push(`Published investigation task prescribes a source modification: ${task.taskId}`);
      }
    }
  }
  if (/cookie\s*[:=]|authorization\s*[:=]|password\s*[:=]/i.test(JSON.stringify(input))) reasons.push("Report input contains an unredacted sensitive field");
  return { accepted: reasons.length === 0, reasons };
}
