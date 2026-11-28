import { createHash } from "node:crypto";
import { realpath, readFile, lstat } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";

/** 仓库证据端口只提供只读校验能力，不负责理解源码语义。 */
export interface ResolvedRoot {
  root: string;
  realRoot: string;
}

export interface RepositoryState {
  root: string;
  branch?: string;
  dirty?: boolean;
}

export interface RepositoryEvidencePort {
  resolveRoot(inputPath: string): Promise<ResolvedRoot>;
  getRepositoryState(root: string): Promise<RepositoryState>;
  readRange(path: string, startLine: number, endLine: number): Promise<string>;
  digestFile(path: string): Promise<string>;
  verifyContainedPath(path: string): Promise<boolean>;
}

export class RepositoryBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositoryBoundaryError";
  }
}

/** 本地实现只做边界、digest、行号和 snippet 校验，源码理解交给宿主 Agent。 */
export class LocalRepositoryEvidencePort implements RepositoryEvidencePort {
  private readonly realRootPromise: Promise<string>;

  constructor(private readonly approvedRoot: string) {
    this.realRootPromise = realpath(approvedRoot);
  }

  async resolveRoot(inputPath: string): Promise<ResolvedRoot> {
    const realRoot = await this.realRootPromise;
    const candidate = await realpath(inputPath);
    if (!isContained(realRoot, candidate)) throw new RepositoryBoundaryError("Repository root is outside approved boundary");
    return { root: inputPath, realRoot: candidate };
  }

  async getRepositoryState(root: string): Promise<RepositoryState> {
    const resolved = await this.resolveRoot(root);
    return { root: resolved.realRoot };
  }

  async readRange(path: string, startLine: number, endLine: number): Promise<string> {
    if (startLine < 1 || endLine < startLine) throw new RepositoryBoundaryError("Invalid source line range");
    const realPath = await this.assertContainedFile(path);
    const lines = (await readFile(realPath, "utf8")).split(/\r?\n/);
    if (endLine > lines.length) throw new RepositoryBoundaryError("Source line range exceeds file length");
    return lines.slice(startLine - 1, endLine).join("\n");
  }

  async digestFile(path: string): Promise<string> {
    const realPath = await this.assertContainedFile(path);
    return createHash("sha256").update(await readFile(realPath)).digest("hex");
  }

  async verifyContainedPath(path: string): Promise<boolean> {
    try {
      await this.assertContainedFile(path);
      return true;
    } catch {
      return false;
    }
  }

  private async assertContainedFile(path: string): Promise<string> {
    const realRoot = await this.realRootPromise;
    const lexical = resolve(path);
    // 先解析父目录，避免 /var -> /private/var 这类平台别名被误判为越界。
    const realParent = await realpath(dirname(lexical));
    if (!isContained(realRoot, realParent)) throw new RepositoryBoundaryError("Path escapes approved repository root");
    const status = await lstat(lexical);
    if (!status.isFile() && !status.isSymbolicLink()) throw new RepositoryBoundaryError("Source reference is not a file");
    const realPath = await realpath(lexical);
    if (!isContained(realRoot, realPath)) throw new RepositoryBoundaryError("Symbolic link escapes approved repository root");
    return realPath;
  }
}

/** 同时做 realpath 和相对路径校验，防止符号链接跳出批准仓库。 */
function isContained(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !path.includes(`${sep}..${sep}`));
}
