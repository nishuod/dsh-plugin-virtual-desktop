# preview.12 聊天直连、截图和 PiP 显示验收

日期为 2026-11-11。使用 Windows 实机、DeepSeek Harness Electron 44.7.0、已安装的 0.5.0-preview.12 和 VMware Workstation 17。保留了最小化恢复、单帧消费、会话隔离、撤销和后台输入的原有约束。

## 聊天坐标和标题栏

用户原会话的 preview.11 日志确认，1359×859 的 VMware 窗口返回 1280×808 的 JPEG 和 1357×857 的 SDK 源图。工具收到 `(1144,19)` 后窗口仍可截图，随后收到 `(1213,19)` 后窗口最小化。原始调用和结果位于 [preview.11 会话记录](../evidence/preview12/dsh-chat-preview11.json) 的第 7 轮，序号 588 至 601。

preview.11 的后续补测还记录了 `DriverError.Tool`。该轮未取得新帧，也未派发点击。 [改前第 10 轮记录](../evidence/preview12/dsh-chat-preview11.json)

通过真实 Windows PiP 和聊天工具接口重跑了两种尺寸的 WinForms 标题栏。preview.11 在 Windows 命中测试返回 `HTMINBUTTON` 的像素上报已投递，随后仍能截图。preview.12 保留 JPEG 到 SDK 源图的换算，使用该帧的捕获边界投影到屏幕。只有已授权窗口的命中测试确认最小化按钮时，才向同一 HWND 投递 `SC_MINIMIZE`。动作回执记录 `coordinates`、`effectivePoint`、`sourceScale`，最小化导致后续截图不可用时还保留 `postAction.reason=minimized`。 [Win32 命中测试](https://learn.microsoft.com/en-us/windows/win32/inputdev/wm-nchittest) · [Win32 系统命令](https://learn.microsoft.com/en-us/windows/win32/menurc/wm-syscommand)

| 窗口尺寸 | JPEG / SDK 源图 | 点击像素 → effectivePoint | 结果 |
| --- | --- | --- | --- |
| 1359×859，WinForms | 1280×810 / 1341×849 | (1183.59, 10.49) → (1240, 11) | 最小化，恢复同窗口 ID 和 PID。 [改前](../evidence/preview12-captions/before-1359/connection-qa.json) · [改后](../evidence/preview12-captions/after-1359/connection-qa.json) |
| 1920×859，WinForms | 1280×571 / 1568×700 | (1212.03, 7.40) → (1484.74, 9.07) | 最小化，恢复同窗口 ID 和 PID。 [改前](../evidence/preview12-captions/before-1920/connection-qa.json) · [改后](../evidence/preview12-captions/after-1920/connection-qa.json) |
| 1359×859，实际 VMware 用户会话 | 1280×808 / 1357×857 | (1144, 19) → (1212.81875, 20.15223) | 最小化后截图返回 `reason=minimized`，恢复后窗口 ID `a60eaf05…`、PID 37620 保持，截图重新返回。 [聊天工具记录](../evidence/preview12/dsh-chat-preview12.json) |

`scale.rawWidth/rawHeight` 是 SDK 源图尺寸，裁剪时对应 SDK 源图中的裁剪区域。`scale.width/height` 是最终 JPEG 尺寸。`effectivePoint` 是这次执行使用的 SDK 源图像素。`sourceScale` 对应动作输入帧。

## 真实用户会话的图像证据

preview.11 的截图工具在真实会话及同结构 Cordis 测试中均报 `cannot get property "attachments" without inject`。工具现在以 Cordis 的作用域查找获取宿主附件服务。附件保存拒绝时，结果同一文本块包含 `imageMode: "unavailable"`、UIA 树、`filePath`、原错误和 `nextToolArgs.file_path`。 [Cordis 改前](../evidence/preview12/attachment-before.log) · [改后与拒绝回退用例](../evidence/preview12/attachment-after.log)

宿主 Sharp 0.35.5 本身可在该 Electron 运行时加载。preview.11 的宿主进程先载入插件的 libvips 8.17.3 后，宿主 Sharp 需要的 8.18.7 发生同名 DLL 冲突。应用就绪所需的图像统计已移入独立执行器，宿主继续使用原配 Sharp 和 libvips。相同 Electron 中运行正式 `read_image` 的改前探针报 `ERR_DLOPEN_FAILED`，最终构建探针成功解码并读回 JPEG 附件。 [改前](../evidence/sharp-read-image-preview11.json) · [最终构建](../evidence/preview12/sharp-final-build.json) · [探针脚本](../scripts/probe-sharp-host.mjs)

在用户原有 DeepSeek 会话的真实模型路由中，序号 748 的 `desktop_get_screenshot` 返回 `imageMode=attachment` 和图像块。序号 754 的 `read_image` 使用同一个 `filePath`，返回相同 SHA-256 的 1280×808、44,847 字节 JPEG。模型下一步接收记录覆盖两条图像结果，并在序号 800 准确描述三个主页图标以及中间卡片的紫色描边。 [工具与投递记录](../evidence/preview12/dsh-chat-preview12.json) · [模型视觉观察摘录](../evidence/preview12/dsh-visual-observation.json)

## PiP 显示和重连

`pipDisplay.requested` 是每次新建 RDP 连接时设置的初始分辨率，`pipDisplay.actual` 是已核实子会话的 WTS 显示尺寸，采样时间随回执返回。外层预览调整影响预览布局，远程桌面尺寸在建连时设置并通过 WTS 读回。真实 VMware 会话及两种 WinForms 夹具均读到请求和实际值 1920×1080。VMware 窗口保持 1359×859。 [真实诊断序号 742](../evidence/preview12/dsh-chat-preview12.json) · [Windows RDP DesktopWidth 文档](https://learn.microsoft.com/en-us/windows/win32/termserv/imstscax-desktopwidth)

真实聊天中 `desktop_stop_task` 返回 stopped，模型的下一条工具调用 `desktop_open_application` 返回 ready，并建立新的连接及子会话。原始记录显示两次调用之间有约 5.2 秒的模型处理时间。两次测试连接都已正常关闭。 [聊天重连序号 783 至 796](../evidence/preview12/dsh-chat-preview12.json)

独立实机探针在 stop 返回后同一毫秒发起 open_application，`gapMs=0`。VMware 返回 ready，子会话从 22 切换到 23，新进程经核对属于子会话 23，随后正常关闭。两类重连均未出现 EPIPE 或旧子会话占用错误。复跑时将探针放在 `tests/` 下，设置 `DSH_VD_CONNECTION_QA_SHELL_ONLY=1` 与 `DSH_VD_CONNECTION_QA` 指向新建的绝对证据目录，再用 `node --import tsx` 执行。 [独立重连日志](../evidence/preview12/full-regression/isolated-stop-open/connection-qa.json) · [探针源码](../evidence/preview12/full-regression/isolated-stop-open/isolated-probe.ts)

补充综合回归的夹具记录了 Enter、Escape、Ctrl+K 和双击各一次，1280×571 JPEG 完整解码。两次综合运行分别在主会话的前台窗口变化断言处中止。第一轮鼠标位置也变化，第二轮位置保持一致。变化来源未确定，综合运行记为未通过，原隔离断言保留。 [夹具状态](../evidence/preview12/full-regression/first-attempt/fixture-state.json) · [首轮日志](../evidence/preview12/full-regression/first-attempt/connection-qa.json) · [重跑日志](../evidence/preview12/full-regression/retry/connection-qa.json)

## 构建与部署

`npm run build` 和 `npm test` 通过，全量 158 项。通过 DeepSeek CLI 安装到现有 desktop profile，64 个已安装构建文件与包内容逐字节一致。DeepSeek 已正常重启。上一版 preview.11 包可用于回退。 [构建](../evidence/preview12/build.log) · [全量测试](../evidence/preview12/npm-test.log) · [安装核验](../evidence/preview12/install-verification.json) · [安装包校验和](../artifacts/SHA256SUMS.txt)

两个宽度的实机验收可用 `tests/Invoke-CaptionQa.ps1` 分别指定 `-Width 1359` 和 `-Width 1920`，每轮使用独立 `-EvidenceDir`。验证 preview.12 时加 `-RequireReceipt`。真实聊天记录可用 `evidence/preview12/export-chat-evidence.mjs` 从本地 DSH 会话日志重导。可选 VMware appCommand 保留为独立事项。
