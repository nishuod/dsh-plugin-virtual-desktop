# PiP 输入、窗口恢复与截图可达性验收 — 2026-11-11

preview.12 已在真实用户会话复验 VMware 标题栏点击、图像附件、`read_image` 和 PiP 实际分辨率。 [后续验收](TEST_REPORT_PREVIEW12_20261111.md)

版本：0.5.0-preview.11，含 preview.10 的 P0 修复范围。Windows 实机、真实 RDP Child Session、正式 C# broker/bridge/native-worker 与 Cordis ToolRuntime。权限服务由受控夹具提供；本报告不声称真实 DSH GUI 模型自主规划已经验收。

## 改前复现与源码结论

基线 npm test 为 115/115，输出 baseline-preview9.log。修改的是 src/ 和 prototype/ChildSessionHost/，lib/ 由构建重新生成；没有修改 node_modules。

| 项目 | 改前 | 改后与证据 |
| --- | --- | --- |
| D1 | scale 回执缺失，新增断言稳定失败；当前源码及已安装 preview.9 均已有 imagePoint 逆变换 | frame.scale 显式返回；宽窗口截图坐标点击命中；window-recovery-before.log / after.log |
| D2 | 没有无帧恢复入口，几何变化没有公开重绑信息 | restore 独立身份与授权检查；最小化→reason=minimized→恢复→同 windowId/PID 继续点击；window-recovery-before.log / after.log |
| D3 | MCP 图像适配器将存储失败折叠为通用错误，截图未独立落盘 | 单次宿主 saveImage 原生引用；EDQUOT 原因与 filePath 可见，文件可打开，stop 后文件已删除；frame-storage.test.ts |
| D5 | stop 返回的状态与 transport 清理之间，新 enable 已创建替代 client | 有界 join、可重试错误、broker 等待自有子会话解除关联；d5-before.log / after.log |
| D4 | 白名单拒绝 key 与双击 | WM_KEYDOWN/UP、WM_LBUTTONDBLCLK；单帧和撤销不变；d4/before.log / after.log |

审查另复现并修复了 enable/close 微任务竞态、创建截图目录后取消导致的目录泄漏（lifecycle-audit-before.log / after.log），以及恢复审批后的异步状态读取期间撤销权限（restore-authorization-before.log / after.log）。没有放宽原有安全断言。

D1 的“bridge 原样透传导致缩放丢失”没有得到当前版本支持：bridge 透传到同一个 NativeRuntime，perform 中 imagePoint 已将截图坐标变换到 SDK 原图坐标。不能再乘一次比例。原 VMware 标题栏坐标差异尚未复现，不把普通控件测试解释为该标题栏问题已经定位。

## 实机读回

成功记录：evidence/pip-defects-fixed-run2/connection-qa.json；最终 preview.11 构建再次完整通过，记录为 evidence/pip-defects-final/connection-qa.json。

- 夹具使用 /win32manifest 指定 PerMonitorV2，真实窗口为 1920×859，PiP 为 1920×1080；截图为 1280×571。SDK 提供的原始截图本身为 1568×700，scale 如实报告该源图尺寸，不能把它等同于外框尺寸。
- 按截图坐标点击右侧「增加计数」，clicks 从 0 到 1；文本读回 PiP native broker QA；滚动偏移 0 到 360。恢复后再次点击，clicks 从 1 到 2。
- 点击夹具「最小化目标」后，desktop_get_screenshot 返回 reason=minimized 和 desktop_restore_window 指引；不使用 frameId 恢复，windowId/PID 不变，新截图和后续动作恢复。
- 附件服务成功时工具含原生 image 引用；受控注入 EDQUOT 后回执包含原始错误码、原因和 filePath。执行期间使用图像读取工具打开该绝对路径，肉眼核对 JPEG 包含控件状态；stop 后断言原路径不存在。
- Enter、Esc、Ctrl+K 分别读回 0 到 1；双击计数 0 到 1。动作前后的主桌面焦点和指针相同。
- stop 返回后立即请求 open_application，未出现 EPIPE，成功建立新子会话并启动新夹具。通用 exe 仍按原规则返回 needs_review；包括子会话登录和通用窗口等待在内，整次请求约 32 秒，不能声称应用在 2 秒内 ready。请求在 stop 后 2 秒内发出；有界 join 的超时重试分支另由稳定测试覆盖。

## 构建与自动化验证

npm run build 包含 Typert、C#、Host/Client 与类型检查，C# 为 0 警告/0 错误。最终 npm test 为 151/151 通过，输出见 evidence/test-final.log，构建输出见 evidence/build-final.log。原有安全测试继续执行，新增恢复权限、错误分类、单帧后台输入、连接竞态和存储清理测试。

## 两类最小化验收

| 验收对象 | 前提与结果 |
| --- | --- |
| 外层 PiP 预览最小化 | 最终 preview.11 实机再次通过：先核验并最小化本测试创建的预览，再核对同一子会话、窗口、非空截图和点击/文本/滚动；证据含 connection-fixture-minimized.jpg 与 minimized 字段。既有历史记录见 TEST_REPORT.md。 |
| 子会话内部目标最小化 | 本次 fixture 实机已通过 reason=minimized、无帧恢复、身份保持、新截图和继续操作。恢复不会重新启动进程。 |

首轮宽窗口尝试被固定 1440 桌面及缺失 DPI manifest 限制，按钮在客户区外；该失败不是坐标转换缺陷证据。首轮修复后链路因错误文本带 Error 前缀导致 QA JSON 解析失败，保留 fixed-run1 记录；已修正错误最终投影后重跑。测试只清理自己建立的子会话，没有修改用户启动项、VMware 配置或终止主桌面已有进程。

## 交付与回退

preview.9 的 tgz 与 SHA-256 随交付保留。最终包为 preview.11，未自动替换正在运行的 desktop profile。原目录没有 Git 元数据，因此没有伪称已有仓库提交；evidence/patches 提供按 D1→D2→D3→D5→D4 的审阅索引及可校验源码差异。

D6 是可选项；本次不增加 vmrun/appCommand 通道，不验证启动或关闭任何用户虚拟机。
