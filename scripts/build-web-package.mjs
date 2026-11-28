#!/usr/bin/env node
import { chmod, copyFile, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { renderAllHostBundles } from "./generate-host-plugins.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const WEB_ROOT = join(REPO_ROOT, "packages/web");

function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function writeBundleFile(relPath, content) {
  const absPath = join(WEB_ROOT, relPath);
  await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, content, "utf8");
}

async function buildWebPackage() {
  // 清理旧的打包产物，确保发布包里没有残留文件
  await rm(join(WEB_ROOT, "dist"), { recursive: true, force: true });
  await rm(join(WEB_ROOT, "playbooks"), { recursive: true, force: true });
  await rm(join(WEB_ROOT, "templates"), { recursive: true, force: true });

  // 1. 打包单文件 ESM CLI（内部 @perf-engineer/* 全部打入，第三方外部依赖保留）
  await esbuild({
    entryPoints: [join(WEB_ROOT, "src/cli.ts")],
    outfile: join(WEB_ROOT, "dist/cli.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
    external: [
      "@modelcontextprotocol/sdk",
      "@modelcontextprotocol/sdk/*",
      "chrome-launcher",
      "lighthouse",
      "lighthouse/*",
      "node:*"
    ],
    banner: {
      js: "#!/usr/bin/env node\n"
    }
  });
  await chmod(join(WEB_ROOT, "dist/cli.js"), 0o755);

  // 2. 复制内置首屏诊断 SOP 与可选锁文件
  await mkdir(join(WEB_ROOT, "playbooks"), { recursive: true });
  await copyFile(
    join(REPO_ROOT, "packages/guidance/playbooks/first-screen-sop.md"),
    join(WEB_ROOT, "playbooks/first-screen-sop.md")
  );
  await copyFile(
    join(REPO_ROOT, "packages/guidance/guidance.lock.json"),
    join(WEB_ROOT, "playbooks/guidance.lock.json")
  );

  // 3. 基于单一 Agent Definition 生成脱钩本地仓库、使用 npx @perf-engineer/web 的宿主模板
  const bundles = await renderAllHostBundles(REPO_ROOT);
  const antigravityCaps = JSON.stringify({ hostName: "antigravity", preToolUseHook: true, readOnlyRules: true });
  const cursorCaps = JSON.stringify({ hostName: "cursor", preToolUseHook: false, readOnlyRules: true });
  const codexCaps = JSON.stringify({ hostName: "codex", preToolUseHook: false, readOnlyRules: true });
  const vscodeCaps = JSON.stringify({ hostName: "vscode", preToolUseHook: false, readOnlyRules: false });

  // Antigravity
  await writeBundleFile("templates/antigravity/plugin.json", bundles["adapters/antigravity/plugin.json"]);
  await writeBundleFile(
    "templates/antigravity/mcp_config.json",
    stableJson({
      mcpServers: {
        core: {
          command: "npx",
          args: ["-y", "@perf-engineer/web"],
          env: {
            PERF_ENGINEER_HOST_CAPABILITIES: antigravityCaps
          }
        }
      }
    })
  );
  await writeBundleFile("templates/antigravity/hooks.json", bundles["adapters/antigravity/hooks.json"]);
  await writeBundleFile("templates/antigravity/hooks/readonly-guard.mjs", bundles["adapters/antigravity/hooks/readonly-guard.mjs"]);
  await chmod(join(WEB_ROOT, "templates/antigravity/hooks/readonly-guard.mjs"), 0o755);
  await writeBundleFile("templates/antigravity/rules/AGENTS.md", bundles["adapters/antigravity/rules/AGENTS.md"]);
  await writeBundleFile("templates/antigravity/agents/perf-engineer.md", bundles["adapters/antigravity/agents/perf-engineer.md"]);
  await writeBundleFile("templates/antigravity/skills/perf-diagnose/SKILL.md", bundles["adapters/antigravity/skills/perf-diagnose/SKILL.md"]);
  await writeBundleFile(
    "templates/antigravity/README.md",
    `# Perf Engineer Antigravity Plugin\n\nInstalled via \`@perf-engineer/web\`. Runs Lighthouse-backed read-only web performance diagnostics through MCP.\n`
  );

  // Cursor
  await writeBundleFile(
    "templates/cursor/.cursor/rules/perf-engineer.mdc",
    bundles["adapters/cursor/bundle/.cursor/rules/perf-engineer.mdc"]
  );
  await writeBundleFile(
    "templates/cursor/.cursor/mcp.json",
    stableJson({
      mcpServers: {
        "perf-engineer": {
          command: "npx",
          args: ["-y", "@perf-engineer/web"],
          env: { PERF_ENGINEER_HOST_CAPABILITIES: cursorCaps }
        }
      }
    })
  );

  // Codex
  await writeBundleFile("templates/codex/AGENTS.md", bundles["adapters/codex/bundle/AGENTS.md"]);
  await writeBundleFile(
    "templates/codex/skills/perf-diagnose/SKILL.md",
    bundles["adapters/codex/bundle/skills/perf-diagnose/SKILL.md"]
  );
  await writeBundleFile(
    "templates/codex/mcp-config.json",
    stableJson({
      mcpServers: {
        "perf-engineer": {
          command: "npx",
          args: ["-y", "@perf-engineer/web"],
          env: { PERF_ENGINEER_HOST_CAPABILITIES: codexCaps }
        }
      }
    })
  );

  // VS Code
  await writeBundleFile(
    "templates/vscode/.vscode/mcp.json",
    stableJson({
      servers: {
        "perf-engineer": {
          type: "stdio",
          command: "npx",
          args: ["-y", "@perf-engineer/web"],
          env: { PERF_ENGINEER_HOST_CAPABILITIES: vscodeCaps }
        }
      }
    })
  );

  // 4. 复制文档与许可证到发布包根目录
  await cp(join(REPO_ROOT, "README.md"), join(WEB_ROOT, "README.md"));
  await cp(join(REPO_ROOT, "LICENSE"), join(WEB_ROOT, "LICENSE"));

  console.log("Built @perf-engineer/web bundle into packages/web/dist/cli.js");
}

await buildWebPackage();
