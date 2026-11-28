#!/usr/bin/env node
// Generated from Perf Engineer Agent Definition v2.0.0. Do not edit by hand; run npm run generate:plugins.
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.PERF_ENGINEER_ROOT
  ? resolve(process.env.PERF_ENGINEER_ROOT)
  : resolve(__dirname, "../../..");
const cliPath = resolve(repoRoot, "packages/mcp-server/dist/cli.js");
await import(pathToFileURL(cliPath).href);
