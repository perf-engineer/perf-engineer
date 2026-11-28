import { isIP } from "node:net";

/** URL 安全边界：阻止本地文件、浏览器内部协议和未批准私网目标。 */
const blockedProtocols = new Set(["file:", "data:", "javascript:", "chrome:", "devtools:"]);
const loopbackNames = new Set(["localhost", "localhost.localdomain", "ip6-localhost"]);

export class SecurityBoundaryError extends Error {
  constructor(readonly code: "URL_BLOCKED" | "ORIGIN_BLOCKED" | "PRIVATE_NETWORK_BLOCKED", message: string) {
    super(message);
  }
}

export interface UrlPolicyOptions {
  allowedOrigins?: string[];
  permitPrivateNetwork?: boolean;
}

/** 规范化目标 URL，并在采集前执行协议、私网和 origin 检查。 */
export function normalizeTargetUrl(input: string, options: UrlPolicyOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new SecurityBoundaryError("URL_BLOCKED", "Target URL is invalid");
  }
  if (blockedProtocols.has(url.protocol) || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new SecurityBoundaryError("URL_BLOCKED", `Unsupported target protocol: ${url.protocol}`);
  }
  if (!options.permitPrivateNetwork && isPrivateHost(url.hostname)) {
    throw new SecurityBoundaryError("PRIVATE_NETWORK_BLOCKED", `Private or loopback target is not allowed: ${url.hostname}`);
  }
  if (options.allowedOrigins && options.allowedOrigins.length > 0 && !options.allowedOrigins.includes(url.origin)) {
    throw new SecurityBoundaryError("ORIGIN_BLOCKED", `Target origin has not been approved: ${url.origin}`);
  }
  url.hash = "";
  return url;
}

/** 导航后的 URL 仍必须落在冻结场景允许的 origin 内。 */
export function validateNavigatedUrl(input: string, allowedOrigins: string[], options: UrlPolicyOptions = {}): URL {
  return normalizeTargetUrl(input, { ...options, allowedOrigins });
}

/** 私网判断用于默认防 SSRF；测试环境可通过显式策略放开。 */
function isPrivateHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (loopbackNames.has(normalized) || normalized.endsWith(".localhost")) return true;
  const family = isIP(normalized);
  if (family === 4) {
    const [a, b] = normalized.split(".").map(Number);
    return a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (family === 6) return normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe80:");
  return false;
}

/** 脱敏函数在证据入库前处理敏感头、敏感 query 和常见凭据文本。 */
const sensitiveHeaderPattern = /^(authorization|cookie|set-cookie|proxy-authorization|x-api-key)$/i;
const sensitiveQueryPattern = /(token|secret|password|passwd|authorization|api[_-]?key|session|cookie)/i;

export function redactHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[]> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([key, value]) => value === undefined
      ? []
      : [[key, sensitiveHeaderPattern.test(key) ? "[REDACTED]" : value]])
  );
}

export function redactUrl(input: string): string {
  try {
    const url = new URL(input);
    for (const key of [...url.searchParams.keys()]) {
      if (sensitiveQueryPattern.test(key)) url.searchParams.set(key, "[REDACTED]");
    }
    return url.toString();
  } catch {
    return redactText(input);
  }
}

export function redactText(input: string): string {
  return input
    .replace(/(authorization\s*[:=]\s*)([^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/(cookie\s*[:=]\s*)([^\n]+)/gi, "$1[REDACTED]")
    .replace(/(password\s*[:=]\s*)([^\s,;]+)/gi, "$1[REDACTED]");
}
