# 聊天接入修复验证

版本：0.5.0-preview.3。日期：2026-11-09。适配 DeepSeek Harness 0.2.2-rc.1 / Windows x64。

## 原因与修复

此前聊天只提供状态、截图和输入工具，没有打开 PiP 与授权目标的入口。执行器未连接时，模型只能让用户返回面板。独立诊断通道的固定 diagnostic-only 字段也无法表达真实桌面状态。

增加 desktop_open_child_session 和 desktop_select_window，分别使用 Harness allowed-once 批准。窗口参数使用发现列表的 id，不接受模型声明的同意、程序名或原始 HWND。批准后重查会话和目标；预期 epoch 传到执行器，在绑定之前同步检查，防止并发旧批准覆盖新目标。不会自动回退主桌面。

desktop_get_diagnostics 返回 diagnosticChannel、desktop、nextTool 和 guidance。未连接也能读取；输入和截图工具同步补充连接指引。另将 Zod 生成的 JSON Schema 序列化后注册，去除非 JSON 的 ~standard 回调元数据，避免 Harness 工具列表投影失败。

## 验证结果

- npm run build：通过，包含 Host/Client 类型检查和 Windows 预览器构建。
- npm test：72 项通过、0 失败。包含真实 Cordis 工具注册、工具列表导出、单次批准、取消/拒绝、窗口变化、并发 epoch、图片附件接入及原有任务循环回归。
- tests/Invoke-ConnectionQa.ps1：真实 Windows 子会话验证通过。主会话 1、子会话 4。通过实际 ToolRuntime 调用打开、发现、绑定和停止工具，授权目标为独立复制的受控测试程序。
- 绑定后成功取得 884×671 的真实 JPEG；图像非空，窗口与会话身份一致，测试程序文本和输入计数保持不变。关闭后子会话正常退出。

实机证据位于交付目录 connection-20261109/connection-qa.json 与 connection-fixture.jpg。测试 Host 中的批准服务只自动批准两个明确的连接工具；截图通过 Controller 读取，不向外部模型发送图像。它验证真实执行器连接，不等同于对用户当前模型和聊天批准界面的端到端验收。普通测试另验证模型工具图片经 Harness 附件适配器导出。

本次不修改最小化输入路径或 RDP 注册表。0.5.0-preview.2 的最小化实测证据继续保留；不把本次连接测试表述为新的最小化输入测试。

## 试用

重启更新后的 Harness，在聊天中说：“调用 desktop_open_child_session 打开 PiP，列出子会话窗口，选择目标后截图。”每次批准选择本次允许。若 PiP 中尚未打开目标应用，先在 PiP 内打开它，再让模型刷新窗口。截图和输入需要当前模型支持图像，打开连接本身不要求图像模型。
