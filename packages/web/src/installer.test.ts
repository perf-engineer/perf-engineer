import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { installForClient, upsertCodexTomlServer } from "./installer.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const TEMPLATES_ROOT = resolve(REPO_ROOT, "packages/web/templates");
const BUNDLED_CLI = resolve(REPO_ROOT, "packages/web/dist/cli.js");

beforeAll(() => {
  execFileSync(process.execPath, [resolve(REPO_ROOT, "scripts/build-web-package.mjs")], {
    cwd: REPO_ROOT,
    stdio: "pipe"
  });
});

function sendJsonRpc(child: ReturnType<typeof spawn>, payload: Record<string, unknown>): void {
  child.stdin!.write(`${JSON.stringify(payload)}\n`);
}

async function waitForMessage(
  messages: Array<Record<string, unknown>>,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 10_000
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for JSON-RPC response. Received: ${JSON.stringify(messages)}`);
}

describe("@perf-engineer/web installer and standalone bundle", () => {
  it("defaults all clients to user-global directories without touching project repos", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "perf-web-global-"));
    const fakeHome = join(tempDir, "home");
    await mkdir(fakeHome, { recursive: true });
    try {
      // 1. Antigravity (user-global plugin)
      const agRes = await installForClient("antigravity", { homeDir: fakeHome, templatesRoot: TEMPLATES_ROOT });
      expect(agRes.scope).toBe("global");
      expect(agRes.targetRoot).toBe(join(fakeHome, ".gemini/config/plugins/perf-engineer"));
      expect(agRes.writtenFiles.length).toBeGreaterThanOrEqual(7);
      const agMcp = JSON.parse(await readFile(join(agRes.targetRoot, "mcp_config.json"), "utf8")) as {
        mcpServers: { core: { command: string; args: string[] } };
      };
      expect(agMcp.mcpServers.core.command).toBe("npx");
      expect(agMcp.mcpServers.core.args).toEqual(["-y", "@perf-engineer/web"]);
      const guardMode = (await stat(join(agRes.targetRoot, "hooks/readonly-guard.mjs"))).mode & 0o111;
      expect(guardMode).toBeGreaterThan(0);

      // 2. Codex (user-global ~/.codex/config.toml + ~/.agents/skills/perf-diagnose/SKILL.md)
      const codexConfigPath = join(fakeHome, ".codex/config.toml");
      await mkdir(join(fakeHome, ".codex"), { recursive: true });
      await writeFile(
        codexConfigPath,
        [
          'model = "gpt-5.4"',
          "",
          "[mcp_servers.existing]",
          'command = "echo"',
          'args = ["hi"]',
          "",
          '[mcp_servers."perf-engineer"]',
          'command = "old"',
          "",
          "[[custom_list]]",
          'name = "keep-me"',
          ""
        ].join("\n"),
        "utf8"
      );
      const codexFirst = await installForClient("codex", { homeDir: fakeHome, templatesRoot: TEMPLATES_ROOT });
      const tomlAfterFirst = await readFile(codexConfigPath, "utf8");
      await installForClient("codex", { homeDir: fakeHome, templatesRoot: TEMPLATES_ROOT });
      const tomlAfterSecond = await readFile(codexConfigPath, "utf8");

      expect(codexFirst.scope).toBe("global");
      expect(tomlAfterSecond).toBe(tomlAfterFirst);
      expect(tomlAfterSecond).toContain('model = "gpt-5.4"');
      expect(tomlAfterSecond).toContain("[mcp_servers.existing]");
      expect(tomlAfterSecond).toContain("[[custom_list]]");
      expect(tomlAfterSecond).toContain('name = "keep-me"');
      expect(tomlAfterSecond).not.toContain('command = "old"');
      expect(tomlAfterSecond.match(/\[mcp_servers\.perf-engineer\]/g)?.length).toBe(1);
      expect(tomlAfterSecond).toContain("[mcp_servers.perf-engineer.env]");
      expect(existsSync(join(fakeHome, ".agents/skills/perf-diagnose/SKILL.md"))).toBe(true);
      expect(existsSync(join(fakeHome, "mcp-config.json"))).toBe(false);
      expect(existsSync(join(fakeHome, "AGENTS.md"))).toBe(false);

      // 3. Claude Code (user-global ~/.claude.json + ~/.claude/skills/perf-diagnose/SKILL.md)
      await writeFile(
        join(fakeHome, ".claude.json"),
        JSON.stringify({ numStartups: 5, mcpServers: { other: { command: "node", args: ["a.js"] } } }, null, 2)
      );
      const claudeRes = await installForClient("claude-code", { homeDir: fakeHome, templatesRoot: TEMPLATES_ROOT });
      expect(claudeRes.scope).toBe("global");
      const claudeJson = JSON.parse(await readFile(join(fakeHome, ".claude.json"), "utf8")) as {
        numStartups: number;
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(claudeJson.numStartups).toBe(5);
      expect(claudeJson.mcpServers.other?.command).toBe("node");
      expect(claudeJson.mcpServers["perf-engineer"]?.args).toEqual(["-y", "@perf-engineer/web"]);
      expect(existsSync(join(fakeHome, ".claude/skills/perf-diagnose/SKILL.md"))).toBe(true);

      // 4. Cursor (user-global ~/.cursor/mcp.json only)
      await mkdir(join(fakeHome, ".cursor"), { recursive: true });
      await writeFile(
        join(fakeHome, ".cursor/mcp.json"),
        JSON.stringify({ mcpServers: { existing: { command: "echo", args: ["ok"] } } }, null, 2)
      );
      const cursorRes = await installForClient("cursor", { homeDir: fakeHome, templatesRoot: TEMPLATES_ROOT });
      expect(cursorRes.scope).toBe("global");
      const cursorMcp = JSON.parse(await readFile(join(fakeHome, ".cursor/mcp.json"), "utf8")) as {
        mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
      };
      expect(cursorMcp.mcpServers.existing?.command).toBe("echo");
      expect(cursorMcp.mcpServers["perf-engineer"]?.args).toEqual(["-y", "@perf-engineer/web"]);
      expect(cursorMcp.mcpServers["perf-engineer"]?.env?.PERF_ENGINEER_HOST_CAPABILITIES).toContain('"readOnlyRules":false');
      expect(existsSync(join(fakeHome, ".cursor/rules/perf-engineer.mdc"))).toBe(false);

      // 5. VS Code (user-global platform config)
      const vscodeUserDir = join(fakeHome, "Library/Application Support/Code/User");
      await mkdir(vscodeUserDir, { recursive: true });
      await writeFile(
        join(vscodeUserDir, "mcp.json"),
        JSON.stringify({ servers: { other: { type: "stdio", command: "node" } } }, null, 2)
      );
      const vscodeRes = await installForClient("vscode", {
        homeDir: fakeHome,
        platform: "darwin",
        templatesRoot: TEMPLATES_ROOT
      });
      expect(vscodeRes.scope).toBe("global");
      const vscodeMcp = JSON.parse(await readFile(join(vscodeUserDir, "mcp.json"), "utf8")) as {
        servers: Record<string, { type: string; command: string; args: string[] }>;
      };
      expect(vscodeMcp.servers.other?.command).toBe("node");
      expect(vscodeMcp.servers["perf-engineer"]?.args).toEqual(["-y", "@perf-engineer/web"]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("supports explicit --project scoped installs into hidden repo directories and dry-run", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "perf-web-project-"));
    try {
      // Cursor project install (includes .cursor/rules/perf-engineer.mdc)
      const cursorDir = join(tempDir, "cursor-proj");
      const cursorRes = await installForClient("cursor", {
        project: true,
        targetDir: cursorDir,
        templatesRoot: TEMPLATES_ROOT
      });
      expect(cursorRes.scope).toBe("project");
      const cursorMcp = JSON.parse(await readFile(join(cursorDir, ".cursor/mcp.json"), "utf8")) as {
        mcpServers: Record<string, { env?: Record<string, string> }>;
      };
      expect(cursorMcp.mcpServers["perf-engineer"]?.env?.PERF_ENGINEER_HOST_CAPABILITIES).toContain('"readOnlyRules":true');
      expect(existsSync(join(cursorDir, ".cursor/rules/perf-engineer.mdc"))).toBe(true);

      // Codex project install (.codex/config.toml + .agents/skills/perf-diagnose/SKILL.md)
      const codexDir = join(tempDir, "codex-proj");
      const codexRes = await installForClient("codex", {
        project: true,
        targetDir: codexDir,
        templatesRoot: TEMPLATES_ROOT
      });
      expect(codexRes.scope).toBe("project");
      expect(existsSync(join(codexDir, ".codex/config.toml"))).toBe(true);
      expect(existsSync(join(codexDir, ".agents/skills/perf-diagnose/SKILL.md"))).toBe(true);
      expect(existsSync(join(codexDir, "mcp-config.json"))).toBe(false);
      expect(existsSync(join(codexDir, "AGENTS.md"))).toBe(false);

      // Claude Code project install (.mcp.json + .claude/skills/perf-diagnose/SKILL.md)
      const claudeDir = join(tempDir, "claude-proj");
      const claudeRes = await installForClient("claude-code", {
        project: true,
        targetDir: claudeDir,
        templatesRoot: TEMPLATES_ROOT
      });
      expect(claudeRes.scope).toBe("project");
      expect(existsSync(join(claudeDir, ".mcp.json"))).toBe(true);
      expect(existsSync(join(claudeDir, ".claude/skills/perf-diagnose/SKILL.md"))).toBe(true);

      // VS Code project install (.vscode/mcp.json)
      const vscodeDir = join(tempDir, "vscode-proj");
      const vscodeRes = await installForClient("vscode", {
        project: true,
        targetDir: vscodeDir,
        templatesRoot: TEMPLATES_ROOT
      });
      expect(vscodeRes.scope).toBe("project");
      expect(existsSync(join(vscodeDir, ".vscode/mcp.json"))).toBe(true);

      // dry-run writes nothing
      const dryDir = join(tempDir, "dry-run-proj");
      const dryRes = await installForClient("codex", {
        project: true,
        targetDir: dryDir,
        dryRun: true,
        templatesRoot: TEMPLATES_ROOT
      });
      expect(dryRes.dryRun).toBe(true);
      expect(existsSync(dryDir)).toBe(false);

      // conflicting flags / unsupported project flag on antigravity
      await expect(
        installForClient("codex", { project: true, global: true, templatesRoot: TEMPLATES_ROOT })
      ).rejects.toThrow("--project");
      await expect(
        installForClient("antigravity", { project: true, templatesRoot: TEMPLATES_ROOT })
      ).rejects.toThrow("Antigravity");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("handles empty and comment-heavy Codex TOML files safely", () => {
    const block = '[mcp_servers.perf-engineer]\ncommand = "npx"\nargs = ["-y", "@perf-engineer/web"]';
    expect(upsertCodexTomlServer("", block)).toBe(`${block}\n`);

    const withComments = '# User config\nmodel = "gpt-5"\n\n[projects."/a/b"]\ntrust_level = "trusted"\n';
    const merged = upsertCodexTomlServer(withComments, block);
    expect(merged).toContain("# User config");
    expect(merged).toContain('[projects."/a/b"]');
    expect(upsertCodexTomlServer(merged, block)).toBe(merged);
  });

  it("runs bundled MCP server standalone, sends read-only instructions on initialize, and serves perf_get_sop", async () => {
    expect(existsSync(BUNDLED_CLI)).toBe(true);
    const workDir = await mkdtemp(join(tmpdir(), "perf-web-cli-"));
    const child = spawn(process.execPath, [BUNDLED_CLI], {
      cwd: workDir,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PERF_ENGINEER_DATA_DIR: join(workDir, "data"),
        PERF_ENGINEER_STATE_DIR: join(workDir, "state")
      }
    });

    const messages: Array<Record<string, unknown>> = [];
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          messages.push(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // ignore non-json noise if any
        }
      }
    });

    try {
      sendJsonRpc(child, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "standalone-smoke", version: "0.1.0" }
        }
      });
      const initResp = await waitForMessage(messages, (m) => m.id === 1);
      const instructions = (initResp.result as { instructions?: string } | undefined)?.instructions ?? "";
      expect(instructions).toContain("strictly read-only");
      expect(instructions).toContain("perf_create_run");

      sendJsonRpc(child, { jsonrpc: "2.0", method: "notifications/initialized" });

      sendJsonRpc(child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const listResp = await waitForMessage(messages, (m) => m.id === 2);
      const tools = ((listResp.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
      expect(tools.length).toBe(24);
      expect(tools).toContain("perf_get_sop");

      sendJsonRpc(child, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "perf_get_sop", arguments: {} }
      });
      const sopResp = await waitForMessage(messages, (m) => m.id === 3);
      const sopText = ((sopResp.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? "";
      expect(sopText).toContain("first-screen-sop");
      expect(sopText).toContain("Bundle 瘦身与拆包治理");
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolveExit) => child.once("exit", resolveExit));
      await rm(workDir, { recursive: true, force: true });
    }
  }, 15_000);
});
