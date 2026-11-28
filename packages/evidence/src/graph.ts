import { createHash } from "node:crypto";
import type { RunId, ScenarioId } from "@perf-engineer/contracts";

/** Evidence Graph 是报告可信度的主干：每个结论都应能追溯上游证据。 */
export type EvidenceNodeType =
  | "Scenario"
  | "Measurement"
  | "Observation"
  | "RuntimeTarget"
  | "SourceClaim"
  | "VerifiedSourceMapping"
  | "OptimizationHypothesis"
  | "TaskProposal"
  | "PublishedTask";

export type EvidenceEdgeType = "OBSERVED_IN" | "TARGETS" | "SUPPORTED_BY" | "MAPS_TO" | "PROPOSES_CHANGE_FOR" | "COMPILED_AS";

export interface EvidenceNode<T = Record<string, unknown>> {
  id: string;
  runId: RunId;
  scenarioId: ScenarioId;
  type: EvidenceNodeType;
  schemaVersion: string;
  revision: number;
  producer: string;
  upstreamIds: string[];
  payload: T;
  integrityDigest: string;
  createdAt: string;
}

export interface EvidenceEdge {
  from: string;
  to: string;
  type: EvidenceEdgeType;
}

export class EvidenceGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceGraphError";
  }
}

/** 运行内的证据节点和边，负责校验上游 run/scenario 一致性。 */
export class EvidenceGraph {
  private readonly nodes = new Map<string, EvidenceNode>();
  private readonly edges: EvidenceEdge[] = [];

  addNode<T>(input: Omit<EvidenceNode<T>, "integrityDigest" | "createdAt">): EvidenceNode<T> {
    if (this.nodes.has(input.id)) throw new EvidenceGraphError(`Evidence node already exists: ${input.id}`);
    // 上游证据必须已经存在且同属一个 run/scenario，防止跨运行拼证据。
    for (const upstreamId of input.upstreamIds) {
      const upstream = this.nodes.get(upstreamId);
      if (!upstream) throw new EvidenceGraphError(`Missing upstream evidence node: ${upstreamId}`);
      if (upstream.runId !== input.runId || upstream.scenarioId !== input.scenarioId) {
        throw new EvidenceGraphError(`Upstream evidence belongs to a different run or scenario: ${upstreamId}`);
      }
    }
    const node: EvidenceNode<T> = {
      ...input,
      upstreamIds: [...input.upstreamIds],
      integrityDigest: digest({ ...input, upstreamIds: [...input.upstreamIds] }),
      createdAt: new Date().toISOString()
    };
    this.nodes.set(node.id, node as EvidenceNode);
    return node;
  }

  addEdge(edge: EvidenceEdge): void {
    if (!this.nodes.has(edge.from) || !this.nodes.has(edge.to)) throw new EvidenceGraphError("Evidence edge references a missing node");
    if (this.edges.some((existing) => existing.from === edge.from && existing.to === edge.to && existing.type === edge.type)) return;
    this.edges.push(edge);
  }

  getNode<T = Record<string, unknown>>(id: string): EvidenceNode<T> | undefined {
    return this.nodes.get(id) as EvidenceNode<T> | undefined;
  }

  traceUpstream(id: string): EvidenceNode[] {
    const seen = new Set<string>();
    const visit = (nodeId: string): void => {
      if (seen.has(nodeId)) return;
      seen.add(nodeId);
      const node = this.nodes.get(nodeId);
      if (!node) throw new EvidenceGraphError(`Cannot trace missing node: ${nodeId}`);
      for (const upstreamId of node.upstreamIds) visit(upstreamId);
    };
    visit(id);
    return [...seen].map((nodeId) => this.nodes.get(nodeId)!).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  listNodes(runId: RunId): EvidenceNode[] {
    return [...this.nodes.values()].filter((node) => node.runId === runId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  listEdges(): EvidenceEdge[] {
    return [...this.edges];
  }
}

/** digest 用于发现证据节点内容漂移，不用于加密或权限判断。 */
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
