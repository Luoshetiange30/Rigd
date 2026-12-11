# @rigd/smart-loop

基于 DeepSeek Harness (`dsh`) 插件体系构建的可观测 Agent Loop 增强模块。

核心能力：
- 多模型统一适配、Fast/Strong 分级路由与 Fallback 熔断降级
- 自动上下文压缩（Compaction）、大工具输出溢出落盘（Spill）与 Prefix Cache 友好排布
- 并行 Tool Call 执行器与循环熔断保护
- 全链路 JSONL Trajectory & 延迟/Token 埋点
