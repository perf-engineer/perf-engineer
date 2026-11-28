import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMeasurementId, createScenarioId, type ScenarioDefinition } from "@perf-engineer/contracts";
import {
  BrowserSessionBroker,
  CoreVisibleLoginLauncher,
  collectBaseline,
  detectVisibleBrowserCapability,
  isAbortError,
  projectDiagnostics,
  type BrowserMeasurement
} from "./index.js";

const scenario: ScenarioDefinition = {
  scenarioId: createScenarioId(),
  scenarioVersion: "scn-v1",
  requestedUrl: "https://example.com/login",
  allowedOrigins: ["https://example.com"],
  navigationSteps: [],
  authState: "authenticated",
  device: { id: "desktop", userAgent: "test", mobile: false },
  viewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
  network: { id: "4g", downloadKbps: 1600, uploadKbps: 750, latencyMs: 150 },
  cpuSlowdownMultiplier: 4,
  cachePolicy: "cold",
  locale: "zh-CN",
  browserVersion: "1",
  lighthouseVersion: "1"
};

describe("visible login capability and profile lifecycle", () => {
  it("fails preflight when Linux has no display or headless-only env is set", async () => {
    const linuxNoDisplay = await detectVisibleBrowserCapability({ platform: "linux", env: {}, findInstallations: async () => ["/usr/bin/chrome"] });
    expect(linuxNoDisplay.available).toBe(false);

    const headlessOnly = await detectVisibleBrowserCapability({ platform: "darwin", env: { PERF_ENGINEER_HEADLESS_ONLY: "1" }, findInstallations: async () => ["/Applications/Chrome"] });
    expect(headlessOnly.available).toBe(false);

    const noChrome = await detectVisibleBrowserCapability({ platform: "darwin", env: {}, findInstallations: async () => [] });
    expect(noChrome.available).toBe(false);

    const ok = await detectVisibleBrowserCapability({ platform: "darwin", env: {}, findInstallations: async () => ["/Applications/Chrome"] });
    expect(ok).toEqual({ available: true, chromePath: "/Applications/Chrome" });
  });

  it("creates 0o700 profile directory, waits for SingletonLock release on confirm, and cleans up", async () => {
    const root = await mkdtemp(join(tmpdir(), "perf-login-"));
    try {
      let killed = false;
      const launcher = new CoreVisibleLoginLauncher({
        lockReleaseTimeoutMs: 2000,
        launchBrowser: async (req) => {
          const lockPath = join(req.profileDirectory, "SingletonLock");
          await writeFile(lockPath, "locked");
          return {
            kill: async () => {
              killed = true;
              setTimeout(() => {
                void rm(lockPath, { force: true });
              }, 40);
            }
          };
        }
      });
      const broker = new BrowserSessionBroker(root, launcher);
      const session = await broker.beginVisibleLogin("https://example.com/login");
      const mode = (await stat(session.profileDirectory)).mode & 0o777;
      expect(mode).toBe(0o700);
      expect(session.status).toBe("WAITING_FOR_LOGIN");

      const confirmed = await broker.confirmLogin(session.sessionId);
      expect(killed).toBe(true);
      expect(confirmed.status).toBe("READY");

      await broker.cleanup(session.sessionId);
      expect(broker.get(session.sessionId)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans up stale Singleton* symlinks left behind by a dead Chrome PID", async () => {
    const root = await mkdtemp(join(tmpdir(), "perf-login-stale-"));
    try {
      const launcher = new CoreVisibleLoginLauncher({
        lockReleaseTimeoutMs: 500,
        launchBrowser: async (req) => {
          await symlink("localhost-999999", join(req.profileDirectory, "SingletonLock"));
          await symlink("123456789", join(req.profileDirectory, "SingletonCookie"));
          await symlink("/tmp/nonexistent-socket", join(req.profileDirectory, "SingletonSocket"));
          return { kill: async () => {} };
        }
      });
      const broker = new BrowserSessionBroker(root, launcher);
      const session = await broker.beginVisibleLogin("https://example.com/login");
      const confirmed = await broker.confirmLogin(session.sessionId);
      expect(confirmed.status).toBe("READY");
      await broker.cleanup(session.sessionId);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supports AbortSignal cancellation and progress callbacks in collectBaseline", async () => {
    const controller = new AbortController();
    const progressEvents: number[] = [];
    const sample = (): BrowserMeasurement => ({
      measurementId: createMeasurementId(),
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      finalUrl: scenario.requestedUrl,
      lhr: {},
      trace: null,
      network: [],
      metrics: { lcpMs: 2000 },
      rawReport: "{}"
    });

    await expect(
      collectBaseline(
        scenario,
        async () => {
          const result = sample();
          controller.abort();
          return result;
        },
        3,
        5,
        {
          signal: controller.signal,
          onProgress: (p) => {
            progressEvents.push(p.completed);
          }
        }
      )
    ).rejects.toSatisfy((err) => isAbortError(err));
    expect(progressEvents).toEqual([1]);
  });

  it("extracts Lighthouse 12 diagnostic bottlenecks (compression, unused JS/CSS, cache, render-blocking)", () => {
    const diagnostics = projectDiagnostics({
      "uses-text-compression": {
        title: "Enable text compression",
        score: 0,
        displayValue: "Est savings of 471 KiB",
        details: { overallSavingsBytes: 471 * 1024, items: [{ url: "http://example.com/app.js", wastedBytes: 200 * 1024 }] }
      },
      "render-blocking-insight": {
        title: "Render blocking requests",
        score: 0,
        displayValue: "Est savings of 1,880 ms",
        metricSavings: { FCP: 1880 },
        details: { items: [{ url: "http://example.com/app.css", wastedMs: 1880 }] }
      },
      "render-blocking-resources": {
        title: "Eliminate render-blocking resources",
        score: 0,
        displayValue: "Est savings of 1,730 ms",
        details: { items: [] }
      },
      "unused-javascript": {
        title: "Reduce unused JavaScript",
        score: 0,
        displayValue: "Est savings of 279 KiB",
        details: { overallSavingsBytes: 279 * 1024, items: [{ url: "http://example.com/vendors.js", wastedBytes: 279 * 1024 }] }
      }
    });
    expect(diagnostics.map((d) => d.auditId)).toEqual(["uses-text-compression", "render-blocking-insight", "unused-javascript"]);
    expect(diagnostics[0]?.wastedBytes).toBe(471 * 1024);
    expect(diagnostics[1]?.wastedMs).toBe(1880);
  });
});
