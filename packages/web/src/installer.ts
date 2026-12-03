import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SUPPORTED_CLIENTS = ["antigravity", "cursor", "codex", "vscode", "claude-code"] as const;
export type SupportedClient = (typeof SUPPORTED_CLIENTS)[number];
export type InstallScope = "global" | "project";

export interface InstallOptions {
  targetDir?: string;
  /** 显式安装到项目目录（写入仓库内的隐藏配置目录）；默认 false，安装到用户全局目录。 */
  project?: boolean;
  /** 兼容旧参数：用户全局目录已是默认行为。 */
  global?: boolean;
  /** 覆盖用户主目录（用于测试隔离，默认 os.homedir()）。 */
  homeDir?: string;
  /** 覆盖平台标识（用于 VS Code 用户配置路径解析与测试）。 */
  platform?: NodeJS.Platform;
  /** 覆盖 Windows APPDATA 目录（用于测试）。 */
  appDataDir?: string;
  dryRun?: boolean;
  templatesRoot?: string;
}

export interface InstallResult {
  client: SupportedClient;
  scope: InstallScope;
  targetRoot: string;
  writtenFiles: string[];
  nextSteps: string[];
  dryRun: boolean;
}

export function isSupportedClient(value: string): value is SupportedClient {
  return (SUPPORTED_CLIENTS as readonly string[]).includes(value);
}

export function resolveDefaultTemplatesRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../templates");
}

function resolveVscodeUserDir(home: string, platform: NodeJS.Platform, appDataDir?: string): string {
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Code", "User");
  }
  if (platform === "win32") {
    return join(appDataDir ?? process.env.APPDATA ?? join(home, "AppData", "Roaming"), "Code", "User");
  }
  const xdgConfigHome = process.env.XDG_CONFIG_HOME;
  return join(xdgConfigHome ? xdgConfigHome : join(home, ".config"), "Code", "User");
}

async function ensureTextWrite(filePath: string, content: string, dryRun: boolean): Promise<void> {
  if (dryRun) return;
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

async function mergeJsonConfig(
  filePath: string,
  mutator: (current: Record<string, unknown>) => Record<string, unknown>,
  dryRun: boolean
): Promise<void> {
  let parsed: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    const raw = await readFile(filePath, "utf8");
    const trimmed = raw.trim();
    if (trimmed) {
      let candidate: unknown;
      try {
        candidate = JSON.parse(trimmed);
      } catch (error) {
        throw new Error(`现有配置文件不是合法 JSON，为避免覆盖原有配置已中止：${filePath} (${error instanceof Error ? error.message : String(error)})`);
      }
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        throw new Error(`现有配置文件根节点不是 JSON 对象，已中止写入：${filePath}`);
      }
      parsed = candidate as Record<string, unknown>;
    }
  }
  const updated = mutator({ ...parsed });
  await ensureTextWrite(filePath, `${JSON.stringify(updated, null, 2)}\n`, dryRun);
}

function mergeNamedRecord(
  root: Record<string, unknown>,
  containerKey: string,
  entryKey: string,
  entryValue: Record<string, unknown>
): Record<string, unknown> {
  const existingContainer = root[containerKey];
  const container =
    existingContainer && typeof existingContainer === "object" && !Array.isArray(existingContainer)
      ? { ...(existingContainer as Record<string, unknown>) }
      : {};
  container[entryKey] = entryValue;
  return {
    ...root,
    [containerKey]: container
  };
}

function normalizeTomlTableKey(headerContent: string): string {
  const segments: string[] = [];
  let current = "";
  let inQuote: '"' | "'" | null = null;
  for (let i = 0; i < headerContent.length; i += 1) {
    const ch = headerContent[i]!;
    if (inQuote) {
      if (ch === "\\" && inQuote === '"' && i + 1 < headerContent.length) {
        current += headerContent[i + 1]!;
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === ".") {
      segments.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  segments.push(current.trim());
  return segments.join(".");
}

/** 幂等合入 Codex config.toml 中的 [mcp_servers.perf-engineer] 及其子表，不破坏其他配置与注释。 */
export function upsertCodexTomlServer(existingContent: string, serverBlock: string): string {
  const normalizedBlock = serverBlock.trim();
  const trimmedExisting = existingContent.trim();
  if (!trimmedExisting) {
    return `${normalizedBlock}\n`;
  }

  const lines = existingContent.replace(/\r\n/g, "\n").split("\n");
  const keptLines: string[] = [];
  let skippingPerfEngineerSection = false;
  let insertionIndex: number | null = null;

  for (const line of lines) {
    if (/^\s*\[\[/.test(line)) {
      skippingPerfEngineerSection = false;
      keptLines.push(line);
      continue;
    }
    const tableMatch = line.match(/^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/);
    if (tableMatch) {
      const normalized = normalizeTomlTableKey(tableMatch[1]!.trim());
      const isPerfEngineerTable =
        normalized === "mcp_servers.perf-engineer" || normalized.startsWith("mcp_servers.perf-engineer.");
      if (isPerfEngineerTable) {
        if (insertionIndex === null) {
          insertionIndex = keptLines.length;
        }
        skippingPerfEngineerSection = true;
        continue;
      }
      skippingPerfEngineerSection = false;
    }
    if (!skippingPerfEngineerSection) {
      keptLines.push(line);
    }
  }

  if (insertionIndex !== null) {
    const before = keptLines.slice(0, insertionIndex).join("\n").trimEnd();
    const after = keptLines.slice(insertionIndex).join("\n").trim();
    return [before, normalizedBlock, after].filter(Boolean).join("\n\n") + "\n";
  }

  const before = keptLines.join("\n").trimEnd();
  return before ? `${before}\n\n${normalizedBlock}\n` : `${normalizedBlock}\n`;
}

function buildCodexServerTomlBlock(capabilitiesJson: string): string {
  return [
    "[mcp_servers.perf-engineer]",
    'command = "npx"',
    'args = ["-y", "@perf-engineer/web"]',
    "",
    "[mcp_servers.perf-engineer.env]",
    `PERF_ENGINEER_HOST_CAPABILITIES = '${capabilitiesJson}'`
  ].join("\n");
}

function resolveInstallScope(client: SupportedClient, options: InstallOptions): InstallScope {
  if (options.project && options.global) {
    throw new Error("--project 与 --global 不能同时使用。");
  }
  if (client === "antigravity") {
    if (options.project) {
      throw new Error("Antigravity 插件仅支持用户全局目录（或通过 --dir 指定插件目录），不支持 --project。");
    }
    return "global";
  }
  if (options.project) {
    return "project";
  }
  if (options.targetDir && !options.global) {
    return "project";
  }
  return "global";
}

/** 将 @perf-engineer/web 插件配置或技能安全安装到指定 AI 宿主（默认用户全局目录，零侵入业务仓库）。 */
export async function installForClient(client: SupportedClient, options: InstallOptions = {}): Promise<InstallResult> {
  const templatesRoot = options.templatesRoot ?? resolveDefaultTemplatesRoot();
  const dryRun = Boolean(options.dryRun);
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const scope = resolveInstallScope(client, options);
  const writtenFiles: string[] = [];

  if (client === "antigravity") {
    const srcDir = join(templatesRoot, "antigravity");
    const targetRoot = options.targetDir ?? join(home, ".gemini", "config", "plugins", "perf-engineer");
    if (!existsSync(srcDir)) {
      throw new Error(`未找到内置插件模板目录：${srcDir}，请先运行 npm run build:web。`);
    }
    const expectedFiles = [
      "plugin.json",
      "mcp_config.json",
      "hooks.json",
      "hooks/readonly-guard.mjs",
      "rules/AGENTS.md",
      "agents/perf-engineer.md",
      "skills/perf-diagnose/SKILL.md",
      "README.md"
    ].map((rel) => join(targetRoot, rel));

    if (!dryRun) {
      await mkdir(targetRoot, { recursive: true });
      await cp(srcDir, targetRoot, { recursive: true, force: true });
      const guardPath = join(targetRoot, "hooks", "readonly-guard.mjs");
      if (existsSync(guardPath)) {
        await chmod(guardPath, 0o755);
      }
    }
    writtenFiles.push(...expectedFiles);
    return {
      client,
      scope,
      targetRoot,
      writtenFiles,
      dryRun,
      nextSteps: [
        "1. 重启或重载 Antigravity 插件，即可启用 perf-engineer 子代理、PreToolUse 只读钩子与 /perf-diagnose 技能。",
        "2. 直接在对话里发一句话开始诊断，例如：用 perf-engineer 诊断 https://example.com ，本地仓库 /path/to/repo。"
      ]
    };
  }

  if (client === "cursor") {
    const isProject = scope === "project";
    const baseDir = isProject ? (options.targetDir ?? process.cwd()) : join(home, ".cursor");
    const mcpPath = isProject ? join(baseDir, ".cursor", "mcp.json") : join(baseDir, "mcp.json");
    const cursorCaps = JSON.stringify({ hostName: "cursor", preToolUseHook: false, readOnlyRules: isProject });
    await mergeJsonConfig(
      mcpPath,
      (current) =>
        mergeNamedRecord(current, "mcpServers", "perf-engineer", {
          command: "npx",
          args: ["-y", "@perf-engineer/web"],
          env: { PERF_ENGINEER_HOST_CAPABILITIES: cursorCaps }
        }),
      dryRun
    );
    writtenFiles.push(mcpPath);

    if (isProject) {
      const ruleSrc = join(templatesRoot, "cursor", ".cursor", "rules", "perf-engineer.mdc");
      const ruleDst = join(baseDir, ".cursor", "rules", "perf-engineer.mdc");
      const ruleContent = await readFile(ruleSrc, "utf8");
      await ensureTextWrite(ruleDst, ruleContent, dryRun);
      writtenFiles.push(ruleDst);
    }

    return {
      client,
      scope,
      targetRoot: baseDir,
      writtenFiles,
      dryRun,
      nextSteps: [
        "1. 在 Cursor 设置的 MCP 面板确认 perf-engineer 已开启（如有需要点一次 Refresh）。",
        isProject
          ? "2. 已安全合入项目级 .cursor/mcp.json 并写入只读规则 .cursor/rules/perf-engineer.mdc。"
          : "2. 已安装到用户全局 ~/.cursor/mcp.json（未修改当前业务仓库）；MCP 服务本身已内置只读协议说明。"
      ]
    };
  }

  if (client === "codex") {
    const isProject = scope === "project";
    const baseDir = isProject ? (options.targetDir ?? process.cwd()) : home;
    const configPath = isProject ? join(baseDir, ".codex", "config.toml") : join(home, ".codex", "config.toml");
    const skillDst = isProject
      ? join(baseDir, ".agents", "skills", "perf-diagnose", "SKILL.md")
      : join(home, ".agents", "skills", "perf-diagnose", "SKILL.md");

    const codexCaps = JSON.stringify({ hostName: "codex", preToolUseHook: false, readOnlyRules: true });
    const existingToml = existsSync(configPath) ? await readFile(configPath, "utf8") : "";
    const updatedToml = upsertCodexTomlServer(existingToml, buildCodexServerTomlBlock(codexCaps));
    await ensureTextWrite(configPath, updatedToml, dryRun);
    writtenFiles.push(configPath);

    const skillSrc = join(templatesRoot, "codex", "skills", "perf-diagnose", "SKILL.md");
    await ensureTextWrite(skillDst, await readFile(skillSrc, "utf8"), dryRun);
    writtenFiles.push(skillDst);

    return {
      client,
      scope,
      targetRoot: baseDir,
      writtenFiles,
      dryRun,
      nextSteps: [
        isProject
          ? "1. 已合入项目级 .codex/config.toml 并写入 .agents/skills/perf-diagnose/SKILL.md。"
          : "1. 已合入全局 ~/.codex/config.toml 并安装技能至 ~/.agents/skills/perf-diagnose/SKILL.md（未修改当前业务仓库）。",
        "2. 重启 Codex 会话后，即可直接调用 perf-engineer MCP 工具与 perf-diagnose 技能。"
      ]
    };
  }

  if (client === "vscode") {
    const isProject = scope === "project";
    const baseDir = isProject ? (options.targetDir ?? process.cwd()) : resolveVscodeUserDir(home, platform, options.appDataDir);
    const mcpPath = isProject ? join(baseDir, ".vscode", "mcp.json") : join(baseDir, "mcp.json");
    const vscodeCaps = JSON.stringify({ hostName: "vscode", preToolUseHook: false, readOnlyRules: false });
    await mergeJsonConfig(
      mcpPath,
      (current) =>
        mergeNamedRecord(current, "servers", "perf-engineer", {
          type: "stdio",
          command: "npx",
          args: ["-y", "@perf-engineer/web"],
          env: { PERF_ENGINEER_HOST_CAPABILITIES: vscodeCaps }
        }),
      dryRun
    );
    writtenFiles.push(mcpPath);

    return {
      client,
      scope,
      targetRoot: baseDir,
      writtenFiles,
      dryRun,
      nextSteps: [
        isProject
          ? "1. 打开 VS Code 聊天面板（Agent 模式），确认已启用项目级 .vscode/mcp.json 中的 perf-engineer 服务。"
          : "1. 打开 VS Code 聊天面板（Agent 模式），确认已启用用户级 mcp.json 中的 perf-engineer 服务（未修改当前业务仓库）。",
        "2. 若提示信任 MCP 服务器，确认启用即可开始诊断。"
      ]
    };
  }

  // claude-code
  const isProject = scope === "project";
  const baseDir = isProject ? (options.targetDir ?? process.cwd()) : home;
  const mcpPath = isProject ? join(baseDir, ".mcp.json") : join(home, ".claude.json");
  const skillDst = isProject
    ? join(baseDir, ".claude", "skills", "perf-diagnose", "SKILL.md")
    : join(home, ".claude", "skills", "perf-diagnose", "SKILL.md");
  const claudeCaps = JSON.stringify({ hostName: "claude-code", preToolUseHook: false, readOnlyRules: true });

  await mergeJsonConfig(
    mcpPath,
    (current) =>
      mergeNamedRecord(current, "mcpServers", "perf-engineer", {
        command: "npx",
        args: ["-y", "@perf-engineer/web"],
        env: { PERF_ENGINEER_HOST_CAPABILITIES: claudeCaps }
      }),
    dryRun
  );
  writtenFiles.push(mcpPath);

  const skillSrc = join(templatesRoot, "codex", "skills", "perf-diagnose", "SKILL.md");
  await ensureTextWrite(skillDst, await readFile(skillSrc, "utf8"), dryRun);
  writtenFiles.push(skillDst);

  return {
    client,
    scope,
    targetRoot: baseDir,
    writtenFiles,
    dryRun,
    nextSteps: [
      isProject
        ? "1. 已合入项目级 .mcp.json 并写入 .claude/skills/perf-diagnose/SKILL.md。"
        : "1. 已合入用户级 ~/.claude.json 并安装技能至 ~/.claude/skills/perf-diagnose/SKILL.md（未修改当前业务仓库）。",
      "2. 重启 Claude Code 会话后，即可使用 perf-engineer MCP 工具与 /perf-diagnose 技能。"
    ]
  };
}
