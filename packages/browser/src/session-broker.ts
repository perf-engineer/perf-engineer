import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readlink, rm } from "node:fs/promises";
import { join } from "node:path";

/** 可见登录窗口由 Core 统一管理独立临时 profile，宿主 Agent 不接触任何 Cookie 或凭据。 */
export interface VisibleLoginRequest {
  sessionId: string;
  targetUrl: string;
  profileDirectory: string;
}

export interface VisibleLoginHost {
  openVisibleLogin(request: VisibleLoginRequest): Promise<void>;
  closeVisibleLogin?(sessionId: string, profileDirectory: string): Promise<void>;
}

export interface BrowserSession {
  sessionId: string;
  profileDirectory: string;
  targetUrl: string;
  status: "WAITING_FOR_LOGIN" | "READY" | "EXPIRED" | "CANCELLED";
  createdAt: string;
}

export interface VisibleBrowserCapability {
  available: boolean;
  reason?: string;
  chromePath?: string;
}

export interface VisibleBrowserCheckOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  chromePath?: string;
  findInstallations?: () => Promise<string[]>;
}

/** 预检当前环境是否可以打开带界面的 Chrome 窗口，避免在无 GUI 环境静默退回无头登录。 */
export async function detectVisibleBrowserCapability(options: VisibleBrowserCheckOptions = {}): Promise<VisibleBrowserCapability> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (env.PERF_ENGINEER_HEADLESS_ONLY === "1") {
    return { available: false, reason: "Visible login browser disabled by PERF_ENGINEER_HEADLESS_ONLY=1" };
  }
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return { available: false, reason: "No graphical display server detected (DISPLAY and WAYLAND_DISPLAY are unset)" };
  }
  if (platform === "darwin" && (env.SSH_CONNECTION || env.SSH_TTY) && !env.TERM_PROGRAM && env.PERF_ENGINEER_ALLOW_GUI_OVER_SSH !== "1") {
    return { available: false, reason: "Non-interactive SSH session on macOS without a GUI display" };
  }
  if (options.chromePath) {
    return existsSync(options.chromePath)
      ? { available: true, chromePath: options.chromePath }
      : { available: false, reason: `Configured Chrome executable not found: ${options.chromePath}` };
  }
  const installations = options.findInstallations
    ? await options.findInstallations()
    : await defaultFindChromeInstallations();
  if (installations.length === 0) {
    return { available: false, reason: "No Chrome or Chromium executable was found on this machine" };
  }
  return { available: true, chromePath: installations[0]! };
}

async function defaultFindChromeInstallations(): Promise<string[]> {
  try {
    const chromeLauncher = await import("chrome-launcher");
    return chromeLauncher.Launcher.getInstallations();
  } catch {
    return [];
  }
}

export interface LaunchedBrowserHandle {
  kill(): Promise<void> | void;
}

export interface CoreVisibleLoginLauncherOptions {
  chromePath?: string;
  lockReleaseTimeoutMs?: number;
  launchBrowser?: (request: VisibleLoginRequest, chromePath?: string) => Promise<LaunchedBrowserHandle>;
}

/** 由 Core 启动带界面 Chrome 完成登录，确认后关闭窗口并等待 SingletonLock 释放以便 Lighthouse 复用 profile。 */
export class CoreVisibleLoginLauncher implements VisibleLoginHost {
  private readonly handles = new Map<string, LaunchedBrowserHandle>();

  constructor(private readonly options: CoreVisibleLoginLauncherOptions = {}) {}

  async openVisibleLogin(request: VisibleLoginRequest): Promise<void> {
    const handle = this.options.launchBrowser
      ? await this.options.launchBrowser(request, this.options.chromePath)
      : await this.launchHeadedChrome(request);
    this.handles.set(request.sessionId, handle);
  }

  async closeVisibleLogin(sessionId: string, profileDirectory: string): Promise<void> {
    const handle = this.handles.get(sessionId);
    this.handles.delete(sessionId);
    if (handle) {
      await handle.kill();
    }
    await waitForProfileLockRelease(profileDirectory, this.options.lockReleaseTimeoutMs ?? 5000);
  }

  private async launchHeadedChrome(request: VisibleLoginRequest): Promise<LaunchedBrowserHandle> {
    const chromeLauncher = await import("chrome-launcher");
    const chrome = await chromeLauncher.launch({
      ...(this.options.chromePath ? { chromePath: this.options.chromePath } : {}),
      startingUrl: request.targetUrl,
      userDataDir: request.profileDirectory,
      chromeFlags: [
        "--no-first-run",
        "--no-default-browser-check"
      ]
    });
    return {
      kill: async () => {
        await terminateChromeGracefully(chrome);
      }
    };
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 先发送 SIGTERM 让 Chrome 有机会写回会话并清理 Singleton* 锁文件，超时后再兜底调用 chrome.kill()。 */
async function terminateChromeGracefully(
  chrome: { pid?: number; kill(): Promise<void> | void },
  gracefulTimeoutMs = 2500
): Promise<void> {
  if (process.platform !== "win32" && chrome.pid && isProcessAlive(chrome.pid)) {
    try {
      process.kill(-chrome.pid, "SIGTERM");
    } catch {
      // Ignore ESRCH if the process exited between the alive check and signal delivery.
    }
    const deadline = Date.now() + gracefulTimeoutMs;
    while (Date.now() < deadline && isProcessAlive(chrome.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  await chrome.kill();
}

async function readStaleLockPid(singletonLockPath: string): Promise<number | undefined> {
  try {
    const target = await readlink(singletonLockPath);
    const match = /-(\d+)$/.exec(target);
    if (!match) return undefined;
    const pid = Number(match[1]);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** 等待 Chrome 释放 SingletonLock，避免紧接着启动 headless Lighthouse 时报 profile 被占用；若持锁进程已退出则清理残留孤儿锁。 */
export async function waitForProfileLockRelease(profileDirectory: string, timeoutMs = 5000, pollIntervalMs = 25): Promise<void> {
  const lockFiles = ["SingletonLock", "SingletonCookie", "SingletonSocket"].map((name) => join(profileDirectory, name));
  const singletonLockPath = lockFiles[0]!;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (lockFiles.every((file) => !existsSync(file))) return;
    const lockPid = await readStaleLockPid(singletonLockPath);
    if (lockPid !== undefined && !isProcessAlive(lockPid)) {
      await Promise.all(lockFiles.map((file) => rm(file, { force: true })));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  if (lockFiles.some((file) => existsSync(file))) {
    throw new Error(`Timed out waiting for Chrome profile lock release in ${profileDirectory}`);
  }
}

/** 管理需要用户手动登录的浏览器会话，不读取 Cookie 或凭据。 */
export class BrowserSessionBroker {
  private readonly sessions = new Map<string, BrowserSession>();

  constructor(private readonly rootDirectory: string, private readonly host: VisibleLoginHost) {}

  async beginVisibleLogin(targetUrl: string): Promise<BrowserSession> {
    const sessionId = `session_${randomUUID().replaceAll("-", "")}`;
    const profileDirectory = join(this.rootDirectory, sessionId);
    // 每次登录使用独立 0o700 profile，避免污染用户日常浏览器状态或被其他本地用户读取。
    await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
    const session: BrowserSession = { sessionId, profileDirectory, targetUrl, status: "WAITING_FOR_LOGIN", createdAt: new Date().toISOString() };
    this.sessions.set(sessionId, session);
    await this.host.openVisibleLogin({ sessionId, targetUrl, profileDirectory });
    return session;
  }

  async confirmLogin(sessionId: string): Promise<BrowserSession> {
    const current = this.require(sessionId);
    if (current.status !== "WAITING_FOR_LOGIN") throw new Error(`Cannot confirm session in state ${current.status}`);
    if (this.host.closeVisibleLogin) {
      await this.host.closeVisibleLogin(sessionId, current.profileDirectory);
    }
    const updated = { ...current, status: "READY" as const };
    this.sessions.set(sessionId, updated);
    return updated;
  }

  expire(sessionId: string): BrowserSession {
    const updated = { ...this.require(sessionId), status: "EXPIRED" as const };
    this.sessions.set(sessionId, updated);
    return updated;
  }

  async cancel(sessionId: string): Promise<BrowserSession> {
    const current = this.require(sessionId);
    if (this.host.closeVisibleLogin) {
      await this.host.closeVisibleLogin(sessionId, current.profileDirectory);
    }
    const updated = { ...current, status: "CANCELLED" as const };
    this.sessions.set(sessionId, updated);
    return updated;
  }

  async cleanup(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (this.host.closeVisibleLogin) {
      try {
        await this.host.closeVisibleLogin(sessionId, session.profileDirectory);
      } catch {
        // 清理阶段尽量释放锁后删除目录。
      }
    }
    await rm(session.profileDirectory, { recursive: true, force: true });
    this.sessions.delete(sessionId);
  }

  get(sessionId: string): BrowserSession | undefined {
    return this.sessions.get(sessionId);
  }

  private require(sessionId: string): BrowserSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown browser session: ${sessionId}`);
    return session;
  }
}
