# Perf Engineer 架构设计

Perf Engineer 将网页测量、源码分析和优化任务组织成一套诊断流程。输入是网页地址、项目目录和测试条件，输出是带依据的问题报告与任务清单。修改代码、发布和验证优化效果属于后续工作。

系统由客户端中的 **Perf Engineer Agent** 和本地诊断程序组成。客户端提供模型、对话和源码搜索；本地程序负责测量、流程管理、结果检查和数据保存。项目按职责拆分为多个代码包，默认安装时作为一个本地应用运行。

## 架构概览

![系统运行架构](assets/architecture-overview.svg)

默认入口是 MCP：客户端通过标准输入输出与本地进程通信，工具请求进入诊断流程，再由流程模块调用测量、检查、存储和报告模块。Chrome 是测量模块启动的外部进程，业务源码从本地项目目录只读访问。[程序入口](../packages/web/src/cli.ts#L79)、[工具分发](../packages/mcp-server/src/server.ts#L79)。

这套分工将两类工作分开：模型负责理解代码和提出解释，程序负责可重复核对的检查。比如“首页大图加载慢”需要 Agent 判断相关代码，而文件是否存在、引用是否一致、测量是否来自同一测试场景，可以交给程序核对。

项目不维护独立的模型服务。Agent 的模型调用与阶段内的工具选择由客户端执行；本地程序返回阶段输入、检查结果和下一步操作建议。

## 模块划分

下图表示主要调用关系。诊断流程组织各模块完成一次运行，并负责读写运行数据。

![核心模块关系](assets/architecture-modules.svg)

| 模块 | 负责的工作 | 主要源码 |
| --- | --- | --- |
| 客户端接入 | 注册 MCP 工具、检查请求格式、控制响应体积；安装各客户端的配置 | [工具服务](../packages/mcp-server/src/server.ts)、[安装器](../packages/web/src/installer.ts) |
| 诊断流程 | 管理测试条件、异步测量、Agent 阶段、状态更新与恢复 | [流程组织](../apps/perf-engineer-core/src/runtime.ts)、[状态管理](../packages/core/src/run-service.ts) |
| 浏览器测量 | 管理浏览器会话，执行 Lighthouse，整理网络和性能数据 | [测量采集](../packages/browser/src/collector.ts)、[登录会话](../packages/browser/src/session-broker.ts) |
| 证据与问题 | 保存测量引用，约束问题所需的目标、阈值、场景和依据 | [证据索引](../packages/evidence/src/graph.ts)、[问题定义](../packages/evidence/src/issues.ts) |
| Agent 阶段 | 定义分析和规划的目标、输入输出、工具范围及诊断指南 | [阶段定义](../packages/contracts/src/agent-definition.ts)、[诊断指南](../packages/guidance/src/playbook.ts) |
| 分析与任务检查 | 核对源码引用，检查修改依据、文件范围和验收要求 | [分析检查](../packages/attribution/src/claim-gate.ts)、[任务检查](../packages/planning/src/task-gate.ts) |
| 本地存储 | 保存进度、阶段结果、原始测量文件和恢复信息 | [数据库](../packages/run-store/src/sqlite-run-store.ts)、[测量文件](../packages/run-store/src/artifact-store.ts) |
| 报告生成 | 检查报告完整性，筛选通过检查的任务，输出报告与任务清单 | [完整性检查](../packages/reporting/src/quality-gate.ts)、[报告编译](../packages/reporting/src/compiler.ts) |

当前并非所有诊断逻辑都已经拆到独立模块。具体性能指标的阈值和部分原因数据整理仍在诊断流程文件中；证据模块提供记录与检查能力。[问题生成](../apps/perf-engineer-core/src/runtime.ts#L1648)。

## 核心模块设计

### 诊断流程

流程模块负责协调工作：接到测量请求后启动后台采集，接到 Agent 提交后调用检查模块，结果齐备后组织报告生成。各阶段处理结果都会写入本地存储。

进度由有限状态机管理。每次更新先检查当前版本，再确认是否允许进入目标阶段，最后按版本条件写入数据库。这样可以拒绝基于旧进度发来的请求，避免两个客户端动作互相覆盖。[状态转换表](../packages/core/src/state-machine.ts#L4)。

<details>
<summary>关键代码：进度更新与版本检查</summary>

以下为当前实现节选。[进度更新与版本检查的完整实现](../packages/core/src/run-service.ts#L44)。

```ts
const current = await this.requireRun(runId);
if (current.revision !== expectedRevision) throw new RevisionConflictError(runId, expectedRevision, current.revision);
// revision 是乐观锁，防止两个宿主动作同时推进同一个 run。
const status = transition(current.status, target);
const updated: PersistedRun = { ...current, status, revision: current.revision + 1, updatedAt: this.clock().toISOString() };
const changed = await this.store.updateRun(updated, expectedRevision);
if (!changed) throw new RevisionConflictError(runId, expectedRevision, current.revision);
```

</details>

测量时间较长，因此启动请求先返回操作编号，客户端之后查询进度或请求取消。程序使用单独的后台任务采集数据，并在每次采样后保存进度；它不需要一直占用一次 MCP 调用等待测量结束。[异步测量](../apps/perf-engineer-core/src/runtime.ts#L296)。

状态机限制的是进度更新，不会自行调用模型。目前阶段输入接口没有完整检查前置进度：测量未开始，也可能领取到缺少证据的分析或规划输入。提交时另有状态检查，因此“可领取输入”不代表“可以完成阶段”。

### 浏览器测量与证据

测量模块将页面地址、设备、网络、缓存和登录条件作为一组测试条件保存，再交给 Chrome 和 Lighthouse。Lighthouse 返回的数据被整理为性能指标、网络请求和诊断明细，后续模块无需处理浏览器原始事件格式。

基线采集默认以 3 次成功结果为目标，最多尝试 5 次。指标使用中位数，并保留最小值、最大值和样本数，便于看出波动。未取得 3 次成功结果时仍可能继续诊断，但不会标记为已验证采样稳定性。[采集与聚合](../packages/browser/src/collector.ts#L192)。

<details>
<summary>关键代码：多次测量的指标聚合</summary>

以下为当前实现节选。[多次测量的指标聚合的完整实现](../packages/browser/src/collector.ts#L246)。

```ts
const metrics = [...values.entries()].map(([metric, samples]) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    metric,
    representative: median(sorted),
    min: sorted[0] ?? 0,
    max: sorted.at(-1) ?? 0,
    sampleCount: sorted.length
  };
}).sort((a, b) => a.metric.localeCompare(b.metric));
```

</details>

问题记录必须包含目标、观测值、阈值来源、测试场景和证据引用。当前主流程先根据指标阈值生成问题，再附上相关资源、加载阶段和阻塞数据，供 Agent 分析原因；这些数据本身不直接指定应修改哪个源码文件。

测量与观测记录进入证据索引，分析结论和任务分别保存，通过引用编号关联。目前没有把所有阶段都写成一张完整的关系图，不能仅凭证据模块支持节点和关系，就认为已经实现了全部关联。[问题生成](../apps/perf-engineer-core/src/runtime.ts#L1648)、[数据保存](../apps/perf-engineer-core/src/runtime.ts#L1409)。

### Agent 分析与规划

项目定义一个 Perf Engineer Agent，分成两个阶段。两个阶段可以使用同一个客户端模型和对话，通过已保存的结果交接。

![Agent 分析与规划](assets/architecture-agent-flow.svg)

| 阶段 | 主要输入 | 交付结果 |
| --- | --- | --- |
| 源码分析 | 测量摘要、问题、证据引用、项目源码和搜索要求 | 原因解释、源码位置、判断依据、线上与本地版本的对应情况 |
| 任务规划 | 分析结论、程序检查结果、相关文件记录 | 修改或调查任务、允许改动的范围、保留行为、验收和恢复办法 |

客户端领取分析输入后，由 Agent 搜索代码、读取证据并提交结果。本地程序检查后保存结论及未通过的原因，再将这些内容提供给规划阶段。输入领取本身没有执行模型。[分析输入](../apps/perf-engineer-core/src/runtime.ts#L581)、[规划输入](../apps/perf-engineer-core/src/runtime.ts#L679)。

每个阶段先提供摘要，详细证据按需查询。MCP 响应默认限制为 24 KiB，较大的数据通过裁剪与查询明细处理。这控制了每次工具返回的数据量，但不负责管理客户端的全部对话上下文。[响应限制](../packages/mcp-server/src/budget.ts#L1)。

从 Agent 工作流看，这是两阶段顺序处理，并在中间加入程序检查。它与 Prompt chaining 的结果传递方式相近，但仓库没有自行串联模型调用。项目也没有实现自己的 ReAct 循环、多 Agent 调度或模型评审后自动重写的流程。[工作流分类参考](https://www.anthropic.com/research/building-effective-agents)。

除默认 MCP 路径外，项目还提供程序化适配接口。下面的代码说明其执行方式：阶段任务交给外部传入的客户端实现，适配器补充提交信息后返回；仓库中没有该执行函数内部的模型实现。

<details>
<summary>关键代码：将阶段执行交给客户端</summary>

以下为当前实现节选。[将阶段执行交给客户端的完整实现](../packages/adapter-sdk/src/index.ts#L122)。

```ts
const result = await this.host.runAgentPhase(request);
return {
  ...result,
  phaseExecutionId: request.phaseExecutionId,
  metadata: {
    ...result.metadata,
    bridgeMode: "adapter-pull",
    hostName: this.host.name
  }
};
```

</details>

### 分析与任务检查

分析检查与任务检查分开执行，因为它们要回答不同的问题。

| 检查 | 主要内容 | 不能据此证明的事情 |
| --- | --- | --- |
| 分析检查 | 文件是否在项目范围内，内容是否变化，引用原文是否一致，测量引用是否有效 | Agent 对性能原因的解释一定正确 |
| 任务检查 | 是否引用通过检查的分析，文件范围是否明确，改动、保留行为、验收、停止和恢复要求是否齐全 | 执行修改后一定会提速 |

源码检查重新读取本地文件，用文件内容摘要判断 Agent 提交的引用是否过时，再核对指定行的原文。下面是其中的内容变化检查。

<details>
<summary>关键代码：检测引用文件是否变化</summary>

以下为当前实现节选。[检测引用文件是否变化的完整实现](../packages/attribution/src/claim-gate.ts#L18)。

```ts
const digest = await this.repository.digestFile(location.path);
if (digest !== location.fileDigest) {
  reasons.push(`File digest is stale for ${location.path}`);
  continue;
}
```

</details>

线上问题要求提供版本对应与原因依据；仅针对本地源码的结论有单独的处理路径，不要求证明线上版本一致。程序检查证据类型、引用关系和说明是否齐全，不会独立理解自然语言中的因果推理。[分析检查](../packages/attribution/src/claim-gate.ts#L70)。

阶段提交使用与本次运行、阶段和测试条件关联的一次性凭据，重复、过期或归属不符的提交会被拒绝。格式检查先于凭据使用，格式错误可以修正后重试。[提交处理](../apps/perf-engineer-core/src/runtime.ts#L781)。

分析条目未通过时，程序仍会进入规划阶段，并将拒绝原因一起传递。代码修改任务必须引用通过检查的源码结论，不能因为已经到了规划阶段就跳过依据检查。目前任务提交对照的是分析阶段保存的文件记录，没有再次读取文件；真正修改前仍需确认当前代码。[任务检查](../packages/planning/src/task-gate.ts#L38)。

### 本地存储与报告

运行进度和阶段结果放在 SQLite 中，原始测量文件按内容摘要保存到磁盘。数据库承担记录查询与更新，文件存储保留原始报告，不需要额外部署数据库服务。

相同内容使用相同文件路径，减少重复保存。首次写入先生成临时文件，再改名为最终文件，避免正常读取过程中看到尚未写完的内容。

<details>
<summary>关键代码：测量文件去重与写入</summary>

以下为当前实现节选。[测量文件去重与写入的完整实现](../packages/run-store/src/artifact-store.ts#L20)。

```ts
const bytes = typeof content === "string" ? Buffer.from(content) : Buffer.from(content);
const digest = createHash("sha256").update(bytes).digest("hex");
const directory = join(this.rootDirectory, digest.slice(0, 2));
const path = join(directory, digest);
await mkdir(directory, { recursive: true });
try {
  await stat(path);
} catch {
  /** 首次写入采用临时文件再 rename，避免并发读取到未写完的产物。 */
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await writeFile(temporaryPath, bytes, { mode: 0o600 });
  await rename(temporaryPath, path);
}
```

</details>

报告生成读取已保存的测量、分析、任务和检查结果，不再调用模型生成一套新结论。生成前检查重要问题是否有证据和处理安排；任务清单只包含通过检查的任务。

<details>
<summary>关键代码：筛选任务并编译报告</summary>

以下为当前实现节选。[筛选任务并编译报告的完整实现](../packages/reporting/src/compiler.ts#L80)。

```ts
export function compileArtifacts(input: ReportInput): CompiledArtifacts {
  const acceptedTasks = sortTasksForExecution(
    input.tasks.filter((task) => input.taskDecisions.some((decision) => decision.taskId === task.taskId && decision.status === "accepted"))
  );
  return {
    report: compileReport(input, acceptedTasks),
    taskSheet: compileTaskSheet(input, acceptedTasks)
  };
}
```

</details>

报告、任务清单和证据文件写到被检查项目之外。文件分别采用临时写入后改名的方式发布；整个诊断提交和多文件发布并不是一个整体事务，不能假定所有步骤一起成功或一起撤销。[报告发布](../packages/reporting/src/publisher.ts#L13)。

## 关键流程

### 一次完整诊断

| 步骤 | 执行方 | 形成的数据 |
| --- | --- | --- |
| 创建运行并确认测试条件 | 客户端与诊断流程 | 页面、项目目录、设备、网络、缓存和登录条件 |
| 完成登录并采集页面 | 用户与浏览器测量模块 | 多次测量结果、网络记录、诊断明细 |
| 整理问题与证据 | 诊断流程与证据模块 | 指标问题、证据摘要、原始文件引用 |
| 分析源码并检查结果 | 客户端 Agent 与分析检查模块 | 原因解释、源码引用、接受或拒绝的原因 |
| 规划任务并检查结果 | 客户端 Agent 与任务检查模块 | 修改或调查任务及其检查结果 |
| 生成并交付报告 | 报告模块 | 问题报告、任务清单、测量附件 |

阶段之间由客户端继续发起调用。本地程序保存执行结果并给出下一步建议；测量内部则由后台任务连续执行采样。

### 中断与恢复

程序会保存运行状态、阶段结果和恢复所需的信息。重启后先处理上次未结束的操作，再核对客户端能力、测试条件、项目根目录和测量文件记录。

当前恢复入口会回到登录或测量准备阶段，重新采集运行数据，不会恢复原先 Chrome 内存中的执行现场。[恢复处理](../apps/perf-engineer-core/src/runtime.ts#L1065)。

### 修改后的复测

复测创建新的测量记录，先比较测试条件是否一致，再对比前后指标。它负责测量比较，不负责执行修改或确认新版本已经上线。

当前比较逻辑会拒绝场景不一致、缺少样本和重复使用同一批测量记录的情况，但没有强制复测达到 3 个成功样本。是否已发布新版本、样本是否足够，仍需要在判断优化效果前确认。[复测比较](../packages/browser/src/retest.ts#L34)。

## 设计取舍

| 设计选择 | 带来的好处 | 代价与限制 |
| --- | --- | --- |
| 一个本地应用，按职责拆包 | 安装简单，各客户端共用测量和检查逻辑 | 流程文件仍承担部分问题识别逻辑，继续扩展时需要控制其规模 |
| Agent 分析，程序核对 | 可以发挥模型的代码理解能力，同时发现引用错误和任务缺项 | 程序检查无法证明复杂的因果判断 |
| 分析与规划分阶段 | 规划使用明确的分析及检查结果，便于分别定位问题 | 增加阶段交接；分析遗漏会影响后续任务 |
| 复用客户端模型与工具 | 减少模型接入和对话管理的实现工作 | 分析质量、工具行为和上下文管理依赖客户端 |
| 有限状态机与版本检查 | 进度可以查询，旧请求不能直接覆盖新进度 | 不是完整的自动调度器，也不保证整个提交过程一起成功 |
| 本地数据库与文件存储 | 不依赖远程数据服务，可以保留诊断过程 | 恢复需要重新检查现场，不能直接续跑原来的浏览器会话 |

这套设计的价值在于，每一项代码任务都需要有通过检查的源码依据，开发者可以追查它引用了哪些测量和分析结果。能否提升性能，仍要由实际修改后的同条件测量验证。

只读限制也有客户端差异：诊断工具不提供业务源码写入能力；Antigravity 另有针对已覆盖工具的写入拦截，Codex 和 Cursor 的部分安装方式提供行为规则，VS Code 与 Claude Code 的安装器主要写入 MCP 配置。项目没有统一禁用所有客户端原生写入工具。[客户端安装](../packages/web/src/installer.ts#L178)、[写入拦截](../adapters/antigravity/hooks/readonly-guard.mjs#L92)。
