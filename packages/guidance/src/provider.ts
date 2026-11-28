import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EvidenceId } from "@perf-engineer/contracts";
import { redactText } from "@perf-engineer/core";

export type GuidanceDomain = "performance" | "core-web-vitals";

export interface LockedSkill {
  /** LockedSkill 固定名称、路径和摘要，避免社区 skill 悄悄变更影响诊断口径。 */
  name: GuidanceDomain;
  path: string;
  sha256: string;
}

export interface GuidanceLock {
  provider: string;
  repository: string;
  revision: string;
  skills: LockedSkill[];
}

export interface GuidanceBundle {
  /** GuidanceBundle 只提供建议，不具备覆盖运行时证据或源码证据的权威。 */
  provider: string;
  version: string;
  integrityDigest: string;
  allowedDomains: GuidanceDomain[];
  instructions: string;
  authority: "advisory";
}

export interface GuidanceObservation {
  issueId: string;
  evidenceIds: EvidenceId[];
  category: string;
  observedValues: Record<string, number | string>;
  targetDescription: string;
}

export interface MetricTarget {
  metric: string;
  value: number;
  source: "project" | "user" | "reference";
}

export function labelMetricTarget(metric: string, value: number, source: MetricTarget["source"]): MetricTarget {
  /** 指标阈值来源要显式标记，区分项目目标、用户目标和通用参考值。 */
  return { metric, value, source };
}

export class GuidanceIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuidanceIntegrityError";
  }
}

export class PinnedPerformanceGuidanceProvider {
  constructor(private readonly lock: GuidanceLock) {}

  async load(skillRoot: string): Promise<GuidanceBundle> {
    /** 加载时先验摘要，确保使用的是锁定版本的 web-quality-skills。 */
    const contents: Array<{ skill: LockedSkill; content: string }> = [];
    for (const skill of this.lock.skills) {
      if (skill.name !== "performance" && skill.name !== "core-web-vitals") {
        throw new GuidanceIntegrityError(`Unapproved guidance domain: ${skill.name}`);
      }
      const absolutePath = resolve(skillRoot, skill.path);
      if (!absolutePath.startsWith(`${resolve(skillRoot)}/`)) throw new GuidanceIntegrityError(`Skill path escapes configured root: ${skill.path}`);
      let content: string;
      try {
        content = await readFile(absolutePath, "utf8");
      } catch (error) {
        throw new GuidanceIntegrityError(`Pinned skill is unavailable: ${skill.name} (${error instanceof Error ? error.message : String(error)})`);
      }
      const digest = sha256(content);
      if (digest !== skill.sha256) throw new GuidanceIntegrityError(`Pinned skill digest mismatch: ${skill.name}`);
      contents.push({ skill, content });
    }
    const integrityDigest = sha256(contents.map(({ skill }) => `${skill.name}:${skill.sha256}`).join("\n"));
    return {
      provider: this.lock.provider,
      version: this.lock.revision,
      integrityDigest,
      allowedDomains: ["performance", "core-web-vitals"],
      instructions: contents.map(({ skill, content }) => `## Advisory skill: ${skill.name}\n\n${content}`).join("\n\n"),
      authority: "advisory"
    };
  }

  projectObservations(observations: GuidanceObservation[]): string {
    /** 传给 guidance 的观察值先脱敏，skill 只获得必要性能事实。 */
    const normalized = observations.map((observation) => ({
      issueId: observation.issueId,
      evidenceIds: observation.evidenceIds,
      category: redactText(observation.category),
      observedValues: observation.observedValues,
      targetDescription: redactText(observation.targetDescription)
    }));
    return JSON.stringify(normalized, null, 2);
  }
}

export function parseGuidanceLock(value: unknown): GuidanceLock {
  /** lock 文件结构错误时立即失败，避免回退到未锁定的经验规则。 */
  if (typeof value !== "object" || value === null) throw new GuidanceIntegrityError("Guidance lock must be an object");
  const lock = value as Partial<GuidanceLock>;
  if (!lock.provider || !lock.repository || !lock.revision || !Array.isArray(lock.skills)) {
    throw new GuidanceIntegrityError("Guidance lock is incomplete");
  }
  return lock as GuidanceLock;
}

export async function loadGuidanceLock(lockPath: string): Promise<GuidanceLock> {
  return parseGuidanceLock(JSON.parse(await readFile(join(lockPath), "utf8")));
}

function sha256(content: string): string {
  /** 所有完整性校验统一使用 SHA-256。 */
  return createHash("sha256").update(content).digest("hex");
}
