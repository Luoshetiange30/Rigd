# Rigd 版本路线图

## v0.1 — 核心运行时增强（`packages/smart-loop`）
- 跑通锁定版本的 DeepSeek Harness (`@deepseek-ai/dsh@0.2.2-rc.5`) 本地运行环境。
- 实现多模型统一适配与 Fast/Strong 分级路由 + Fallback 熔断。
- 实现上下文治理：Tool Result 溢出落盘（Spill）、触发式结构化压缩（Compaction）与 Prefix Cache 友好排布。
- 实现并行 Tool Call 执行器、循环熔断保护与 JSONL 全链路 Trajectory/延迟埋点。

## v0.2 — SketchUp + D5 Lite 3D 跨软件闭环
- **`packages/sketchup-bridge`**：基于 SketchUp 公开 Ruby API 实现本地通信插件与 MCP Bridge（场景查询、受控建模脚本、Undo 事务回滚）。
- **`packages/d5lite-dsl`**：封装 D5 Lite 公开 CLI + 声明式 DSL Skill 渐进加载与语法校验自愈闭环。
- **VLM 视觉自检**：视口/渲染出图接入结构化 Rubric 视觉评估，自动输出增量 DSL Patch 迭代调参。

## v0.3 — Hybrid Computer Use 兜底通道（`packages/computer-use`）
- 实现桌面截屏缩放、Windows DPI 坐标换算、键鼠模拟执行与执行后状态校验。
- 与 `sketchup-bridge` / `d5lite-dsl` 集成，形成 **API/CLI 优先 + Computer Use 兜底** 的混合桌面控制层。

## v0.4 — 内部研发 AI 工作流（`packages/dev-workflow`）
- 基于 Git Worktree 实现多任务并行隔离开发。
- 实现 `Spec → Dev → QA（构建/单测）→ Review Gate` 编排与 `tools/pre-execute` 高危操作权限门禁。
- 联动 `gh` CLI 自动创建 PR 并附带验证与轨迹摘要，用于 `Rigd` 自身持续开发（Dogfooding）。

## v0.5 — 可观测性与自动化评测体系（`evals/`）
- 建立 3D 跨软件任务评测集（10–15 用例）与研发工作流评测集（10 用例）。
- 输出自动化 Benchmark 报告：
  - 各项优化开关（Prompt Cache、并行 Tool Call、快慢路由、DSL Batch、Compaction）对端到端延迟与成本的影响；
  - 纯 Computer Use vs 混合控制在耗时与成功率上的对比；
  - VLM 视觉自检前后的出图达标率与稳定性（Pass@k / Pass^k）。
