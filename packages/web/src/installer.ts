import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SUPPORTED_CLIENTS = ["antigravity", "cursor", "codex", "vscode", "claude-code"] as const;
export type SupportedClient = (typeof SUPPORTED_CLIENTS)[number];

export interface InstallOptions {
  targetDir?: string;
  global?: boolean;
  dryRun?: boolean;
  templatesRoot?: string;
}

export interface InstallResult {
  client: SupportedClient;
  targetRoot: string;
  writtenFiles: string[];
  nextSteps: string[];
  dryRun: boolean;
}

const CODEX_RULES_START = "<!-- perf-engineer-readonly-rules:start -->";
const CODEX_RULES_END = "<!-- perf-engineer-readonly-rules:end -->";

export function isSupportedClient(value: string): value is SupportedClient {
  return (SUPPORTED_CLIENTS as readonly string[]).includes(value);
}

export function resolveDefaultTemplatesRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../templates");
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

function upsertMarkedSection(existingContent: string, markedBlock: string): string {
  const startIdx = existingContent.indexOf(CODEX_RULES_START);
  const endIdx = existingContent.indexOf(CODEX_RULES_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingContent.slice(0, startIdx).trimEnd();
    const after = existingContent.slice(endIdx + CODEX_RULES_END.length).trimStart();
    return [before, markedBlock, after].filter(Boolean).join("\n\n") + "\n";
  }
  const trimmed = existingContent.trimEnd();
  return trimmed ? `${trimmed}\n\n${markedBlock}\n` : `${markedBlock}\n`;
}

/** 将 @perf-engineer/web 插件配置或规则安全安装到指定 AI 宿主目录。 */
export async function installForClient(client: SupportedClient, options: InstallOptions = {}): Promise<InstallResult> {
  const templatesRoot = options.templatesRoot ?? resolveDefaultTemplatesRoot();
  const dryRun = Boolean(options.dryRun);
  const writtenFiles: string[] = [];

  if (client === "antigravity") {
    const srcDir = join(templatesRoot, "antigravity");
    const targetRoot = options.targetDir ?? join(homedir(), ".gemini", "config", "plugins", "perf-engineer");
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
      targetRoot,
      writtenFiles,
      dryRun,
      nextSteps: [
        "1. 重启或重载 Antigravity 插件，即可启用 perf-engineer 子代理与 /perf-diagnose 技能。",
        "2. 直接在对话里发一句话开始诊断，例如：用 perf-engineer 诊断 https://example.com ，本地仓库 /path/to/repo。"
      ]
    };
  }

  if (client === "cursor") {
    const baseDir = options.global ? join(homedir(), ".cursor") : (options.targetDir ?? process.cwd());
    const mcpPath = options.global ? join(baseDir, "mcp.json") : join(baseDir, ".cursor", "mcp.json");
    const cursorCaps = JSON.stringify({ hostName: "cursor", preToolUseHook: false, readOnlyRules: true });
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

    if (!options.global) {
      const ruleSrc = join(templatesRoot, "cursor", ".cursor", "rules", "perf-engineer.mdc");
      const ruleDst = join(baseDir, ".cursor", "rules", "perf-engineer.mdc");
      const ruleContent = await readFile(ruleSrc, "utf8");
      await ensureTextWrite(ruleDst, ruleContent, dryRun);
      writtenFiles.push(ruleDst);
    }

    return {
      client,
      targetRoot: baseDir,
      writtenFiles,
      dryRun,
      nextSteps: [
        "1. 在 Cursor 设置的 MCP 面板确认 perf-engineer 已开启（如有需要点一次 Refresh）。",
        options.global
          ? "2. 若需只读规则保护，可在项目根目录再运行一次不带 --global 的安装命令。"
          : "2. 已安全合入 .cursor/mcp.json 并写入只读规则 .cursor/rules/perf-engineer.mdc。"
      ]
    };
  }

  if (client === "codex") {
    const baseDir = options.targetDir ?? process.cwd();
    const mcpPath = join(baseDir, "mcp-config.json");
    const codexCaps = JSON.stringify({ hostName: "codex", preToolUseHook: false, readOnlyRules: true });
    await mergeJsonConfig(
      mcpPath,
      (current) =>
        mergeNamedRecord(current, "mcpServers", "perf-engineer", {
          command: "npx",
          args: ["-y", "@perf-engineer/web"],
          env: { PERF_ENGINEER_HOST_CAPABILITIES: codexCaps }
        }),
      dryRun
    );
    writtenFiles.push(mcpPath);

    const skillSrc = join(templatesRoot, "codex", "skills", "perf-diagnose", "SKILL.md");
    const skillDst = join(baseDir, "skills", "perf-diagnose", "SKILL.md");
    await ensureTextWrite(skillDst, await readFile(skillSrc, "utf8"), dryRun);
    writtenFiles.push(skillDst);

    const agentsSrc = join(templatesRoot, "codex", "AGENTS.md");
    const agentsDst = join(baseDir, "AGENTS.md");
    const rawAgents = (await readFile(agentsSrc, "utf8")).trim();
    const markedBlock = `${CODEX_RULES_START}\n${rawAgents}\n${CODEX_RULES_END}`;
    const existingAgents = existsSync(agentsDst) ? await readFile(agentsDst, "utf8") : "";
    await ensureTextWrite(agentsDst, upsertMarkedSection(existingAgents, markedBlock), dryRun);
    writtenFiles.push(agentsDst);

    return {
      client,
      targetRoot: baseDir,
      writtenFiles,
      dryRun,
      nextSteps: [
        "1. 如使用全局 ~/.codex/config.toml，请添加：",
        "   [mcp_servers.perf-engineer]",
        "   command = \"npx\"",
        "   args = [\"-y\", \"@perf-engineer/web\"]",
        "2. 已生成只读规则块至 AGENTS.md（重复安装会自动更新该区块，不影响其他内容）。"
      ]
    };
  }

  if (client === "vscode") {
    const baseDir = options.targetDir ?? process.cwd();
    const mcpPath = join(baseDir, ".vscode", "mcp.json");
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
      targetRoot: baseDir,
      writtenFiles,
      dryRun,
      nextSteps: [
        "1. 打开 VS Code 聊天面板（Agent 模式），确认已启用 .vscode/mcp.json 中的 perf-engineer 服务。",
        "2. 若提示信任 MCP 服务器，确认启用即可开始诊断。"
      ]
    };
  }

  // claude-code
  const baseDir = options.targetDir ?? process.cwd();
  const mcpPath = join(baseDir, ".mcp.json");
  await mergeJsonConfig(
    mcpPath,
    (current) =>
      mergeNamedRecord(current, "mcpServers", "perf-engineer", {
        command: "npx",
        args: ["-y", "@perf-engineer/web"]
      }),
    dryRun
  );
  writtenFiles.push(mcpPath);
  return {
    client,
    targetRoot: baseDir,
    writtenFiles,
    dryRun,
    nextSteps: [
      "1. 已将 perf-engineer 写入当前目录 .mcp.json（项目级共享）。",
      "2. 如希望全局安装到个人 Claude Code，也可直接运行：claude mcp add perf-engineer -- npx -y @perf-engineer/web"
    ]
  };
}
