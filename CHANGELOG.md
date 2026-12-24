# 更新记录

## 1.0.0-rc.9 — 2026-12-24（未发布候选版）

- 升级至 DeepSeek Harness `^0.3.0-rc.2 || 0.4.0-alpha.1`（覆盖 `0.3.0-rc.2` 至 `0.3.0-rc.5`、`0.3.x` 与 `0.4.0-alpha.1`）、`@deepseek-ai/cordis` `~4.2.0 || 4.2.2-alpha.3`、Node.js `^24.22.1 || >=26.13.1` 与 React 19，开发依赖锁定 Harness `0.3.0-rc.5`。操作 `desktop` 配置时使用桌面版自带 CLI。
- 迁移原生工具注册（`@deepseek-ai/dsh-tool-registry-native` + `ctx.tools.getAll()`）、Computer Use 提供者类型（`@deepseek-ai/dsh-computer-use/types`）与异步任务会话存储（`@deepseek-ai/dsh-session-store` / `sessionData.create()`）；异步创建会话后重新核验窗口授权，拒绝启动时在已分配会话写入通用失败记录并在结束时刷新释放。
- 将画中画默认快捷键（`Alt+Shift+V` / `Alt+Shift+P`）限定于 Harness Desktop，避免 Harness Web 注册阶段拒绝绑定导致面板加载失败；非 Windows x64 环境中原生执行器明确拒绝启动并支持初始化前关闭；诊断显示路径增加 Linux/macOS 用户目录脱敏。
- 版本号递增至 `1.0.0-rc.9`（保持全部既有 PiP / 窗口族 / 隐私安全边界与 27 项工具契约零破坏），同步更新文档、Schema 与 Golden 快照；保留既有 `1.0.0-rc.8` 归档及其 `rollback/` 回退链和全部历史 `docs/TEST_REPORT*.md` 结论未修改。

## 1.0.0-rc.8 — 2026-12-02（未发布候选版）

- **P0 · 子会话现代应用文字输入通道（Chromium/Edge/Electron/WinUI3 等非 Win32 `Edit`）**：
  - 在 `src/native-runtime.ts` 与 `src/background-input.ts` 中为子会话后台文本输入构建四级安全通路，彻底消除先调用 SDK `type_text(x, y)` 触发真实像素点击再报 `background_unavailable` 消耗单帧的副作用缺陷：
    1. 焦点标准 Win32/WinForms `Edit` 控件沿用 `EM_REPLACESEL`（保留选区）。
    2. 命中无像素点击的 SDK UIA `ValuePattern` 文本控件时，通过 `element_token` 或 `element_index + snapshot_id`（不传 `x, y`）调用 `type_text`，若 `type_text` 因 `delivery_mode:"background"` 被预派发拒绝（`background_unavailable`），直接调用无 `delivery_mode` 的 `set_value` 完成 UIA 控件写入（排除 `Slider`/`ProgressBar` 等非文本控件，并对写后 `Unverifiable`/读回过期结果严格保持 `outcome: "unknown", frameReusable: false`）。
    3. 非 XAML 现代窗口（Chromium/Edge/Electron/Qt/WPF 或 `includeTree: false`）在焦点归属与窗口族核验通过时，通过自有 Win32 `WM_CHAR`（`WindowsBackgroundInput.typeText`，`delivery.kind: "WM_KEY_MESSAGES"`，支持 Unicode 与换行归一化，预派发拒绝非法控制字符/空字符）直接投递至焦点 HWND。
    4. 对确知无法通过上述通道完成的现代应用窗口（如未聚焦的 `Chrome_WidgetWin_*`、无 UIA 命中的 XAML/WinUI3 宿主等），在零副作用预检阶段即抛出 `InputRefused`（`outcome: "refused", frameReusable: true, retryable: true`）并给出可执行恢复指引（`activate`、`includeTree=true` 或 `desktop_clipboard(op="write")` + `Ctrl+V`），严禁在已向 SDK 传 `x, y` 后将 `background_unavailable` 伪装为 `frameReusable: true`，且绝不回退宿主机主桌面。
- **P1 · `scanChildDesktopPrivacy` Win11 系统壳过滤、`DWMWA_CLOAKED` 识别与失败可观测诊断**：
  - `src/windows-identity.ts` 新增 `DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED)` 校验，在 `enumVisibleTopLevel()` 跳过 DWM 隐藏（cloaked）窗口并在 `windowShellInfo()` 暴露 `cloaked` 状态（DWM 查询失败时 fail-closed 视为非 cloaked）。
  - `src/native-runtime.ts` 扩展子会话系统壳过滤白名单，纳入 Win11 `ShellHost.exe`、`Windows.Internal.Shell.TabProxyWindow` 及 Explorer 托盘/溢出/代理类（`NotifyIconOverflowWindow`、`TopLevelWindowForOverflowXamlIsland`、`TaskListThumbnailWnd`、`ForegroundStaging`、`DummyDWMListenerWindow`、`Shell_InputSwitchTopLevelWindow`、`Shell_InputSwitchDismissOverlay`），修复空子会话桌面截屏（`source="desktop"`）与 `desktop_clipboard(op="read")` 误触发 `Empty privacy tree` -> `privacy-scan-unavailable` 的问题。
  - 严格保留 `T5-G4` 不变量（不跳过无标题无 Owner 的可见应用窗口）；隐私扫描失败时在 `frame.notice`、`clipboard` 拒绝消息与诊断日志中记录脱敏后的窗口诊断（`hwnd`/`pid`/`app`/`class`/脱敏错误摘要，绝不泄露原始窗口标题、用户名或剪贴板内容）。
- **P1 · `ApplicationLifecycle` 启动进程早退检测**：
  - `src/application-lifecycle.ts` 在 `waiting_window` 轮询期间通过 `process.kill(pid, 0)`（区分 `ESRCH` 退出与 `EPERM` 存活）检测新启动进程是否提前退出（如 Chrome/Edge 单实例转发秒退），保留 2 秒 launcher 交接宽限期（交接至子 PID 窗口时正常成功），超宽限仍无窗口则提前返回 `status: "timed_out"` 与明确早退诊断，避免空等 20 秒且维持 `clearConflict` 防盲目重复启动语义。
- **P2 · `F11` 全屏尾随 `WM_KEYUP` 豁免与 `DriverError.*.inner` 报错展开**：
  - `src/background-input.ts` 的 `key()` 参照 `click()` 的 `VD-20` 逻辑，当 `WM_KEYDOWN` 触发合法窗口几何/启用状态变化（如 `F11` 切换全屏或 `Enter` 弹出对话框）时，在核验窗口身份（PID/线程/根窗口/窗口族归属）与子会话未变更后仍完整投递尾随 `WM_KEYUP`，避免丢键卡键或误报 `unknown`；身份劫持或子会话变更仍立即抛错并跳过 `WM_KEYUP`。
  - `src/redaction.ts` 新增 `extractDriverErrorInner` / `formatNativeError`，在 `src/native-worker.ts` 与 `src/native-runtime.ts` 展开 `@trycua/cua-driver` `DriverError.*.inner.{tool, errorCode, message, reason}` 并执行常规脱敏，消除错误被吞成裸 `"DriverError.Tool"` 的问题。
- **版本与契约一致性**：
  - 版本号递增至 `1.0.0-rc.8`（保持 `engines.dsh: "^0.2.2-rc.5"` 及全部 `1.0.0-rc.4`–`1.0.0-rc.7` 冻结契约零破坏），同步更新 `docs/PUBLIC-API.md`、`docs/KNOWN-LIMITATIONS.md`、`CHANGELOG.md`、`docs/CHANGELOG.md` 与 `tests/golden/contract-snapshot.json`；保留 `1.0.0-rc.7` 归档及全部历史 `docs/TEST_REPORT*.md` 未修改。

## 1.0.0-rc.7 — 2026-11-27（未发布候选版）

- **Win32 窗口族同源判定与安全边界（`C-2` / `C-3` / `F3`–`F5`）**：
  - 新增单一数据源模块 `src/window-family.ts`，基于 `GA_ROOT`、`GA_ROOTOWNER`、逐跳 `GW_OWNER`（16 跳上限 + 循环检测 + 逐跳同 PID 校验）、`GW_ENABLEDPOPUP` 与 `IsChild` 建立定向窗口族判定（`'main' | 'owned-popup' | 'child-control' | 'independent-toplevel'`），彻底消除任何“同 PID 即可”放行短路。
  - `src/background-input.ts`（含 `replaceText`）、`src/background-scroll.ts`（含 `hitPath`）与 PiP worker（`src/native-runtime.ts` / `src/native-worker.ts` / `src/windows-identity.ts`）共用同一窗口族判定函数。
  - 维持 `source: "desktop"`（`windowId: null`）观察帧永不直接授权输入、子会话失败绝不回退宿主机主桌面（`windows-attended`）的不变量。
- **`childWindowRouting` 配置开关与 `select_window` 二次授权策略（`C-6` / `C-8` / `F6`）**：
  - 新增配置项 `childWindowRouting: "family" | "strict"`（默认 `"family"`），并在 `scripts/export-public-api.mjs` 与 `docs/PUBLIC-API.config.schema.json` 导出；设为 `"strict"` 可一键回退至 `1.0.0-rc.6` 单 HWND 严格校验行为。
  - `desktop_select_window({ windowId })` 保持 100% 向后兼容；在 `family` 模式下，绑定窗口族内的 Owned 弹窗与子控件 HWND 无需二次 `select_window` 即可路由，而同进程非同族独立顶层窗口必须显式调用 `select_window` 切换。
- **确定性四类窗口测试载体与故障注入（`C-1` / `F1`–`F2`）**：
  - 扩展 `tests/fixtures/DesktopFixture.cs` 确定性复现四类窗口（主窗、Owned 弹窗 `ShowDialog(Owner)`、同 PID 无 Owner 第二顶层窗口、主窗内子控件 `Panel` HWND）并支持 `DSH_VD_FIXTURE_MODE`（`normal`、`modal-blocking`、`resize`、`closing`、`multi-window`）与 `DSH_VD_FIXTURE_DIALOG_PASSWORD`，同步重建 `dsh-desktop-fixture.exe` 与 `fixture.manifest`。
- **族内隐私全覆盖、UIA/视觉一致性、Golden 契约冻结与 C-7 性能基准（`C-4` / `C-5` / `C-7` / `F7`–`F10`）**：
  - 窗口族隐私扫描（`collectFamilyHwnds` / `scanBoundFamilyPrivacy`）覆盖族内全部窗口（含带密码框的 Owned 弹窗），`redactionMode: "none"` 继续严格限定 `danger-full-access`。
  - 断言并校验目标 `bbox` 完全落在帧裁剪矩形内、未捕获窗口控件移出窗口级 `suggestedTargets`/UIA 树并标注 `ownedPopupTargets`、视觉候选保持 `stable === true`。
  - 保留 `execute()` 单入口与 `1.0.0-rc.4`–`1.0.0-rc.6` 全部冻结字段，新增 `tests/golden/contract-snapshot.json` 与 `tests/contract-golden.test.ts` 锁死契约。
  - C-7 实测基准（`artifacts/bench/latest.json`）：`preInputFamilyHitTest` `p50=0.209 ms`、`p95=0.324 ms`、`max=0.338 ms`（预算 `<= 50 ms`）；`getWindows` `p50=0.227 ms`、`p95=0.320 ms`、`max=0.474 ms`（预算 `<= 300 ms`），`tradeoff: null`。
- **论文对齐设计文档与发布文档同步（`F11` / `F12`）**：
  - 新增 `docs/CHILD-WINDOW-DESIGN.md` 逐条映射 UI-TARS-2（`2509.02544v2.pdf` 及其双语/中文译注版）与 UFO²（`2504.14603v2.pdf`）机制至 `file:line`，并明确列出 9 项不可 1-to-1 对齐项（`U1`–`U9`）及原因。
  - 同步更新 `docs/PUBLIC-API.md`、`docs/PUBLIC-API*.schema.json`、`CHANGELOG.md`、`docs/CHANGELOG.md`、`docs/KNOWN-LIMITATIONS.md`、`docs/SUPPORTED-PLATFORMS.md`；历史 `docs/TEST_REPORT*.md` 保持未改。

## 1.0.0-rc.6 — 2026-11-26（未发布候选版）

- **子会话隔离剪贴板（`REQ-1` / `VD-13`）**：新增 `desktop_clipboard({ op: "read" | "write", text?, operationId? })` 与 Win32 `CF_UNICODETEXT` 子会话原语（`src/child-clipboard.ts`），并将 `pipProfile.capabilities.clipboard` 设为 `true`（`windows-attended` 保持 `false`，RDP `RedirectClipboard` 继续禁用）。`read` 读取前强制全子会话隐私扫描（命中密码框或标题黑名单返回 `outcome: "refused"` 且不读取任何内容），`write` 限制 2 MiB 纯文本并可配合 `Ctrl+V` 生效，剪贴板内容绝不写入日志。
- **受控带参数启动（`REQ-2` / `VD-15`）**：`desktop_launch_in_child_session` 新增可选 `args?: string[]`（默认关闭，需插件配置显式开启 `allowLaunchArgs: true`），通过 `AppBroker.cs` `ProcessStartInfo.ArgumentList` 数组直传（不拼接命令行、不经过 shell），严格限制单项 ≤ 512 / 总长 ≤ 2048、禁用 `& | ^ < > ; \` $(` 与控制字符、禁用脚本解释器/黑名单程序，并支持 `launchAllowedRoots` 根目录白名单。
- **回执与截图契约一致性（`REQ-3`～`REQ-6`）**：
  - 预派发拒绝（`outcome: "refused"` 且未派发）明确返回 `frameReusable: true, retryable: true`；已派发或 `unknown` 返回 `frameReusable: false`。
  - `desktop_get_screenshot({ includeTree: false })` 跳过 SDK 树采集并返回 `accessibility.status: "omitted"`（不再误报 `"limited"`）。
  - `source: "desktop"` 截图返回 `windowId: null`（不再为空字符串 `""`），同步更新 `frameSchema` 与响应 Schema。
  - 将 `desktop_click`、`desktop_type_text`、`desktop_press_key`、`desktop_scroll`、`desktop_move_mouse` 标记 `[DEPRECATED]`（保留一个过渡版本，回执附带 `deprecated: true, replacement: "desktop_execute_action"`），新增 `includeDeprecatedTools` 配置项（默认 `true`，设为 `false` 可立即隐藏 5 个旧别名）；推荐主入口收敛为 `desktop_execute_action` + `desktop_click_target`。
- **分级脱敏、可调试构建与长跑回归（`REQ-7`～`REQ-9`、`REQ-11`）**：
  - 新增 `redactionMode` 配置（`mask` 默认 / `fold` 折叠为 `%USERPROFILE%` / `none` 仅 `danger-full-access` 生效），凭证类字段在所有模式保持遮蔽，日志与导出 ZIP 始终强制 `mask`。
  - 新增 `npm run build:debug`（`node scripts/build.mjs --sourcemap`）归档外部 source map 至 `artifacts/sourcemaps/`（正式发布 `.tgz` 仍严格零 `.map`），并提供零依赖错误栈符号化脚本 `scripts/symbolize.mjs`。
  - 新增预览掉线长跑回归脚本 `scripts/preview-soak-regression.mjs`（`npm run test:preview-soak`，连续 20 次 `select_window` + 3 次重连 + 掉线原因分布统计），并在 `docs/KNOWN-LIMITATIONS.md` 补充完整 `PreviewUnmountReason` 归因表。
  - 在 `docs/SUPPORTED-PLATFORMS.md` 与前端面板中明确 `windows-attended` 与 `windows-child-session` 的能力及授权差异矩阵。

## 1.0.0-rc.5 — 2026-11-26（未发布候选版）

- **适配 DeepSeek Harness `0.2.2-rc.5`（兼容 `^0.2.2-rc.5`）**：
  - 将 `engines.dsh` 与全部 `@deepseek-ai/dsh-*` `peerDependencies` 升级为 `^0.2.2-rc.5`，并通过 `dsh-app-boot` 预发布语义化版本范围校验，兼容 `0.2.2-rc.5` 及后续 `0.2.x`（`<0.3.0`）升级，避免每次 Harness RC 升级均被启动拦截。
  - 将 `@deepseek-ai/dsh-computer-use` 从 `dependencies` 迁移至 `peerDependencies`（由 Harness `0.2.2-rc.5+` 运行时直接提供同版本实现），避免 profile 目录残留旧版拷贝导致 `bundleComponentManifests` / `@deepseek-ai/dsh-brand` 依赖冲突。
  - 将开发与构建依赖全部升级至 `0.2.2-rc.5`，并适配 `@deepseek-ai/dsh-typert-generator@0.2.2-rc.5` 在暂存工作区中对 `lib/typert.remote-client.d.ts.map` 的清单校验（正式发布的 `.tgz` 包仍严格不含任何 `.map` 或源码文件）。

## 1.0.0-rc.4 — 2026-11-24（未发布候选版）

- **P0 帧复用语义修复（`VD-01`）**：预派发拒绝（`InputRefused`，未发送任何 OS/SDK 输入消息）不再消耗当帧 `frame.used`，修正参数后可直接复用仍有效的当前帧；实际派发（`delivered`）或不确定结果（`unknown`）仍严格单帧单次消费且绝不重放。
- **P0 子会话安全桌面捕获与弹窗控制（`VD-02`、`VD-03`）**：
  - 在已核实的画中画子会话中开放 `source="desktop"` 观察截屏（默认逐窗扫描所有可见子会话窗口，命中 `deniedApps`、`windowTitleBlacklist`、`IsPassword` 或未完成扫描仍整帧阻断，且桌面帧永不直接授权输入），彻底解决叠加弹窗/模态框不可见问题。
  - 新增受控子会话窗口管理工具 `desktop_window_control({ action: "activate" | "close" | "dismiss_dialog", windowId?, operationId? })`，并支持在 `desktop_get_windows` 中补充发现被 SDK 省略的可见附属弹窗。
  - 修复同进程多顶层/子框架窗口的双向拒绝问题（`WindowsBackgroundInput` 识别同进程子框架归属与被模态弹窗禁用的窗口，明确报告阻塞弹窗 HWND；在隔离的子会话内 `select()` 自动激活目标窗口，避免焦点停留在旧窗口）。
- **P0/P1 智能择窗与状态自愈（`VD-04`、`VD-05`、`VD-10`、`VD-11`）**：
  - 通用适配器将 owned 弹窗、工具窗口及 Recovery/Updater/Splash 等辅助窗口单列为 `popup`，多主窗口候选按归属/面积/exe名/z序自动择优，减少误报 `instance_conflict`。
  - 应用冲突标记随进程/窗口消失或冲突解除自动清除，并新增 `desktop_open_application({ clearConflict: true })` 显式清除参数与断连自动清理。
  - `listWindows()` 与 `status` 检测已退出进程时自动回收失效 `state.window`（回到 `observing` 并递增 `epoch`）。
  - 通用应用在隐私清晰且存在具名交互控件时不再因 UIA 树超过 12000 字符截断而误判 `needs_review` 暂停；真正暂停时明确返回 `paused: true` 与 `nextTool: "desktop_resume_task"`。
- **P1 一致性、输入扩展与等待原语（`VD-06`～`VD-09`、`VD-12`、`VD-14`、`VD-20`）**：
  - 窗口级 UIA 扫描过滤属于附属弹窗的控件（密码扫描仍覆盖全子树），并在 `accessibility.guidance` 提示改用 `source="desktop"` 或 `desktop_window_control`。
  - `desktop_click_target` 兼容树中的 `[id=NNNN]` / `id=NNNN` / `NNNN` 别名自动映射至 `uia-N`，未命中时返回 `did you mean: uia-N (...)` 纠正建议。
  - 预览状态检查改用 O(1) Win32 校验并记录精确掉线原因（`hidden` / `minimized` / `cloaked` / `window-missing` 等）及意外掉线计数 `droppedCount`，统一 `desktop_get_task_status` 与 `desktop_get_diagnostics` 状态口径。
  - 扩展子会话后台输入能力：支持右键/中键单击与双击、拖拽（`drag`）、水平滚轮（`WM_MOUSEHWHEEL`）、清空（`clear`）及更完整的安全按键集（`Delete`/`Insert`/`F1`–`F12`/`Ctrl+Shift+字母`/`Shift+导航键` 等；`Alt+F4`/`Alt+Tab`/真实鼠标移动继续禁用）。
  - 修复双击触发界面变化导致尾随 `WM_LBUTTONUP` 退化为 `unknown` 的问题，并在动作后截图遇到瞬时 `resized` 时自动重试一次。
  - 新增只读等待原语 `desktop_wait({ mode: "window" | "idle", timeoutMs?, pollMs?, ... })`。
- **P2 载荷瘦身、API 易用性与工程文档（`VD-16`～`VD-18`、`VD-21`、`VD-23`、`VD-25`）**：
  - `desktop_get_screenshot` 新增 `includeTree`、`maxTreeChars`、`includeTargets`，动作工具新增 `compactAfter` 以显著降低单步 token 占用。
  - 全部动作工具与 `desktop_vm_command` 的 `operationId` 改为可选并自动生成，显式传入时保留严格去重。
  - 消除 0 字节 `lib/diagnostics.js`；为 `diagnosticChannel` 增加 `role: "ipc-health-only"` 与中文说明消除与 `desktop` 字段的歧义；新增统一汇总文档 `docs/KNOWN-LIMITATIONS.md` 与 `docs/TEST_REPORT_RC4_FIXES.md`。

## 1.0.0-rc.3 — 2026-11-24（未发布候选版）

- **R1 预览入口可达与状态透明**：统一 `preview.hint`、`README` 与 `QUICKSTART` 控件名称及位置；Harness 右下角常驻停靠栏增加高 z-index、`未连接 / 已连接·预览关闭 / 已连接·预览中` 实时状态角标、一键「显示/隐藏预览窗口」按钮及快捷键（`Alt+Shift+V` 切换面板、`Alt+Shift+P` 切换预览窗口，接入 `shortcuts` 命令检索关键词「画中画」）；面板顶部新增「会话与预览状态总览」展示 `connectionId`、`childSessionId`、`state`、绑定窗口标题/PID、`pipDisplay`、`preview.mounted`；连接子会话后（`observing`）即可打开预览，无需先绑定窗口。
- **R2 新增模型工具 `desktop_open_preview({ operationId? })`**：支持模型按与其它工具一致的会话授权请求挂载只读预览窗口（不新建会话、不改绑定/代次、不抢主桌面焦点），幂等返回 `{ mounted:true, already:true }`，结构化返回 `no-session` / `denied` / `panel-unavailable` 与 `nextTool`；`desktop_open_child_session` 与 `desktop_open_application` 在 `preview.mounted=false` 时通过 `nextTool:"desktop_open_preview"` 与 `nextToolArgs:{}` 指向该工具。
- **R6 预览状态记忆**：在本地会话历史记录中保存非权限性的 `previewPreferred` 显示偏好；在预览已打开状态下重启 Harness 后，重连时在同一授权下自动尝试恢复预览（失败时如实返回原因与 `hint`，不影响截图且不静默覆盖用户偏好）。
- **跨权限（管理员 PowerShell / High IL ↔ 子会话 Medium IL）启动修复**：`LocalPipe.cs` 命名管道 SDDL 增加 `S:(ML;;NW;;;ME)`，`ChildSessionBroker.cs` 改用无 `OpenProcess` 的 `NtQuerySystemInformation` 存活与会话校验并补齐 55s 启动阶段诊断，解决高完整性级别宿主下子会话桥接超时。
- **预览实机验证收口**：新增内容相似度与纯色/渗色评测器（`scripts/preview-visibility-eval.mjs`）推翻历史黑屏误判，升级 `tests/native-preview.live.mjs` 实测三态子会话渲染（证实 `SW_HIDE` 持续渲染），并补充 `docs/TEST_REPORT_PREVIEW_RC3.md` 覆盖 R3 `false→true→false` 与 R5 `session-lost` 重启恢复演练。
- **R4 版本唯一化与发布收尾**：版本号递增至 `1.0.0-rc.3`，同步 `package.json`、`package-lock.json`、24 工具 Schema / 10 回执 Schema、`docs/PUBLIC-API.md`（补全 `buildHash` 用途与过渡说明）与 `docs/RELEASING.md`（补全 `npm whoami` / `npm publish --tag rc` checklist）。

### 早期 rc.2 迭代合入项

- 打开子会话、打开应用、任务状态和诊断回执增加预览窗口实测状态。验证窗口可见时提供 HWND 和屏幕矩形，否则提供打开预览的提示。
- 修复同一 Node 进程加载多份构建时 Koffi 具名回调类型 `DshPreviewEnumProc` / `DshWindowEnumProc` 冲突，改为按需匿名 prototype 并补充多构建真实 `EnumWindows` 回归测试。
- 修复原生画中画预览实机缺陷：开启 RDP `SmartSizing`（消除 1920×1080 滚动条）与关闭连接条；在 `OnLoginComplete` 与显示时禁用 `IHWindowClass` 并以 UI 线程消息过滤器拦截输入，实现严格只读预览；在 `SW_HIDE -> SW_SHOWNOACTIVATE` 后重置可见 `OPWindowClass` 表面消除白屏；修复最小化恢复退化为 `199×34` 条及直接 `WM_CLOSE` 误杀子会话问题。
- 任务状态区分从未连接、已连接、已释放和宿主重启后丢失的子会话，并提供重新连接、打开应用和重新截图的恢复指引。
- Harness 新增中文「打开画中画预览」入口。面板显示连接状态、绑定窗口的标题和 PID、子会话分辨率、只读预览诊断 `HWND`/矩形及本地预览与模型截图的隐私范围说明。用户可打开或隐藏实时预览。
- 同步公开仓库 `.gitattributes`、手动触发的 `.github/workflows/release.yml`、`package.json` 仓库元信息与 `SECURITY.md` 漏洞报告渠道。

## 1.0.0-rc.2 — 2026-11-16（未发布）

- `desktop_restore_window` 在确认窗口离开最小化状态且几何有效之后，返回 `state:"restored",verified:true`。等待期满时返回 `state:"restoring"`、`retryAfterMs:200` 与截图入口。截图仍会在后续几何变化时自动重绑，并返回 `notice`。
- 视觉候选先过滤细长或过矮的文本样区域，再按原有置信度排序和数量上限选取候选。可配置 `visualCandidates.minRegionHeightPx` 和 `visualCandidates.maxRegionAspectRatio`。
- 同步包版本、锁文件、归档名和 semver 示例。发布准备核对归档身份和 SHA256，并保留上一版候选包用于回退。
- 发布候选使用 npm `rc` dist-tag。README 记录 tarball 安装和 rc.1 回退。registry 发布由账号权限阻塞，见 `docs/TEST_REPORT_RC2_RELEASE.md`。
- `desktop_get_diagnostics`、`desktop_open_application` 与诊断日志新增可选构建标识 `plugin:{version,buildHash,builtAt}`。
- UIA 候选记录同帧两次边界采样与稳定性。坐标输入拒绝命中不稳定区域，并返回证据和后续工具。
- `mode:"uia"` 明示自绘候选需切回 `image`。图像模式在父卡片内增加有明确 `parent` 的图标子候选。
- 更新 20 场景实机评测覆盖与逐条证据，见 `docs/TEST_REPORT_EVAL_RC2.md`。

## 1.0.0-rc.1 — 2026-11-14 (unpublished candidate)

- 新增幂等 `desktop_reset_child_session`、active/orphan/unknown 诊断、带归属证明的原生清理与 watchdog；stop 失败也撤销旧关联和许可，不终止其它进程或会话。
- 新增独立 UIA `IsPassword` 扫描、配置矩形和标题黑名单。实测发现物理坐标一致仍可能与 SDK 位图不对齐，因此生产环境遇到敏感区域、标题匹配或不完整扫描时整帧遮蔽并拒绝输入；不声称局部遮蔽已验收。日志/回执脱敏，补公开隐私说明和威胁模型。
- 通用应用通过稳定身份、正向图像和 UIA 证据判断 ready；内部适配器注册表保留固定动作/命令白名单。`accessibility.suggestedTargets` 提供原生 UIA 区域；`desktop_click_target` 按名称或帧内 ID 定位，显式坐标回退和事后变化写入 `evidence`。
- 新增本地滚动日志、`desktop_export_diagnostics`、应用状态/耗时展示。截图 `mode=uia|changed|image` 可减少发送像素；变化模式只抑制完全相同的帧。
- 针对已核验的标准 EDIT 控件补全后台 Enter/Backspace/Space 字符消息及 Ctrl+A 固定全选；已聚焦编辑控件的文本替换保留选择范围，避免再次点击后变成追加。每段消息重新核验焦点/身份，失败不重放，不新增前台或任意消息通道。
- `desktop_start_task` 标记 experimental，`experimentalTasks` 默认 false；非 Windows x64 执行器返回 `unsupported-platform`。
- 发布物收紧为编译产物、声明和文档，移除 source maps，增加 tarball 验证、SHA256、上一版回退包、Windows CI 和 tag 发布流水线。新增英文文档、协作模板、20 项评测目录及基准脚本。
- 公共参数/返回字段见 `docs/PUBLIC-API.md` 和生成的 JSON Schema。此候选包不代表 v1.0 全部验收完成：npm 发布/干净机安装、完整 20 场景 live eval、自绘控件视觉候选仍按发布报告追踪。
- 2026-11-15补充：候选tarball隔离npm安装/诊断验证纳入CI和发布准备；修复单行SHA256校验、评测清理失败仍保留旧报告、通用应用needs_review误报launcher PID。实机driver扩展至15项，外部应用就绪失败如实记录。
- 2026-11-16 补充：聊天和 owner Remote 的重置回执增加 `operationId,state,releasedPids`。同一 ID 安全重放，待处理请求和回执共用有界容量。重置仅释放本插件能证明归属的 Windows 子会话。
- 聊天回执使用可读的 `filePath`，并提供脱敏的 `filePathDisplay`。附件失败时 `nextToolArgs.file_path` 保持原始路径，日志和 ZIP 仍做脱敏。
- 后台动作回执新增 `sourcePoint,effectivePointSpace,hitTest,delivery`。最小化回执区分实际 Win32 命中和定向派发的系统命令。
- 对通过隐私检查的窗口客户区增加视觉区域候选、置信度、耗时和数量限制。视觉点击需要当前帧的精确 ID 和常规授权，回执记录点击前后截图哈希和变化区域。公开参数与返回记录均提供生成的 JSON Schema。
- npm 未发布。README 和安装文档给出当前可用的本地 tarball 安装及回退命令。

## 0.5.0-preview.14 — 2026-11-12

- 已确认的 VMware 运行列表返回 `state=listed` 和 `runningCount`。空列表用 `runningCount=0` 表示。
- 聊天诊断分别报告当前连接可用的能力与 PiP 连接支持的能力。未连接时没有活动后端或可用截图能力。
- 窗口截图附上 SDK 的 UIA 读取状态和无名按钮数量。对 VMware 等应用的自绘控件，使用最新图像核对可见目标。

## 0.5.0-preview.13 — 2026-11-12

- 新增 PiP 工具 desktop_vm_command，支持 VMware Workstation 的 list、start、stop、suspend 和 reset。
- 通过现有 AppBroker 在子会话内执行固定 vmrun 参数，并用运行列表、同会话 VMX 进程和相应状态证据核对结果。
- 新增 VMX 根目录、显式清单和启动、停止超时配置。电源操作独立核验会话权限和目标，重复 operationId 返回原回执。
- 工具支持明确选择 UI 降级。经核对可降级的失败提供新截图入口，并沿用现有 UI 输入审批。
- 修复 AppBroker 写回执后立即断开导致的读取竞态。应用管道故障有独立回执，PiP 控制连接继续提供只读核验。

## 0.5.0-preview.12 — 2026-11-11

- PiP 单击使用最新截图的像素。经 Win32 确认命中已授权窗口的最小化按钮后，定向投递最小化命令。动作回执记录 effectivePoint、sourceScale 和动作后窗口状态。
- 聊天工具经 Cordis 作用域查找附件服务。附件失败时回传 imageMode、UIA 树、JPEG 路径和 read_image 参数。
- 图像统计移入独立执行器，避免插件的 libvips 影响 DeepSeek 宿主的 Sharp 与 read_image。
- PiP 诊断和面板报告连接请求分辨率与 Windows 子会话的实测分辨率。

## 0.5.0-preview.11 — 2026-11-11

本次交付包含 preview.10 的 P0 修复范围，并增加 PiP 后台按键和双击；preview.10 未单独部署。

- D1：确认子会话原本已经经过 NativeRuntime 的截图逆变换，保留单次换算。真实帧补充 scale；1920×859 实机按截图坐标命中按钮。PiP 默认分辨率调整为 1920×1080。
- D2：增加 desktop_restore_window，独立批准并校验 connectionId、epoch、windowId、PID 和进程创建身份。区分五类窗口错误，移动或缩放后自动重绑，旧帧继续拒绝输入。
- D3：每帧 JPEG 保存到临时目录中的连接专属目录，工具回执携带 filePath。直接工具只调用一次宿主附件保存；失败保留真实错误码和原因，任务截图也保留文件。连接结束清理。
- D5：先关闭请求准入，再等待执行器、broker 和自有子会话退出。新连接有界等待；超时返回 retryAfterMs 与 nextTool，控制管道错误不再直接暴露 EPIPE。
- D4：后台 enter、esc、tab、backspace、方向键、space、home/end、pageup/pagedown、f5 及 ctrl+单字母；左键 count=2 投递双击消息。维持单帧、撤销及会话隔离检查。

完整改前/改后证据与适用边界见 docs/TEST_REPORT_20261111.md。D6 VMware appCommand 为可选项，本次未实现，未发布 preview.12。

## 0.5.0-preview.9

原生 AppBroker、统一应用启动和绑定、PiP 会话授权。上一版安装包保留，可用于回退。
