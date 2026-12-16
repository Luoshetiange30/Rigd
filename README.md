# Rigd

> **Rig your local tools & R&D workflows with controllable AI Agents.**
> 基于 **DeepSeek Harness (`dsh`)** 与 **LangGraph.js** 构建的本地 Agent 运行时增强、研发知识 RAG 与跨软件编排套件。

## 核心场景

`Rigd` 通过**微观可控执行底座（`smart-loop`）+ 宏观状态图编排（`LangGraph.js`）**，提供两类端到端桌面与工程工作流能力：

1. **3D 创作跨软件工作流（SketchUp + D5 Lite）**
   - **SketchUp 侧**：通过本地 MCP Bridge、受控 Ruby 脚本与 Undo 事务栈完成场景查询与几何建模。
   - **D5 Lite 侧**：通过公开 **CLI + 声明式 DSL**（按需加载 DSL Skill + CLI 校验自愈闭环）完成光照、环境、相机与渲染参数调控。
   - **视觉与混合控制闭环**：结合 VLM 视口截屏自检迭代，以及 **CLI/DSL 优先 + Computer Use（GUI 键鼠）兜底** 的 Hybrid 桌面操控架构。
2. **内部研发 AI 工作流（LangGraph.js + 混合检索 RAG）**
   - **研发知识 RAG（`packages/knowledge-rag`）**：面向内部架构文档、ADR 规范与代码文档，提供结构感知分块、BM25 + Vector + RRF 混合检索、SQLite 增量索引与引用溯源（支持入口预检索与 Agentic RAG 工具调用）。
   - **状态图编排（`packages/dev-workflow`）**：基于 `LangGraph.js` `StateGraph` 与 Git Worktree 隔离编排 `Retrieve → Spec → Dev → QA（构建/单测）→ 条件回环修复 → Human Review Gate`，支持 SQLite Checkpointer 断点续传、Time-Travel 回滚与 `interrupt()` 人工审批门禁。

## 技术特性

- **双层编排架构**：微观单 Agent 热路径采用手写可观测 Loop（步数/预算、运行中 `steer / interrupt`、错误自愈与熔断），宏观多阶段审批流采用 `LangGraph.js` 状态图与持久化 Checkpointer。
- **插件化扩展与安全治理**：内置统一插件框架（生命周期钩子 + `dsh`/Cordis 桥接）、渐进式按需加载 **Skill** 体系、上下文与权限隔离的 **Subagent** 委派，以及路径/命令守卫 + Worktree/Undo 事务的**分层沙箱（Sandbox）**。
- **多模型接入与路由**：统一多 Provider 适配、Fast/Strong 分级路由与 Fallback 熔断降级。
- **上下文工程与压缩**：Tool Result 溢出落盘（Spill）、结构化 Compaction 摘要压缩、KV Cache / Prompt Cache 前缀保护。
- **生产级研发 RAG**：结构化文档/代码分块、BM25 + Dense 混合检索与 RRF 融合、SHA-256 增量索引、Rerank 与精确行号引用。
- **多范式工具接入**：同时支持原子工具、受控脚本（SketchUp Ruby）、声明式 CLI/DSL（D5 Lite）与 Computer Use。
- **延迟与成本优化**：并行 Tool Call、DSL 批量变更、本地前置校验与视觉分辨率分层。
- **可观测性与 Benchmark**：全链路 JSONL Trajectory 追踪、RAG 检索消融评测与端到端自动化回归套件。

## 实测 Benchmark（Rigd vs Codex）

在相同模型（`gpt-6.3-astra`）、同一商业建筑三阶段 3D 创作任务（**T1 主视角对齐 → T2 晴朗上午光影材质 → T3 广场配景与成图收尾**）及统一计费口径（`$2.50` uncached / `$0.25` cached / `$10.00` output per 1M tokens）下，`Rigd`（单步复合 `d5_workflow_apply` + 8KB 紧凑投影与 Spill-to-Disk + 批量 `d5_help` + `768px` 缩略图视觉自检）对比 `Codex` 基线实测如下：

| 指标（T1 + T2 + T3 合计） | Codex 基线 | Rigd | Rigd vs Codex |
|---|---:|---:|---:|
| **总预估费用（USD）** | `$11.35` | **`$8.12`** | **`-28.5%`** |
| **总墙钟耗时** | `3,951.2s`（65.9m） | **`1,852.2s`**（30.9m） | **`-53.1%`**（**2.13× 更快**） |
| **LLM 步数 / Output Tokens** | `334 步` / `120.8K` | **`262 步`** / **`61.3K`** | **`-21.6%`** / **`-49.2%`** |
| **总 Prompt Tokens / KV Cache** | `36.33M` / `98.7%` | **`26.21M`** / **`98.4%`** | **`-27.9%`** / **`0 次剪枝`** |
| **人工打断次数** | `11 次` | **`1 次`**（`2.5s`） | **`-90.9%`** |
| **视觉 Rubric 均分（5 分制）** | `4.00 / 5` | **`4.73 / 5`** | **`+0.73 分`** |

> 完整分任务明细与视觉 Rubric 分析见 [3D 工作流实测报告](./evals/d5lite-v3-vs-codex.md) 与 [结构化数据](./evals/d5lite-v3-vs-codex.json)。

## 目录结构

```text
Rigd/
├── AGENTS.md                  # AI Coding Agent 项目级开发规范与验证约束
├── paseo.json                 # Paseo Workspace scripts 与 worktree setup 配置
├── docs/
│   ├── ARCHITECTURE.md        # 系统架构与核心模块设计
│   └── ROADMAP.md             # 版本规划与里程碑
├── packages/
│   ├── smart-loop/            # 微观增强 Agent Loop、上下文压缩、多模型路由与延迟追踪
│   ├── sketchup-bridge/       # SketchUp Ruby 插件 + MCP Bridge（含 Undo 事务保护）
│   ├── d5lite-dsl/            # D5 Lite CLI/DSL 封装、自愈校验与 VLM 视觉自检
│   ├── computer-use/          # GUI 截屏定位 + 键鼠兜底操控通道
│   ├── knowledge-rag/         # 研发资料与代码文档混合检索 RAG（BM25+Vector+RRF+增量索引）
│   └── dev-workflow/          # 基于 LangGraph.js 的研发流水线编排（Worktree + Checkpointer + Review Gate）
├── skills/                    # 渐进式按需加载的领域 Skill（DSL 规范、建模规范等）
└── evals/                     # 自动化评测集、RAG 消融实验与性能 Benchmark
```

## 快速开始

```powershell
# 启动锁定版本的 DeepSeek Harness Web UI（默认 http://127.0.0.1:3080）
npm.cmd run dsh:web
```
