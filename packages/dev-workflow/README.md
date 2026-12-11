# @rigd/dev-workflow

面向软件研发交付的多 Agent 工作流编排插件。

核心能力：
- 基于 Git Worktree 的多任务并行隔离执行
- `Spec → Dev → QA（构建/单测）→ Review Gate` 有状态编排与结构化契约交接
- 基于 `tools/pre-execute` 钩子的高危操作权限门禁与 `gh` CLI 自动化 PR 流程
