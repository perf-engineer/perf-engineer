import { describe, expect, it } from "vitest";
import {
  ContractValidationError,
  PROTOCOL_VERSION,
  createPhaseExecutionId,
  isCompatibleProtocol,
  parseDiagnosticRequest,
  parseEvidenceProjectionRequest,
  parseHostCapabilities,
  resolveReadOnlyProtectionLevel
} from "./index.js";

/** 合约测试保护 adapter/MCP/core 之间的协议版本 2.0.0 和最小请求/能力/投影字段。 */
describe("contracts", () => {
  it("accepts a compatible major 2.x protocol and rejects 1.x or 3.x", () => {
    expect(PROTOCOL_VERSION).toBe("2.0.0");
    expect(isCompatibleProtocol({ minimum: "2.0.0", maximum: "2.9.0" })).toBe(true);
    expect(isCompatibleProtocol({ minimum: "1.0.0", maximum: "1.9.0" })).toBe(false);
    expect(isCompatibleProtocol({ minimum: "3.0.0", maximum: "3.1.0" })).toBe(false);
  });

  it("validates diagnostic requests including runMode and host capabilities including antigravity/hooks", () => {
    expect(parseDiagnosticRequest({ requestedUrl: "https://example.com", repositoryPath: "/repo", loginRequired: false, runMode: "fixture" })).toMatchObject({ loginRequired: false, runMode: "fixture" });
    expect(() => parseDiagnosticRequest({ requestedUrl: "https://example.com", repositoryPath: "/repo", loginRequired: false, runMode: "invalid" })).toThrow(ContractValidationError);
    expect(() => parseDiagnosticRequest({ requestedUrl: "", repositoryPath: "/repo", loginRequired: false })).toThrow(ContractValidationError);

    const caps = parseHostCapabilities({
      agentExecution: true, agentPhaseExecution: true, toolInvocation: true, structuredResults: true, controlledSourceRead: true,
      browserCollection: true, visibleLoginBrowser: true, progressEvents: true, cancellation: true,
      artifactOutput: true, preToolUseHook: true, readOnlyRules: true, capabilitiesVersion: "2", hostName: "antigravity"
    });
    expect(caps.hostName).toBe("antigravity");
    expect(resolveReadOnlyProtectionLevel(caps)).toBe("tool-surface-rules-and-hooks");
    expect(resolveReadOnlyProtectionLevel({ ...caps, preToolUseHook: false, readOnlyRules: true })).toBe("tool-surface-and-rules");
    expect(resolveReadOnlyProtectionLevel({ ...caps, preToolUseHook: false, readOnlyRules: false })).toBe("tool-surface-only");
  });

  it("validates evidence projection requests and phase execution id format", () => {
    expect(createPhaseExecutionId()).toMatch(/^phase_[0-9a-f]{32}$/);
    const req = parseEvidenceProjectionRequest({ runId: "run_1", evidenceId: "evd_1", projectionKind: "network-requests", limit: 20 });
    expect(req.projectionKind).toBe("network-requests");
    expect(() => parseEvidenceProjectionRequest({ runId: "run_1", projectionKind: "network-requests" })).toThrow(ContractValidationError);
    expect(() => parseEvidenceProjectionRequest({ runId: "run_1", evidenceId: "evd_1", projectionKind: "unknown" })).toThrow(ContractValidationError);
  });
});
