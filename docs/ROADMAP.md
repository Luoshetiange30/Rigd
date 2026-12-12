# Rigd 版本路线图与学习实战映射

## v0.1 — 核心运行时、上下文治理与扩展内核（`packages/smart-loop`）
- **v0.1a（已完成）— 微观 Loop 与多模型路由**：
  - 跑通锁定版本 `@deepseek-ai/dsh@0.2.2-rc.5` 环境；
  - 实现双事件平面 Loop（`steer / queue / interrupt`）、并发读 + 写屏障工具管线、连续失败熔断、多模型 Fast/Strong 路由 + Fallback 与 JSONL 全链路轨迹埋点。
- **v0.1b — 上下文工程与成本治理**：
  - 实现 Tool Result 溢出落盘（Spill）、触发式结构化摘要压缩（Compaction）与 KV Cache / Prompt Cache 友好前缀排布。
- **v0.1c — 插件框架、Skill、沙箱与 Subagent 内核**：
  - **插件框架**：抽象标准 `RigdPlugin` 注册/生命周期钩子接口（Observer vs Guard 隔离）与 `dsh` (Cordis) 插件桥接。
  - **Skill 体系**：实现 `SkillLoader`（Frontmatter 索引注入前缀 + `load_skill` 渐进式按需加载）与首批领域 `skills/*/SKILL.md`。
  - **分层沙箱（Sandbox）**：实现 `SandboxPolicy`（路径边界守卫、`.env`/密钥屏蔽、命令白名单与高危命令审批拦截、子进程超时/输出限流，及可选 Docker 代码执行适配器）。
  - **Subagent 委派**：实现 `spawn_subagent` 工具（上下文隔离、按角色最小权限工具白名单、独立步数/Token 预算、父子 `parentSessionId` JSONL 轨迹关联）。

## v0.2 — SketchUp + D5 Lite 3D 跨软件闭环
- **`packages/sketchup-bridge`**：基于 SketchUp 公开 Ruby API 实现本地通信插件与 MCP Bridge（场景查询、受控建模脚本、Undo 事务回滚沙箱）。
- **`packages/d5lite-dsl`**：封装 D5 Lite 公开 CLI + 声明式 DSL Skill（`skills/d5lite-dsl/SKILL.md`）渐进加载与语法校验自愈闭环。
- **VLM 视觉自检**：视口/渲染出图接入结构化 Rubric 视觉评估，自动输出增量 DSL Patch 迭代调参。

## v0.3 — Hybrid Computer Use 兜底通道（`packages/computer-use`）
- 实现桌面截屏缩放、Windows DPI 坐标换算、键鼠模拟执行与执行后状态校验。
- 与 `sketchup-bridge` / `d5lite-dsl` 集成，形成 **API/CLI 优先 + Computer Use 兜底** 的混合桌面控制层。

## v0.4 — 基于 LangGraph.js 与 RAG 的内部研发 AI 工作流（`packages/knowledge-rag` + `packages/dev-workflow`）
- **`packages/knowledge-rag`（研发知识库 RAG 引擎）**：
  - 实现 Markdown 标题树切分与代码符号边界切分（带 `filePath + lineRange + symbol` 元数据）。
  - 实现本地 SQLite 增量索引（SHA-256 哈希去重）与 **BM25 + Dense Vector + RRF** 混合检索。
  - 支持可开关 Rerank、Token 预算裁剪与 `[source: path#Lstart-Lend]` 强引用溯源；同时暴露 `search_knowledge` 工具支持 Agentic RAG。
- **`packages/dev-workflow`（LangGraph.js 状态机编排）**：
  - 基于 `@langchain/langgraph` 实现 `Retrieve (RAG) → Spec → Dev (smart-loop / Subagent) → QA（沙箱构建/单测）→ [条件边回环修复] → Human Review Gate` 状态图。
  - 接入 SQLite Checkpointer 支持断点续传与 Time-Travel 节点回滚；通过 LangGraph `interrupt()` 与 `tools/pre-execute` 实现高危操作及 Review 人工门禁。
  - 结合 Git Worktree 多任务隔离与 PR 自动化摘要，用于 `Rigd` 自身持续开发（Dogfooding）。

## v0.5 — 可观测性与自动化评测体系（`evals/`）
- 建立 3D 跨软件任务评测集（10–15 用例）、研发工作流评测集（10 用例）与 **RAG 检索评测集（`evals/rag`）**。
- 输出自动化 Benchmark 报告：
  - 各项优化开关（Prompt Cache、并行 Tool Call、快慢路由、DSL Batch、Compaction、Skill 渐进加载）对端到端延迟与成本的影响；
  - **RAG 消融对比**：纯 BM25 vs 纯向量 vs Hybrid+RRF（+ Rerank）的 `Recall@5 / MRR` 与引用准确率；
  - **编排与安全对比**：微观手写 Loop / Subagent 委派 vs 宏观 LangGraph.js 状态图恢复能力，以及沙箱拦截/Undo 回滚用例通过率；
  - 纯 Computer Use vs 混合控制在耗时与成功率上的对比；
  - VLM 视觉自检前后的出图达标率与稳定性（Pass@k / Pass^k）。
