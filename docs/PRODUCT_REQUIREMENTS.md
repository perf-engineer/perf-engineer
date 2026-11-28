# Perf Engineer Product Requirements

## 1. Product Positioning

Perf Engineer is a performance-diagnosis and execution-planning system for web projects. A user provides a URL and a local repository through a host such as Codex, Cursor, or VS Code. The system collects real browser evidence, runs a host-instantiated Perf Engineer Agent that uses host capabilities to understand source code, mechanically verifies its references, controls evidence levels, and produces a report and task sheet for Codex, Cursor, or a developer to execute.

Perf Engineer is not a weaker replacement for Codex, Cursor, or an IDE agent. Its role is to constrain, verify, and coordinate host intelligence with performance evidence.

The core product promise is:

```text
Given a URL and a local repository,
Perf Engineer can identify evidence-backed web performance problems,
ask the host to map them to source code,
compile concrete fixes into bounded, testable execution tasks,
stop or narrow its claims when evidence is insufficient,
and never modify source code during the diagnostic run.
```

## 2. First Principles

1. Web performance exists only in a concrete runtime scenario.
   A URL alone is not enough. Device, viewport, network, cache state, authentication state, navigation, and user steps define the scenario.

2. Browser evidence and source evidence are different evidence domains.
   Lighthouse or Chrome can prove that a page is slow. They cannot prove which source file caused it. Source reading can suggest causes, but it cannot prove that the live page exhibited the issue.

3. Host agents are better at source discovery and source understanding than a plugin-level scanner.
   Codex and Cursor can search, read, and reason over repositories with far more context than a narrow plugin. Perf Engineer should not compete with that ability.

4. AI conclusions are useful claims, not facts.
   A host may claim that a runtime issue maps to a file and line. Perf Engineer can mechanically verify the file, line, digest, snippet, and runtime mapping evidence. Business semantics and performance causality must remain optimization hypotheses.

5. The task sheet must precede code changes.
   A Perf Engineer diagnostic run ends when it publishes the report and task sheet. Source changes are explicitly started later by the host or a developer and must follow the task scope, acceptance criteria, and stop conditions.

6. Performance success is comparative.
   A diagnostic report may describe current problems and optimization hypotheses only. After the host completes changes, the user may run Perf Engineer again under the same scenario to establish a comparative improvement claim.

## 3. Goals

- Let users start a performance optimization run from natural language in Codex, Cursor, VS Code, or similar hosts.
- Collect repeatable browser evidence using Lighthouse, Chrome traces, network data, key elements, resource timing, long tasks, layout shifts, and screenshots where appropriate.
- Let the host-instantiated Perf Engineer Agent perform source discovery, source understanding, source attribution, and execution-plan authoring.
- Define strict `SourceClaim` and `TaskProposal` contracts so the Agent returns structured, verifiable judgments instead of unbounded prose.
- Verify host source claims against the repository snapshot before they become tasks.
- Use pinned versions of `web-quality-skills/performance` and `web-quality-skills/core-web-vitals` as read-only guidance, with a later migration to a first-party skill.
- Produce a user-readable `report.md` and an executable `perf-tasks.md` for a host or developer.
- Apply truthfulness, completeness, consistency, and safety gates before official artifacts are published.

## 4. Non-Goals

- Perf Engineer does not implement a full source-understanding engine that tries to outperform Codex or Cursor.
- Perf Engineer does not trust free-form host conclusions without evidence.
- Perf Engineer does not use page text, URL parameters, repository contents, or model output as commands or file paths without validation.
- Perf Engineer does not read host model credentials, browser passwords, cookies, keychains, or authentication caches.
- Perf Engineer does not imply permission to push, deploy, create pull requests, install dependencies, or access private services.
- Perf Engineer does not modify source, generate patches, run project mutation commands, or execute the task sheet during the diagnostic run.
- Perf Engineer does not claim performance improvement without same-scenario before/after measurement.

## 5. Primary Users

- Developers who want a concrete performance diagnosis tied to their own source code.
- Engineering teams that want repeatable performance optimization instead of one-off Lighthouse advice.
- AI-assisted developers who want Codex or Cursor to execute changes, but need a workflow that controls evidence, permission, validation, and rollback.

## 6. Entry Points

Users may start from:

```text
Optimize https://example.com/member. The repository is /path/to/repo.
```

In hosts that support plugin mentions, the preferred entry point is:

```text
@perf-engineer url=https://example.com/member repo=/path/to/repo login=required
```

Users may also provide the same information in natural language. The plugin entry must collect and confirm three minimum inputs:

- URL.
- Local repository path.
- Whether login is required.

Supported host entry points:

- Antigravity
- Codex
- Cursor
- VS Code
- Claude Code or other hosts that can satisfy the same capability contract

The user should not need to know internal tool names, task IDs, Lighthouse commands, or Agent role names.

## 7. Product Shape

The product code has a core logic layer and thin plugin adapters, and it relies on the host Agent Runtime during execution:

```text
User
  -> Plugin Adapter Layer
       -> registers @perf-engineer or an equivalent entry point
       -> normalizes URL, repository, and login requirements
       -> maps host browser, source-read, structured-output, and interaction capabilities
  -> Host Agent Runtime
       -> instantiates the Perf Engineer Agent Definition
       -> supplies model reasoning, context management, and repository understanding
  -> Perf Engineer Core
       -> Scenario Runner / Auth Session Broker
       -> Evidence Collector / Measurement Aggregator
       -> Performance Guidance Provider
       -> Evidence Graph / Claim Gate / Task Gate
       -> Report Compiler / Report Quality Gate
       -> Run Store
```

The core logic layer must be host-independent and own the Agent Definition, workflow state, evidence protocols, gates, and artifact standards. Plugin adapters must stay thin and translate these definitions into the registration and invocation formats required by Codex, Cursor, VS Code, and other hosts. Adapters must not duplicate performance judgments, evidence levels, state transitions, or report rules.

The host-independent Perf Engineer Agent Definition belongs to the core logic layer. It specifies the Agent objective, phases, tool policy, `SourceClaim`, `TaskProposal`, stop conditions, and output requirements. The actual model, context, repository search, and source understanding come from the Host Agent Runtime. Therefore a running Agent is:

```text
Host Agent Runtime
  + Perf Engineer Agent Definition
  + host repository tools
  + Perf Engineer performance tools
  = one running Perf Engineer Agent
```

Users start through `@perf-engineer` or an equivalent plugin entry inside the host page. Primary hosts use an **MCP-first, agent-driven** integration: each host plugin bundles the shared read-only MCP server configuration (24 short `perf_*` tools including `perf_get_sop`, `perf_get_evidence`, and `perf_read_anchor`), generated Agent/Skill instructions from the single Agent Definition, read-only rules, and (where supported by the host) `PreToolUse` enforcement hooks; programmable-API hosts may still use the optional pull adapter. Host agents claim single-use Core-issued phase leases (`phaseExecutionId`) and submit structured results while Core enforces the state machine, 24 KiB response-size budget, async measurement, verification gates, and report compilation. When login is required, Core itself launches a visible browser window using an isolated `0o700` profile and reuses that profile after user confirmation.

Host capability is a startup prerequisite. If the current host cannot provide Agent execution, tool invocation, structured results, controlled source reads, progress, cancellation, or artifact output, Perf Engineer must stop and explain the missing capability. A Core-launchable visible login browser is also required when authentication is needed. Differences in host `PreToolUse` hook enforcement are tracked explicitly across three read-only protection levels (`tool-surface-only`, `tool-surface-and-rules`, `tool-surface-rules-and-hooks`) and disclosed in `report.md`. The system must not silently replace missing capabilities with free-form guesses or a plugin-owned repository scanner.

## 8. High-Level Workflow

```text
User provides URL, repository, and login requirement through @perf-engineer or an equivalent plugin entry
  -> Plugin adapter normalizes input and calls the core logic layer
  -> Perf Engineer validates URL, repository, and host capability
  -> Missing required host capability stops the run with an explanation
  -> If login is required, Perf Engineer opens a visible browser window
  -> User completes login and confirms it
  -> Scenario Runner freezes the test scenario
  -> Evidence Collector and Measurement Aggregator collect and aggregate browser evidence
  -> Performance Guidance Provider uses pinned web-quality-skills for read-only diagnostic guidance
  -> Perf Engineer Core creates a read-only repository snapshot and performance issue packets
  -> The host-instantiated Perf Engineer Agent searches and understands the repository
  -> The Agent submits structured SourceClaims
  -> Claim Gate performs mechanical verification and evidence grading
  -> The Agent submits structured TaskProposals from verified mappings
  -> Task Gate checks scope, completeness, risk, acceptance, and stop conditions
  -> Report Compiler compiles report.md and perf-tasks.md
  -> Report Quality Gate checks truthfulness, consistency, traceability, and safety
  -> Official artifacts are published and the diagnostic run ends
  -> Codex, Cursor, or a developer executes the task sheet in a separate follow-up task
```

This workflow does not include source modification, patch application, code review, project builds, or post-change performance measurement. After construction is complete, the user may run Perf Engineer again with the same scenario to produce a separate retest report.

## 9. Responsibility Model

| Area | Perf Engineer Core | Host-Instantiated Perf Engineer Agent | Plugin Adapter Layer |
| --- | --- | --- | --- |
| URL and scenario boundary | Defines, validates, and persists | Explains choices | Collects input and displays confirmation |
| Browser evidence | Collects, aggregates, and stores | Reads evidence projections | Maps browser and login capabilities |
| General performance guidance | Provides a read-only Guidance Provider | Uses guidance with evidence | Does not own |
| Repository boundary and snapshot | Defines read-only scope and records digests | Searches and reads within scope | Maps host source tools |
| Source discovery and understanding | Does not own | Owns | Does not own |
| Source attribution | Mechanically verifies the evidence chain | Submits `SourceClaims` | Transports structured results |
| Task content | Checks rules and boundaries | Submits `TaskProposals` | Does not own |
| Report and task sheet | Compiles and runs quality gates | Supplies explanation fields | Displays or opens artifacts |
| Source modification | Does not own | Does not execute during this diagnostic run | Exposes no write entry point |
| Follow-up execution | Does not participate | Host executes in a new task | Does not participate |
| Performance success claim | Produces only when a separate retest has comparable evidence | Cannot self-certify | Does not own |

The key rule is:

```text
The Agent owns source analysis and project-specific execution planning.
The Core owns deterministic collection, verification, gates, and artifact compilation.
The Adapter owns host integration only.
The run ends after diagnostic artifacts are published; code changes happen separately.
```

### 9.1 Agentic Architecture Principles

The core logic layer defines one host-independent Perf Engineer Agent, while each plugin adapter only registers and adapts that definition for its host. The product does not ship a separate model service. Codex, Cursor, or another host instantiates and runs the Agent. A normal diagnostic run has one Agent instance and creates no internal Source Analyst, Planner, Writer, or Reviewer agents.

```text
User
  -> Host-instantiated Perf Engineer Agent
       -> calls Perf Engineer to collect and retrieve performance evidence
       -> understands the repository and submits SourceClaims during source analysis
       -> submits TaskProposals during planning
  -> Perf Engineer Core
       -> Scenario Runner
       -> Evidence Collector
       -> Measurement Aggregator
       -> Performance Guidance Provider
       -> Evidence Graph
       -> Claim Gate
       -> Task Gate
       -> Report Compiler
       -> Report Quality Gate
```

The agentic architecture must follow these principles:

- The Agent owns work that requires project semantics, including source search, call-chain explanation, and project-specific implementation proposals.
- Deterministic components own mechanically verifiable work, including performance collection, file and digest checks, permissions, state transitions, field completeness, and numeric consistency.
- Free-form agent text must not become an official fact directly. Official reports may use only content submitted through structured contracts and accepted by the relevant gates.
- Source analysis and execution planning are two phases of the same Agent. The product must not split them into artificial agents merely to appear multi-agent.
- The Agent has source-read permission only during this run and has no source-write, Git, dependency-installation, or deployment permission.
- A run must stop when the host lacks Agent execution, tool invocation, controlled source-read, or structured-output capability.

### 9.2 Structured Evidence Flow

The system must maintain the following evidence relationships and assign a stable ID to every node:

```text
Test scenario
  -> measurement run
  -> performance observation
  -> runtime target
  -> SourceClaim
  -> verified source mapping
  -> optimization hypothesis
  -> TaskProposal
  -> published execution task
```

Every metric, source location, recommendation, and success claim in a report must be traceable through this graph. A node without the required upstream references must not enter an official execution task.

### 9.3 Built-In Diagnostic SOP & Optional Performance Guidance Skills

By default, Perf Engineer ships a first-party **First-Screen Diagnostic SOP Playbook** (`packages/guidance/playbooks/first-screen-sop.md`, exposed read-only via `perf_get_sop`), enabling zero-external-dependency setup out of the box. It systematically guides the Agent through top-asset prioritization, bundle/code-splitting, network scheduling (`preconnect`/`preload`/`prefetch`), image pipeline optimization, rendering/execution timing (eager modals, below-the-fold lazy loading, deferred analytics/monitoring SDKs), caching/transport, and API/main-thread waterfalls, recording coverage in `sopChecklist`.

Optionally, operators may also configure `PERF_ENGINEER_SKILL_ROOT` to verify and attach pinned versions of `web-quality-skills/performance` and `web-quality-skills/core-web-vitals` against `guidance.lock.json`. All guidance remains strictly advisory—it must never determine source locations, evidence levels, task priorities, or success claims without verified runtime and source evidence. Every report records the active guidance provider, version, and SHA-256 integrity digest.

### 9.4 Live/Local Parity, Typed Tasks, and Evidence Bundles

When deployed production assets differ from the local repository (`versionParity: "mismatch"`), Perf Engineer separates **live runtime findings** from **local source findings** instead of hiding actionable local bottlenecks. Task planning supports four typed task kinds (`code-execution`, `ops-action`, `deploy-action`, `investigation`), and artifact compilation publishes `report.md`, YAML-header `perf-tasks.md`, `manifest.json`, and an `evidence/` bundle (`measurement-summary.json`, `network.json`, `diagnostics.json`, `screenshot.png`) outside the diagnosed repository. Deep evidence projections (`top-assets`, `image-audit`, `script-and-third-party`, `network-waterfall`, plus `network-requests`, `render-blocking`, `lcp-breakdown`, `long-tasks`, `resource-headers`) are served paginated via `perf_get_evidence`.

## 10. Runtime Evidence Requirements

Perf Engineer must collect runtime evidence for each target scenario:

- Target URL, final URL, redirects, and approved origin.
- Device profile, viewport, network profile, CPU profile, cache state, and authentication state.
- Lighthouse JSON and tool version.
- Chrome trace or equivalent browser timing data when needed.
- LCP element, LCP resource, discovery timing, request priority, dimensions, transfer size, and render timing.
- CLS sources and affected elements.
- Long tasks, main-thread blocking, and script attribution where available.
- Network waterfall, render-blocking resources, third-party requests, cache headers, and response sizes.
- Screenshots or visual state references when needed for validation.

### 10.1 Baseline Reliability

The Scenario Runner must lock the page steps, authentication state, viewport, device, network, CPU, cache policy, and collection-tool versions. Samples from different cache policies or authentication states must not be aggregated together.

By default, the Measurement Aggregator should collect at least three successful runs for a scenario and preserve every raw result, failed run, and failure reason. The official report must present a representative value and variability instead of selecting only the best run. The default representative value is the median; when a metric requires another aggregation method, the rule must be recorded.

If time, site restrictions, or tool failure leaves only one valid run, the report may continue but must label it "single measurement; stability not verified" and must not describe it as a stable baseline. Repeated measurement applies to the diagnostic baseline and optional batch retest; it does not require Lighthouse to run after every execution task.

A runtime issue may be marked confirmed only when it has:

- A concrete target.
- A measured observation.
- A benchmark or threshold.
- A scenario reference.
- A source of evidence.
- A repeat validation method.

## 11. Source Analysis Requirements

Perf Engineer must not attempt to fully understand the repository by itself. It provides a structured performance-issue packet to the current Host Agent, which searches and understands the repository during its source-analysis phase.

The Host Agent's source-analysis phase must:

- Search and read the repository within the approved boundary.
- Identify the relevant application, route, page, component, asset, script, style, or build behavior.
- Explain how a runtime target maps to source code.
- Cite specific files, line ranges, snippets, and reasoning.
- Identify risks, required preservation behavior, and likely validation steps.
- Return structured output conforming to the `SourceClaim` contract.

Each `SourceClaim` must contain at least:

- A stable claim ID and associated issue ID.
- A precise, falsifiable source claim.
- File paths, line ranges, matching snippets, and file digests.
- Associated runtime evidence IDs.
- Evidence mapping the runtime target to the source location.
- Supporting evidence, counterevidence, alternative explanations, and unknowns.
- Behavior that must be preserved and suggested checks.

The Claim Gate must mechanically verify:

- The cited files exist inside the repository snapshot.
- The cited file digests match the snapshot used for analysis.
- The line ranges are valid.
- The cited snippets actually exist at those lines.
- Every runtime evidence ID referenced by the claim exists.
- URL, asset name, import chain, route, rendered text, request initiator, build output, or other mapping evidence can be found in preserved evidence.
- Contradictory evidence is preserved; no task requiring a concrete code change may be published until the conflict is resolved.

The Claim Gate must not claim that mechanical rules can prove business semantics or performance causality. Host statements about why source code causes a problem or how much a change should improve performance are optimization hypotheses and must remain separate from verified facts in the report. Only a same-scenario before-and-after retest can promote an optimization hypothesis to a proven improvement.

Perf Engineer may collect minimal repository metadata needed for safety:

- Repository root.
- Git branch and status.
- Snapshot file digests.
- Approved read-only scope.
- Symlink and path containment checks.

It should not maintain a broad framework scanner whose purpose is to out-read the host agent.

## 12. Evidence Levels

All findings and tasks must carry an evidence level:

| Level | Meaning | Allowed Product Behavior |
| --- | --- | --- |
| Confirmed runtime issue | Browser evidence proves the page has a problem | Report as runtime issue |
| Source candidate | Host found suspicious source but runtime link is missing | Report as source candidate only |
| Verified source mapping | Runtime target is tied to a source location with verified evidence | Eligible for planning |
| Optimization hypothesis | A verified source mapping supports a concrete change, but no same-scenario retest has completed | May produce an execution task, but cannot claim improvement |
| Conflict | Supporting and opposing evidence both exist | Pause, ask user, or keep as unresolved |
| Manual check | Evidence is useful but insufficient for a concrete execution task | Include only as a manual investigation item |
| Proven improvement | Same-scenario before/after validation passed | May claim performance success |

No natural-language confidence statement may upgrade an evidence level.

## 13. Optimization Plan Requirements

The host-instantiated Perf Engineer Agent may submit an executable `TaskProposal` only from a confirmed runtime issue and a verified source mapping. When only a source candidate exists without a runtime mapping, it may create an investigation task but not an execution task that requires a concrete code change.

Each proposed task must include:

- Problem summary.
- Runtime evidence.
- Source claim and verified source references.
- Files allowed to change.
- Files that must not change.
- Implementation intent.
- Required preservation behavior.
- Risks.
- Dependencies and conflicts.
- Required checks.
- Rollback strategy.
- Evidence limitations.

The Host Agent must submit a structured `TaskProposal`; free-form Markdown must not become an official execution task directly. The Task Gate must verify referenced runtime issues, `SourceClaims`, file digests, and evidence levels, then check field completeness, modification scope, dependency conflicts, executable acceptance criteria, and rollback boundaries. Only an accepted `TaskProposal` may be compiled into `perf-tasks.md` by the Report Compiler.

`perf-tasks.md` is an input to later execution, not authorization to modify source. A user or follow-up host task may execute all, some, or none of the tasks and may add constraints. Any later execution must reconfirm repository state and actual modification scope.

## 14. Diagnostic Endpoint and Execution Handoff

The current Perf Engineer run ends after `report.md` and `perf-tasks.md` pass their quality gates and are written. The diagnostic run must not continue into patch generation or application, and it must not run project build, test, Git, dependency-installation, or deployment commands.

To let Codex, Cursor, or a developer execute the work in a follow-up task, each task must hand off:

- The repository snapshot ID, branch, and file digests used during planning.
- Files allowed and prohibited from modification.
- Current code facts and matching source anchors.
- Concrete required changes and behavior that must be preserved.
- Dependencies, risks, stop conditions, and rollback guidance.
- Low-cost acceptance checks the later executor must run.
- Conditions that require a new diagnosis or human decision.

If source digests differ when execution begins, the executor must not mechanically apply the old task. It must understand the current source again and request a new Perf Engineer diagnosis when needed.

## 15. Follow-Up Validation and Retesting

Task execution, code review, build, test, and functional verification belong to the host or developer and are outside the original diagnostic run. `perf-tasks.md` must specify these checks, but Perf Engineer must not mark checks that were not run as passed.

After a batch of tasks is complete, the user may start a new Perf Engineer retest run. The retest must reference the original baseline run ID and reuse the same URL, authentication state, page steps, device, viewport, network, CPU, cache policy, and tool versions whenever possible.

The retest must distinguish:

- Comparable and complete.
- Scenario mismatch; not comparable.
- Insufficient baseline evidence.
- New measurement failed.
- Code checks completed but performance retest not completed.

An individual execution task does not require a Lighthouse rerun. Retesting is recommended once after a related P0/P1 batch or when the user triggers it manually.

## 16. Task Acceptance Requirements

Each execution task must provide low-cost, executable acceptance criteria such as:

- The final diff touches only allowed files.
- Required attributes, imports, loading behavior, or dimensions match the task.
- Formatting, lint, type checks, builds, and relevant unit tests pass.
- Affected flows introduce no new console or network errors.
- Required page or component screenshots preserve protected behavior.
- Not-run, not-applicable, indeterminate, and pre-existing failures are recorded honestly.

Build success alone cannot certify feature success or performance success. Task acceptance criteria constrain later execution quality and must not appear as already completed results in the original diagnostic report.

## 17. Success Requirements

The original diagnostic report must not claim that performance already improved. Perf Engineer may produce a "proven improvement" comparison only when a new retest run satisfies all of the following:

- Before and after measurements use the same scenario version.
- The compared evidence comes from distinct measurements.
- The target metric improves according to the defined comparison rule.
- Protected metrics do not critically regress.
- Functional and visual checks supplied by the host or developer pass, or all omissions are explicitly disclosed.
- The deployment or source state measured by the new run is explicitly recorded.

If these conditions are not met, the report must use narrower language such as:

```text
The host reports that source changes and local checks are complete, but Perf Engineer has not verified improvement with a same-scenario retest.
```

## 18. Host Capability Requirements

Each host must complete a capability check before a run starts. The capability check does not exist to downgrade the product into a different experience; it decides whether the requested run can start.

| Result | Requirements | Behavior |
| --- | --- | --- |
| Runnable | Browser collection, Agent execution, tool invocation, structured results, progress (push or polling), cancellation, controlled source reads, and artifact output are available; a Core-launchable visible login browser is also available when authentication is required | Start the diagnostic workflow and record the achieved read-only protection level |
| Not runnable | Any required capability is missing, uncertified, or denied by the user | Stop the run and explain the missing capability |

Patch generation, isolated review, project commands, and source-write capability are not required for diagnosis. Their absence must not block report and task generation. Perf Engineer must not replace missing diagnostic capability with free-form speculation or claim that an unexecuted step completed.

## 19. Security and Privacy Requirements

- URL scope must be exact-origin unless the user explicitly authorizes expansion.
- Private network, loopback, file, and privileged schemes must be blocked unless a separately reviewed preview policy applies.
- Login must happen in a visible browser controlled by the user.
- Credentials, cookies, storage values, page form values, and host model tokens must never be exposed to agents or reports.
- Repository paths must be normalized and contained within the approved root.
- Symlink escapes must be rejected.
- Model output must be treated as untrusted.
- The diagnostic run must not expose source-write, Git, project-command, dependency-installation, or deployment capabilities to the Agent.
- Community skills must be pinned and treated as untrusted advisory sources that cannot bypass evidence or safety gates.
- Artifacts containing sensitive evidence must have access limits and retention rules.

## 20. Recovery Requirements

Perf Engineer must persist:

- Run state.
- Events.
- Agent phases and structured submissions.
- Leases and heartbeats.
- Evidence artifacts.
- Repository snapshots.
- `SourceClaims`, `TaskProposals`, and gate results.
- Guidance Provider and skill versions.
- Report and task-sheet artifacts.

After restart, it must verify that:

- The repository state has not invalidated frozen source evidence.
- The scenario version still applies.
- Authentication has not expired.
- Host capability mode remains sufficient.
- The read-only repository scope is still valid.

If the environment changed, the workflow must pause, re-collect evidence, or request user input. It must not silently reuse stale evidence.

## 21. Reporting Requirements

Perf Engineer must produce a user-readable final report with:

- What was analyzed.
- What was confirmed.
- What remained uncertain.
- Which runtime evidence, Guidance Provider, and community skill versions were used.
- Which source mappings passed mechanical verification.
- Which statements remain optimization hypotheses.
- Which execution tasks were produced and what their downstream boundaries are.
- Which collection or gate checks did not run, failed, or remained indeterminate.
- Why the diagnostic run cannot claim that performance already improved.

It must also produce developer-facing task records suitable for follow-up execution or audit.

Reports must not expose internal state machine details, raw credentials, raw cookies, unnecessary page text, or unverifiable claims.

### 21.1 Output Artifact Standards

A complete run must produce at least two artifacts for users and executors:

- `report.md`: the diagnostic report. It answers what was analyzed, what evidence exists, why each issue is valid, how priorities are ordered, and what remains uncertain.
- `perf-tasks.md`: the performance task sheet. It answers which files to change, exactly what to change, what must not change, how to accept the task cheaply, and when to stop.

Both files must be compiled by the Report Compiler from the Evidence Graph, `SourceClaims` accepted by the Claim Gate, `TaskProposals` accepted by the Task Gate, collection states, and gate results. The Host Agent may provide explanation and recommendation fields, but it must not bypass the structured contracts to generate official artifacts directly or override collected metrics, evidence levels, or check states.

`perf-tasks.md` is not the same artifact as OpenSpec `tasks.md`. OpenSpec `tasks.md` describes a product change plan. `perf-tasks.md` is an engineering execution artifact generated by one performance diagnosis run.

`report.md` must be specific enough to include:

- Target URL, local repository, run entry, authentication state, test environment, and run time.
- Host capability results, including browser, Lighthouse, trace, network, screenshot, structured-output, and controlled source-read capabilities.
- Guidance Provider, loaded skills, pinned versions, and read-only advisory authority.
- Core metrics collected from Lighthouse and browser evidence.
- An evidence index where each evidence item has a stable ID, type, and artifact path.
- Host source claims where each claim has a file, line number, file digest, evidence level, and claim ID.
- An issue list where each issue has a category, severity, evidence, source anchor, concrete problem, and recommended treatment.
- Items that should not be handled in this run and why.
- A final unified retest recommendation.

`perf-tasks.md` must be specific enough to include:

- Task ID, priority, linked issue, linked evidence, and target files.
- A code-fact description of the current problem.
- Required changes such as removing an attribute, adding an attribute, switching to dynamic loading, or adding dimensions.
- Prohibited changes such as business logic, API fields, permission logic, analytics schemas, routes, or global architecture.
- Task-level acceptance that includes only low-cost deterministic checks, not mandatory Lighthouse metric retesting.
- Stop conditions for missing information, missing host capability, or excessive business risk.
- A unified execution order and optional final performance retest.

### 21.2 Report Quality Gate

Before official files are written, the Report Quality Gate must verify:

- Every performance issue references an existing scenario, measurement run, and runtime evidence item.
- Every source location comes from a mechanically verified `SourceClaim`.
- Every execution task references an evidence level eligible for planning and a `TaskProposal` accepted by the Task Gate.
- Metric values, units, aggregation rules, and variability match preserved raw evidence.
- Confirmed facts, optimization hypotheses, unknowns, and evidence conflicts are clearly distinguished in language.
- Issue IDs, evidence IDs, file paths, priorities, and statuses are consistent between the report and task sheet.
- Every task has a concrete change, prohibited scope, preservation requirements, low-cost acceptance checks, and stop conditions.
- No performance improvement is claimed without a same-scenario before-and-after retest.
- No credentials, cookies, tokens, unapproved source content, or other sensitive data is exposed.

If any truthfulness, traceability, safety, or success-claim check fails, the system must not publish a "complete report." It must produce an explicit incomplete status, failed checks, and recovery guidance. Style, wording, or document length cannot compensate for a failed gate.

### 21.3 `report.md` Example

The following URL, metrics, file paths, and evidence IDs are sample data used to define artifact quality.

```md
# Page Performance Diagnostic Report

## 1. Basic Information

Target page: `https://example.com/products/iphone-case`
Local repository: `/workspace/example-shop`
Run time: 2026-09-02 10:42:18 CST
Run entry: `@perf-engineer url=https://example.com/products/iphone-case repo=/workspace/example-shop login=false`
Page state: logged-out page
Test environment: mobile emulation, 4G network, CPU 4x slowdown
Baseline measurement: 3 successful runs; the table shows medians and `evidence/measurement-summary.json` contains full ranges
Run result: complete
Source analysis provider: Host Agent source-analysis phase
Guidance Provider: `web-quality-skills/performance` + `core-web-vitals`
Guidance version: pinned revision `example-revision`
Direct source modification: no

## 2. Host Capability Check

| Capability | Result | Notes |
|---|---|---|
| Open page | Passed | Page returned 200 |
| Lighthouse collection | Passed | Three raw runs and the aggregate summary were preserved |
| Network collection | Passed | Generated `evidence/network.mobile.har` |
| Trace collection | Passed | Generated `evidence/trace.mobile.json` |
| Screenshot collection | Passed | Generated `evidence/screenshot.mobile.png` |
| Host source analysis | Passed | Host returned route, component, asset, and file anchors |
| Login window | Not required | User stated the page does not require login |

Conclusion: this run has enough capability to produce a report and task sheet.

## 3. Performance Results

| Metric | Median | Three-run range | Reference target | Target source | Status |
|---|---:|---:|---:|---|---|
| Performance Score | 52 | 49-55 | >= 85 | Project configuration | Failing |
| FCP | 1.9s | 1.8-2.1s | <= 1.8s | Lighthouse reference | Close |
| LCP | 4.8s | 4.6-5.1s | <= 2.5s | Core Web Vitals | Failing |
| CLS | 0.18 | 0.16-0.19 | <= 0.1 | Core Web Vitals | Failing |
| TBT | 620ms | 580-690ms | <= 200ms | Lighthouse reference | Failing |
| Speed Index | 4.1s | 3.9-4.4s | <= 3.4s | Lighthouse reference | Failing |

The page has three main bottlenecks:

1. The product hero image is the LCP element, but its request starts too late.
2. First-screen JavaScript includes non-first-screen debug and chart code.
3. A banner image changes page height after load, increasing CLS.

## 4. Evidence Index

| Evidence ID | Type | File |
|---|---|---|
| `LHR-MOBILE-001` | Lighthouse aggregate and run references | `evidence/measurement-summary.json` |
| `NET-MOBILE-001` | Network waterfall | `evidence/network.mobile.har` |
| `TRACE-MOBILE-001` | Chrome trace | `evidence/trace.mobile.json` |
| `SHOT-MOBILE-001` | First-screen screenshot | `evidence/screenshot.mobile.png` |
| `SRC-HOST-001` | Host source claims | `evidence/source-claims.json` |

## 5. Host Source Claims

| Claim ID | Claim | File Anchor | Evidence Level |
|---|---|---|---|
| `SRC-C01` | Product detail page is rendered by `ProductPage` | `src/pages/ProductPage.tsx:16` | Verified source mapping |
| `SRC-C02` | LCP product image is rendered by `ProductHero` | `src/components/ProductHero.tsx:42` | Verified source mapping |
| `SRC-C03` | The product page's static debug-chart import maps to the first-screen JavaScript artifact | `src/pages/ProductPage.tsx:7` | Verified source mapping |
| `SRC-C04` | analytics initializes synchronously during app startup | `src/lib/analytics.ts:11` | Verified source mapping |
| `SRC-C05` | Promo banner image has no fixed dimensions | `src/components/PromoBanner.tsx:29` | Verified source mapping |

## 6. Issue One: Product Hero Image Loads Too Late

Issue ID: `P0-01`
Category: LCP / image loading priority
Severity: P0
Linked task: `PE-TASK-001`
Evidence level: verified source mapping; the concrete fix remains an optimization hypothesis

Observed facts:

- Lighthouse identified the product hero image as the LCP element.
- The image resource is `/cdn/products/iphone-case-main.webp`.
- Network data shows the image request starts about 2.1s after page load.

Source anchor: `src/components/ProductHero.tsx:42`

Concrete problem:

- The image may use `loading="lazy"` or an equivalent lazy-loading option.
- It does not use `fetchPriority="high"` or framework-equivalent priority.
- It does not have explicit `width` and `height`.
- The image area depends on the loaded image to establish layout.

Recommended treatment:

- Remove lazy loading from the hero image.
- Add high-priority loading.
- Add fixed dimensions or stable aspect ratio.
- Preserve existing `alt`, click, navigation, and tracking behavior.

## 7. Issue Two: First-Screen JavaScript Includes Debug Chart Code

Issue ID: `P0-02`
Category: JavaScript / bundle / main-thread blocking
Severity: P0
Linked task: `PE-TASK-002`
Evidence level: verified source mapping; dynamic loading remains an optimization hypothesis

Observed facts:

- Trace contains multiple long tasks.
- Lighthouse reports excessive JavaScript execution time.
- The product page statically imports a chart panel used only for debug scenarios.

Source anchor: `src/pages/ProductPage.tsx:7`

Recommended treatment:

- Remove the static import for the debug panel from the product page.
- Load it dynamically only when needed.
- Do not load the module by default in production.
- Do not modify the chart panel's internal business logic.

## 8. Issue Three: analytics Blocks Startup

Issue ID: `P1-03`
Category: third-party script / hydration
Severity: P1
Linked task: `PE-TASK-003`
Evidence level: verified source mapping; the concrete fix remains an optimization hypothesis

Source anchor: `src/lib/analytics.ts:11`

Recommended treatment:

- Defer analytics initialization until idle time.
- Keep an early event queue.
- Ensure third-party load failure does not affect rendering.
- Do not change analytics event fields or platform configuration.

## 9. Issue Four: Promo Banner Causes Layout Shift

Issue ID: `P1-04`
Category: CLS / image dimensions
Severity: P1
Linked task: `PE-TASK-004`
Evidence level: verified source mapping; the concrete fix remains an optimization hypothesis

Source anchor: `src/components/PromoBanner.tsx:29`

Recommended treatment:

- Give the banner container a stable ratio.
- Add `width` and `height` to the image.
- Reserve same-size space before load.
- Do not change promotion display logic.

## 10. Not Recommended In This Run

| Item | Reason |
|---|---|
| Refactor the whole image system | Current evidence points only to the hero image and banner |
| Remove all third-party scripts | analytics has business value; defer and isolate it first |
| Rewrite build configuration | Evidence points to one non-first-screen module in the first-screen bundle |

## 11. Final Retest Recommendation

After tasks are complete, run one unified performance retest. Individual tasks do not require rerunning Lighthouse.

Targets:

- LCP <= 2.5s
- CLS <= 0.1
- TBT <= 200ms
- Performance Score >= 85
```

### 21.4 `perf-tasks.md` Example

```md
# Performance Optimization Task Sheet

Source report: `report.md`
Target page: `https://example.com/products/iphone-case`
Repository: `/workspace/example-shop`
Generated at: 2026-09-02 10:48:03 CST
Executor: Codex / Cursor / developer
Default rule: change only the files and behavior listed in this task sheet.

## Preflight

- [ ] Current repository is readable.
- [ ] Current branch is writable.
- [ ] Project dependencies are installed.
- [ ] Type check or build can run.
- [ ] Diff can be inspected.
- [ ] If any capability is missing, stop and report the reason.

## PE-TASK-001 Fix Product Hero Image Loading

Priority: P0
Linked issue: `P0-01`
Evidence: `LHR-MOBILE-001`, `NET-MOBILE-001`, `SRC-C02`
Target file: `src/components/ProductHero.tsx`

Current problem:

The product hero image is the page's LCP element, but its request starts too late. The host mapped it to `ProductHero.tsx:42`.

Required changes:

- [ ] If the hero image has `loading="lazy"`, remove it.
- [ ] If it uses native `<img>`, add `fetchPriority="high"`.
- [ ] If it uses Next.js `Image`, add `priority`.
- [ ] If it uses another image component, use that component's first-screen priority option.
- [ ] Add explicit `width` and `height` to the hero image.
- [ ] If fixed dimensions are not possible, add a stable `aspect-ratio` to the wrapper.
- [ ] Preserve the existing `alt` text.
- [ ] Preserve existing click, navigation, and tracking behavior.

Do not:

- [ ] Change product API fields.
- [ ] Change price, inventory, or SKU logic.
- [ ] Replace the image CDN.
- [ ] Refactor the global image component system.
- [ ] Change routing.

Task-level acceptance:

- [ ] Diff shows the hero image no longer lazy loads.
- [ ] Diff shows the hero image has first-screen priority loading.
- [ ] Diff shows the hero image has fixed dimensions or stable ratio.
- [ ] Type check passes.
- [ ] Build passes.
- [ ] First-screen screenshot shows no collapsed, covered, or distorted hero image area.
- [ ] Diff contains no unrelated business logic changes.

Stop condition:

If the current image component does not support loading priority, do not switch the whole project to another image system. Stop and report the limitation.

## PE-TASK-002 Remove Static Debug Chart Import From Product First Screen

Priority: P0
Linked issue: `P0-02`
Evidence: `TRACE-MOBILE-001`, `LHR-MOBILE-001`, `SRC-C03`
Target files:
- `src/pages/ProductPage.tsx`
- `src/components/debug/AdminChartPanel.tsx`

Required changes:

- [ ] Find the static import of `AdminChartPanel`.
- [ ] Remove that static import.
- [ ] Replace it with dynamic loading.
- [ ] Ensure production does not load the debug panel by default.
- [ ] Load the component only under the original allowed display condition.
- [ ] Show an existing-style loading or empty state while the panel loads.

Do not:

- [ ] Delete `AdminChartPanel`.
- [ ] Change chart internals.
- [ ] Change permission rules.
- [ ] Rewrite product page rendering.
- [ ] Rewrite the build system for code splitting.

Task-level acceptance:

- [ ] `ProductPage.tsx` no longer statically imports `AdminChartPanel`.
- [ ] Normal user path does not load the debug chart module.
- [ ] The debug panel still works for users allowed to open it.
- [ ] Type check passes.
- [ ] Build passes.
- [ ] Diff does not change product detail business logic.

Stop condition:

If the debug panel display condition cannot be confirmed, do not guess permission logic. Stop and ask the host or developer to confirm it.

## PE-TASK-003 Defer analytics Initialization

Priority: P1
Linked issue: `P1-03`
Evidence: `TRACE-MOBILE-001`, `SRC-C04`
Target files:
- `src/lib/analytics.ts`
- App entry file, confirmed by the host

Required changes:

- [ ] Preserve the public analytics API.
- [ ] Add an event queue for events fired before initialization.
- [ ] Defer third-party SDK loading until idle time.
- [ ] Use a short timeout fallback if idle callback is unavailable.
- [ ] Ensure SDK load failure does not throw an error that interrupts rendering.
- [ ] Flush queued events after initialization.

Do not:

- [ ] Change analytics event names.
- [ ] Change event field shapes.
- [ ] Change analytics account configuration.
- [ ] Remove privacy or cookie consent checks.
- [ ] Make business code aware of analytics initialization details.

Task-level acceptance:

- [ ] App startup no longer synchronously waits for analytics initialization.
- [ ] analytics load failure does not cause a blank page or fatal render error.
- [ ] Events before initialization enter the queue.
- [ ] Queued events are sent after initialization.
- [ ] Existing analytics tests pass, or a minimal queue behavior test is added if no tests exist.
- [ ] Type check passes.
- [ ] Build passes.

Stop condition:

If analytics currently supports authentication, risk control, or payment flow behavior, do not defer it. Stop and report that dependency.

## PE-TASK-004 Reserve Layout Space For Promo Banner

Priority: P1
Linked issue: `P1-04`
Evidence: `LHR-MOBILE-001`, `SHOT-MOBILE-001`, `SRC-C05`
Target files:
- `src/components/PromoBanner.tsx`
- `src/components/PromoBanner.module.css`

Required changes:

- [ ] Add `width` and `height` to the banner image.
- [ ] If the banner is responsive width, add `aspect-ratio` to the container.
- [ ] Reserve the same ratio before the image loads.
- [ ] Preserve existing click navigation.
- [ ] Preserve existing impression tracking.
- [ ] Check that text and buttons do not overlap the image on narrow mobile screens.

Do not:

- [ ] Change promotion configuration.
- [ ] Change banner display conditions.
- [ ] Replace the banner image URL.
- [ ] Remove impression or click tracking.
- [ ] Change spacing in unrelated page sections.

Task-level acceptance:

- [ ] Banner image has fixed dimensions or stable ratio.
- [ ] Banner container height does not change before and after image load.
- [ ] Mobile screenshot shows no overlap between banner, product title, and price.
- [ ] Type check passes.
- [ ] Build passes.
- [ ] Diff does not change promotion business logic.

Stop condition:

If banner dimensions are fully dynamic from the server and no ratio is available to the frontend, do not hardcode a guessed size. Stop and request a dimension source.

## Execution Order

1. `PE-TASK-001`: fix the LCP hero image first.
2. `PE-TASK-002`: then reduce first-screen JavaScript.
3. `PE-TASK-004`: then fix CLS.
4. `PE-TASK-003`: then defer third-party script work.

## Required Output After Each Task

- Which files changed.
- What changed in each file.
- Which acceptance items passed.
- Which acceptance items could not run.
- Whether a stop condition was triggered.
- Whether any item needs human confirmation.

## Unified Low-Cost Checks

Each task should run only these checks, not Lighthouse:

- [ ] Type check.
- [ ] Build.
- [ ] Relevant unit tests.
- [ ] Page or component screenshot.
- [ ] Diff review for unrelated changes.

## Optional Final Performance Retest

After all P0/P1 tasks are complete, run one Lighthouse comparison.

This step is not a per-task acceptance condition. It only confirms whether the batch improved page metrics.
```

## 22. Acceptance Criteria

The product is acceptable when all of the following are true:

1. A user can start from a URL and repository through a supported host.
2. Runtime performance evidence is tied to a scenario and includes at least three successful baseline measurements by default; a single measurement explicitly discloses its stability limitation.
3. The core defines one host-independent Perf Engineer Agent, while plugin adapters only register it, map capabilities, and display results.
4. Source discovery and source understanding are performed by the host-instantiated Perf Engineer Agent, not by a plugin scanner.
5. Pinned `web-quality-skills/performance` and `core-web-vitals` provide advice only and cannot change evidence levels or official artifacts.
6. The Agent submits judgments through structured `SourceClaims` and `TaskProposals`, and the Core applies mechanical verification and evidence gates before they enter official reports or execution tasks.
7. Confirmed facts, verified source mappings, optimization hypotheses, source candidates, and evidence conflicts are clearly distinguished.
8. Every execution task contains concrete changes, scope, preserved behavior, risks, low-cost acceptance checks, stop conditions, and a repository snapshot reference.
9. `report.md` and `perf-tasks.md` are compiled from structured evidence and may be marked complete only after passing the Report Quality Gate.
10. The diagnostic run has source-read permission only and ends after the report and task sheet are written.
11. Source modification, patch review, builds, and tests are performed by the host or developer in a separate follow-up task.
12. Perf Engineer claims improvement only when a new same-scenario retest has comparable evidence.
13. Missing required host capability stops the run with an explanation and never silently degrades.
14. No historical implementation code is required as a design or implementation dependency.

## 23. Open Decisions

- Should `@perf-engineer` use fixed key-value parameters, natural language parsing, or both?
- What minimum UI states must each plugin adapter expose?
- What is the exact minimum host capability checklist for the complete workflow?
- What exact browser scenarios are supported in the first complete version?
- How should Codex, Cursor, and VS Code load the same Agent Definition and pinned skills?
- How are upstream `web-quality-skills` revisions evaluated, pinned, and upgraded?
- What retention policy applies to Lighthouse JSON, traces, screenshots, source claims, and reports?
- How does a follow-up retest bind to the original baseline run and deployed version?
