# @rigd/sketchup-bridge

SketchUp 本地插件与 MCP Bridge 模块。

核心能力：
- 基于 SketchUp 公开 Ruby API 提供场景查询、受控建模脚本执行与导出同步
- 每次建模操作包裹 SketchUp Undo 事务栈，异常自动回滚
- 暴露标准 MCP Tool 供 `Rigd` / `dsh` 调用
