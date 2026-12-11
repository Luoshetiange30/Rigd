# @rigd/computer-use

桌面 GUI 截屏定位与键鼠兜底操控模块。

设计定位：采用 **CLI/DSL 优先 + Computer Use 兜底** 的 Hybrid 架构，仅覆盖无公开 API/CLI 暴露的窗口唤起、弹窗确认与少数 UI 面板交互，并在 `evals/` 中提供与 CLI 方案的耗时和成功率对比评测。
