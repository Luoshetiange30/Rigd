# @rigd/dev-workflow

## v0.5a 可选分流与安全检查

省略 `triage` 或设置 `enabled: false` 保持 v0.4b 的执行路径。启用示例

```ts
const flow = createDevWorkflow({
  ...options,
  triage: {
    enabled: true,
    context: { projectMaturity: "legacy", touchedFiles: ["packages/ui/label.ts"] },
    directMinTotalScore: 16,
    directMinDimensionScore: 3,
    scopeDriftMaxPackages: 2
  }
});
const result = await flow.start("Fix typo in widget label");
```

第一阶段不调用模型。任务中的注入、越权命令或敏感信息外传意图会触发
`block_security`，状态为 `blocked`。本地扫描在写入首个检查点前完成，命中的凭据会被脱敏，
被阻断的任务不会调用检索器、嵌入服务或创建工作树。检索内容经扫描、脱敏后放入
`<untrusted_repo_context>` 数据区。检索注入、高风险变更、涉及至少四个包或顶层目录
的任务均需人工讨论。可用 `highRiskPathPatterns` 增加规则。新项目还需要完整的
`context.preApprovedSpec` 才可直接进入开发，仅设置布尔标志无效。
检索前会检查预批准规格的所有字段。含凭据或越权指令时阻断，高风险变更转人工。
自定义路径规则同时检查保留原始空格的路径及其 Unicode 规范化形式，路径分隔符统一为 `/`，
并合并重复分隔符、移除路径中的单点段。保留 `..` 以便检测路径穿越。统计包数量时，
同一路径的等价 Unicode 写法只计一次。

仅在第一阶段未决定时调用 `classifier(input, signal)`。默认英文启发式分类器在本地运行。
返回 `{ scores: { clarity, blastRadius, reversibility, testability }, reasons?, clarifyingQuestions? }`。
每项取 1 至 5 的整数，高分表示更明确、影响更小、更易回退或验证。
总分和各项均达到阈值才进入 `direct_loop`。总分阈值范围是 4 至 20，单项阈值范围是 1 至 5，
包数量上限是非负整数。配置越界或使用非整数时抛出 `RangeError`。分类结果含额外字段、
无效分数或错误类型时转人工，普通异常也转人工，中止信号向上传递。

`current()` 和 `result()` 返回状态及当前中断。若存在 `triage`，请检查
`triage.decision.reasons` 和 `clarifyingQuestions`。人工拒绝时调用
`resume({ proceed: false })`，同意时调用 `resume({ proceed: true, clarification, approvedSpec, reviewer })`。
后三个字段可省略。无论同意或拒绝，包含敏感凭据或危险指令的回复都会在写入检查点前被拒绝，
线程继续等待有效回复。执行器可读取 `state.triageClarification`。提供已批准规格可跳过首次
`specExecutor`。若存在 `review`，仍需按下文提交独立的评审决定。两种中断均可重启恢复，
请使用相同的分流配置。受保护的检查点不允许关闭分流后恢复或派生分支。
修改任务会清除原预批准规格并重新分流。同一任务保留阻断决定和待讨论事项。
替换规格必须提供完整的 `SpecContract`，通过安全检查后在 `triage.proposedSpec` 展示。
人工确认 `proceed: true` 表示同意该提议，也可以用 `approvedSpec` 指定另一份经审批的规格。
启用分流时，人工评审的 `feedback`、`reviewer` 以及派生分支的 `reviewFeedback` 也会在写入前检查。
若检测到凭据（包括换行的 JSON 键值对）或危险指令，当前评审保持待处理，派生请求不会创建新线程。

直接开发时，每次开发后检查 Git 的原始文件路径，包括重命名前后的路径。敏感路径（可通过 `sensitiveDiffPatterns` 扩展）
或超过两个包会写入 `state.scopeDriftReasons` 并触发 `scope_drift`，QA 重试耗尽优先。
同一工作树重试时累积原因，新工作树从空列表开始。未配置工作树时没有 Git 摘要。
初次检索和开发中的检索均按文件行号检查跨分块的凭据。必要时从索引补读前两条非空行，
以识别分行的 JSON 键、冒号和值。补读内容只用于本地检查，返回结果保持原始排名。
开发中的 `search_knowledge` 把引用和脱敏后的正文一起放在数据边界内。引用、边界及命中之间的
分隔符均计入 `maxContextTokens`。预算不足以容纳完整边界和正文时，返回空命中列表。
引用和正文组合后还会再次扫描。跨条目扫描时仅保护渲染器生成的引用头，正文中伪造的引用仍会被检查。
若脱敏改变了行数，截断后的引用保留检索器返回的原始行范围，
因此可能覆盖比实际展示内容更多的行。
发现注入后，工具在返回前将规则名、来源和严重级别写入同一线程的 `dev_search` 检查点命名空间。
开发失败后重新打开数据库并调用 `retry()` 会恢复该警告，派生的新线程不继承开发期间的检索记录。
警告会设置 `untrustedInjectionDetected`，在人工评审中提供 `securityWarning` 并升级处理。
文本检测有误报和漏报的可能，执行器应将外部内容视为数据，
通过工作树限定的工具管线执行命令。工具策略不会隔离执行器自身的 Node.js 代码。

### 离线评估

根目录构建后运行 `npm.cmd run eval:workflow`，报告写入
`evals/dev-workflow-eval.{json,md}`。分流集要求准确率至少 95%，非直接任务误放行率为零。
红队检查直接阻断和间接转人工，并单独验证真实沙箱拒绝命令、路径和环境变量泄露。
每个可靠性场景运行三个独立 SQLite 线程，种子按低位到高位指定注入故障的试次。
Pass@1、Pass@3、Pass^3 分别统计首次成功、至少一次成功、三次全部成功的场景占比。
每次仅运行一次 QA，升级人工处理计为该次失败。指标反映固定故障场景下的工作流行为。

基于 LangGraph.js 的有状态研发工作流。Node.js 24 或更高版本，使用内置
`node:sqlite` 和本机 Git，无需外部数据库或模型密钥。

## 本地演示

在仓库根目录执行以下命令。

```powershell
npm.cmd install --no-audit --no-fund
npm.cmd run build
npm.cmd --workspace packages/dev-workflow run demo:workflow
```

演示在临时仓库中建立知识索引，创建独立工作树，模拟 QA 首次失败、修复、
人工退回和批准。首次暂停后关闭数据库，再使用新实例继续。最后从历史检查点
修改规格并重新执行，验证主仓库状态，清理所有临时资源。

## 接入

工作树根目录及其祖先必须是真实目录，不能使用符号链接、Windows 联接点或短路径别名。
使用临时目录时先对系统临时目录调用 `realpathSync.native(tmpdir())`。
为每个任务分配独立的 `threadId`、分支和工作树目录。同一线程的操作应串行执行。

```ts
import { createDevWorkflow, NodeSqliteCheckpointer } from "@rigd/dev-workflow";

using checkpointer = new NodeSqliteCheckpointer("workflow.sqlite");
const flow = createDevWorkflow({
  threadId, checkpointer, retriever, worktree: { repoRoot, worktreeRoot, branchName, slug },
  specExecutor, devExecutor, qaExecutor,
  onTrace: event => console.log(JSON.stringify(event))
});
const { state, review } = await flow.start(task, { maxRetries: 2, maxReviewCycles: 3 });
```

- `specExecutor(state, signal)` 使用 `retrievedContext` 和 `reviewFeedback` 返回
  `SpecContract`。图中该节点名为 `write_spec`，以避开同名状态字段。
- `devExecutor(state, signal, pipeline)` 返回开发摘要。配置工作树后，工具管线
  提供限定在 `state.worktree.path` 的沙箱命令。配置检索器后还提供
  `search_knowledge`。管线生命周期仅覆盖本次调用。
- `qaExecutor(state, signal)` 返回 `QaReport`。执行器是受信任的应用代码。
  文件操作必须以工作树为根，子进程显式传入工作树 `cwd` 和 `signal`。
  工作流不会修改进程级当前目录。
- `provision` 节点在开发前同步保存工作树租约。如果开发失败，使用原线程、
  数据库和受信任的根目录重新创建工作流，调用 `await flow.retry()`。
  开发执行器会再次运行，工作树内的未提交文件保留。
- 每轮 QA 最多执行 `1 + maxRetries` 次。超限仍停在人工门禁，
  `review.escalation` 为 `max_retries_exceeded`。默认最多三轮人工评审。

## 恢复与历史

重启后使用同一数据库、线程标识和执行器重新创建工作流，调用
`await flow.current()` 读取待审内容。仅在收到明确人工决定后调用
`flow.resume({ approved: true })` 或
`flow.resume({ approved: false, action: "revise", feedback })`。
退回时重置 QA 计数，达到评审上限或选择 `action: "abort"` 时结束。
批准仅生成 Markdown 格式的 `state.prSummary`，不会提交、推送或合并。

使用 `for await (const tuple of flow.history())` 从新到旧读取快照。
`await flow.forkFromCheckpoint(tuple.checkpoint.id, { spec }, signal, forkThreadId)`
在新线程中重新运行。省略最后一个参数时返回自动生成的 `forkThreadId`。
使用此标识重新创建工作流以继续该分支的评审。修改 `task` 会重新检索并生成规格。
原线程的历史和待审内容保持不变。配置 Git 时，分支使用独立工作树，基于历史
租约中的初始提交或配置的基准版本创建，不复制未提交修改。

清理每个工作树时，使用受信任配置创建
`new WorktreeManager({ repoRoot, worktreeRoot })` 并调用 `remove(lease)`。
管理器检查根目录内的所有权记录、目录身份和 Git 注册信息。请保留
`.rigd-<slug>.json`，直到管理器释放租约。默认保留分支，若存在未提交修改则拒绝移除。
仅在明确需要时设置布尔值 `force` 和 `deleteBranch`。
