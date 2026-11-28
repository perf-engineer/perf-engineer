import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { CompiledArtifacts } from "./compiler.js";

export interface PublishedArtifacts {
  /** 三个路径分别对应人读报告、施工单和机器可读 manifest。 */
  reportPath: string;
  taskSheetPath: string;
  manifestPath: string;
}

export async function publishArtifacts(outputDirectory: string, artifacts: CompiledArtifacts, manifest: Record<string, unknown>): Promise<PublishedArtifacts> {
  /** 发布目录收紧权限，避免敏感诊断产物被其他本机用户读取。 */
  const directory = resolve(outputDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const reportPath = join(directory, "report.md");
  const taskSheetPath = join(directory, "perf-tasks.md");
  const manifestPath = join(directory, "manifest.json");
  await atomicWrite(reportPath, artifacts.report);
  await atomicWrite(taskSheetPath, artifacts.taskSheet);
  await atomicWrite(manifestPath, JSON.stringify(manifest, null, 2));
  return { reportPath, taskSheetPath, manifestPath };
}

async function atomicWrite(path: string, content: string): Promise<void> {
  /** 原子写入避免外部工具读到半截 report/tasks。 */
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}
