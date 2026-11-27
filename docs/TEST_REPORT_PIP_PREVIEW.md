# TEST REPORT — 原生画中画预览、Koffi 多构建兼容性与会话丢失恢复

日期：2026-11-23（北京时间）。范围：覆盖 `后续开发需求.md` 中的 **P0-0**（Koffi 类型注册冲突）、**P0-1**（原生 HWND 画中画预览实测与只读安全）与 **P1-2**（宿主重启 `session-lost` / `released`）。本报告取代此前记录客户端心跳方案与 253 项通过的旧报告。

## 改前复现

1. **P0-0 多构建加载冲突**：在当前源码运行完整 `npm test` 为 **256 项中 255 通过、1 失败**。`tests/build-identity.test.ts` 在同一 Node 进程加载多份独立打包的插件时，`src/windows-preview.ts` 顶层具名 `koffi.proto('int __stdcall DshPreviewEnumProc(...)')` 抛出 `Error: Duplicate type name 'DshPreviewEnumProc'`。同时核查发现 `src/windows-identity.ts` 存在同类顶层具名 `DshWindowEnumProc` 风险。改前日志见 `evidence/p0-0-before-test.log`。
2. **P0-1 原生预览实机缺陷**：在 Windows 11 x64（1920×1080 @ 125% DPI）运行受控 `DesktopFixture` 实机验证时暴露出四项真实缺陷（见 `evidence/live-preview-before/live-preview-evidence.json` 与 `evidence/live-preview-before2/live-preview-evidence.json`）：
   - **只读失效**：原 `Viewer.cs` 构造函数设置 `rdp.Enabled = false` 未禁用 MSTSC 底层输入窗口 `IHWindowClass`（独立 `EnumChildWindows` 实测所有 `ATL`/`UIMainClass`/`IHWindowClass` 的 `IsWindowEnabled` 均为 `true`），存在直接点击/按键绕过授权通道风险。
   - **隐藏重开白屏**：窗口经 `SW_HIDE` 后再通过 `ShowWindowAsync(hwnd, 4)` 重新显示时，`mstscax` 的 `OPWindowClass` 未重建呈现表面，窗口客户区呈现纯白（`RGB(255,255,255)`）且不随子会话点击更新。
   - **画面裁切与滚动条**：未开启 `SmartSizing`，1920×1080 子桌面在 1024×640 窗口中出现右侧与底部滚动条，只读预览下无法完整观察画面。
   - **最小化恢复畸变与关闭误杀**：预览窗口最小化后调 `ShowWindowAsync(hwnd, 4)` 曾退化为左下角 `199×34` 迷你标题栏条；向预览窗直接发送 `WM_CLOSE`（例如任务栏关闭窗口）未被 `UserClosing` 拦截而误杀整个子会话。

## 改后修复与代码变更

- **`src/windows-preview.ts` 与 `src/windows-identity.ts`**：移除顶层具名 `koffi.proto`，改为按需初始化的匿名 `koffi.proto('__stdcall', 'int', ['uintptr_t', 'intptr_t'])` 并通过 `koffi.pointer(...)` 绑定 `EnumWindows`；最小化窗口恢复改用 `ShowWindowAsync(hwnd, 9)`（`SW_RESTORE`）避免 `199×34` 退化，隐藏窗口显示继续使用 `4`（`SW_SHOWNOACTIVATE`）不抢焦点。
- **`prototype/ChildSessionHost/Viewer.cs`**：
  - 保持 `rdp.Enabled = true` 让 `mstscax` 正常登录和绘图，并依据本机 `mstscax.dll` TypeLib 实测 DispId 开启 `SmartSizing = true`（DispId `184`）与 `DisplayConnectionBar = false`（DispId `187`），托管预览默认客户区 `1024×576`（16:9 匹配 `1920×1080`），消除滚动条。
  - 双层只读输入阻断：在 `OnLoginComplete` 与每次显示时对 `IHWindowClass` 调用 Win32 `EnableWindow(child, false)`，并注册 UI 线程 `PreviewInputFilter : IMessageFilter` 源头拦截发往 `rdp` 子树的鼠标、键盘、字符、指针、`WM_INPUT`、`WM_MOUSEACTIVATE` 与 `WM_SETFOCUS`。
  - 在 `WndProc` 捕获 `WM_SHOWWINDOW (wParam != 0)` 时执行 `RefreshOutputPresenterSurface()`，对可见 `OPWindowClass` 做无焦点 `SW_HIDE -> SW_SHOWNA` 重置与 `RedrawWindow`，消除 `SW_HIDE -> SW_SHOWNOACTIVATE` 后的白屏退化。
  - `OnFormClosing` 拦截除 `CloseForShutdown()`、`Failed` 和 `CloseReason.WindowsShutDown` 之外的所有关闭请求（含标题栏 `X`、`Alt+F4` 与直接 `WM_CLOSE`），一律改为隐藏预览窗而不终止子会话。
- **UI 与隐私/安全文档**：更新 `src/client/NativePanel.tsx`、`PRIVACY.md`、`docs/PRIVACY.md`、`SECURITY.md`、`docs/SECURITY.md`，明确区分本地只读整子会话预览与单窗口隐私遮蔽模型截图，并在面板展示只读诊断 `HWND` 与物理矩形。同步 `.gitattributes`、手动触发的 `.github/workflows/release.yml` 与 `package.json` 仓库元数据。

## 改后验证结果

### 1. 构建、Schema 与自动化测试

- `npm run build`（含 Typert 生成、`ChildSessionHost.csproj` Release 编译、Host/Client 构建与双端 TypeScript 类型检查）：**通过（0 警告 0 错误）**。
- `node scripts/export-public-api.mjs --check`：**通过（23 个工具 Schema、9 个回执记录与视觉配置一致）**。
- `npm test`：**257 / 257 通过，0 失败**（包含原有 `tests/build-identity.test.ts` 与新增的多份独立打包加载 `windows-preview` 并真实执行 Win32 `EnumWindows` 回调的回归测试）。见 `evidence/p0-0-after-test.log` 与 `evidence/final-npm-test-20261123.log`。
- `npm run verify:package` 与真实打包隔离安装 `npm run verify:install -- <tgz>`：见本次最终验证输出。

### 2. 受控实机验收（`tests/native-preview.live.mjs`）

命令：`node tests/native-preview.live.mjs --run-owned-test evidence/live-preview-final`（从 `tests/fixtures/DesktopFixture.cs` 现场编译独立测试可执行文件，运行于 Windows 11 x64 125% DPI，无预存子会话，完成后清理并核验 `WTSGetChildSessionId() === null`）。完整回执见 `evidence/live-preview-final/live-preview-evidence.json`。

| 验收项 | 实测结果 | 证据摘要 |
| --- | --- | --- |
| 新环境 `never-connected` | 通过 | `childSessionHistory.state === "never-connected"`，`preview.mounted === false` |
| 隐藏启动不抢焦点 & 4 工具报 `mounted=false` | 通过 | `desktop_open_child_session` / `desktop_open_application` / `desktop_get_task_status` / `desktop_get_diagnostics` 全部返回标准 `closedPreview()`；`pipDisplay` 请求与实测均为 `1920×1080`；隐藏下截图与命名点击使 fixture 计数 `0 → 1` |
| 宿主 UI 显示预览与独立枚举核对 | 通过 | `mounted: true`，`hwnd: "593082"`，`rect: {x:439,y:198,width:1042,height:623}` 与独立 `EnumWindows`、`GetWindowRect`（PER_MONITOR_AWARE_V2）、标题 `Harness — 画中画预览` 逐字段一致，4 工具一致回报 |
| 只读阻断与暂停防绕过 | 通过 | 独立枚举确认 `IHWindowClass` `enabled: false`、`OPWindowClass` 活跃；在 `enabled` 与 `paused` 状态下向预览窗及所有子控件投递鼠标/键盘消息，fixture 计数与按键数零变化 |
| 消除白屏与滚动条 | 通过 | 首次显示、最小化恢复、点 `X` 后重开均无滚动条、均非未绘白屏（`isUnpaintedWhite: false`） |
| 最小化、标题栏 `X`、直接 `WM_CLOSE`、面板隐藏 | 通过 | 最小化报 `mounted: false`，恢复回到完整 `1042×623`；`SC_CLOSE` 与 `WM_CLOSE` 均仅隐藏预览窗，会话保持 `enabled` 且继续截图成功；面板隐藏后会话继续存活 |
| 宿主重启 `session-lost` 与显式 `stop` → `released` | 通过 | 正常 dispose 重启后首次 `desktop_get_task_status` 报顶层 `status: "session-lost"`、原 `connectionId`/`childSessionId`、`lostAt` 与恢复提示；重连生成新 `connectionId` 与新 `hwnd`（`593082 → 4460636`）；显式 `desktop_stop_task` 后重启报 `released`；最终 `finalChildSessionId: null` |

受控测试窗口截图（仅含 `DSH Desktop Test Fixture`）：操作前见 [fixture-screenshot-before.png](images/fixture-screenshot-before.png)，两次授权点击后见 [fixture-screenshot-after.png](images/fixture-screenshot-after.png)。

## 适用范围与待在活跃桌面完成的实机核验

- 本次受控实机脚本在隔离命令行桌面（`exebox-*`，非面向物理显示器的活跃 `Default` 输入桌面）下执行：因此可完整验证 Win32 句柄/归属/几何/DPI、`IHWindowClass` 禁用、`OPWindowClass` 表面恢复（消除白屏与滚动条）、子会话窗口截图与交互、`session-lost` / `released` 闭环；但非活跃桌面下 DWM 不向物理显示器合成 GPU 表面，**尚未在本轮对真实活跃 `Default` 桌面上的肉眼可见实时画面重绘、多显示器副屏负坐标及真实 DeepSeek Harness 界面按钮点击做最终人工目视验收**。
- 本机 `%USERPROFILE%\.dsh\profiles\desktop` 仍保留原安装版本（未擅自覆盖），npm registry 仍为 `E404` / `ENEEDAUTH`（未公开发布）。
