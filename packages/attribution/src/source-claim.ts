import type { ClaimId, EvidenceId, ScenarioId } from "@perf-engineer/contracts";
import type { RuntimeIssue } from "@perf-engineer/evidence";

/** 证据等级用于区分“看到了问题”“定位到源码”“形成可施工假设”等不同可信度。 */
export type EvidenceLevel =
  | "confirmed-runtime-issue"
  | "source-candidate"
  | "verified-source-mapping"
  | "optimization-hypothesis"
  | "evidence-conflict"
  | "manual-check"
  | "proven-improvement";

export interface SourceLocation {
  /** 相对仓库根目录的路径，必须被宿主确认在仓库边界内。 */
  path: string;
  /** 行号锚点让后续执行者能复查原始代码，而不是只相信自然语言描述。 */
  startLine: number;
  endLine: number;
  /** 快照时读取的原文片段，用于防止源码变更后继续套用旧结论。 */
  snippet: string;
  /** 文件摘要用于和 RepositorySnapshot 做一致性校验。 */
  fileDigest: string;
}

export interface SourceAnchor extends SourceLocation {
  /** role/description 只描述候选位置的语义，不代表已经证明它导致性能问题。 */
  role?: SourceRole;
  description?: string;
}

export type SourceRole =
  | "entry"
  | "route"
  | "component"
  | "style"
  | "asset"
  | "build-config"
  | "deploy-config"
  | "server-config"
  | "unknown";

export interface MappingEvidence {
  /** 映射证据说明运行时现象如何关联到源码位置，例如资源 URL、import 链或请求发起者。 */
  kind: "url" | "asset" | "import-chain" | "route" | "rendered-text" | "request-initiator" | "build-output" | "candidate";
  runtimeEvidenceId: EvidenceId;
  description: string;
  evidenceExcerpt?: string;
}

export type CausalEvidenceKind =
  | "server-response"
  | "resource-discovery-load"
  | "render-delay"
  | "css-blocking"
  | "main-thread"
  | "static-delivery"
  | "active-deployment-config"
  | "no-code-change";

export interface ClaimCausalEvidence {
  /** 因果证据必须指向具体瓶颈类型，避免把“文件相关”误写成“文件导致问题”。 */
  kind: CausalEvidenceKind;
  runtimeEvidenceId: EvidenceId;
  description: string;
}

export type DeploymentConfigStatus = "candidate-config" | "active-config" | "conflicting-config";

export type DeployedArtifactStatus = "proven-live-match" | "mismatch" | "unknown";

export interface EvidenceReference {
  evidenceId?: EvidenceId;
  description: string;
}

export interface CheckSpec {
  kind: "diff" | "lint" | "typecheck" | "build" | "test" | "screenshot" | "console" | "network" | "manual";
  description: string;
}

export type ClaimScope = "live-runtime" | "local-source" | "both";

export interface SourceClaim {
  claimId: ClaimId;
  revision: number;
  /** 每条源码结论绑定到单个运行时 issue，或当 scope=local-source 时标注为 local-source。 */
  issueId: string;
  /** 区分线上已部署版本问题、本地仓库当前源码问题，或两端共有问题。 */
  scope?: ClaimScope;
  /** 面向人的问题短标题（可选）。 */
  title?: string;
  /** 面向人的当前现象描述（可选）。 */
  phenomenon?: string;
  /** 面向人的预计收益（如“预计少传 181 KB”）。 */
  estimatedImpact?: string;
  /** 面向人的建议解法摘要（可选）。 */
  recommendedFix?: string;
  statement: string;
  sourceRole?: SourceRole;
  /** 解释为什么是这个文件，而不是只给出路径。 */
  whyThisFile?: string;
  runtimeUrls?: string[];
  initiatorChain?: string[];
  buildOutputMapping?: string[];
  searchedAlternatives?: Array<{ path: string; reason: string }>;
  confidence?: "low" | "medium" | "high";
  locations: SourceLocation[];
  /** 运行时证据 ID 是 ClaimGate 能复查因果链的根。 */
  runtimeEvidenceIds: EvidenceId[];
  mappingEvidence: MappingEvidence[];
  causalEvidence?: ClaimCausalEvidence[];
  deploymentConfigStatus?: DeploymentConfigStatus;
  deployedArtifactStatus?: DeployedArtifactStatus;
  supportingEvidence: EvidenceReference[];
  /** 反证一旦存在，ClaimGate 会把结论降级为 needs-input。 */
  counterEvidence: EvidenceReference[];
  alternatives: string[];
  unknowns: string[];
  preserveBehaviors: string[];
  suggestedChecks: CheckSpec[];
}

export interface RepositoryDiscoveryCoverage {
  /** coverage 是宿主源码分析阶段的覆盖面账本，用来暴露“搜过什么、没搜到什么”。 */
  repositoryRoot: string;
  projectTypeCandidates: string[];
  packageFiles: SourceAnchor[];
  buildConfigFiles: SourceAnchor[];
  entryFiles: SourceAnchor[];
  routeOrPageFiles: SourceAnchor[];
  assetDirectories: SourceAnchor[];
  styleFiles: SourceAnchor[];
  deploymentConfigFiles: SourceAnchor[];
  searchedPatterns: string[];
  searchedButRejected: Array<{ path: string; reason: string }>;
  limitations: string[];
}

export interface IssueSourceAnalysis {
  issueId: RuntimeIssue["issueId"];
  /** outcome 决定报告中该 issue 能否进入 execution-ready。 */
  outcome: "verified" | "candidate" | "conflict" | "manual-check" | "unknown";
  summary: string;
  claimIds: ClaimId[];
  evidenceIds: EvidenceId[];
  unknowns: string[];
}

export interface SourceUnknown {
  issueId: RuntimeIssue["issueId"];
  reason: string;
  searchedEvidence: string[];
}

export interface VersionParityInfo {
  status: "matched" | "mismatch" | "unknown";
  summary: string;
  liveBuildInfo?: string;
  localBuildInfo?: string;
}

export interface ExecutiveSummary {
  headline: string;
  coreReasons: string[];
}

export interface NotRecommendedItem {
  item: string;
  reason: string;
}

export interface SopChecklistItem {
  /** SOP 维度名称（如“1. Bundle 瘦身与拆包”“3. 图片全链路优化”）。 */
  dimension: string;
  /** 排查结果：查出问题 / 查过且健康 / 当前页面不适用 / 需补充线上验证。 */
  status: "finding" | "healthy" | "not-applicable" | "needs-verification";
  /** 用人话简要说明查了什么、看到什么证据或为什么排除。 */
  summary: string;
  /** 面向人的解决方向摘要（已健康/不适用项可写“保持现状，无需改动”）。 */
  recommendation?: string;
  relatedClaimIds?: string[];
}

export interface SourceAnalysisResult {
  /** 一个源码分析阶段的完整输出：版本一致性、人话总结、SOP 排查覆盖、覆盖面、逐 issue 判断、源码结论、不建议动清单和未知项。 */
  versionParity?: VersionParityInfo;
  executiveSummary?: ExecutiveSummary;
  notRecommended?: NotRecommendedItem[];
  sopChecklist?: SopChecklistItem[];
  coverage: RepositoryDiscoveryCoverage;
  issueAnalyses: IssueSourceAnalysis[];
  claims: SourceClaim[];
  unknowns: SourceUnknown[];
}

export interface RepositorySnapshot {
  snapshotId: string;
  root: string;
  branch?: string;
  dirty?: boolean;
  scenarioId: ScenarioId;
  approvedPaths: string[];
  /** fileDigests 是所有源码锚点防漂移校验的依据。 */
  fileDigests: Record<string, string>;
  createdAt: string;
}

export interface IssuePacket {
  /** Core 发给宿主 Agent 的最小诊断包，避免宿主需要反查 Core 内部状态。 */
  issue: RuntimeIssue;
  scenarioId: ScenarioId;
  evidenceIndex: Array<{ evidenceId: EvidenceId; type: string; summary: string }>;
  guidance: { provider: string; version: string; authority: "advisory"; instructions: string };
}

export interface ClaimGateDecision {
  /** ClaimGateDecision 是从“宿主说”到“系统可接受”的审核结果。 */
  claimId: ClaimId;
  status: "accepted" | "rejected" | "stale" | "needs-input";
  evidenceLevel: EvidenceLevel;
  reasons: string[];
  verifiedLocations: SourceLocation[];
}
