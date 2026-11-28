import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PolicyViolation, RunId } from "@perf-engineer/contracts";

export interface ActiveRunEntry {
  runId: RunId;
  repositoryPath: string;
  pid: number;
  expiresAt: string;
}

/** 维护供宿主 PreToolUse hook 读取的活跃诊断运行清单（0o600），只拦截正在诊断的仓库。 */
export class ActiveRunRegistry {
  readonly activeRunsFile: string;
  readonly violationsDirectory: string;

  constructor(private readonly stateDirectory: string) {
    this.activeRunsFile = join(stateDirectory, "active-runs.json");
    this.violationsDirectory = join(stateDirectory, "violations");
  }

  async register(entry: ActiveRunEntry): Promise<void> {
    await mkdir(this.stateDirectory, { recursive: true, mode: 0o700 });
    const resolvedRepo = await this.resolveRepoPath(entry.repositoryPath);
    const current = (await this.listActive()).filter((item) => item.runId !== entry.runId);
    current.push({ ...entry, repositoryPath: resolvedRepo });
    await writeFile(this.activeRunsFile, `${JSON.stringify({ runs: current }, null, 2)}\n`, { mode: 0o600 });
    await chmod(this.activeRunsFile, 0o600).catch(() => {});
  }

  async unregister(runId: RunId): Promise<void> {
    if (!existsSync(this.activeRunsFile)) return;
    const current = (await this.listActive()).filter((item) => item.runId !== runId);
    await writeFile(this.activeRunsFile, `${JSON.stringify({ runs: current }, null, 2)}\n`, { mode: 0o600 });
    await chmod(this.activeRunsFile, 0o600).catch(() => {});
  }

  async listActive(nowMs = Date.now()): Promise<ActiveRunEntry[]> {
    if (!existsSync(this.activeRunsFile)) return [];
    try {
      const parsed = JSON.parse(await readFile(this.activeRunsFile, "utf8")) as { runs?: ActiveRunEntry[] };
      const runs = Array.isArray(parsed.runs) ? parsed.runs : [];
      return runs.filter((item) => Date.parse(item.expiresAt) > nowMs && isProcessAlive(item.pid));
    } catch {
      return [];
    }
  }

  async readViolations(runId: RunId): Promise<PolicyViolation[]> {
    const filePath = join(this.violationsDirectory, `${runId}.jsonl`);
    if (!existsSync(filePath)) return [];
    const text = await readFile(filePath, "utf8");
    const violations: PolicyViolation[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Partial<PolicyViolation>;
        if (parsed.timestamp && parsed.toolName && parsed.category && parsed.reason) {
          violations.push({
            timestamp: String(parsed.timestamp),
            toolName: String(parsed.toolName),
            category: String(parsed.category),
            reason: String(parsed.reason),
            blocked: Boolean(parsed.blocked)
          });
        }
      } catch {
        // 忽略损坏的日志行，避免破坏报告编译。
      }
    }
    return violations;
  }

  private async resolveRepoPath(repositoryPath: string): Promise<string> {
    try {
      return await realpath(repositoryPath);
    } catch {
      return resolve(repositoryPath);
    }
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}
