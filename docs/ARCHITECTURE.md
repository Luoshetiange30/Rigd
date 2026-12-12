# Rigd 系统架构设计

## 1. 设计目标

`Rigd` 致力于构建一套**透明、可插拔、可量化观测的本地 Agent 运行时与编排套件**，以单一底座同时支撑 **3D 跨软件创作闭环** 与 **软件研发自动化工作流**，重点解决以下 6 类工程问题：

1. **Agent Loop 状态控制与错误自愈**
2. **多模型 API 统一适配、分级路由与熔断降级**
3. **长上下文治理（Spill 溢出落盘 / Compaction 摘要压缩 / Prefix Cache 保护）**
4. **异构桌面软件的多范式工具接入（原子工具 / 受控脚本 / CLI+DSL / Computer Use）**
5. **端到端延迟与 Token 成本优化**
6. **全链路可观测性（Tracing）与自动化回归评测（Eval）**

---

## 2. 总体分层架构

```mermaid
flowchart TB
    UI["交互层：dsh Web UI / CLI / 自定义对比卡片 & 审批面板"]
    Core["运行时底座：DeepSeek Harness (Cordis 插件内核)"]

    subgraph Smart["核心增强层 (packages/smart-loop)"]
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

    subgraph DevFlow["研发工作流插件"]
        DEV["packages/dev-workflow<br/>Git Worktree 隔离 + Spec→Dev→QA→Review Gate"]
    end

    UI --> Core
    Core --> Smart
    Smart --> Vertical3D
    Smart --> DevFlow
```

---

## 3. 核心架构决策

### 3.1 基于 DeepSeek Harness (`dsh`) 的插件化底座
- **插件化同构**：基于 Cordis 的“Everything is a Plugin”架构，模型、工具、沙箱、上下文注入、UI 卡片以及 `agent-loop` 均可独立插拔与替换。
- **聚焦核心增量**：复用 `dsh` 的 Web UI、Session 持久化、MCP Client、Schedule 与基础沙箱，将工程研发聚焦在 **Loop 增强、多模型路由、上下文压缩、垂类软件桥接与 Eval 体系**。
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
2. **快慢模型分级路由**：主规划、复杂代码与 VLM 验收路由至旗舰模型；上下文 Compaction 摘要、意图分类与日志提炼路由至高速轻量模型。
3. **并行 Tool Call**：单轮返回多个无写依赖工具调用时并发执行，降低端到端墙钟延迟。
4. **批量变更与本地前置校验**：D5 Lite 通过单次 DSL 批量下发多项参数，并先走本地 CLI 校验，减少无效大模型往返。
5. **视觉分辨率分层**：VLM 预览与 GUI 粗定位优先低清缩放图，仅在精细确认时局部高清裁剪。

### 3.4 研发工作流编排（`packages/dev-workflow`）
- **Worktree 隔离**：每个并行开发任务在独立 Git Worktree 中运行，避免文件互相污染。
- **结构化流转**：`Spec → Dev → QA（自动构建/单测）→ Review Gate`，以明确契约文件交接上下文。
- **权限门禁（`tools/pre-execute` 钩子）**：破坏性删除、工作区外写入、远端推送等高危操作挂起等待人工审批。
- **工程自举（Dogfooding）**：仓库本身遵循 [`AGENTS.md`](../AGENTS.md) 约束，结合 Git Worktree 隔离与自动化构建/单测门禁持续迭代验收。
