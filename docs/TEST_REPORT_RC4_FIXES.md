# `dsh-plugin-virtual-desktop` `1.0.0-rc.4` 问题清单修复与验证报告

日期：2026-11-24  
对应问题清单：`VD-01` ～ `VD-25`（基于 `1.0.0-rc.3` 实机测试反馈）

## 1. 修复总览（逐项映射 `VD-01` ～ `VD-25`）

### P0 · 阻断流程问题（全部修复）

| 编号 | 原问题 | 处置状态 | 代码改动与实现要点 |
| --- | --- | --- | --- |
| **VD-01** | 预派发拒绝也消耗当前帧 | **已修复** | `src/native-runtime.ts` 引入 `dispatchGuard`，仅在实际派发 OS/SDK 输入或 `unknown` 不确定结果时保持 `frame.used = true`；预派发 `InputRefused` 释放 `frame.used = false`，允许修正参数后直接复用当前有效帧。重复相同 `operationId` 仍幂等返回缓存回执且永不重放。 |
| **VD-02** | 弹窗既不可见也不可操作（`desktopCapture:false`，无置顶/关闭） | **已修复** | ① 在已核实子会话开放 `source="desktop"` 观察截屏（`src/native-runtime.ts`、`src/child-session-bridge.ts`、`src/native-session.ts`、`src/desktop-guidance.ts`、`src/privacy.ts`）：扫描所有可见子会话窗口，若存在 `deniedApps`、`windowTitleBlacklist`、`IsPassword` 或扫描未完成仍整帧阻断，且桌面帧绝不直接授权输入；② 新增 `desktop_window_control({ action: "activate" \| "close" \| "dismiss_dialog", windowId?, operationId? })`（`src/windows-identity.ts`、`src/native-runtime.ts`、`src/native-tools.ts`）；③ `listWindows()` 补充发现被 SDK 省略的可见附属弹窗。 |
| **VD-03** | 同进程第二个顶层窗口双向拒绝 | **已修复** | ① `src/background-input.ts` 分离 `IsWindowEnabled` 检测与 `window.root` 校验：允许同 PID 已授权子框架/浮动窗口定向投递，且当目标窗口被同进程模态弹窗禁用时明确报告阻塞弹窗 HWND 并指引调用 `desktop_window_control(action="dismiss_dialog"\|"activate")`（配合 `VD-01` 不消耗当帧）；② `NativeRuntime.select()` 在隔离的子会话内自动调用 `activateWindow()` 将焦点同步至新绑定窗口，消除同进程 A↔B 切换焦点僵局。 |
| **VD-04** | 通用适配器把任何有标题窗口判为 `main`，误报 `instance_conflict` | **已修复** | `src/windows-identity.ts` 与 `src/native-runtime.ts` 采集窗口 `hasOwner`、`isToolWindow`、`enabled`、`zOrder`；`src/application-adapters.ts` 与 `src/application-lifecycle.ts` 将 owned 弹窗、工具窗及 Recovery/Updater/Splash/提示/关于等窗口单列为 `popup`，并对多 `main` 候选按归属、面积（>= 2 倍主窗）、exe 名匹配及 z 序择优；真正等价多主窗时列出候选 ID 与尺寸便于 `desktop_select_window`。 |
| **VD-05** | 冲突标记永不失效，只能重置整条 PiP 连接 | **已修复** | `src/application-lifecycle.ts` 记录冲突时观察到的窗口与 PID，当目标窗口列表清空、冲突窗口关闭/仅剩唯一主窗、错误窗关闭或超时应用随后出现时自动清除 `uncertain` 标记；同时新增 `desktop_open_application({ clearConflict: true })` 显式清除参数，并在 `stop` / `resetChildSession` 时自动清理。 |

### P1 · 状态一致性与能力缺口

| 编号 | 原问题 | 处置状态 | 代码改动与实现要点 |
| --- | --- | --- | --- |
| **VD-06** | UIA 树挂出 owned 弹窗按钮，窗口位图缺失 | **已修复** | `src/privacy.ts` 扫描脚本对 `IsPassword` 仍遍历全子树（不降低隐私保护），对交互候选 `$targets` 通过 `GetAncestor(hwnd, GA_ROOT)` 排除归属不同顶层 HWND 的附属弹窗控件并计数 `ownedPopupTargets`；`src/native-runtime.ts` 在 `accessibility.guidance` 明确提示改用 `source="desktop"` 或 `desktop_window_control`。 |
| **VD-07** | 树给 `[id=66646]`，候选给 `uia-0`，传前者无纠正提示 | **已修复** | `src/native-runtime.ts` 自动建立 SDK 元素 ID（`66646` / `id=66646` / `[id=66646]`）到 `uia-N` 的别名映射；未命中时返回 `did you mean: uia-N (...)` 纠正建议，且预派发拒绝不消耗当帧。 |
| **VD-08** | 预览静默掉线无原因、无通知 | **已修复** | `src/windows-preview.ts` 将双重 `EnumWindows` 回调改为直接 O(1) `IsWindow`+`GetAncestor`+`GetWindowThreadProcessId` 校验并返回精确 `PreviewUnmountReason`（`hidden`/`minimized`/`cloaked`/`window-missing`/`owner-mismatch` 等）；`src/controller.ts` 跟踪意外掉线次数 `droppedCount` 并写入 `journal`（`preview-dropped`），在 `preview` 回执中透出 `reason` 与 `droppedCount`。 |
| **VD-09** | `task_status` 与 `diagnostics` 预览状态不一致 | **已修复** | 两处工具统一通过 O(1) 无回调竞争的 `service.previewStatus(desktop.connectionId)` 获取实时状态并保持结构完全一致。 |
| **VD-10** | 死窗口不回收（`get_windows=[]` 但 `state.window` 仍指向已退出 PID） | **已修复** | `src/native-runtime.ts` 新增 `reconcileDeadSelection()` 与 `statusSnapshot()`：在 `listWindows()` 与 `status` 发现已绑定进程或 HWND 退出时自动清空 `state.window`、回退 `status="observing"` 并递增 `epoch`（不影响存活的最小化窗口）。 |
| **VD-11** | `needs_review` 偷偷暂停连接且无恢复指引 | **已修复** | ① `src/application-adapters.ts` 修复大 UIA 树（>12000 字符截断）在隐私清晰且存在具名控件时误判 `needs_review` 的问题；② 真正触发 `needs_review` 暂停时明确返回 `paused: true` 与 `nextTool: "desktop_resume_task"` 及操作说明；`desktopGuidance` 在 `paused` 状态下也指向 `desktop_resume_task`。 |
| **VD-12** | 子会话输入能力过窄（无右键/中键/拖拽/水平滚动） | **已修复** | 扩展 `src/child-delivery.ts`、`src/child-key.ts`、`src/background-input.ts`、`src/background-scroll.ts`、`src/native-runtime.ts` 及 `src/client/NativePanel.tsx`：子会话支持左/右/中键单击与双击、拖拽（`drag`）、四向滚动（含 `WM_MOUSEHWHEEL`）、清空（`clear`）及扩展安全按键集（`Delete`/`Insert`/`F1`–`F12`/`Ctrl+Shift+字母`/`Shift+导航键`）；仍严禁 `Alt+F4`/`Alt+Tab`/真实鼠标移动及主桌面回退。 |
| **VD-13** | 无剪贴板 | **按安全边界保留** | 为防止主桌面凭据/口令经剪贴板外泄，继续保持 `clipboard: false` 与 `RedirectClipboard = false`；路径/SQL/长文本请使用 `desktop_type_text` / `desktop_execute_action`（支持最长 2000 字符 Unicode 定向写入）。详见 `docs/KNOWN-LIMITATIONS.md`。 |
| **VD-14** | 无等待原语 | **已修复** | 新增只读工具 `desktop_wait({ mode: "window" \| "idle", timeoutMs?, pollMs?, titleContains?, appContains?, windowClass?, pid? })`，支持轮询等待目标窗口出现或已绑定窗口画面稳定（上限 30s）。 |
| **VD-15** | 启动不接受命令行参数 | **按安全边界保留** | 为防止任意 shell/参数注入，启动工具继续只接受受核验的绝对 `.exe` 路径或白名单 `appId`；详见 `docs/KNOWN-LIMITATIONS.md`。 |

### P2 · 载荷、API 与工程卫生

| 编号 | 原问题 | 处置状态 | 代码改动与实现要点 |
| --- | --- | --- | --- |
| **VD-16** | 单次截图载荷过重（4–6k tokens） | **已修复** | `desktop_get_screenshot` 新增可选 `includeTree`、`maxTreeChars(0..12000)`、`includeTargets`（省略返回字段但不影响内部帧靶点解析）；动作工具新增 `compactAfter: true` 省去动作后冗长 UIA 树。 |
| **VD-17** | 动作工具面重叠 | **已收敛引导（向后兼容）** | 在工具描述与 `docs/PUBLIC-API.md` 中明确 `desktop_click_target` 与 `desktop_execute_action` 为推荐主工具，其余单动作工具标注为兼容便捷别名并保留全部签名不破坏既有调用方。 |
| **VD-18** | `operationId` 强制且需手造 UUID | **已修复** | 全部动作工具（`desktop_execute_action`、`desktop_click_target`、`desktop_click`、`desktop_type_text`、`desktop_press_key`、`desktop_scroll`、`desktop_move_mouse`、`desktop_window_control`、`desktop_vm_command`）的 `operationId` 均改为可选并基于 `callId` 确定性自动生成，显式传入时保持严格幂等去重。 |
| **VD-19** | 诊断路径将 `C:\Users\<name>\` 脱敏 | **按安全边界保留** | 诊断文本/日志保持脱敏以防泄露账户名，操作型文件句柄（`filePath`、`nextToolArgs.file_path`）继续保留真实路径；详见 `docs/KNOWN-LIMITATIONS.md`。 |
| **VD-20** | 双击后界面变化导致回执退化为 `unknown` | **已修复** | `src/background-input.ts` 在 `WM_*BUTTONDBLCLK` 成功投递后容忍尾随 `WM_*BUTTONUP` 前的子控件布局/重建变化，不再误判 `unknown`；`src/native-runtime.ts` 在动作后截图遇瞬时 `resized` 时自动等待 150ms 重试一次。 |
| **VD-21** | `lib/diagnostics.js` 为 0 字节；worker `.d.ts` stub | **已修复 / 已说明** | `src/diagnostics.ts` 导出 `DIAGNOSTIC_CONTRACT_VERSION = 1`，消除 0 字节 `lib/diagnostics.js`；副作用入口的 11 字节 `.d.ts` 行为记录于 `docs/KNOWN-LIMITATIONS.md`。 |
| **VD-22** | 发布包无 source map | **按安全边界保留** | `scripts/verify-package.mjs` 禁止发布包携带 `.map`/源码以防泄露本地构建路径；本地排障可通过源码仓 `npm run build` 调试。详见 `docs/KNOWN-LIMITATIONS.md`。 |
| **VD-23** | `diagnosticChannel` 长期报 `nativeDesktop:false` 与 `desktop` 自相矛盾 | **已修复** | 在保留向后兼容字段的同时，为 `diagnosticChannel` 新增 `role: "ipc-health-only"` 与明确中文 `note`，并在 `desktop_get_diagnostics` 描述中强调 `desktop` 为权威桌面后端状态。 |
| **VD-24** | 双份 Harness profile 安装存在版本漂移风险 | **已说明（不越权修改用户 profile）** | 未擅自改动用户其他 Harness profile；在 `docs/KNOWN-LIMITATIONS.md` 说明如何通过 `desktop_get_diagnostics().plugin.{version,buildHash,builtAt}` 核对各 profile 版本。 |
| **VD-25** | 缺少 `KNOWN-LIMITATIONS.md` 且 README 停在 rc.2 | **已修复** | 新增 `docs/KNOWN-LIMITATIONS.md` 与本报告，更新 `README.md`、`README.zh-CN.md`、`CHANGELOG.md`、`docs/CHANGELOG.md`、`docs/PUBLIC-API.md`、`docs/RELEASING.md` 至 `1.0.0-rc.4`。 |

## 2. 自动化验证证据

- 基线测试日志：`evidence/rc4/baseline-test.log`（`270 / 270` 通过）
- 修复后全量测试日志：`evidence/rc4/after-test.log`（`276 / 276` 通过，含新增 `tests/vd-rc4-fixes.test.ts` 6 组综合回归测试）
- 公开 Schema 校验：`node scripts/export-public-api.mjs --check`（26 个 `desktop_*` 工具 Schema、12 组回执 Schema、视觉配置 Schema 全部一致）
- 打包与隔离安装烟测：`npm run release:prepare` + `npm run verify:install`（详见 `artifacts/releases/1.0.0-rc.4/release.json` 与 `artifacts/install-smoke/latest.json`）

## 3. 诚实状态汇总表

| 维度 | 状态 | 详细说明 |
| --- | --- | --- |
| **代码完成** | **已完成** | `VD-01`～`VD-25` 中 20 项问题已完成代码修复与文档沉淀；5 项涉及安全红线或外部 profile 管理（`VD-13`/`VD-15`/`VD-19`/`VD-22`/`VD-24`）按设计边界保留并写入 `docs/KNOWN-LIMITATIONS.md`。 |
| **自动测试** | **已通过** | `npm run build` 0 警告 0 错误；`npm test` `276 / 276` 通过；`export-public-api --check`（26 工具 / 12 回执）通过；`verify:package` 与 `verify:install` 通过。 |
| **受控环境实机** | **待执行** | 本轮未在当前可能运行用户 Harness 实例的会话中强行抢占 `ChildSessionHost` 互斥锁。 |
| **真实桌面实机** | **待执行** | 需将 `1.0.0-rc.4` `.tgz` 安装到 DeepSeek Harness `desktop` profile 后，在真实 Windows `Default` 桌面执行端到端业务回归（弹窗桌面截屏、同进程双窗切换、双击打开数据表等）。 |
| **已安装或已发布** | **已打包待安装 / 未发布 npm** | 本地发布归档位于 `artifacts/releases/1.0.0-rc.4/dsh-plugin-virtual-desktop-1.0.0-rc.4.tgz`（含 `SHA256SUMS` 与 `rc.3` 回退包）；尚未覆写用户运行中的 Harness profile，且因未登录 npm 尚未执行 `npm publish`。 |
