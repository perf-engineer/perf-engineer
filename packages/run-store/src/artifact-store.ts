import { createHash } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createArtifactId, type ArtifactManifest, type RetentionClass, type Sensitivity } from "@perf-engineer/contracts";

export interface SavedArtifact {
  /** manifest 入库给报告引用，path 是本机实际落盘位置。 */
  manifest: ArtifactManifest;
  path: string;
}

export class ContentAddressedArtifactStore {
  constructor(private readonly rootDirectory: string) {}

  async save(
    content: string | Uint8Array,
    options: { mimeType: string; sensitivity: Sensitivity; retentionClass: RetentionClass }
  ): Promise<SavedArtifact> {
    /** 以内容摘要作为路径，重复 Lighthouse/trace 产物不会重复占空间。 */
    const bytes = typeof content === "string" ? Buffer.from(content) : Buffer.from(content);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const directory = join(this.rootDirectory, digest.slice(0, 2));
    const path = join(directory, digest);
    await mkdir(directory, { recursive: true });
    try {
      await stat(path);
    } catch {
      /** 首次写入采用临时文件再 rename，避免并发读取到未写完的产物。 */
      const temporaryPath = `${path}.${process.pid}.tmp`;
      await writeFile(temporaryPath, bytes, { mode: 0o600 });
      await rename(temporaryPath, path);
    }
    return {
      path,
      manifest: {
        artifactId: createArtifactId(),
        digest,
        mimeType: options.mimeType,
        sizeBytes: bytes.byteLength,
        sensitivity: options.sensitivity,
        retentionClass: options.retentionClass,
        producedAt: new Date().toISOString()
      }
    };
  }

  async removeByDigest(digest: string): Promise<void> {
    /** 只接受 SHA-256 摘要，防止保留策略删除任意路径。 */
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Artifact digest must be a SHA-256 hex digest");
    await rm(join(this.rootDirectory, digest.slice(0, 2), digest), { force: true });
  }
}
