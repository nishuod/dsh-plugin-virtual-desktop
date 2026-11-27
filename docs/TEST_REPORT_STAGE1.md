# 阶段 1 测试与验证报告：现状收口与真实画面

编写日期：2026-11-24  
对应规划：`开发方向-对齐豆包虚拟桌面.md` 阶段 1（第 1.1 节证据规则 + 阶段 1 任务 1–4）  
构建版本：`dsh-plugin-virtual-desktop@1.0.0-rc.2`（`buildHash: 6e822bd54c21`，`builtAt: 2026-11-24T03:15:29.793Z`）

---

## 1. 运行环境（受控环境，非真实用户桌面）

| 项目 | 实测值 |
|---|---|
| 操作系统 | Windows 11 Pro 25H2（`release: 10.0.26200`，注册表 `ProductName: Windows 10 Pro`，`EditionID: Professional`，`DisplayVersion: 25H2`，`Build: 26200`，`UBR: 8457`，`x64`） |
| Node / .NET | Node `v24.22.1`，.NET SDK `8.0.420` |
| 系统 DPI | `120`（`125%` 缩放） |
| 显示器与虚拟屏幕 | `1` 台显示器，`1920×1080`（原点 `0, 0`） |
| 宿主桌面名称 | `exebox-OVOXPEBCGUXH3KYJMPWUVH66CC`（**隔离沙箱桌面**，`isRealUserDesktop: false`，`isSandboxedDesktop: true`） |
| RDP 最小化兼容注册表（只读查询） | `HKCU\Software\Microsoft\Terminal Server Client\RemoteDesktop_SuppressWhenMinimized` = `DWORD 2`（`exists: true`，`enabled: true`，本轮测试未修改注册表 `changed: false`） |

> **环境边界声明**：本报告中的实机运行全部发生于代理进程的隔离沙箱桌面（`exebox-*`），属于**受控环境实机结果**，**不代表真实用户桌面（`Default`）验收通过**。真实用户桌面验收需由用户在交互式 PowerShell（`Default` 桌面）执行第 6 节给出的命令并结合肉眼确认完成。

---

## 2. 本阶段改动摘要

1. **新增画面内容与纯色评测器**：[`scripts/preview-visibility-eval.mjs`](../scripts/preview-visibility-eval.mjs)
   - 按 Win32 真实客户区边界裁剪宿主预览截图客户区，不再以"非白"或"非黑"作为通过条件。
   - **纯色/准纯色剔除**：同时检验灰度方差（`variance < 25`）与 `±4` 亮度主色带占比（`nearBlackRatio >= 0.98`、`nearWhiteRatio >= 0.98` 或 `dominantBandRatio >= 0.98`），防止标题栏 1–2 px 渗色把 99% 纯黑/纯白画面伪装成高方差有效画面。
   - **内容相似度比对**：将宿主预览客户区（支持整桌面对比及按子窗口位置投影的子区域对比）与同一时刻子会话内部截图下采样至 `160×90` 灰度图，要求同时满足 `meanAbsDiff <= 45` 且 8×8 分块 `SSIM >= 0.45`。
   - **环境隔离标注**：仅当 `hostDesktopName === "Default"` 时才允许返回 `verdict: "pass-real-desktop"`；在 `exebox-*` 等非默认桌面中即便内容匹配也只能返回 `pass-controlled-sandbox`，且 CLI `--rejudge` 在非真实桌面通过时返回退出码 `1`。
2. **新增评测器单元测试**：[`tests/preview-visibility-eval.test.ts`](../tests/preview-visibility-eval.test.ts)（4 项用例）
   - 覆盖纯黑、纯白、带真实标题栏的纯灰、含 2 px 亮标题栏渗色的 99% 纯黑、真实内容在 `Default` 与 `exebox-*` 桌面下的分级判定、以及有纹理但内容不匹配的棋盘格误判拦截。
3. **升级实机验收脚本**：[`tests/native-preview.live.mjs`](../tests/native-preview.live.mjs)
   - 记录完整环境信息（Windows 版本/UBR、DPI、显示器数量、虚拟屏幕、桌面名、只读查询 `RemoteDesktop_SuppressWhenMinimized` 状态）。
   - 用 4 种独立方式采集宿主预览画面并逐一送入 `evaluatePreviewVisibility`：`cuaWindow`、`printWindowFull`（`PrintWindow(..., PW_RENDERFULLCONTENT)`）、`screenBitBlt`（桌面 DC `BitBlt`）与 `cuaDesktopCrop`（`CuaDriver.getDesktopState` 裁剪）。
   - 新增 **Phase C（三态子会话渲染实测）**：分别在宿主预览**可见（`visible`）**、**隐藏（`SW_HIDE`）**、**最小化（`SW_MINIMIZE`）**三种状态下，于子会话内对 `DSH Desktop Test Fixture` 发起授权点击并前后从**子会话内部**截图对比（点击计数、UIA 变更、灰度纹理方差、PNG SHA256 哈希变化）。
   - 严格总判定：`passed = lifecycleAndSecurityPassed && childThreeStateRenderingPassed && hostPreviewContentPassed && realDesktopVerified`；未满足真实桌面与内容匹配时以非零退出码 `1` 结束。
4. **修复最小化恢复竞态与窗口尺寸下限**（受控实机中暴露并修复）：
   - [`prototype/ChildSessionHost/Viewer.cs`](../prototype/ChildSessionHost/Viewer.cs)：设置 `MinimumSize = new Size(320, 200)`，保留 `SmartSizing = true`、`DisplayConnectionBar = false`、`IHWindowClass` 禁用、`PreviewInputFilter`、`OPWindowClass` 重绘刷新及 `OnFormClosing` 拦截隐藏。
   - [`src/windows-preview.ts`](../src/windows-preview.ts)：`visibleRect` 检查 `GetWindowPlacement`（`showCmd === 2` 视为最小化）并过滤最小化过渡条尺寸（`width <= 240 && height <= 60`）；从最小化恢复可见时仅调用 `ShowWindowAsync(hwnd, SW_RESTORE)`，避免 `SetWindowPos(..., SWP_NOSIZE)` 竞态把窗口锁成 `199×34`。

---

## 3. 历史证据重判（任务 1）

对上一轮记录为 `passed: true` 的 [`evidence/live-preview-final/live-preview-evidence.json`](../evidence/live-preview-final/live-preview-evidence.json) 运行重判命令：

```powershell
node scripts/preview-visibility-eval.mjs --rejudge evidence/live-preview-final/live-preview-evidence.json --out evidence/stage1/rejudge-live-preview-final.json
```

结果（退出码 `1`，完整文件见 [`evidence/stage1/rejudge-live-preview-final.json`](../evidence/stage1/rejudge-live-preview-final.json)）：

| 历史截图 | 原报告结论 | 重判结论 | 原因 | 宿主客户区统计 | 与子会话相似度（160×90） |
|---|---|---|---|---|---|
| `host-preview-visible-1.png` | `passed: true` | **fail** | `solid-black` | `mean: 1.07`，`variance: 258.98`（标题栏渗色），`nearBlackRatio: 0.9956` | `MAD: 238.05`，`SSIM: 0.0001` |
| `host-preview-after-min-restore.png` | `passed: true` | **fail** | `solid-black` | `mean: 1.07`，`variance: 258.98`，`nearBlackRatio: 0.9956` | `MAD: 238.06`，`SSIM: 0.0001` |
| `host-preview-after-x-reopen.png` | `passed: true` | **fail** | `solid-black` | `mean: 1.07`，`variance: 258.27`，`nearBlackRatio: 0.9956` | `MAD: 238.06`，`SSIM: 0.0001` |

- 原运行桌面为 `exebox-2J3AWSWNDLSHOOTIUUYQC6YW2C`（非真实桌面），三张宿主预览客户区均为 `99.56%` 纯黑。原结论已正式推翻为 **fail**。

---

## 4. 构建与自动化测试

| 检查项 | 改前基线 | 改后结果 | 证据日志 |
|---|---|---|---|
| `npm run build` | 通过 | **通过**（0 warnings，0 errors） | — |
| `node scripts/export-public-api.mjs --check` | 通过 | **通过**（23 个工具 Schema、9 条响应记录） | — |
| `npm test` | `257 / 257` | **`261 / 261` 通过，0 失败**（+4 项评测器单测） | 改前：[`evidence/stage1/before-npm-test.log`](../evidence/stage1/before-npm-test.log)<br>改后：[`evidence/stage1/after-npm-test.log`](../evidence/stage1/after-npm-test.log) |

---

## 5. 受控环境实机运行结果（任务 3 诊断与任务 4 三态实测）

运行命令：

```powershell
node tests/native-preview.live.mjs --run-owned-test evidence/stage1/controlled-live-run
```

运行结果：退出码 `1`（按新规则，因在沙箱桌面且宿主预览未通过内容验证而正确判负）。完整输出见 [`evidence/stage1/controlled-live-run/live-preview-evidence.json`](../evidence/stage1/controlled-live-run/live-preview-evidence.json) 与 [`evidence/stage1/controlled-live-run.log`](../evidence/stage1/controlled-live-run.log)。

### 5.1 生命周期与只读安全项（`lifecycleAndSecurityPassed: true`）

- 隐藏启动子会话（`childSessionId: 3`，显示分辨率 `1920×1080`，来源 `wts-client-display`）：不抢宿主焦点（`focusPreservedOnHiddenStart: true`），4 个工具均报告预览未打开。
- 显示预览（`hwnd: 133292`，外框 `1042×623`，客户区 `1024×576`）：不抢宿主焦点（`focusPreservedOnShow: true`），`ihWindowDisabled: true`，`activeOpWindowCount: 1`，启用态与暂停态均阻断对预览窗口的直接输入。
- 窗口生命周期：最小化 → 恢复（`1042×623`，未出现 `199×34` 最小化条残留）→ 点标题栏 `×`（隐藏而非销毁会话）→ 重新打开（`1042×623`）→ 直接发送 `WM_CLOSE`（同样隐藏）。
- 会话历史与收尾：异常终止后正确报告 `lost`，重连拿到新 `connectionId`（`f04f6919-1b7f-4a60-9bae-e9112ffb2b6c`），显式停止后报告 `released`，结束时 `finalChildSessionId: null`（无残留子会话）。

### 5.2 宿主预览多方式抓图与画面目视说明（`hostPreviewContentPassed: false`，`realDesktopVerified: false`）

在隔离桌面 `exebox-OVOXPEBCGUXH3KYJMPWUVH66CC` 中，初次打开预览与点 `×` 重开后的 4 种抓图方式结果如下：

| 抓图方式 | 截图路径 | 客户区统计 | 与子会话相似度 | 评测结论 | 肉眼检查到的实际画面 |
|---|---|---|---|---|---|
| `cuaWindow` | [`host-visible-cua-window.png`](../evidence/stage1/controlled-live-run/host-visible-cua-window.png) / [`host-after-x-reopen-cua-window.png`](../evidence/stage1/controlled-live-run/host-after-x-reopen-cua-window.png) | `820×461`，`nearBlackRatio: 0.9826` | `MAD: 238.05–238.06`，`SSIM: 0.0001` | **fail**（`solid-black`） | 顶部为浅灰白色标题栏（显示图标与 `Harness — 画中画预览`，右侧未完整包含三键），下方客户区为大面积纯黑，未见任何子会话控件 |
| `printWindowFull` (`PW_RENDERFULLCONTENT`) | [`host-visible-print-window.png`](../evidence/stage1/controlled-live-run/host-visible-print-window.png) / [`host-after-x-reopen-print-window.png`](../evidence/stage1/controlled-live-run/host-after-x-reopen-print-window.png) | `1024×576`，`mean: 0`，`variance: 0`，`nearBlackRatio: 1.0` | `MAD: 238.05–238.06`，`SSIM: 0.0001` | **fail**（`solid-black`） | 顶部完整清晰显示浅灰标题栏（图标、`Harness — 画中画预览` 及最小化/最大化/关闭按钮），下方 `1024×576` 客户区为 100% 纯黑（点 `×` 重开后不再白屏，但仍为纯黑） |
| `screenBitBlt` | [`host-visible-screen-bitblt.png`](../evidence/stage1/controlled-live-run/host-visible-screen-bitblt.png) / [`host-after-x-reopen-screen-bitblt.png`](../evidence/stage1/controlled-live-run/host-after-x-reopen-screen-bitblt.png) | `1024×576`，`mean: 0`，`variance: 0`，`nearBlackRatio: 1.0` | `MAD: 238.05–238.06`，`SSIM: 0.0001` | **fail**（`solid-black`） | 整张图像（包括标题栏在内）全部为 100% 纯黑 |
| `cuaDesktopCrop` | 无图（`ok: false`） | — | — | 不可用 | `CuaDriver getDesktopState returned no image on this desktop` |

**原因区分结论（对应任务 3）**：
- `screenBitBlt` 连普通 Win32 标题栏都抓为 100% 纯黑，且 `CuaDriver.getDesktopState` 返回空图，说明当前代理运行的非活动沙箱桌面（`exebox-*`）没有连接物理显示输出，DWM / DirectComposition 不向该桌面合成呈现 `OPWindowClass` 表面。
- 因此，**在沙箱桌面内无法区分"抓图 API 抓不到 GPU 合成层"与"原生 RDP 在真实桌面也未绘制"**；唯一可靠的判定是在真实用户桌面（`Default`）重跑脚本并由用户肉眼确认预览窗口内容。

### 5.3 三态子会话内部渲染实测（任务 4，`childThreeStateRenderingPassed: true`）

在同一子会话内运行 `DSH Desktop Test Fixture`，分别在宿主预览窗口处于以下三种状态时执行授权点击，并从**子会话内部**抓取点击前后截图：

| 宿主预览状态 | 宿主预览实测状态 | 点击计数变化 | UIA 变更 | 截图灰度方差（前 → 后） | PNG SHA256 变更 | 截图路径与肉眼检查到的实际画面 | 结论 |
|---|---|---|---|---|---|---|---|
| 1. 预览可见 (`visible`) | `visible: true, iconic: false, mounted: true` | `0 → 1` | 是 | `864.46 → 863.03` | 是（`35160ad7...` → `240a745b...`） | [`child-state-visible-before.png`](../evidence/stage1/controlled-live-run/child-state-visible-before.png) → [`child-state-visible-after.png`](../evidence/stage1/controlled-live-run/child-state-visible-after.png)：清晰显示 `DSH Desktop Test Fixture` 窗口、输入区、`增加计数` 按钮、淡蓝紫交互色块与 6 行滚动列表，统计文本清晰由 `点击 0` 更新为 `点击 1` | **持续渲染 (`renderedLive: true`)** |
| 2. 预览隐藏 (`hidden_sw_hide`) | `visible: false, iconic: false, mounted: false` | `1 → 2` | 是 | `863.03 → 864.26` | 是（`240a745b...` → `60e149af...`） | [`child-state-hidden_sw_hide-before.png`](../evidence/stage1/controlled-live-run/child-state-hidden_sw_hide-before.png) → [`child-state-hidden_sw_hide-after.png`](../evidence/stage1/controlled-live-run/child-state-hidden_sw_hide-after.png)：窗口各控件完整清晰无黑屏/白屏，统计文本由 `点击 1` 更新为 `点击 2` | **持续渲染 (`renderedLive: true`)** |
| 3. 预览最小化 (`minimized_sw_minimize`) | `visible: true, iconic: true, mounted: false` | `2 → 3` | 是 | `864.26 → 863.70` | 是（`60e149af...` → `55cd0550...`） | [`child-state-minimized_sw_minimize-before.png`](../evidence/stage1/controlled-live-run/child-state-minimized_sw_minimize-before.png) → [`child-state-minimized_sw_minimize-after.png`](../evidence/stage1/controlled-live-run/child-state-minimized_sw_minimize-after.png)：窗口清晰完整，统计文本由 `点击 2` 更新为 `点击 3`（**前提说明**：本机已存在 `RemoteDesktop_SuppressWhenMinimized = DWORD 2`） | **持续渲染 (`renderedLive: true`)**（依赖本机已配置注册表） |

**对阶段 2、阶段 3 的关键架构结论**：
1. **`SW_HIDE` 隐藏预览窗口时，子会话内部持续正常渲染与响应输入，且不需要最小化、不需要改动注册表**。因此阶段 2 应坚持"隐藏而非最小化"策略；仅当用户主动最小化且遇到停帧时提示手动运行 `Set-MinimizedRdpCompatibility.ps1`。
2. 阶段 3 的**面板内嵌实时画面**直接从子会话内部采集帧流，与原生 RDP 窗口是否显示完全解耦，不会受宿主桌面上 `OPWindowClass` 合成或原生窗口隐藏的影响。

---

## 6. 真实桌面首次实测暴露的跨完整性级别（High IL → Medium IL）缺陷与修复

用户在真实 `Default` 桌面以**管理员 PowerShell**（`PS C:\WINDOWS\system32>`，高完整性级别 High IL）运行验收命令后，于 `desktop_open_child_session` 处等待 60 秒超时（[`evidence/stage1/real-desktop-run/live-preview-evidence.json`](../evidence/stage1/real-desktop-run/live-preview-evidence.json)），界面未弹出（因脚本在 Phase A 隐藏启动阶段即超时，未进入 Phase B 显示预览）。

通过核查本机 Windows 事件日志（`TerminalServices-LocalSessionManager/Operational`、`RDPClient/Operational`）与 UAC 策略，定位到精确根因：
1. **子会话实际已登录成功**：事件日志显示 `10:51:02` 发起 RDP 连接、`10:51:03` Session 6 登录成功（`Event 21`）、`10:51:04` 收到 Shell 启动通知（`Event 22`、`Event 1027`），且 `10:52:01` 由 `ChildSessionHost.exe --broker` 发起 `RpcLogoff`——证明 `Viewer.OnLoginComplete`、`ProbeSession` 与 `SessionVerified` 均已通过，阻塞点在子会话内的 `StartBridge` → 命名管道握手。
2. **根因（本机 `EnableLUA=1`、`FilterAdministratorToken=1`）**：管理员 PowerShell 启动的 `ChildSessionHost.exe --broker` 运行在 **High IL**，而子会话内 `explorer.exe` 启动的 `Startup\DSHarness.ChildSession.*.lnk` 运行在 **Medium IL**，导致两处跨完整性级别拦截：
   - [`prototype/ChildSessionHost/LocalPipe.cs`](../prototype/ChildSessionHost/LocalPipe.cs)：命名管道 SDDL 原为 `O:{sid}D:P(A;;GA;;;{sid})`，缺少 `S:(ML;;NW;;;ME)`；High IL 创建的管道默认继承 High 强制完整性标签，拒绝同用户的 Medium IL 子会话桥接写入（`EACCES`）。
   - [`prototype/ChildSessionHost/ChildSessionBroker.cs`](../prototype/ChildSessionHost/ChildSessionBroker.cs)：`StartBridge` 原通过 `Process.GetProcessById(brokerId).HasExited` 查询宿主进程，从 Medium IL 访问 High IL 进程会因 `PROCESS_QUERY_INFORMATION` 权限不足抛出 `Win32Exception (Access is denied)`，且被 `catch (Exception) { return 1; }` 静默吞掉。
3. **已完成修复与验证（`buildHash: 6e822bd54c21`）**：
   - `LocalPipe.cs`：SDDL 更新为 `O:{sid}D:P(A;;GA;;;{sid})S:(ML;;NW;;;ME)`（仍严格限定同一用户 SID、拒绝远程客户端、阻断 Low/Untrusted IL，允许同用户 Medium IL 子会话连接 High IL 宿主）。
   - `ChildSessionBroker.cs`：二轮真实桌面实测（`buildHash: 9b400c415f78`，`isElevated: true`）通过新增诊断精准回报 `viewer=logged_in; bridge=verify-broker-process`，证实受过滤的 Medium IL 管理员令牌连 `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` 也会因 High IL 进程 DACL（`BA`/`SY`）被拒；最终将 `StartBridge` 的宿主存活核验改为纯 `NtQuerySystemInformation` 路径（`Process.GetProcessById(pid)` 仅核对 `SessionId == parentId` 与 `ProcessName == "ChildSessionHost"`，完全不调用 `OpenProcess`/`.HasExited`）。将 broker 启动超时期限调整为 `55s`（早于宿主 `60s` 超时），并在超时错误中汇总 `viewer` / `bridge` / `nodeBridge` 的脱敏阶段信息。
   - [`src/child-session-bridge.ts`](../src/child-session-bridge.ts) 与 [`tests/native-preview.live.mjs`](../tests/native-preview.live.mjs)：补齐握手前失败阶段记录（不含管道名/nonce），并在环境信息中增加 `isElevated` 字段。
   - 重建验证：`npm run build`（0 警告 0 错误）、`export-public-api.mjs --check` 通过、`npm test` **261/261** 通过、受控环境实机重跑（`isElevated: false`）通过 `lifecycleAndSecurityPassed: true` 与 `childThreeStateRenderingPassed: true`（`finalChildSessionId: null`）。

---

## 7. 真实桌面验收待执行步骤（任务 2）

由于代理命令始终受限于隔离沙箱桌面 `exebox-*`，请用户在**真实 Windows 桌面（`Default`）**重新执行以下命令（修复后管理员 PowerShell 与普通非管理员 PowerShell 均应可连上；若再次失败，错误里也会直接给出具体卡住的阶段）：

```powershell
Set-Location '<project-directory>'
node tests/native-preview.live.mjs --run-owned-test evidence/stage1/real-desktop-run
```

验收观察点：
1. 脚本运行约 30–60 秒，期间会弹出标题为 `Harness — 画中画预览` 的窗口；请肉眼确认窗口内是否能直接看到 `DSH Desktop Test Fixture` 测试界面，以及点 `×` 隐藏后重开是否依然有画面。
2. 检查生成的 `evidence/stage1/real-desktop-run/live-preview-evidence.json`：
   - `environment.hostDesktopName` 应为 `"Default"`（`isRealUserDesktop: true`）；
   - 查看 `steps.phaseB_hostPreviewVisibility.hostCaptures.methods` 与 `steps.phaseD_windowLifecycle.hostCapturesAfterX.methods` 中哪一种抓图方式（`cuaWindow`、`printWindowFull`、`screenBitBlt`、`cuaDesktopCrop`）返回 `verdict: "pass-real-desktop"`；
   - 若肉眼看得到画面但上述抓图仍黑屏，则可确认属于"抓图 API 抓不到硬件合成层"，后续可补 Windows.Graphics.Capture 抓图；若肉眼也看到黑屏/白屏，则需继续排查 `Viewer.cs` 的 `OPWindowClass` 与 RDP 初始化逻辑。
