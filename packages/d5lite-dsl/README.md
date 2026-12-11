# @rigd/d5lite-dsl

D5 Lite 公开 CLI + 声明式 DSL 编排与视觉自检闭环模块。

核心能力：
- 封装 D5 Lite 公开 CLI，实现 `生成 DSL → 语法/参数校验自愈 → 批量应用` 闭环
- 配合 `skills/` 按需加载公开 DSL 规范（Progressive Disclosure）
- 视口/渲染出图接入 VLM 结构化 Rubric 视觉评估，生成增量 DSL Patch 自动迭代调参
