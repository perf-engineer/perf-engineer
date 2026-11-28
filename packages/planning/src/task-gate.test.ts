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
});
