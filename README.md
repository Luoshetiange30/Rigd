# Rigd

> **Rig your local tools & R&D workflows with controllable AI Agents.**
> 基于 **DeepSeek Harness (`dsh`)** 插件架构构建的本地 Agent 运行时增强与跨软件编排套件。

## 核心场景

`Rigd` 通过**统一、透明、可观测的 Agent 控制面底座**，提供两类端到端桌面与工程工作流能力：

1. **3D 创作跨软件工作流（SketchUp + D5 Lite）**
   - **SketchUp 侧**：通过本地 MCP Bridge、受控 Ruby 脚本与 Undo 事务栈完成场景查询与几何建模。
   - **D5 Lite 侧**：通过公开 **CLI + 声明式 DSL**（按需加载 DSL Skill + CLI 校验自愈闭环）完成光照、环境、相机与渲染参数调控。
   - **视觉与混合控制闭环**：结合 VLM 视口截屏自检迭代，以及 **CLI/DSL 优先 + Computer Use（GUI 键鼠）兜底** 的 Hybrid 桌面操控架构。
2. **内部研发 AI 工作流**
   - 基于 Git Worktree 隔离的多角色协作流水线：`Spec → Dev → QA（构建/单测）→ Review Gate`。
   - 支持高危操作权限门禁（Human-in-the-Loop）、运行中 `steer / interrupt` 干预、全链路轨迹回放与量化评测。

## 技术特性

- **可观测 Agent Loop**：基于 `dsh` 插件体系增强循环控制（步数/预算限制、运行中纠偏、错误自愈与熔断）。
- **多模型接入与路由**：统一多 Provider 适配、Fast/Strong 分级路由与 Fallback 熔断降级。
- **上下文工程与压缩**：Tool Result 溢出落盘（Spill）、结构化 Compaction 摘要压缩、KV Cache / Prompt Cache 前缀保护。
- **多范式工具接入**：同时支持原子工具、受控脚本（SketchUp Ruby）、声明式 CLI/DSL（D5 Lite）与 Computer Use。
- **延迟与成本优化**：并行 Tool Call、DSL 批量变更、本地前置校验与视觉分辨率分层。
- **可观测性与 Benchmark**：全链路 JSONL Trajectory 追踪与自动化回归评测套件。

## 目录结构

```text
Rigd/
├── AGENTS.md                  # Paseo 双 Agent 协作协议（agy 架构/审查 + codex 编码）
├── paseo.json                 # Paseo Workspace scripts 与 worktree setup 配置
├── docs/
│   ├── ARCHITECTURE.md        # 系统架构与核心模块设计
│   ├── ROADMAP.md             # 版本规划与里程碑
│   └── PASEO_WORKFLOW.md      # Paseo agy + codex 工程协作指南
├── packages/
│   ├── smart-loop/            # 增强 Agent Loop、上下文压缩、多模型路由与延迟追踪
│   ├── sketchup-bridge/       # SketchUp Ruby 插件 + MCP Bridge（含 Undo 事务保护）
│   ├── d5lite-dsl/            # D5 Lite CLI/DSL 封装、自愈校验与 VLM 视觉自检
│   ├── computer-use/          # GUI 截屏定位 + 键鼠兜底操控通道
│   └── dev-workflow/          # 研发流水线编排（Worktree + 权限门禁 + QA 闭环）
├── skills/                    # 渐进式按需加载的领域 Skill（DSL 规范、建模规范等）
└── evals/                     # 自动化评测集与性能 Benchmark
```

## 快速开始

```powershell
# 启动锁定版本的 DeepSeek Harness Web UI（默认 http://127.0.0.1:3080）
npm.cmd run dsh:web
```
