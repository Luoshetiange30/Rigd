# Rigd Agent Collaboration Protocol (Paseo: Antigravity + Codex)

本仓库采用 **双角色协作研发模式**，通过 Paseo 编排 **Antigravity (`agy`)** 与 **Codex (`codex`)**：

- **思考、调研、方案、架构、任务拆解、Code Review、验收 → `Antigravity (agy)`**
- **纯编码、重构、单测编写、编译/Lint 修复 → `Codex (codex)`**

---

## 1. 角色职责边界

### Role A: Architect & Reviewer (`antigravity` / `agy`)
- 负责需求澄清、技术选型、架构与接口契约（Spec）设计。
- 将实现任务拆解为边界清晰、可独立验证的编码任务单（Task Brief）。
- 通过 Paseo `create_agent`（或在独立 `worktree` Workspace 中）把纯编码任务委派给 `codex`。
- 收到完成通知后，审查 `git diff`、验证测试/运行结果、把控架构一致性与安全边界（例如绝不包含任何公司未公开代码或密钥）。
- **原则**：非必要不亲自大段编写业务实现代码，聚焦架构决策、Prompt/Tool 设计、评测指标与代码审查。

### Role B: Implementation Engineer (`codex`)
- 严格遵循 `agy` 提供的 Task Brief、目录边界与验收标准执行编码。
- 负责模块实现、类型定义、单元测试与构建修复。
- 交付前必须自行运行验收命令（typecheck / build / test），并汇报改动文件列表、命令输出与已知限制。
- **原则**：不做未经确认的架构大改或范围蔓延；遇到 Spec 歧义时先停下并明确反馈给 `agy`。

---

## 2. 本机 Paseo 推荐 Provider / Model 配置

| 角色 | Provider / Model | Mode | Thinking | 适用场景 |
|---|---|---|---|---|
| 架构 / 方案 / 审查 | `antigravity/gemini-4-neon` | `plan` / `default` | `high` | 架构设计、Spec 编写、PR Review、复盘 |
| 常规纯编码 | `codex/gpt-6.2-sol` | `auto` | `low` / `medium` | 脚手架、单模块实现、单测、修 Bug |
| 复杂编码 / 重构 | `codex/gpt-6.2-astra` | `auto-review` | `medium` / `high` | 复杂插件、异步状态机、多模块重构 |
| 视觉 / GUI 调试编码 | `codex/gpt-6.1-terra` | `auto` | `medium` | Computer Use、VLM 视觉闭环相关代码 |

---

## 3. 标准委派模板（`agy` → `codex`）

`agy` 每次调用 Paseo `create_agent` 派发给 `codex` 时，Prompt 必须包含以下 5 项：

```markdown
### Task
<一句话说明实现目标>

### Scope & Files
- 允许修改/新增：<明确目录或文件>
- 禁止改动：<明确不要碰的区域>

### Spec & Interface
<输入/输出类型、协议格式、关键约束、依赖版本>

### Acceptance Criteria
1. <可执行的校验命令，如 npm test / typecheck>
2. <功能验证标准>

### Report Format
完成后返回：变更文件清单、验收命令与结果、遗留风险。
```

---

## 4. 工程与合规硬约束

1. **合规红线**：对接 SketchUp 与 D5 Lite 时，仅允许使用对外公开的插件 API、公开 CLI 与公开 DSL 语法，严禁引入任何未公开源码、内部文档或敏感凭证。
2. **版本锁定**：DeepSeek Harness (`@deepseek-ai/dsh`) 处于 Developer Preview 阶段，必须锁定明确版本（当前 `0.2.2-rc.5`），升级前需独立分支验证。
3. **可观测性优先**：所有 Agent Loop、Tool Call、上下文压缩、路由决策与视觉自检均需输出结构化日志，便于 Eval 量化对比。
4. **Windows 环境提示**：本机 PowerShell 限制 `.ps1` 脚本执行，命令中优先使用 `npm.cmd` / `npx.cmd`；GitHub CLI 路径为 `C:\Program Files\GitHub CLI\gh.exe`。
