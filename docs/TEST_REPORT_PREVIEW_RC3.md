# 1.0.0-rc.3 预览闭环、重启恢复与发布收尾验证报告

编写日期：2026-11-24  
基线：`dsh-plugin-virtual-desktop@1.0.0-rc.2`（`buildHash: 4810b5b4d9c6`，`builtAt: 2026-11-24T04:11:04.517Z`）  
候选版本：`dsh-plugin-virtual-desktop@1.0.0-rc.3`（最终归档 SHA256、`buildHash` 与隔离安装回执以 `artifacts/releases/1.0.0-rc.3/release.json`、`SHA256SUMS` 及 `artifacts/install-smoke/latest.json` 为准）

---

## 1. 运行与验证环境

| 项目 | 实测值 |
|---|---|
| 操作系统 | Windows 11 Pro 25H2（`10.0.26200`，UBR `8457`，`x64`） |
| Node / .NET | Node `v24.22.1`，.NET SDK `8.0.420` |
| 系统 DPI 与显示器 | `120`（125%），1 台显示器（`1920×1080`） |
| 代理命令桌面 | `exebox-*`（隔离沙箱桌面，`isRealUserDesktop: false`） |
| 当前宿主在线状态 | 实机演练时刻检测到用户已开启 DeepSeek Harness（Session 1）并持有活动中的 Windows 子会话（Session 13，`ChildSessionHost.exe` PID 31628）；遵循不中断用户活动会话原则，未强制结束或覆盖其正在运行的进程 |

---

## 2. 改前 / 改后构建与自动化测试

| 项 | 改前（rc.2 / Stage 1 基线） | 改后（1.0.0-rc.3） | 证据日志 |
|---|---|---|---|
| `npm run build` | 通过（0 警告 0 错误） | **通过**（Typert + C# + esbuild + `tsc host/client` 均 0 警告 0 错误） | [`evidence/rc3/release-prepare.log`](../evidence/rc3/release-prepare.log) |
| `node scripts/export-public-api.mjs --check` | 23 工具 Schema / 9 回执记录 | **通过**（**24 工具 Schema / 10 回执记录**，新增 `desktop_open_preview` 与 `OpenPreview`） | [`evidence/rc3/release-prepare.log`](../evidence/rc3/release-prepare.log) |
| `npm test` | `261 / 261` | **`270 / 270` 通过，0 失败**（+9 项覆盖 R1 / R2 / R3 / R5 / R6） | 改前：[`evidence/rc3/before-npm-test.log`](../evidence/rc3/before-npm-test.log)<br>改后：[`evidence/rc3/after-npm-test.log`](../evidence/rc3/after-npm-test.log) |
| `npm run release:prepare` + `verify:install` | `1.0.0-rc.2` | **通过**（`1.0.0-rc.3`，0 源码/map，隔离安装加载 `sharp`/`koffi`/`@trycua/cua-driver` 并核验 24 工具与 `desktop_get_diagnostics`） | [`artifacts/releases/1.0.0-rc.3/release.json`](../artifacts/releases/1.0.0-rc.3/release.json)<br>[`artifacts/install-smoke/latest.json`](../artifacts/install-smoke/latest.json) |

---

## 3. 分项实现与验收状态（R1–R6）

| 需求项 | 代码完成 | 自动测试 | 受控环境实机 | 真实桌面实机 | 已安装/发布 |
|---|---|---|---|---|---|
| **R1** 预览入口可达、状态角标、快捷键、面板总览 | 完成 | 通过（`preview-status.test.ts`） | 未跑 GUI（待退出当前 Harness 后复测） | 未做（需在真实 Harness GUI 缩至 `1024×700` 验证） | 归档已备好；因 Harness 正运行中暂未覆盖 profile |
| **R2** `desktop_open_preview` 工具（授权 / 幂等 / `nextToolArgs`） | 完成 | 通过（`connection-tools.test.ts` 5 子项 + `preview-rc3.test.ts`） | 未完成（被用户活动 Session 13 互斥安全拦截，见第 4 节） | 未做 | 归档已备好 |
| **R3** `preview.mounted=true` 端到端（`false→true→false` + 10 连截图） | 完成（`tests/preview-rc3.live.mjs`） | 通过（`preview-rc3.test.ts` 控制器全流程 10 连截图） | 未完成（被用户活动 Session 13 互斥安全拦截；见 `evidence/rc3/controlled-live-run.log`） | 未做（需在真实 `Default` 桌面执行） | 不适用 |
| **R4** `1.0.0-rc.3` 版本唯一、文档、npm checklist | 完成 | 通过（`release:prepare` + `verify:install` 全绿） | 通过（隔离安装探针 `1.0.0-rc.3` + 24 工具通过） | 待真实 profile 升级后核对 `plugin.version`/`buildHash` | npm **未发布**（`npm whoami` 返回 `ENEEDAUTH`，`npm view` 返回 `E404`） |
| **R5** `session-lost` 重启恢复演练 | 完成（`tests/preview-rc3.live.mjs`） | 通过（`session-history.test.ts` + `preview-rc3.test.ts` 三段回执） | 未完成（被用户活动 Session 13 互斥安全拦截） | 未做（需在真实 Harness 重启复测） | 不适用 |
| **R6** 预览状态记忆与重连自动恢复 | 完成 | 通过（`session-history.test.ts` + `preview-rc3.test.ts` 成功/失败两路） | 未完成（被用户活动 Session 13 互斥安全拦截） | 未做 | 归档已备好 |

---

## 4. 关键改动要点

### R1：入口可达与状态透明
- [`src/preview-status.ts`](../src/preview-status.ts)：统一 `previewHint` 为：
  `预览未打开：点击 Harness 右下角「打开画中画预览」（快捷键 Alt+Shift+V）后在面板内开启，也可批准调用 desktop_open_preview；若该按钮不可见，请先收起遮挡它的面板`；与 [`README.md`](../README.md)、[`README.zh-CN.md`](../README.zh-CN.md)、[`QUICKSTART.md`](../QUICKSTART.md)、[`docs/QUICKSTART.md`](QUICKSTART.md) 保持完全一致。
- [`src/client/index.tsx`](../src/client/index.tsx)：将原无 `zIndex` 的右下角裸按钮升级为高优先级常驻停靠栏 `OverlayDock`（`position: fixed; right: 16; bottom: 16; zIndex: 9999; maxWidth: calc(100vw - 32px)`）：
  - 实时显示三态会话角标：`未连接` / `已连接·预览关闭`（琥珀高亮边框）/ `已连接·预览中`（绿色）；
  - 已连接时直接提供「显示预览窗口 / 隐藏预览窗口」一键切换按钮与紧凑「停止桌面输入」按钮；
  - 接入 Harness `shortcuts` 服务（若不存在则降级 `window keydown`）：注册 `Alt+Shift+V`（打开/关闭面板，命令检索别名含 `画中画`、`画中画预览`、`虚拟桌面`、`pip`）与 `Alt+Shift+P`（直接切换预览窗口）。
- [`src/client/NativePanel.tsx`](../src/client/NativePanel.tsx)：顶部新增「会话与预览状态总览」展示 `state`、`connectionId`、`childSessionId`、绑定窗口（标题/应用/`PID`）、`pipDisplay` 与 `preview.mounted`；修复 `canShowPreview` 限制，使子会话进入 `observing` 后无需等待绑定窗口即可直接打开预览。

### R2：新增工具 `desktop_open_preview({ operationId? })`
- [`src/controller.ts`](../src/controller.ts) 与 [`src/native-tools.ts`](../src/native-tools.ts)：
  - 未连接子会话时直接拒绝（不触发审批），返回 `{ reason: "no-session", mounted: false, nextTool: "desktop_open_child_session", hint }`；
  - 已连接时复用与其它工具一致的 `childAuthorization`（非完全权限且从不询问时触发一次批准；拒绝或无权返回 `{ reason: "denied", mounted: false, nextTool: "desktop_get_diagnostics", hint }`）；
  - 仅挂载既有 `connectionId` 的本地只读预览窗口（`SW_SHOWNOACTIVATE`，不新建会话、不切换绑定、不推进 epoch、不抢占焦点）；已挂载时幂等返回 `{ mounted: true, already: true, hwnd, rect, preview, nextTool }`；无法挂载或未通过 Win32 实测核验时诚实返回 `{ reason: "panel-unavailable", mounted: false, hint }`，绝不伪造成功；
  - `desktop_open_child_session` 与 `desktop_open_application` 在 `preview.mounted=false` 时，于 `preview` 及顶层回执给出 `nextTool: "desktop_open_preview"` 与 `nextToolArgs: {}`。

### R6：预览偏好记忆与重连自动恢复
- [`src/session-history.ts`](../src/session-history.ts)、[`src/native-session.ts`](../src/native-session.ts)、[`src/controller.ts`](../src/controller.ts)：
  - 仅持久化非权限性的 `previewPreferred?: boolean` 显示偏好（不保存任何 `epoch` / `window` / `pid` / 凭据 / 帧）；
  - 在预览处于打开状态下重启 Harness（进入 `session-lost`）后，下次经同一会话授权重连子会话时自动尝试恢复预览：成功返回 `preview.mounted: true` 与 `previewAutoRestored: true`；失败返回 `previewAutoRestored: false`、`previewRestoreReason`、`previewRestoreHint`，不阻塞重连与截图，也不静默覆盖用户偏好。

### R4：版本唯一化与 npm 发布检查
- 同步递增 `package.json`、`package-lock.json`、`docs/examples/desktop-profile/package.json`、`CHANGELOG.md`、`docs/CHANGELOG.md`、`docs/PUBLIC-API.md`、`docs/RELEASING.md` 至 **`1.0.0-rc.3`**。
- [`docs/PUBLIC-API.md`](PUBLIC-API.md) 明确记录 `buildHash` 的定位作用以及 `1.0.0-rc.2` 过渡期说明，规定自 `1.0.0-rc.3` 起包内版本、归档名与 tag 严格一一对应。
- [`docs/RELEASING.md`](RELEASING.md) 补齐 `npm whoami`、`npm publish <tarball> --access public --tag rc --ignore-scripts` 与 `npm view dsh-plugin-virtual-desktop dist-tags` 发布清单。
- **本轮 npm 发布实测记录（只读核查）**：
  - `npm whoami --registry=https://registry.npmjs.org/` → `ENEEDAUTH`（退出码 `1`，本机未登录 npm 发布账号）；
  - `npm view dsh-plugin-virtual-desktop dist-tags --registry=https://registry.npmjs.org/` → `E404`（退出码 `1`，尚未发布）；
  - 因此本轮**未执行 `npm publish`**。

---

## 5. R3 / R5 实机演练阻塞原因与复现命令

### 5.1 受控环境实机尝试记录
执行 `node tests/preview-rc3.live.mjs --run-owned-test evidence/rc3/controlled-live-run` 后（日志见 [`evidence/rc3/controlled-live-run.log`](../evidence/rc3/controlled-live-run.log)）：
- R2 `no-session` 实测通过（返回 `reason: "no-session"`, `nextTool: "desktop_open_child_session"`, `mounted: false`）；
- 下一步 `desktop_open_child_session` 触发安全互斥拦截：`A Harness Child Session viewer is already running; reuse its owning connection.`（`finalChildSessionId: 13`）。
- 核查只读进程列表证实用户当前已打开 DeepSeek Harness 并保持活动中的子会话 13；本测试未终止用户会话，符合安全约束。

### 5.2 退出当前 Harness 后在真实 `Default` 桌面执行 R3 + R5 + R6 闭环验收

1. **退出当前正在运行的 DeepSeek Harness**（确认 `qwinsta` 中已无残留子会话）。
2. **安装本轮 `1.0.0-rc.3` 候选包到本机 `desktop` profile**：
   ```powershell
   & 'D:\deepseek\resources\runtime\cli\bin\dsh.cmd' plugin --profile desktop add '<release-directory>\dsh-plugin-virtual-desktop-1.0.0-rc.3.tgz'
   ```
3. **在真实 `Default` 桌面运行 R2 + R3 + R5 + R6 全流程实机脚本**（记录 `false→true→false` 三段回执、10 连截图、宿主预览内容比对、`session-lost` 重启前/后/恢复后三段回执及 R6 自动恢复预览）：
   ```powershell
   Set-Location '<project-directory>'
   node tests/preview-rc3.live.mjs --run-owned-test evidence/rc3/real-desktop-run
   ```
4. **打开 DeepSeek Harness GUI 人工验收 R1 + R2 + R5 + R6**：
   - 核对 `desktop_get_diagnostics` 返回 `plugin.version: "1.0.0-rc.3"` 及与 `release.json` 一致的 `buildHash`；
   - 将窗口缩至 `1024×700`，确认右下角「打开画中画预览」按钮与状态角标仍可见且可点击，并测试 `Alt+Shift+V` / `Alt+Shift+P`；
   - 在对话中让模型先连子会话再调用 `desktop_open_preview({})`，批准后确认弹出 `Harness — 画中画预览` 实时画面且 `preview.mounted: true`；
   - 在预览打开状态下重启 Harness，重启后首次调用 `desktop_get_task_status` 确认 `status: "session-lost"`，再重连验证 R6 自动恢复预览。
