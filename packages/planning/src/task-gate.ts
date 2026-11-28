import type { ClaimGateDecision, ClaimScope, RepositorySnapshot } from "@perf-engineer/attribution";
import type { TaskProposal, TaskGateDecision } from "./task-proposal.js";

/** Lighthouse 复测属于批量回归，不允许成为单张施工单的验收条件。 */
const forbiddenCheckKinds = new Set(["lighthouse"]);

export interface TaskGateContext {
  /** confirmedIssueIds 来自运行时诊断，线上任务不能凭空创建性能问题。 */
  confirmedIssueIds: Set<string>;
  claimDecisions: Map<string, ClaimGateDecision>;
  claimIssueIds?: Map<string, string>;
  claimScopes?: Map<string, ClaimScope>;
  snapshot: RepositorySnapshot;
  existingTasks: TaskProposal[];
}

/** TaskGate 把宿主 Agent 写出的任务草案过滤成可执行、可追责、低误伤的施工单。 */
export class TaskGate {
  evaluate(task: TaskProposal, context: TaskGateContext): TaskGateDecision {
    const reasons: string[] = [];
    const isCodeExecution = task.kind === "execution" || task.kind === "code-execution";
    const isOpsOrDeploy = task.kind === "ops-action" || task.kind === "deploy-action";
    const isLocalCodeTask = isCodeExecution && (
      task.scope === "local-code" ||
      task.claimIds.some((claimId) => context.claimScopes?.get(claimId) === "local-source")
    );

    if (!isLocalCodeTask) {
      if (task.issueIds.length === 0 || task.issueIds.some((issueId) => !context.confirmedIssueIds.has(issueId))) {
        reasons.push("Task must reference at least one confirmed runtime issue");
      }
    } else if (task.claimIds.length === 0) {
      reasons.push("Local-code task must reference at least one verified local-source claim");
    }

    if (!task.title.trim()) reasons.push("Task title is required");
    if (!task.priorityRationale.trim()) reasons.push("Task priority requires a rationale");
    if (task.repositorySnapshotId !== context.snapshot.snapshotId) reasons.push("Task uses a stale repository snapshot");
    for (const file of task.allowedFiles) {
      const expected = context.snapshot.fileDigests[file.path];
      if (!expected || expected !== file.digest) reasons.push(`Allowed file does not match repository snapshot: ${file.path}`);
      if (task.prohibitedFiles.includes(file.path)) reasons.push(`File is both allowed and prohibited: ${file.path}`);
    }

    const decisions = task.claimIds.map((claimId) => context.claimDecisions.get(claimId));
    if (isCodeExecution) {
      /** 本地改代码任务必须有已机械验真的源码结论，确保文件路径、行号、SHA-256 全部可靠。 */
      if (task.claimIds.length === 0 || decisions.some((decision) => decision?.status !== "accepted" || decision.evidenceLevel !== "verified-source-mapping")) {
        reasons.push("Execution task requires accepted verified source mappings with verified file anchors");
      }
      if (!isLocalCodeTask) {
        for (const issueId of task.issueIds) {
          const issueHasAcceptedClaim = task.claimIds.some((claimId) => {
            const decision = context.claimDecisions.get(claimId);
            const claimIssueId = context.claimIssueIds?.get(claimId);
            return decision?.status === "accepted"
              && decision.evidenceLevel === "verified-source-mapping"
              && (claimIssueId === undefined || claimIssueId === issueId);
          });
          if (!issueHasAcceptedClaim) reasons.push(`Execution task lacks an accepted causal claim for issue: ${issueId}`);
        }
      }
      if (task.allowedFiles.length === 0 || task.requiredChanges.length === 0 || task.preserveBehaviors.length === 0) {
        reasons.push("Execution task requires allowed files, concrete changes, and protected behavior");
      }
      if (!isLocalCodeTask && looksLikeBroadComponentSplit(task)) {
        reasons.push("Broad component splitting is investigation-only unless runtime evidence proves render delay, main-thread work, or CSS blocking");
      }
      if (task.acceptanceChecks.length === 0 || task.stopConditions.length === 0 || task.rollbackGuidance.length === 0) {
        reasons.push("Execution task requires acceptance checks, stop conditions, and rollback guidance");
      }
    } else if (isOpsOrDeploy) {
      /** 线上运维/发版任务不直接修改仓库业务源码，但必须给出具体步骤、验收和停止条件。 */
      if (task.allowedFiles.length > 0) {
        reasons.push(`${task.kind} task must not prescribe direct repository source edits; put read-only config references in referenceFiles`);
      }
      if (task.requiredChanges.length === 0 || task.acceptanceChecks.length === 0 || task.stopConditions.length === 0 || task.rollbackGuidance.length === 0) {
        reasons.push(`${task.kind} task requires concrete steps, acceptance checks, stop conditions, and rollback guidance`);
      }
    } else if (task.requiredChanges.length > 0 || task.allowedFiles.length > 0) {
      reasons.push("Investigation task cannot prescribe concrete source modifications");
    }

    if (task.acceptanceChecks.some((check) => forbiddenCheckKinds.has(check.kind))) {
      reasons.push("Individual task acceptance cannot require a Lighthouse rerun");
    }
    const conflicts = findConflicts(task, context.existingTasks);
    reasons.push(...conflicts);
    if (hasDependencyCycle(task, context.existingTasks)) reasons.push("Task dependency graph contains a cycle");

    if (reasons.some((reason) => reason.includes("stale"))) {
      return { taskId: task.taskId, status: "stale", evidenceLevel: "source-candidate", reasons };
    }
    if (reasons.length > 0) {
      return { taskId: task.taskId, status: "rejected", evidenceLevel: isCodeExecution ? "source-candidate" : "manual-check", reasons };
    }
    const acceptedLevel = isCodeExecution || isOpsOrDeploy ? "optimization-hypothesis" : "manual-check";
    return { taskId: task.taskId, status: "accepted", evidenceLevel: acceptedLevel, reasons: [] };
  }
}

/** 宽泛拆组件很容易是假优化，只有出现明确渲染/主线程/CSS 阻塞证据时才放行。 */
function looksLikeBroadComponentSplit(task: TaskProposal): boolean {
  const text = [
    task.title,
    task.priorityRationale,
    ...task.currentCodeFacts,
    ...task.requiredChanges.map((change) => `${change.action} ${change.description}`)
  ].join(" ").toLowerCase();
  const broadSplitEn = /split|lazy|code[-\s]?split|component/.test(text) && /large|big|route|landing|first[-\s]?route/.test(text);
  const broadSplitZh = /(拆分|重构|懒加载).{0,8}(整页|大组件|首页组件|页面组件)/.test(text) && !/(弹窗|抽屉|tab|首屏外|非首屏|路由级|第三方)/.test(text);
  const causal = /render delay|main[-\s]?thread|css[-\s]?blocking|hydration|渲染延迟|主线程|长任务|阻塞渲染|水合/.test(text);
  return (broadSplitEn || broadSplitZh) && !causal;
}

/** 不同代码修改任务碰同一文件时需要显式声明先后依赖，否则判定范围冲突。 */
function findConflicts(task: TaskProposal, existing: TaskProposal[]): string[] {
  const currentFiles = new Set(task.allowedFiles.map((file) => file.path));
  const isCode = task.kind === "execution" || task.kind === "code-execution";
  return existing.flatMap((other) => {
    const otherIsCode = other.kind === "execution" || other.kind === "code-execution";
    if (task.conflicts.includes(other.taskId) || other.conflicts.includes(task.taskId)) return [`Task explicitly conflicts with ${other.taskId}`];
    const hasExplicitOrder = task.dependencies.includes(other.taskId) || other.dependencies.includes(task.taskId);
    if (hasExplicitOrder) return [];
    const overlap = other.allowedFiles.find((file) => currentFiles.has(file.path));
    return overlap && isCode && otherIsCode ? [`Task overlaps execution scope with ${other.taskId}: ${overlap.path}`] : [];
  });
}

/** 依赖图不能成环，否则执行者无法确定施工顺序。 */
function hasDependencyCycle(candidate: TaskProposal, existing: TaskProposal[]): boolean {
  const graph = new Map<string, string[]>();
  for (const task of [...existing, candidate]) graph.set(task.taskId, task.dependencies);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const next of graph.get(id) ?? []) if (visit(next)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return [...graph.keys()].some(visit);
}
