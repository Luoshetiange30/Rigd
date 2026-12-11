# Paseo 工程协作指南（`agy` 架构设计 + `codex` 编码实现）

本指南定义如何在 **Paseo** 中运行 **`Antigravity (agy)` + `Codex (codex)`** 双 Agent 协作流，用于 `Rigd` 的日常研发与验收。

---

## 1. 工作流拓扑

```mermaid
sequenceDiagram
    actor Maintainer as Maintainer
    participant Agy as Antigravity (agy · Architect/Reviewer)
    participant Codex as Codex (codex · Implementation Worker)

    Maintainer->>Agy: 提出需求 / 架构目标
    Agy->>Agy: 技术调研、方案设计、编写 Spec 与验收标准
    Agy->>Maintainer: 确认关键接口与设计决策
    Agy->>Codex: Paseo create_agent（下发 Task Brief + 目录边界 + 验收命令）
    Codex->>Codex: 编码实现、编写单测、运行 typecheck / test
    Codex-->>Agy: notifyOnFinish 自动回调交付报告
    Agy->>Agy: 审查 git diff、复核测试输出、必要时 send_agent_prompt 修订
    Agy->>Maintainer: 汇报交付结果与后续里程碑
```

---

## 2. 本机 Paseo 环境配置

- **项目目录**：`E:\code\workwork\Rigd`
- **Paseo Project**：`prj_4807ec16b2b6ad07`
- **Paseo Workspace**：`Rigd (agy+codex)`（`wks_33ddae4bd4ddc62b`，本地隔离，已挂载 `paseo.json` 的 `dsh-web` 服务脚本）
- **Provider 与推荐档位**：
  - **Architect (`agy`)**：`antigravity/gemini-4-neon`（`thinking: high`）
  - **Coder - 常规实现 (`codex`)**：`codex/gpt-6.2-sol`（`modeId: "auto"`, `thinkingOptionId: "medium"`）
  - **Coder - 复杂插件/重构 (`codex`)**：`codex/gpt-6.2-astra`（`modeId: "auto-review"`, `thinkingOptionId: "high"`）
  - **Coder - Computer Use/视觉 (`codex`)**：`codex/gpt-6.1-terra`（`modeId: "auto"`, `thinkingOptionId: "medium"`）

---

## 3. 标准执行流程

1. **方案与 Spec 阶段**：在 `Rigd (agy+codex)` Workspace 中与 `agy` 敲定架构设计、接口契约与验收标准。
2. **派发编码阶段**：方案确认后，由 `agy` 按 [`AGENTS.md`](../AGENTS.md) 的 5 段式模板调用 Paseo `create_agent` 派发给 `codex`（默认 `notifyOnFinish: true`）。
3. **并行隔离开发**：涉及多模块并行改动时，`agy` 先通过 `create_workspace(isolation: "worktree")` 为 `codex` 创建独立 Worktree 分支，避免文件冲突。
4. **审查与合入**：`codex` 交付并跑通验收命令后，`agy` 审查 `git diff` 与测试输出，必要时用 `send_agent_prompt` 要求修订，确认无误后提交合入。

---

## 4. 推荐 Paseo Agent Profiles（可选）

如需在 Paseo UI 一键拉起对应角色，可在 Settings 中配置以下两条 Profile：

1. **`rigd-architect`**：`antigravity/gemini-4-neon` · mode `plan` · thinking `high`
   - Notes: `用于 Rigd 需求拆解、架构设计、Spec 编写与 Code Review。`
2. **`rigd-coder`**：`codex/gpt-6.2-sol`（复杂任务可切 `gpt-6.2-astra`）· mode `auto` · thinking `medium`
   - Notes: `用于 Rigd 编码实现、单测编写与构建修复，严格遵循 agy 下发的 Task Brief 与验收标准。`
