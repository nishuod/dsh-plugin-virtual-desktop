# Child-Window, Owned-Popup & Multi-Toplevel Design (`1.0.0-rc.7`)

本文档记录 `dsh-plugin-virtual-desktop` 在 `1.0.0-rc.7` 中为虚拟桌面画中画（PiP）子会话补齐的子窗口、Owned 弹窗、子控件句柄（HWND）及同进程多顶层窗口交互架构，并逐条对标两篇桌面参考论文：
- **UI-TARS-2**：`2509.02544v2.pdf`（含中文译注版 `《UI-TARS-2》论文_中文译注版_图表中文化.pdf` 与中英双语译注版 `《UI-TARS-2》论文_中英双语译注版_图表中文化.pdf`）
- **UFO²**：`2504.14603v2.pdf`

---

## 1. Overview & Design Goals

`1.0.0-rc.6` 及其之前版本在隔离的 Windows RDP Child Session（PiP）中采用单 HWND 绑定模型：一旦已绑定的主窗口弹出 Owned 模态/非模态对话框（`ShowDialog` + `Owner`）、聚焦到主窗口内嵌的独立子控件窗口（如带独立 HWND 的 `Panel`），或同一进程新建独立的第二顶层窗口（`Owner = null`），输入校验要么因句柄不等于 `boundRootHwnd` 而误拒，要么面临“放宽为同 PID 即可”导致的越权隔离风险。

`1.0.0-rc.7` 的核心设计目标：
1. **严格窗口族边界（`C-2`）**：基于 Win32 `GetAncestor(hwnd, GA_ROOT)`、`GetAncestor(hwnd, GA_ROOTOWNER)`、`GetWindow(hwnd, GW_OWNER)`、`GetWindow(hwnd, GW_ENABLEDPOPUP)` 与 `IsChild` 建立定向窗口族（Window Family），在 `src/window-family.ts` 中实现单一数据源判定，彻底禁止任何“同 PID 即可”短路。
2. **三端同源共享（`C-2`）**：`src/background-input.ts`、`src/background-scroll.ts` 与 PiP worker（`src/native-runtime.ts` / `src/native-worker.ts`）必须且只能调用 `src/window-family.ts` 导出的同一套窗口族判定函数。
3. **不回退主桌面与不可输入观察帧（`C-3`）**：`source: "desktop"` 观察帧始终返回 `windowId: null` 且绝不直接授权输入；子会话失败时绝不回退到宿主机主桌面（`windows-attended`）。
4. **契约冻结与单入口（`C-4`）**：保留 `1.0.0-rc.4`–`1.0.0-rc.6` 全部冻结语义（`execute()` 单入口、`dispatchGuard`、`frameReusable`/`retryable`、`accessibility.status: "omitted"`、`windowId: null`、`redactionMode`、`frame.used`、`operationId` 去重、`releaseLease`），并用 Golden 快照测试锁死结构。
5. **族内隐私全覆盖与视觉/UIA 一致性（`C-5`、`R4`）**：隐私扫描覆盖族内全部窗口（含常带密码框的 Owned 弹窗）；控件 `bbox` 必须完全落在帧裁剪矩形内；未捕获窗口的控件移出窗口级 `suggestedTargets` / UIA 树并标注 `ownedPopupTargets` 指引；视觉候选保持 `stable === true`。
6. **配置开关与性能预算（`C-6`、`C-7`、`C-8`）**：提供 `childWindowRouting: "family" | "strict"`（默认 `"family"`，`"strict"` 一键恢复 `1.0.0-rc.6` 单 HWND 行为），输入前窗口族 hit-test `p95 <= 50 ms`、`get_windows` `p95 <= 300 ms`。

---

## 2. 1-to-1 Paper-to-Implementation Mapping Table

下表将 **UI-TARS-2** 与 **UFO²** 的 10 项可对齐核心机制 1-to-1 映射到本项目已验证的实现位置（精确到 `file:line`）：

| # | 论文机制与精确章节/页码 | 本项目实现位置（`file:line`） | 对齐语义说明 |
|---|---|---|---|
| 1 | **PiP RDP 回环虚拟桌面与独立输入队列**<br>UFO² §1 p.2, §4.1–4.2 pp.10–11, Fig. 12 | `prototype/ChildSessionHost/Viewer.cs:313-366` (`ConnectToChildSession`, `IgnoreServerGeneratedMouseMoves`)<br>`prototype/ChildSessionHost/ChildSessionBroker.cs:213-247`<br>`src/child-session-bridge.ts:80-101` (`WindowsChildIdentity.assertSession`) | 利用 Windows WTS Child Sessions (`ConnectToChildSession=true`) 与 `IgnoreServerGeneratedMouseMoves=true` 在独立 RDP 子会话中执行与观察，避免抢占宿主机焦点与实体光标。 |
| 2 | **认证命名管道 IPC 与宿主只读预览隔离**<br>UFO² §4.3 pp.11–12, §5.4 Fig. 16 p.13 | `prototype/ChildSessionHost/LocalPipe.cs:14-58` (SDDL + `ClientSessionId`/`ClientProcessId`)<br>`prototype/ChildSessionHost/ChildSessionBroker.cs:213-247`<br>`prototype/ChildSessionHost/Viewer.cs:74-90`, `prototype/ChildSessionHost/Viewer.cs:269-293` (`DisableRdpInputHandlers` + `PreviewInputFilter`)<br>`src/child-session-client.ts:49-53` | 命名管道强制同用户 SID + Medium IL SDDL (`S:(ML;;NW;;;ME)`), `RejectRemoteClients` 与 `Nonce`/SessionId 双校验；预览窗口禁用 `IHWindowClass` 并用 `PreviewInputFilter` 拦截一切键鼠输入，保证本地只读预览。 |
| 3 | **任务—会话绑定、租约生命周期与孤儿回收**<br>UI-TARS-2 §2.2 pp.5–6（中文版 pp.3–4；双语版 pp.6–7） | `src/native-session.ts:94`, `src/native-session.ts:113-119`<br>`src/windows-identity.ts:384-390` (`acquireLease`)<br>`src/native-runtime.ts:93-105`, `src/native-runtime.ts:1179-1233`, `src/native-runtime.ts:1513-1541` (`epoch`, `frame.used`, `dispatchGuard`, `releaseLease`)<br>`prototype/ChildSessionHost/OwnedSessionRecovery.cs:36-126` | 每个连接分配独立 `connectionId` 与跨进程互斥锁租约 `releaseLease`；`epoch` 与 `frame.used` 保证单帧单次消费；`OwnedSessionRecovery` 校验 `RecoveryToken`/`BrokerPid`/`BrokerBirth`/`LogonTime` 精确回收孤儿子会话。 |
| 4 | **窗口级 `AppAgent` 作用域 vs. `HostAgent` 显式跨窗切换**<br>UFO² §3.1–3.3 pp.4–7, §6.7 p.20 | `src/window-family.ts:68-359` (`resolveOwnership`, `resolveWindowFamily`, `isWindowInFamily`, `isFamilyWindowEnabled`, `collectEnabledPopupChain`, `resolveFamilyInputRoot`)<br>`src/background-input.ts:54-77`, `src/background-input.ts:289-315`<br>`src/background-scroll.ts:105-138`<br>`src/native-runtime.ts:597-645` (`resolveTargetHwnd`)<br>`src/native-tools.ts:468-471` (`desktop_select_window`) | 在 Win32 上将 UFO² 的“单应用 Agent 上下文”实体化为“窗口族”：绑定窗口 `M` 的 `child-control` 与 `owned-popup` 在 `family` 模式下无需二次 `desktop_select_window` 即可路由；同进程无主独立顶层窗 (`independent-toplevel`) 必须经由 `desktop_select_window` 显式切换。 |
| 5 | **有状态环境隔离与故障不越界（不回退主桌面）**<br>UI-TARS-2 §2.1 pp.4–5, §2.5.3 p.12（中文版 pp.3, 8；双语版 pp.4–5, 15）；UFO² §3.3 p.6, §4.2 p.11 | `src/child-session-bridge.ts:80-101`, `src/child-session-bridge.ts:297-313`, `src/child-session-bridge.ts:390-401`<br>`src/native-runtime.ts:1166`, `src/native-runtime.ts:1216-1233` | `WindowsChildIdentity` 在桥接层强校验 `ProcessIdToSessionId`、`WTSActive`、`WTSClientProtocolType === 2` 与 `Default` 输入桌面；`source: "desktop"` 帧 (`windowId: null`) 在 `execute()` 被硬拒绝；子会话异常绝不回退主桌面。 |
| 6 | **UIA + 视觉混合控件检测与重叠消歧**<br>UFO² §3.4 pp.7–8 Fig. 7, §6.3 p.17 | `src/privacy.ts:65-118`<br>`src/accessibility-targets.ts:8-35` (`projectTargetBounds`, `suggestedTargets`)<br>`src/visual-targets.ts:31-156` (`extractVisualTargets`, `shadowedBy`)<br>`src/visual-icons.ts:42-122` (`findVisualIcons`)<br>`src/native-runtime.ts:1060-1101` | 先由 UIA 扫描提取可交互控件与 `bbox`，再对客户区通过隐私检查的图像运行确定性边缘/颜色网格检测器生成 `visual-N` / `visual-N.icon-M`；当视觉候选与 UIA `bbox` 重叠度 `> 0.8` 时标注 `shadowedBy` 降级为观察项。 |
| 7 | **动作前运行时 OS-API 二次校验与 UI 漂移早停**<br>UFO² §3.7 pp.9–10 Alg. 1 | `src/native-runtime.ts:1050-1066`, `src/native-runtime.ts:1139-1155` (30 ms 双采样 `stable` + `bboxEvidence`), `src/native-runtime.ts:1164-1178`, `src/native-runtime.ts:1289-1342`<br>`src/background-input.ts:328-366`<br>`src/background-scroll.ts:82-88` (`hitPath` 双次核对) | 捕获期对控件执行 30 ms 间隔双次边界采样（漂移 `> 4 px` 则 `stable: false`）；执行期在 `execute()`/`perform()` 及 `click`/`scroll` 投递前二次校验 `sameRect`、`foreground`、像素哈希 (`imagePixelHash`) 与 `hitPath` 一致性，漂移即预派发拒绝并保留 `frameReusable: true`。 |
| 8 | **统一 GUI + 原生 OS-API 混合执行与受控降级**<br>UFO² §3.5 pp.8–9, §6.4 pp.17–19；UI-TARS-2 §2.1–2.2 pp.5–6, §3.2 p.14（中文版 pp.3, 10；双语版 pp.5–6, 18–19） | `src/native-tools.ts:563-625` (`execute()` 单入口)<br>`src/native-runtime.ts:1350-1511` (`EM_REPLACESEL`, `WM_SYSCOMMAND`/`SC_MINIMIZE`, `WM_MOUSE_MESSAGES`, `WM_KEY_MESSAGES`, `WM_MOUSEWHEEL`/`WM_MOUSEHWHEEL`, `sdk`)<br>`prototype/ChildSessionHost/AppBroker.cs:40-209` (`desktop_vm_command`) | 所有动作均经 `execute()` 单入口；针对标准 EDIT 控件采用 `EM_REPLACESEL`/`EM_SETSEL`，标题栏最小化经 `WM_NCHITTEST` (`HTMINBUTTON`) 后投递 `WM_SYSCOMMAND SC_MINIMIZE`，通用输入走 Win32 后台消息或 SDK，VMware 通过 `AppBroker` 结构化 `vmrun`。 |
| 9 | **安全护栏、人工逐次确认与隐私阻断**<br>UFO² §3.2–3.3 pp.5–6, §5.2 p.12 Fig. 14 | `src/native-tools.ts:68-79` (`effectiveRedactionMode`), `src/native-tools.ts:468-509`, `src/native-tools.ts:569-585`<br>`src/privacy.ts:39-210`<br>`src/redaction.ts:3-58`<br>`src/native-runtime.ts:720-880` (`collectFamilyHwnds`, `scanBoundFamilyPrivacy`, `scanChildDesktopPrivacy`) | 仅在核实 `danger-full-access` 时开放非交互审批与 `redactionMode: "none"`；隐私扫描覆盖整个绑定窗口族（含 Owned 弹窗密码框）与子会话桌面全部可见窗口，命中风险即整帧遮蔽且阻断输入。 |
| 10 | **结构化会话轨迹与可复现基准载体**<br>UFO² §5.5–5.6 pp.13–14；UI-TARS-2 §2.4.2 pp.9–10（中文版 p.6；双语版 pp.11–12） | `src/controller.ts:61` (`DiagnosticJournal`), `src/controller.ts:526-540`<br>`tests/fixtures/DesktopFixture.cs:111-456`, `tests/fixtures/DesktopFixture.cs:648-848`<br>`scripts/bench.mjs:44-303` | `DiagnosticJournal` 记录带 `mask` 脱敏的结构化 JSONL 轨迹与构建标识 `plugin`；确定性 WinForms 载体 `DesktopFixture.cs` 配合 `DSH_VD_FIXTURE_MODE` 与 `scripts/bench.mjs` 提供离线可复现评测与性能基准。 |

---

## 3. Explicitly Unaligned Paper Mechanisms Table (`U1`–`U9`)

下表列出两篇论文中**不能或不应在本插件中做 1-to-1 对齐**的 9 项机制、精确论文出处、不可对齐原因以及本项目采用的本地 Windows/DSH 边界替代方案：

| # | 论文机制与精确章节/页码 | 为何无法 / 不应在当前架构中 1-to-1 对齐 | 本项目边界 / 替代实现（`file:line`） |
|---|---|---|---|
| `U1` | **UI-TARS-2 云端 VM 集群与 VNC / WebRTC 视频流**<br>UI-TARS-2 §2.2 pp.5–6（中文版 pp.3–4；双语版 p.6） | `dsh-plugin-virtual-desktop` 是运行在用户本地 Windows 工作站上的插件，不编排远端云虚拟机集群，也不部署 VNC/WebRTC 流媒体服务。 | 采用本机 WTS RDP 回环子会话（`ChildSessionHost.exe`）与本地 `sharp` JPEG 帧附件（`src/native-runtime.ts:1025-1045`）。 |
| `U2` | **UI-TARS-2 硬件加速浏览器沙箱与伪造窗口时钟（Fake Window Clock）**<br>UI-TARS-2 §2.2 pp.6–7 Fig. 2（中文版 pp.3–4 图 2；双语版 pp.6–7 Fig. 2） | 目标对象是本地原生 Win32 桌面应用（真实 `HWND` 与系统消息循环），并非容器化 HTML5/WebGL 浏览器内核，也不劫持时间 API。 | 使用原生 Win32 `EnumWindows` / UIA / `SendMessageTimeoutW` 与确定性 WinForms 测试载体 `tests/fixtures/DesktopFixture.cs`。 |
| `U3` | **UI-TARS-2 移动 OS / AndroidWorld ADB 接口**<br>UI-TARS-2 §2.2 p.5, §3.1 p.14（中文版 pp.3, 9；双语版 pp.6, 17–18） | 本插件明确仅支持 Windows x64（`win32`），不包含 Android/ADB、macOS 或 Linux 执行后端。 | `src/platform.ts` 与 `src/windows-identity.ts` 在非 Windows 平台返回结构化 `unsupported-platform`；边界同步至 `docs/SUPPORTED-PLATFORMS.md`。 |
| `U4` | **UI-TARS-2 数据飞轮、Think-Aloud 原位标注、在线 SFT、多轮 PPO 强化学习、生成式 ORM、参数插值与 W4A8 量化**<br>UI-TARS-2 §2.3–2.6 pp.7–13, §3.3 p.21（中文版 pp.4–9, 16；双语版 pp.7–17, 27） | 本仓库是执行与隔离插件（`dsh-plugin-virtual-desktop`），不是大模型训练、微调、奖励模型训练或权重量化流水线。 | 模型推理委托给 DSH 宿主配置的多模态 LLM（`src/native-tools.ts:82-92`）；任务成功判定保留为外部评测器负责（`completionPolicy: 'external-evaluator-required'`，`src/controller.ts:109`）。 |
| `U5` | **UI-TARS-2 共享文件系统任意 Bash 终端执行**<br>UI-TARS-2 §2.1–2.2 pp.4–6（中文版 p.3；双语版 pp.5–6） | 在本地 Windows 桌面赋予 Agent 任意 `cmd`/`powershell` 终端权限将直接绕过桌面隔离与最小权限原则。 | `deniedApps`（`src/native-runtime.ts:32`）与 `BlockedArgsExecutables`（`prototype/ChildSessionHost/AppBroker.cs:144-151`）硬禁止 `cmd.exe`/`powershell.exe`/`pwsh.exe`；仅允许结构化 `vmrun` 与受控 `allowLaunchArgs` 直传参数。 |
| `U6` | **UFO² 推测式多动作 LLM 批处理（Speculative Multi-Action Batching）**<br>UFO² §3.7 pp.9–10 Alg. 1, §6.6 pp.19–20 | 单回合预生成并连续执行多步动作会破坏 `C-4` 的单帧单次消费语义（`frame.used`）、逐次 `allowed-once` 审批以及每次输入后的状态核验。 | 通过 `execute()`（`src/native-runtime.ts:1166`, `src/native-runtime.ts:1179`）强制每个 `frameId` 至多派发一次有效动作；仅预派发 `InputRefused` 回滚 `frame.used = false`（`src/native-runtime.ts:1220-1223`）。 |
| `U7` | **UFO² OmniParser-v2（A100 GPU 上 YOLO-v8 + Florence-2）与 `UIAWrapper`**<br>UFO² §3.4 pp.7–8, §6.1 p.14, §6.3 p.17 | 插件必须在普通用户 CPU 上离线运行且受限于 120 ms 视觉候选预算（`visualCandidates.budgetMs`），不能捆绑 PyTorch/GPU 模型或伪造 UIA 语义标签。 | 采用纯 CPU 确定性颜色/边缘网格与图标启发式（`src/visual-targets.ts:31-156`, `src/visual-icons.ts:42-122`），标注 `shadowedBy`（重叠 `> 0.8`），固定 `controlType: 'region'` 与 `stable: true`。 |
| `U8` | **UFO² `HostAgent` 多应用全局规划器、黑板、RAG 知识库与 Everything-as-an-AppAgent 注册表**<br>UFO² §3.1–3.2 pp.4–6, §3.6 p.9, §5.3 p.13, §6.5 p.19 | 多应用任务规划属于 DSH 宿主控制面 LLM 会话的职责；在插件内嵌独立多应用规划器或 RAG 会绕过显式 `desktop_select_window` 授权边界。 | 维持显式 `desktop_select_window` 窗口绑定；`experimentalTasks` 默认关闭且严格限定单窗口作用域（`src/index.ts:49`, `src/native-tools.ts:496`）。 |
| `U9` | **UFO² Office COM / Python Puppeteer 装饰器与云端 `AgentOS-as-a-Service` + 内置 LLM 评测器**<br>UFO² §3.5 pp.8–9, §5.4 p.13, §5.6 pp.13–14, §6.4 pp.17–19 | 插件无云端编排服务，也不维护针对特定应用的 Python COM 自动化包装；执行与验收保持严格本地化且外部评估解耦。 | 使用通用 Win32 消息/UIA 原语（`src/native-runtime.ts:1350-1511`）与 `AppBroker` 定向 `vmrun` 桥接（`prototype/ChildSessionHost/AppBroker.cs:112-127`）。 |

---

## 4. Win32 Window-Family Model & Single-Source Routing (`C-2`, `C-6`, `C-8`)

### 4.1 Win32 句柄关系与定向 `ownerChain` 解析（`src/window-family.ts`）

`src/window-family.ts` 定义了四个 Win32 常量（`src/window-family.ts:3-6`）：
- `GA_ROOT = 2`：解析任意子控件 HWND 所属的顶层根窗口。
- `GA_ROOTOWNER = 3`：解析 Win32 沿 `WS_CHILD` 与 `Owner` 链回溯的根拥有者（仅在缺少显式 `GW_OWNER` 能力时作受控回退）。
- `GW_OWNER = 4`：逐跳向上查询顶层窗口的直接 Owner HWND。
- `GW_ENABLEDPOPUP = 6`：查询当前被模态禁用窗口所对应的活动启用弹窗 HWND。

#### 关键算法与防绕过设计
1. **句柄合法性守卫 `validHwnd`**（`src/window-family.ts:49-50`）：排除 `0n`、`0xffffn` 及 `0xffffffffffffffffn`。
2. **逐跳定向 `ownerChain` 与循环/跨 PID 防护（`resolveOwnership`，`src/window-family.ts:68-156`）**：
   - 先通过 `resolveEffectiveRoot`（`src/window-family.ts:52-60`）确定目标的顶层 `root`，要求 `rootInfo.pid === info.pid`（`src/window-family.ts:77`）。
   - 从 `root` 出发沿 `GW_OWNER` 向上遍历，**最多 16 跳**（`for (let hop = 0; hop < 16; hop++)`，`src/window-family.ts:94`），使用 `seen` 集合检测环路（`hitCycle`，`src/window-family.ts:90-131`），并在**每一跳**强制校验 `ownerInfo.pid === info.pid` 及 `ownerRootInfo.pid === info.pid`（`src/window-family.ts:105-119`）。
   - 该链条同时兼容不带 `WS_POPUP` 样式的 WinForms `FixedDialog`（此场景下 `GW_OWNER` 指向主窗而 `GA_ROOTOWNER` 可能仍指向自身）。
   - **不盲信 `GA_ROOTOWNER`**：仅当没有 `owner`/`getOwner` 能力且无跨 PID/环路中断时，才允许回退检查 `rawRootOwner`（`src/window-family.ts:136-153`），且仍对 `roInfo` 与 `roRootInfo` 执行同 PID 校验。
3. **四分类语义（`resolveWindowFamily`，`src/window-family.ts:158-219`）**：
   - `'main'`：目标即已绑定主根窗口 `boundRootHwnd`。
   - `'child-control'`：`root === boundRootHwnd`，或 `port.isChild(boundRootHwnd, hwnd) === true && root === boundRoot`（并兼容 VD-03 子框架绑定场景 `boundRootHwnd !== boundRoot`，`src/window-family.ts:186-195`）。
   - `'owned-popup'`：`validHwnd(rootOwner) && rootOwner !== root && ownership.ownerChain.includes(boundRootHwnd)`（`src/window-family.ts:198-203`）。定向归属保证了即便窗口 B 和窗口 A 同 PID 且 A 已被绑定，**只有 B 的所有者链上真正包含 A 时**才属于 A 的窗口族。
   - `'independent-toplevel'`：跨 PID、环路、`ownerChain` 不包含 `boundRootHwnd` 的同进程独立顶层窗口（例如 `SecondTopLevelForm`，`Owner = null`）。
4. **零“同 PID 即可”短路（`isWindowInFamily`，`src/window-family.ts:225-241`）**：
   - `node.pid !== boundPid` 直接返回 `false`（`src/window-family.ts:237`）。
   - `'main'` 与 `'child-control'` 始终返回 `true`。
   - `'owned-popup'` 仅在 `mode === 'family'` 时返回 `true`（`src/window-family.ts:239`）。
   - `'independent-toplevel'` 始终返回 `false`（`src/window-family.ts:240`）——哪怕 `pid === boundPid`，也**绝不隐式放行**。
5. **输入点窗口解析（`resolveFamilyInputRoot`，`src/window-family.ts:302-359`）**：
   - 在 `family` 模式下优先采集传递式 `GW_ENABLEDPOPUP` 链（`collectEnabledPopupChain`，`src/window-family.ts:283-300`）与 `familyTopLevels(boundRootHwnd)`（在 `boundWin` 启用且命中点落于其边界或客户区时不越过 Z 序边界），按坐标命中且 `enabled !== false` 的同族候选窗口定位实际投递根（`src/window-family.ts:315-346`）。
   - 若已绑定窗口被模态禁用（`boundWin.enabled === false`）且点击未命中其可用 Owned 弹窗，则抛出 `WindowFamilyRefused('目标窗口当前已被模态弹窗禁用', blocking)`（`src/window-family.ts:348-355`）。

### 4.2 三处调用方同源共享（`C-2`）

| 调用方 | 引用位置 | 共享函数 | 行为约束 |
|---|---|---|---|
| **后台键鼠/文本输入** (`src/background-input.ts`) | `src/background-input.ts:5-18` | `isWindowInFamily`, `isFamilyWindowEnabled`, `resolveFamilyInputRoot`, `collectEnabledPopupChain`, `validHwnd`, `WindowFamilyRefused` | `belongsToTarget`（`:54-56`）、`target`（`:63-77`）、`resolveFamilyFocus`（`:152-193`）、`replaceText`（`:262-288`）、`resolveClientHit`（`:289-315`）、`click`（`:316-367`）、`drag`（`:371-416`）均调用同源判定与启用校验；无同 PID 回退。 |
| **后台滚轮输入** (`src/background-scroll.ts`) | `src/background-scroll.ts:2-14` | `isWindowInFamily`, `isFamilyWindowEnabled`, `resolveFamilyInputRoot`, `validHwnd`, `WindowFamilyRefused` | `hitPath`（`:105-138`）起止双次采样均校验 `isWindowInFamily`、`isFamilyWindowEnabled` 与 `resolveFamilyInputRoot`（深度上限 32），再投递 `WM_MOUSEWHEEL` / `WM_MOUSEHWHEEL`。 |
| **PiP Worker 运行时** (`src/native-runtime.ts`, `src/native-worker.ts`, `src/windows-identity.ts`) | `src/native-runtime.ts:16`<br>`src/native-worker.ts:11, 36-39`<br>`src/windows-identity.ts:5-16, 195-233` | `isWindowInFamily`, `resolveWindowFamily`, `collectEnabledPopupChain`, `validHwnd`, `childWindowRoutingSchema` | `NativeRuntime` 的 `windowControl`（`:288-341`）、`resolveTargetHwnd`（`:597-645`）、`collectFamilyHwnds`（`:720-759`）与 `execute()`（`:1169-1175`）共享同一窗口族分类器。`src/native-worker.ts:36-39` 将同一 `routing` 传入 `NativeRuntime`、`WindowsBackgroundScroller` 与 `WindowsBackgroundInput`。 |

### 4.3 `childWindowRouting` 配置开关与 `select_window` 二次授权策略（`C-6`, `C-8`）

- **配置传播链**：`Config.childWindowRouting`（`src/index.ts:38, 53`，类型 `'family' | 'strict'`，默认 `'family'`）→ `VirtualDesktopController.childWindowRouting`（`src/controller.ts:66, 85`）→ `NativeSession` `enable` IPC 载荷（`src/native-session.ts:22, 111`）→ `native-worker.ts` `limitsSchema`（`src/native-worker.ts:17, 36-39`）→ `NativeRuntime.childWindowRouting`（`src/native-runtime.ts:65-67`）。
- **`strict` 模式一键回退 `1.0.0-rc.6`**：在 `strict` 模式下，`isWindowInFamily` 对所有 `'owned-popup'` 返回 `false`（`src/window-family.ts:239`），`resolveTargetHwnd` 直接返回 `bound.raw.windowId`（`src/native-runtime.ts:599`），`WindowsBackgroundInput.target` 在主窗口被禁用时立即拒绝（`src/background-input.ts:73-75`），完整恢复 `1.0.0-rc.6` 单 HWND 行为。
- **`select_window` 族内切换二次授权策略**：
  - `desktop_select_window({ windowId })` 保持 `{ windowId: uuid }`（`additionalProperties: false`）100% 向后兼容。
  - **`family` 模式（默认）**：调用 `desktop_select_window` 绑定主窗口 `M` 即绑定 `M` 的 Win32 窗口族。**属于该窗口族的 Owned 弹窗与子控件 HWND 无需再次调用 `desktop_select_window` 进行二次授权**即可定向捕获与投递输入；而**同进程非同族的独立顶层窗口**（`Owner = null`，如多文档主窗口或第二独立窗口）仍被拒绝，**必须显式调用 `desktop_select_window({ windowId })`**（必要时配合 `desktop_window_control({ action: "activate" })`）完成切换授权。
  - **`strict` 模式**：保留 `1.0.0-rc.6` 单 HWND 校验，任何非绑定根窗口的 Owned 弹窗均被预派发拒绝（`frameReusable: true, retryable: true`），必须显式调用 `desktop_select_window` 切换。

---

## 5. Safety Boundaries, Contract Freeze & Privacy (`C-3`, `C-4`, `C-5`, `R4`)

### 5.1 观察帧边界与子会话隔离（`C-3`）
- **`source: "desktop"` 观察帧永不直接授权输入**：`captureInternal` 生成的桌面帧固定设置 `windowId: null`（`src/native-runtime.ts:1045`）；`execute()` 在 `src/native-runtime.ts:1166` 硬要求 `frame.public.source === 'window'`，任何以桌面帧 `frameId` 发起的输入均被拒绝。
- **子会话失败绝不回退主桌面**：`WindowsChildIdentity.assertSession` 与 `assertPid`（`src/child-session-bridge.ts:73-101`）在每次发现、选窗、截图、窗口控制、剪贴板与动作执行前后均独立验证子会话隔离身份与 `Default` 桌面，桥接与工具层没有任何回退到 `windows-attended` 的分支。

### 5.2 契约冻结与 `execute()` 单入口（`C-4`）
- **单入口收敛**：`src/native-tools.ts:563-625` 中 `desktop_execute_action`、`desktop_click_target` 及 5 个已标 `[DEPRECATED]` 的旧别名全部通过统一的 `execute(...)` 辅助函数进入 `NativeRuntime.execute()`（`src/native-runtime.ts:1158-1244`）。
- **冻结语义完整保留**：
  - `operationId` 幂等去重与载荷哈希一致性校验（`src/native-runtime.ts:1160-1162`, `src/native-runtime.ts:1239-1240`）。
  - `frame.used` 单帧单次消费与 `dispatchGuard = { dispatched: false }`（`src/native-runtime.ts:1179-1180`）；预派发 `InputRefused` 准确回滚 `frame.used = false` 并返回 `frameReusable: true, retryable: true`（`src/native-runtime.ts:1219-1232`）。
  - `includeTree: false` 返回 `accessibility.status: "omitted"`、`treeTruncated: false`（`src/native-runtime.ts:918-926`）。
  - `releaseLease` 在 `clearSelection`（`src/native-runtime.ts:98-99`）及 `pause`/`stop`（`src/native-runtime.ts:1524`）时严格释放，并在 `resume` 时重新获取（`src/native-runtime.ts:1537`）。
  - `tests/contract-golden.test.ts` 与 `tests/golden/contract-snapshot.json` 冻结全部 27 工具 Schema、13 种响应定义及配置形状。

### 5.3 族内全覆盖隐私扫描与一致性约束（`C-5`, `R4`）
- **窗口族全扫描**：`collectFamilyHwnds`（`src/native-runtime.ts:720-759`）与 `scanBoundFamilyPrivacy`（`src/native-runtime.ts:760-815`）在捕获前/后、UIA/视觉复核以及 `desktop_clipboard({ op: "read" })` 前，对目标 HWND、绑定根 HWND、`GW_ENABLEDPOPUP` 及所有可见同族窗口逐一运行 `privacyScanner`。任一族内窗口（如 `DSH_VD_FIXTURE_DIALOG_PASSWORD=1` 的 Owned 弹窗）命中 `IsPassword`、标题黑名单或扫描失败，均通过 `maskScreenshot`（`src/privacy.ts:183-210`）整帧涂黑并拒绝输入。
- **分级脱敏不绕过**：`effectiveRedactionMode`（`src/native-tools.ts:75-79`）强制仅在核实 `danger-full-access` 会话中放行 `redactionMode: "none"`，否则 fail-closed 降级为 `"mask"`；`redactText`（`src/redaction.ts:7-18`）在所有模式下均遮蔽凭证，日志与 `desktop_export_diagnostics` 强制 `redactDiagnostics`（`"mask"`，`src/redaction.ts:21-23`）。
- **UIA / `bbox` / 视觉一致性（`R4`）**：
  - `projectTargetBounds`（`src/accessibility-targets.ts:8-26`）拒绝任何部分越界（`left < 0 || top < 0 || right > image.width || bottom > image.height`）或小于 2×2 px 的控件，确保所有 `suggestedTargets` 的 `bbox` 完全落在当前帧裁剪矩形内。
  - `src/privacy.ts:89-96` 使用 `GetAncestor(elemHwnd, 2)` 识别属于未捕获窗口的控件并写入 `uncapturedTargets`；`NativeRuntime` 通过 `isUncapturedTarget` 与 `filterUncapturedControls`（`src/native-runtime.ts:957-996`, `src/native-runtime.ts:1739-1865`）将其移出窗口级 `suggestedTargets` 与 UIA 树，并在 `accessibility.guidance` 标注 `ownedPopupTargets` 数量。
  - `extractVisualTargets`（`src/visual-targets.ts:14`, `src/visual-targets.ts:128`, `src/visual-targets.ts:149`）与 `suggestedTargetSchema`（`src/native-contract.ts:40`）强制所有视觉候选满足 `stable === true`。

---

## 6. Deterministic Test Fixture & C-7 Performance Benchmarks (`C-1`, `C-7`)

### 6.1 确定性四类窗口与故障注入载体（`tests/fixtures/DesktopFixture.cs`）
`tests/fixtures/DesktopFixture.cs` 在固定坐标/尺寸下确定性复现四类窗口与 `DSH_VD_FIXTURE_MODE` 故障模式（状态文件 `fixture-state.json` 以 UTF-8 无 BOM 写入，`tests/fixtures/DesktopFixture.cs:643`）：
1. **主窗口（Main Form）**：`DesktopFixture`，固定位于 `(250, 100)`、尺寸 `900×680`（`tests/fixtures/DesktopFixture.cs:150-153`）。
2. **Owned 弹窗（Owned Dialog）**：`OwnedDialogForm`，通过 `dialog.ShowDialog(this)` 创建并附加 `WS_POPUP`（`0x80000000`），固定位于 `(5, 100)`、尺寸 `240×220`（`tests/fixtures/DesktopFixture.cs:373-395`, `tests/fixtures/DesktopFixture.cs:648-673`），支持 `DSH_VD_FIXTURE_DIALOG_PASSWORD=1` 注入密码控件。
3. **同 PID 无 Owner 第二顶层窗口**：`SecondTopLevelForm`，在独立 STA 线程创建且 `Owner = null`，固定位于 `(5, 340)`、尺寸 `240×220`（`tests/fixtures/DesktopFixture.cs:425-456`, `tests/fixtures/DesktopFixture.cs:771-788`）。
4. **主窗内子控件窗口（Child HWND Panel）**：`childPanel`（`Panel`），拥有独立 HWND，固定位于主窗客户区 `(560, 225)`、尺寸 `270×115`（`tests/fixtures/DesktopFixture.cs:219-245`）。

`DSH_VD_FIXTURE_MODE`（`tests/fixtures/DesktopFixture.cs:111-118`, `tests/fixtures/DesktopFixture.cs:289-338`）支持 `normal`、`modal-blocking`、`resize`、`closing`、`multi-window` 模式。

### 6.2 C-7 性能基准实测数据（`artifacts/bench/latest.json`）

以下数据来自 `node scripts/bench.mjs` 在 `win32/x64`（Node `v24.22.1`，`13th Gen Intel(R) Core(TM) i7-13650HX`，`2026-11-27T01:34:50.277Z`）针对隔离 `dsh-desktop-fixture.exe`（`DSH_VD_FIXTURE_MODE=multi-window` + 打开 Owned 弹窗，5 次预热 + 30 次实测采样）的测量结果（`artifacts/bench/latest.json:357-390`）：

| 基准指标 | 样本数 | p50 (ms) | p95 (ms) | max (ms) | mean (ms) | C-7 预算上限 (ms) | 结论 |
|---|---:|---:|---:|---:|---:|---:|---|
| `preInputFamilyHitTest` | 30 | `0.209` | `0.324` | `0.338` | `0.229` | `50` | **PASS**（`withinBudget: true`，裕量 > 150×） |
| `getWindows` | 30 | `0.227` | `0.320` | `0.474` | `0.249` | `300` | **PASS**（`withinBudget: true`，裕量 > 900×） |

- **取舍说明（`tradeoff`）**：`null`（所有基准均远低于 C-7 预算上限，无需性能退让；`listWindows` 中的 per-call `processCache`（`src/native-runtime.ts:169-187`）与 `WindowsIdentity.familyPort` 中的 per-call `Map` 缓存（`src/windows-identity.ts:195-214`）避免了同进程多窗口的重复 Win32/内核查询开销）。
- **图像编码微基准参考**（`artifacts/bench/latest.json:13-355`，1600×900 合成图像 20 步）：`baseline`（1280px, Q75）`meanEncodingMs = 15.94 ms`、`meanBytes = 451795`、`estimatedImageTokensPerStep = 1105`；`economy`（640px, Q75）`meanEncodingMs = 5.62 ms`、`meanBytes = 69261`、`estimatedImageTokensPerStep = 425`。
