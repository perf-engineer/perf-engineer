import type { ArtifactManifest } from "@perf-engineer/contracts";
import type { ContentAddressedArtifactStore } from "./artifact-store.js";
import type { RunStore } from "./types.js";

export interface RetentionPolicy {
  /** 不同敏感等级的产物保留时间可以分开配置。 */
  transientDays: number;
  standardDays: number;
  restrictedDays: number;
}

export async function purgeExpiredArtifacts(store: RunStore, artifacts: ContentAddressedArtifactStore, policy: RetentionPolicy, now = new Date()): Promise<ArtifactManifest[]> {
  /** 清理时同时删除内容文件和 manifest，保持索引与文件系统一致。 */
  const expired: ArtifactManifest[] = [];
  for (const manifest of await store.listArtifacts()) {
    const retentionDays = retentionDaysFor(manifest, policy);
    if (new Date(manifest.producedAt).getTime() + retentionDays * 86_400_000 > now.getTime()) continue;
    await artifacts.removeByDigest(manifest.digest);
    await store.deleteArtifact(manifest.artifactId);
    expired.push(manifest);
  }
  return expired;
}

function retentionDaysFor(manifest: ArtifactManifest, policy: RetentionPolicy): number {
  /** restricted 默认可给更长或更短周期，由产品侧策略决定。 */
  if (manifest.retentionClass === "transient") return policy.transientDays;
  if (manifest.retentionClass === "restricted") return policy.restrictedDays;
  return policy.standardDays;
}
