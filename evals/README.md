# Rigd Evals

自动化回归评测与性能优化 Benchmark 套件。

覆盖维度：
1. **3D 跨软件工作流评测（10–15 用例）**：对比是否开启 VLM 视觉自检、CLI/DSL 混合模式 vs 纯 Computer Use 的任务成功率（Pass@k / Pass^k）、耗时与 Token 消耗。
2. **研发工作流评测（10 用例）**：对比 Prompt Cache 布局、并行 Tool Call、快慢模型路由与 Compaction 对端到端延迟与成本的影响。
