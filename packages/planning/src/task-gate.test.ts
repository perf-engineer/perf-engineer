import { describe, expect, it } from "vitest";
import { createClaimId, createEvidenceId, createScenarioId, createTaskId } from "@perf-engineer/contracts";
import type { ClaimGateDecision } from "@perf-engineer/attribution";
import { TaskGate, type TaskProposal } from "./index.js";

/** TaskGate 测试保护 execution 任务必须绑定 verified claim 的规则。 */
describe("TaskGate", () => {
  it("accepts a concrete verified task and rejects an execution task without verified claims", () => {
    const claimId = createClaimId();
    const task: TaskProposal = {
      taskId: createTaskId(), kind: "execution", issueIds: ["issue_lcp"], claimIds: [claimId], evidenceIds: [createEvidenceId()],
      priority: "P1", priorityRationale: "Visible LCP delay affects primary navigation.", title: "Preload hero image",
      currentCodeFacts: ["The hero image is loaded from page.ts."], allowedFiles: [{ path: "/repo/page.ts", digest: "digest" }], prohibitedFiles: [],
      requiredChanges: [{ action: "add preload", description: "Preload the existing hero image." }], preserveBehaviors: ["Do not change hero URL."], dependencies: [], conflicts: [],
      risks: [{ description: "Extra request", mitigation: "Keep current fetch priority." }], acceptanceChecks: [{ kind: "diff", description: "Confirm only page.ts changed." }],
      stopConditions: ["Stop if the image URL is dynamic."], rollbackGuidance: ["Remove the preload tag."], evidenceLimitations: [], repositorySnapshotId: "snapshot"
    };
    const context = {
      confirmedIssueIds: new Set(["issue_lcp"]),
      claimDecisions: new Map<string, ClaimGateDecision>([[claimId, { claimId, status: "accepted", evidenceLevel: "verified-source-mapping", reasons: [], verifiedLocations: [] }]]),
      snapshot: { snapshotId: "snapshot", root: "/repo", scenarioId: createScenarioId(), approvedPaths: ["/repo"], fileDigests: { "/repo/page.ts": "digest" }, createdAt: new Date().toISOString() },
      existingTasks: []
    };
    expect(new TaskGate().evaluate(task, context).status).toBe("accepted");
    context.claimDecisions.set(claimId, { claimId, status: "needs-input", evidenceLevel: "source-candidate", reasons: [], verifiedLocations: [] });
    expect(new TaskGate().evaluate(task, context).status).toBe("rejected");
  });

  it("allows sequential same-file tasks when explicit dependency is declared and guards broad Chinese component splits", () => {
    const claimId = createClaimId();
    const firstTaskId = createTaskId();
    const baseTask: TaskProposal = {
      taskId: firstTaskId, kind: "code-execution", issueIds: ["issue_lcp"], claimIds: [claimId], evidenceIds: [createEvidenceId()],
      priority: "P1", priorityRationale: "Add preconnect to index.html.", title: "为关键 CDN 增加 preconnect",
      currentCodeFacts: ["index.html 缺少 preconnect"], allowedFiles: [{ path: "/repo/index.html", digest: "digest" }], prohibitedFiles: [],
      requiredChanges: [{ action: "add link", description: "添加 preconnect 链接" }], preserveBehaviors: ["不改页面标题"], dependencies: [], conflicts: [],
      risks: [{ description: "无", mitigation: "仅加 head 标签" }], acceptanceChecks: [{ kind: "diff", description: "检查 index.html diff" }],
      stopConditions: ["模板由后端动态拼接时停止"], rollbackGuidance: ["移除新增 link"], evidenceLimitations: [], repositorySnapshotId: "snapshot"
    };
    const context = {
      confirmedIssueIds: new Set(["issue_lcp"]),
      claimDecisions: new Map<string, ClaimGateDecision>([[claimId, { claimId, status: "accepted", evidenceLevel: "verified-source-mapping", reasons: [], verifiedLocations: [] }]]),
      snapshot: { snapshotId: "snapshot", root: "/repo", scenarioId: createScenarioId(), approvedPaths: ["/repo/index.html"], fileDigests: { "/repo/index.html": "digest" }, createdAt: new Date().toISOString() },
      existingTasks: [baseTask]
    };
    const parallelSameFile: TaskProposal = { ...baseTask, taskId: createTaskId(), title: "调整 index.html preload" };
    expect(new TaskGate().evaluate(parallelSameFile, context).status).toBe("rejected");

    const sequentialSameFile: TaskProposal = { ...parallelSameFile, dependencies: [firstTaskId] };
    expect(new TaskGate().evaluate(sequentialSameFile, context).status).toBe("accepted");

    const broadZhSplit: TaskProposal = {
      ...baseTask, taskId: createTaskId(), dependencies: [firstTaskId],
      title: "拆分首页大组件以减少体积", priorityRationale: "首页组件行数过多",
      currentCodeFacts: ["HomePage 文件较大"], requiredChanges: [{ action: "拆分大组件", description: "将首页组件拆成多个子文件" }]
    };
    expect(new TaskGate().evaluate(broadZhSplit, context).status).toBe("rejected");

    const modalLazyLoad: TaskProposal = {
      ...broadZhSplit, taskId: createTaskId(),
      title: "将默认隐藏弹窗改为首次打开懒加载", requiredChanges: [{ action: "惰性挂载弹窗", description: "改为首次点击再挂载弹窗组件" }]
    };
    expect(new TaskGate().evaluate(modalLazyLoad, context).status).toBe("accepted");
  });
});
