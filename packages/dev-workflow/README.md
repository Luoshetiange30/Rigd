# @rigd/dev-workflow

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
