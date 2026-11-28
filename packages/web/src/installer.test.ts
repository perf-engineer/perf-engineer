import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { installForClient } from "./installer.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const TEMPLATES_ROOT = resolve(REPO_ROOT, "packages/web/templates");
const BUNDLED_CLI = resolve(REPO_ROOT, "packages/web/dist/cli.js");

beforeAll(() => {
  if (!existsSync(BUNDLED_CLI) || !existsSync(TEMPLATES_ROOT)) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, "scripts/build-web-package.mjs")], {
      cwd: REPO_ROOT,
      stdio: "pipe"
    });
  }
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
  it("installs self-contained plugins and safely merges existing client configs", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "perf-web-install-"));
    try {
      // 1. Antigravity
      const agDir = join(tempDir, "antigravity-plugin");
      const agRes = await installForClient("antigravity", { targetDir: agDir, templatesRoot: TEMPLATES_ROOT });
      expect(agRes.writtenFiles.length).toBeGreaterThanOrEqual(7);
      const agMcp = JSON.parse(await readFile(join(agDir, "mcp_config.json"), "utf8")) as {
        mcpServers: { core: { command: string; args: string[] } };
      };
      expect(agMcp.mcpServers.core.command).toBe("npx");
      expect(agMcp.mcpServers.core.args).toEqual(["-y", "@perf-engineer/web"]);
      const guardMode = (await stat(join(agDir, "hooks/readonly-guard.mjs"))).mode & 0o111;
      expect(guardMode).toBeGreaterThan(0);

      // 2. Cursor (preserves existing mcpServers)
      const cursorDir = join(tempDir, "cursor-proj");
      await mkdir(join(cursorDir, ".cursor"), { recursive: true });
      await writeFile(
        join(cursorDir, ".cursor/mcp.json"),
        JSON.stringify({ mcpServers: { existing: { command: "echo", args: ["ok"] } } }, null, 2)
      );
      await installForClient("cursor", { targetDir: cursorDir, templatesRoot: TEMPLATES_ROOT });
      const cursorMcp = JSON.parse(await readFile(join(cursorDir, ".cursor/mcp.json"), "utf8")) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(cursorMcp.mcpServers.existing?.command).toBe("echo");
      expect(cursorMcp.mcpServers["perf-engineer"]?.args).toEqual(["-y", "@perf-engineer/web"]);
      expect(existsSync(join(cursorDir, ".cursor/rules/perf-engineer.mdc"))).toBe(true);

      // 3. VS Code (preserves existing servers)
      const vscodeDir = join(tempDir, "vscode-proj");
      await mkdir(join(vscodeDir, ".vscode"), { recursive: true });
      await writeFile(
        join(vscodeDir, ".vscode/mcp.json"),
        JSON.stringify({ servers: { other: { type: "stdio", command: "node" } } }, null, 2)
      );
      await installForClient("vscode", { targetDir: vscodeDir, templatesRoot: TEMPLATES_ROOT });
      const vscodeMcp = JSON.parse(await readFile(join(vscodeDir, ".vscode/mcp.json"), "utf8")) as {
        servers: Record<string, { type: string; command: string; args: string[] }>;
      };
      expect(vscodeMcp.servers.other?.command).toBe("node");
      expect(vscodeMcp.servers["perf-engineer"]?.args).toEqual(["-y", "@perf-engineer/web"]);

      // 4. Codex (idempotent AGENTS.md marked section + preserves existing notes)
      const codexDir = join(tempDir, "codex-proj");
      await mkdir(codexDir, { recursive: true });
      await writeFile(join(codexDir, "AGENTS.md"), "# Team Rules\n\nKeep existing notes.\n");
      await installForClient("codex", { targetDir: codexDir, templatesRoot: TEMPLATES_ROOT });
      await installForClient("codex", { targetDir: codexDir, templatesRoot: TEMPLATES_ROOT });
      const agentsText = await readFile(join(codexDir, "AGENTS.md"), "utf8");
      expect(agentsText).toContain("Keep existing notes.");
      expect(agentsText.match(/perf-engineer-readonly-rules:start/g)?.length).toBe(1);
      expect(existsSync(join(codexDir, "skills/perf-diagnose/SKILL.md"))).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("runs bundled MCP server standalone from outside the git repository and serves perf_get_sop", async () => {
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
      await waitForMessage(messages, (m) => m.id === 1);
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
