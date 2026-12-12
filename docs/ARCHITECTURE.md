# Rigd 系统架构设计

## 1. 设计目标

`Rigd` 致力于构建一套**透明、可插拔、可量化观测的本地 Agent 运行时与编排套件**，以单一 TypeScript Monorepo 底座同时支撑 **3D 跨软件创作闭环** 与 **软件研发自动化工作流**，重点解决以下 7 类工程问题：

1. **Agent Loop 状态控制与错误自愈**
2. **多模型 API 统一适配、分级路由与熔断降级**
3. **长上下文治理（Spill 溢出落盘 / Compaction 摘要压缩 / Prefix Cache 保护）**
4. **异构桌面软件的多范式工具接入（原子工具 / 受控脚本 / CLI+DSL / Computer Use）**
5. **长周期研发流水线的状态图编排与断点续传（LangGraph.js `StateGraph` + Checkpointer + `interrupt()`）**
6. **内部资料与代码文档的生产级 RAG 检索引擎（结构化分块 / Hybrid BM25+Vector+RRF / 增量索引 / 溯源引用）**
7. **端到端延迟、Token 成本优化与全链路评测体系（JSONL Trajectory + Eval）**

---

## 2. 总体分层架构

```mermaid
flowchart TB
    UI["交互层：dsh Web UI / CLI / 自定义对比卡片 & 审批面板"]
    Core["运行时底座：DeepSeek Harness (Cordis 插件内核)"]

    subgraph Smart["微观执行层 (packages/smart-loop)"]
        Loop["可观测 Agent Loop（步数/预算/Steer/Interrupt）"]
        Router["多模型路由（Fast/Strong 分级 + Fallback）"]
        Ctx["上下文治理（Spill 截断 + Compaction + Prefix Cache）"]
        Obs["Trace & Latency 埋点（JSONL Trajectory）"]
    end

    subgraph Vertical3D["3D 跨软件工作流插件"]
        SU["packages/sketchup-bridge<br/>SketchUp MCP + Ruby + Undo 事务"]
        D5["packages/d5lite-dsl<br/>D5 Lite CLI + DSL 自愈 + VLM 视觉自检"]
        CU["packages/computer-use<br/>GUI 截屏 + 键鼠兜底（Hybrid 控制）"]
    end

    subgraph DevFlow["宏观研发编排与知识层"]
        RAG["packages/knowledge-rag<br/>结构化分块 + BM25/Vector 混合检索 + RRF + 引用溯源"]
        DEV["packages/dev-workflow (LangGraph.js)<br/>Worktree 隔离 + Retrieve→Spec→Dev→QA→Review Gate"]
    end

    UI --> Core
    Core --> Smart
    Smart --> Vertical3D
    Smart --> DEV
    RAG --> DEV
```

---

## 3. 核心架构决策

### 3.1 基于 DeepSeek Harness (`dsh`) 的插件化底座与双层编排分工
- **插件化同构**：基于 Cordis 的“Everything is a Plugin”架构，模型、工具、沙箱、上下文注入、UI 卡片以及 `agent-loop` 均可独立插拔与替换。
- **微观自研 Loop vs 宏观 LangGraph 状态机**：
  - **单 Agent 执行热路径（`packages/smart-loop`）**：手写可控 ReAct Loop，直接掌握流式事件平面分离、并行工具 + 写屏障、Spill/Compaction 与 KV Cache 前缀布局，避免框架黑盒开销；
  - **多阶段长周期研发流（`packages/dev-workflow`）**：基于 **`LangGraph.js`（TypeScript 同构）** 构建显式 `StateGraph`，直接复用 `@rigd/smart-loop` 的 `ProviderRouter`、`JsonlTracer` 与工具体系，聚焦状态机流转、Checkpointer 持久化与人工审批恢复。
- **版本锁定**：因 `dsh` 处于 Developer Preview，项目锁定 `@deepseek-ai/dsh@0.2.2-rc.5`，升级需经独立分支验证。

### 3.2 专业桌面软件的「混合控制金字塔」（SketchUp + D5 Lite）
在同一条 3D 创作链路中，按确定性与效率由高到低分层接入：

1. **声明式 CLI + DSL（首选 —— D5 Lite）**
   - 公开 DSL 规范存放在 `skills/d5lite-dsl/`，按需渐进式加载进上下文。
   - **Compiler-in-the-Loop 自愈**：生成 DSL → CLI 校验语法与参数范围 → 错误回流 Agent Loop 自动修正 → 批量生效。
   - **Visual-in-the-Loop 闭环**：触发视口/渲染出图 → VLM 按结构化 Rubric 评估光影、构图与氛围 → 输出增量 DSL Patch 迭代调参。
2. **结构化原子工具 + 受控脚本 + 事务回滚（SketchUp）**
   - 场景树、相机与材质查询使用强 Schema 原子工具；复杂几何建模通过受控 Ruby 脚本执行，每次执行包裹 SketchUp Undo Operation，失败自动回滚。
3. **Computer Use 兜底（GUI 盲区）**
   - 仅当窗口唤起、弹窗确认或未暴露给 CLI/API 的面板需要交互时，降级至 `packages/computer-use`（缩放截屏定位 → 坐标点击/键鼠操作 → 执行后二次截屏校验）。

### 3.3 性能与成本优化策略（可配置开关，支持 Benchmark 对比）
1. **Prompt / KV Cache 友好布局**：静态系统提示词、工具声明与固定 DSL 语法置于前缀；动态场景摘要与进度置于尾部。
2. **快慢模型分级路由**：主规划、复杂代码与 VLM 验收路由至旗舰模型；上下文 Compaction 摘要、意图分类、Query 改写与日志提炼路由至高速轻量模型。
3. **并行 Tool Call**：单轮返回多个无写依赖工具调用时并发执行，降低端到端墙钟延迟。
4. **批量变更与本地前置校验**：D5 Lite 通过单次 DSL 批量下发多项参数，并先走本地 CLI 校验，减少无效大模型往返。
5. **视觉分辨率分层**：VLM 预览与 GUI 粗定位优先低清缩放图，仅在精细确认时局部高清裁剪。

### 3.4 研发工作流编排（`packages/dev-workflow`，基于 LangGraph.js）
- **状态图流转（`StateGraph`）**：显式定义 `Retrieve (RAG) → Spec → Dev（调用 smart-loop）→ QA（自动构建/单测）→ [条件边：失败回环 Dev 修复 / 超限转人工] → Human Review Gate`。
- **持久化与人工门禁（Checkpointer + `interrupt()`）**：
  - 使用 SQLite Checkpointer 按 `thread_id` 持久化每个节点快照，支持进程重启断点续传与 Time-Travel 节点回滚；
  - 破坏性删除、工作区外写入、远端推送及 PR 合并前，通过 LangGraph `interrupt()` 与 `tools/pre-execute` 挂起等待人工审批，审批后由 `Command({ resume })` 恢复执行。
- **Worktree 隔离**：每个并行开发任务在独立 Git Worktree 中运行，避免文件互相污染。
- **工程自举（Dogfooding）**：仓库本身遵循 [`AGENTS.md`](../AGENTS.md) 约束，结合 Git Worktree 隔离与自动化构建/单测门禁持续迭代验收。

### 3.5 研发知识库 RAG 引擎（`packages/knowledge-rag`）
面向内部架构文档、ADR 决策记录、API/DSL 规范、历史复盘与代码注释构建生产级检索模块，同时服务于工作流预检索与 Agent 自主检索：

1. **结构感知切分（Structure-Aware Chunking）**：
   - Markdown 资料按标题层级（`# / ## / ###`）切分并保留文档面包屑路径；
   - 代码与注释（TypeScript / C++ / Ruby）按类、函数、符号边界切分，携带 `filePath + lineStart..lineEnd + symbol` 元数据。
2. **双路混合检索 + 倒数排序融合（Hybrid Search: BM25 + Dense Vector + RRF）**：
   - 解决代码文档中函数名、错误码、配置键等精确符号在纯向量检索下易漏召回的问题。
3. **增量索引（Content-Hash Incremental Indexing）**：
   - 本地 SQLite 存储 Chunk、向量与文件 SHA-256 哈希，仅对变更文件重切分与重算 Embedding。
4. **重排、预算控制与强引用溯源**：
   - 支持可切换 Reranker 与严格 Token 预算裁剪，检索结果统一附带 `[source: path#L10-L30]` 引用锚点，抑制幻觉。
5. **双模式接入（Workflow RAG + Agentic RAG）**：
   - 在 `dev-workflow` 的 `Retrieve` 节点自动预召回核心上下文，同时暴露 `search_knowledge` 工具供 `Spec / Dev / Review` 节点按需改写 Query 多轮深挖。

### 3.6 可插拔扩展与安全治理四件套（Plugin Framework / Skill / Subagent / Sandbox）
这四项能力作为 `Rigd` 的横切基础设施，同时支撑 3D 创作与研发两类工作流：

1. **插件框架（Plugin Framework）**：
   - 采用「微内核 + 生命周期钩子 + 声明式贡献点」设计：插件统一注册 Tool、Provider、Skill、Context Middleware、Sandbox Policy 与 Tracer；
   - 明确隔离 **Observer 钩子（失败吞错不崩主循环）** 与 **Guard 钩子（如 `tools/pre-execute` 可阻断或改写参数）**，并提供标准 `dsh` (Cordis) 插件桥接适配层。
2. **渐进式技能体系（Skill）**：
   - 遵循 `SKILL.md`（YAML Frontmatter 元数据 + Markdown 指南 + 附属参考脚本/模板）规范；
   - **Progressive Disclosure（渐进披露）**：会话启动仅将轻量目录索引注入静态前缀（保护 KV Cache），任务命中时通过 `load_skill` 按需加载完整 SOP；
   - 清晰界定三者边界：**Tool（原子动作执行）** vs **Skill（程序性规范与 SOP）** vs **RAG（海量事实与代码检索）**。
3. **子代理委派（Subagent）**：
   - 通过 `spawn_subagent` 派生隔离上下文的子 Loop，避免大量文件搜索/日志读取撑爆主 Agent 上下文窗口；
   - 按角色授予最小工具集与预算上限（如只读 `Researcher`、受限可写 `Coder`、独立 `Verifier`），并通过 `parentSessionId` 与父级 JSONL Trajectory 关联回放。
4. **分层安全沙箱（Sandbox）**：
   - **逻辑策略层（`SandboxPolicy`）**：工作区路径边界守卫（防路径穿越）、敏感文件（`.env`/密钥）屏蔽、命令白名单与高危命令拦截审批、子进程超时/输出大小限流；
   - **执行隔离层**：研发代码/测试默认在独立 Git Worktree（可选 Docker 容器）中执行；SketchUp/D5 Lite 等桌面端因需访问本机 GUI/进程，采用「受控脚本 + Undo 事务回滚 + 最小权限本地桥接」的混合安全边界。
