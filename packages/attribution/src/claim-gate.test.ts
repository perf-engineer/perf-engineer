import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createClaimId, createEvidenceId, createRunId, createScenarioId } from "@perf-engineer/contracts";
import { LocalRepositoryEvidencePort } from "@perf-engineer/core";
import { EvidenceGraph } from "@perf-engineer/evidence";
import { ClaimGate, createRepositorySnapshot, type SourceClaim } from "./index.js";

/** ClaimGate 测试保护源码锚点校验和文件漂移后的 stale 降级。 */
describe("ClaimGate", () => {
  it("accepts anchored evidence and rejects stale source", async () => {
    const root = await mkdtemp(join(tmpdir(), "perf-claim-"));
    try {
      const file = join(root, "page.ts");
      const snippet = "export const preloadHero = true;";
      await writeFile(file, `${snippet}\n`);
      const digest = createHash("sha256").update(`${snippet}\n`).digest("hex");
      const runId = createRunId();
      const scenarioId = createScenarioId();
      const evidenceId = createEvidenceId();
      const graph = new EvidenceGraph();
      graph.addNode({ id: evidenceId, runId, scenarioId, type: "Observation", schemaVersion: "1", revision: 0, producer: "test", upstreamIds: [], payload: {} });
      const claim: SourceClaim = {
        claimId: createClaimId(), revision: 0, issueId: "issue_lcp", statement: "Hero preload is controlled here.",
        sourceRole: "component",
        whyThisFile: "The target route imports this file and the claim maps the observed hero request to this source.",
        runtimeUrls: ["https://example.com/hero.webp"],
        initiatorChain: ["document -> page.ts"],
        buildOutputMapping: ["page.ts -> page.js"],
        searchedAlternatives: [{ path: join(root, "other.ts"), reason: "No matching route or hero asset reference" }],
        confidence: "high",
        locations: [{ path: file, startLine: 1, endLine: 1, snippet, fileDigest: digest }], runtimeEvidenceIds: [evidenceId],
        mappingEvidence: [{ kind: "url", runtimeEvidenceId: evidenceId, description: "The resource URL matches the hero request." }],
        causalEvidence: [{ kind: "render-delay", runtimeEvidenceId: evidenceId, description: "Delayed hero preload postpones LCP element render." }],
        supportingEvidence: [], counterEvidence: [], alternatives: [], unknowns: [], preserveBehaviors: ["Keep hero visible"], suggestedChecks: []
      };
      const snapshot = createRepositorySnapshot(root, scenarioId, [root], { [file]: digest }, { snapshotId: "snapshot" });
      const gate = new ClaimGate(new LocalRepositoryEvidencePort(root), graph);
      expect(await gate.evaluate(claim, snapshot)).toMatchObject({ status: "accepted", reasons: [] });
      const claimWithoutCausal: SourceClaim = { ...claim };
      delete claimWithoutCausal.causalEvidence;
      expect((await gate.evaluate(claimWithoutCausal, snapshot)).status).toBe("needs-input");
      await writeFile(file, "export const preloadHero = false;\n");
      expect((await gate.evaluate(claim, snapshot)).status).toBe("stale");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
