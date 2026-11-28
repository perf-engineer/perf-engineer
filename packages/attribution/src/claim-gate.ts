import type { RepositoryEvidencePort } from "@perf-engineer/core";
import type { EvidenceGraph } from "@perf-engineer/evidence";
import type { ClaimCausalEvidence, ClaimGateDecision, RepositorySnapshot, SourceClaim, SourceLocation } from "./source-claim.js";

/** ClaimGate 只做可信度审核：它不理解业务代码，只核验宿主 Agent 给出的源码结论是否有可复查证据。 */
export class ClaimGate {
  constructor(private readonly repository: RepositoryEvidencePort, private readonly graph: EvidenceGraph) {}

  async evaluate(claim: SourceClaim, snapshot: RepositorySnapshot): Promise<ClaimGateDecision> {
    const reasons: string[] = [];
    const verifiedLocations: SourceLocation[] = [];
    for (const location of claim.locations) {
      /** 每个源码锚点都必须同时通过路径边界、文件摘要和代码片段三重校验。 */
      if (!(await this.repository.verifyContainedPath(location.path))) {
        reasons.push(`Location is outside the approved repository boundary: ${location.path}`);
        continue;
      }
      const digest = await this.repository.digestFile(location.path);
      if (digest !== location.fileDigest) {
        reasons.push(`File digest is stale for ${location.path}`);
        continue;
      }
      const snapshotDigest = snapshot.fileDigests[location.path];
      if (snapshotDigest && snapshotDigest !== digest) {
        reasons.push(`Repository snapshot digest is stale for ${location.path}`);
        continue;
      }
      let actualSnippet: string;
      try {
        actualSnippet = await this.repository.readRange(location.path, location.startLine, location.endLine);
      } catch (error) {
        reasons.push(`Invalid source anchor ${location.path}:${location.startLine}-${location.endLine}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (actualSnippet !== location.snippet) {
        reasons.push(`Source snippet no longer matches ${location.path}:${location.startLine}-${location.endLine}`);
        continue;
      }
      verifiedLocations.push(location);
    }
    const isLocalSourceOnly = claim.scope === "local-source";
    for (const evidenceId of claim.runtimeEvidenceIds) {
      /** 运行时证据必须存在且属于同一个场景，防止跨页面或跨运行复用证据。 */
      const node = this.graph.getNode(evidenceId);
      if (!node) reasons.push(`Runtime evidence does not exist: ${evidenceId}`);
      else if (node.scenarioId !== snapshot.scenarioId) reasons.push(`Runtime evidence belongs to another scenario: ${evidenceId}`);
    }
    for (const mapping of claim.mappingEvidence) {
      if (!claim.runtimeEvidenceIds.includes(mapping.runtimeEvidenceId)) {
        reasons.push(`Mapping evidence does not reference a declared runtime evidence ID: ${mapping.runtimeEvidenceId}`);
      }
      if (!mapping.description.trim()) reasons.push("Mapping evidence is missing a description");
    }
    const causalReasons = isLocalSourceOnly ? [] : this.evaluateIssueSpecificCausality(claim, snapshot);
    /** 这些字段保证报告能解释“为什么这么判断”，也方便开发者复查替代路径。 */
    if (!claim.whyThisFile?.trim()) reasons.push("Source claim must explain why the referenced file is relevant");
    if (!claim.sourceRole) reasons.push("Source claim must declare a source role");
    if (!claim.confidence) reasons.push("Source claim must declare confidence");
    if (!claim.searchedAlternatives || claim.searchedAlternatives.length === 0) reasons.push("Source claim must record searched alternatives or explain rejected candidates");
    if (!claim.statement.trim()) reasons.push("Source claim statement is empty");
    if (claim.counterEvidence.length > 0 && !isLocalSourceOnly) {
      return { claimId: claim.claimId, status: "needs-input", evidenceLevel: "evidence-conflict", reasons: [...reasons, "Counterevidence must be resolved before an execution task can be published"], verifiedLocations };
    }
    if (reasons.some((reason) => reason.includes("stale"))) {
      return { claimId: claim.claimId, status: "stale", evidenceLevel: "source-candidate", reasons, verifiedLocations };
    }
    if (reasons.length > 0 || verifiedLocations.length === 0) {
      return { claimId: claim.claimId, status: "rejected", evidenceLevel: "source-candidate", reasons, verifiedLocations };
    }
    if (isLocalSourceOnly) {
      /** 本地源码独立发现的问题：只要锚点/SHA-256/片段机械验真通过且有充分定位说明，即可在标注版本差异的前提下放行本地施工单。 */
      return { claimId: claim.claimId, status: "accepted", evidenceLevel: "verified-source-mapping", reasons: [], verifiedLocations };
    }
    const mappingKinds = new Set(claim.mappingEvidence.map((mapping) => mapping.kind));
    if (mappingKinds.size === 0 || (mappingKinds.size === 1 && mappingKinds.has("candidate"))) {
      return { claimId: claim.claimId, status: "needs-input", evidenceLevel: "source-candidate", reasons: ["Runtime-to-source mapping is not strong enough for a concrete task"], verifiedLocations };
    }
    if (causalReasons.length > 0) {
      const evidenceLevel = causalReasons.some((reason) => /conflict|mismatch/i.test(reason)) ? "evidence-conflict" : "source-candidate";
      return { claimId: claim.claimId, status: "needs-input", evidenceLevel, reasons: causalReasons, verifiedLocations };
    }
    return { claimId: claim.claimId, status: "accepted", evidenceLevel: "verified-source-mapping", reasons: [], verifiedLocations };
  }

  private evaluateIssueSpecificCausality(claim: SourceClaim, snapshot: RepositorySnapshot): string[] {
    const reasons: string[] = [];
    const mappingKinds = new Set(claim.mappingEvidence.map((mapping) => mapping.kind));
    const causalEvidence = claim.causalEvidence ?? [];
    for (const causal of causalEvidence) {
      reasons.push(...this.validateCausalEvidence(causal, claim, snapshot));
    }
    if (causalEvidence.length === 0) {
      /** 没有因果证据时只能算源码候选，不能生成修改代码的施工单。 */
      reasons.push("Issue-specific causal evidence is required; source anchors and route membership alone are insufficient");
    }
    if (claim.deployedArtifactStatus === "mismatch") {
      reasons.push("Live/local deployed artifact identity is a mismatch; exact deployed source claims require additional proof");
    }
    if ((claim.sourceRole === "deploy-config" || claim.sourceRole === "server-config") && claim.deploymentConfigStatus !== "active-config") {
      const status = claim.deploymentConfigStatus ?? "candidate-config";
      reasons.push(`Deployment config is ${status}; static delivery execution requires active production configuration evidence`);
    }
    const weakOnly = [...mappingKinds].every((kind) => ["candidate", "route", "rendered-text"].includes(kind));
    if (weakOnly && !causalEvidence.some((item) => ["render-delay", "main-thread", "css-blocking", "static-delivery"].includes(item.kind))) {
      /** route/text/candidate 只能说明“可能相关”，不能证明具体瓶颈。 */
      reasons.push("Runtime-to-source mapping is only route/text/candidate evidence and does not prove the issue-specific bottleneck");
    }
    if (claim.sourceRole === "component" || claim.sourceRole === "route") {
      const hasRenderCausality = causalEvidence.some((item) => ["render-delay", "main-thread", "css-blocking"].includes(item.kind));
      if (!hasRenderCausality) reasons.push("Component or route claim requires render-delay, main-thread, or CSS-blocking causal evidence");
    }
    if (claim.sourceRole === "asset" || claim.sourceRole === "style" || claim.sourceRole === "build-config") {
      const hasResourceCausality = causalEvidence.some((item) => ["resource-discovery-load", "css-blocking", "static-delivery", "main-thread"].includes(item.kind));
      const hasResourceMapping = [...mappingKinds].some((kind) => ["asset", "import-chain", "request-initiator", "build-output"].includes(kind));
      if (!hasResourceCausality || !hasResourceMapping) reasons.push("Resource claim requires a specific resource/initiator/build mapping and matching causal evidence");
    }
    if ((claim.sourceRole === "deploy-config" || claim.sourceRole === "server-config") && !causalEvidence.some((item) => item.kind === "static-delivery" || item.kind === "active-deployment-config")) {
      reasons.push("Deployment claim requires static-delivery or active-deployment causal evidence");
    }
    return [...new Set(reasons)];
  }

  private validateCausalEvidence(causal: ClaimCausalEvidence, claim: SourceClaim, snapshot: RepositorySnapshot): string[] {
    const reasons: string[] = [];
    /** 因果证据也要回指声明过的运行时证据，保证证据链闭合。 */
    if (!claim.runtimeEvidenceIds.includes(causal.runtimeEvidenceId)) {
      reasons.push(`Causal evidence does not reference a declared runtime evidence ID: ${causal.runtimeEvidenceId}`);
    }
    if (!causal.description.trim()) reasons.push("Causal evidence is missing a description");
    const node = this.graph.getNode(causal.runtimeEvidenceId);
    if (!node) reasons.push(`Causal runtime evidence does not exist: ${causal.runtimeEvidenceId}`);
    else if (node.scenarioId !== snapshot.scenarioId) reasons.push(`Causal runtime evidence belongs to another scenario: ${causal.runtimeEvidenceId}`);
    return reasons;
  }
}

/** 创建仓库快照时只记录可复查事实，不把自然语言分析混进去。 */
export function createRepositorySnapshot(
  root: string,
  scenarioId: RepositorySnapshot["scenarioId"],
  approvedPaths: string[],
  fileDigests: Record<string, string>,
  options: Pick<RepositorySnapshot, "snapshotId" | "branch" | "dirty">
): RepositorySnapshot {
  return { ...options, root, scenarioId, approvedPaths, fileDigests, createdAt: new Date().toISOString() };
}
