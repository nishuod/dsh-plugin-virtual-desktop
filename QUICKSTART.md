# Quickstart | 快速入门

This demo assumes installation and Windows prerequisites are complete. Use a dedicated harmless test application.

## How to see the picture | 如何看到画面

1. **Open the panel / 打开面板。** In Harness, click **打开画中画预览** (Open PiP preview) in the lower right (persistent badge shows `未连接` / `已连接·预览关闭` / `已连接·预览中`), or press **`Alt+Shift+V`** / search **「画中画」** in shortcuts. If the button is covered by another panel, collapse or close that panel first. If there is no session yet, choose the Windows child session backend, approve observation, and click **打开子会话并发现窗口**, or start it from chat with `desktop_open_child_session({})` / `desktop_open_application`.
2. **Show the live preview / 显示实时预览。** Once a child session is connected, you can open the preview in three ways:
   - Approve the model's `desktop_open_preview({})` request directly in chat;
   - Click **显示预览窗口** right next to **打开画中画预览** in the lower right (or press **`Alt+Shift+P`**);
   - Inside the panel, inspect **会话与预览状态总览** (`connectionId`, `childSessionId`, `state`, bound window, `pipDisplay`, `preview.mounted`) and click **打开画中画预览**.
3. **Select and bind / 选择并绑定窗口。** Choose **目标窗口** (Target window) and click **授权并绑定所选窗口** if not already bound by `desktop_open_application`. Opening or hiding the preview changes display only. 预览只影响显示，不影响任务。

If a receipt includes `preview.mounted:false`, approve `desktop_open_preview({})` or click Harness 右下角「打开画中画预览」（快捷键 `Alt+Shift+V`）. If the viewer stays hidden, follow `preview.hint` and check `desktop_get_diagnostics`. An owned orphan identified in diagnostics can be released with `desktop_reset_child_session` before reconnecting.

### 简体中文

1. 点击 Harness 右下角常驻入口「打开画中画预览」（带 `未连接 / 已连接·预览关闭 / 已连接·预览中` 状态角标），或按快捷键 **`Alt+Shift+V`**（命令面板可搜「画中画」）；若按钮被其他面板遮挡，先收起遮挡面板。如果还没有会话，选择 Windows 子会话、勾选同意并点击「打开子会话并发现窗口」，或在对话中调用 `desktop_open_child_session` / `desktop_open_application`。
2. 子会话建立后，无需等待绑定窗口即可通过三种方式打开本地只读预览窗口：
   - 在对话中批准模型调用 `desktop_open_preview({})`；
   - 直接点击右下角「显示预览窗口」或按 **`Alt+Shift+P`**；
   - 进入面板查看顶部的「会话与预览状态总览」（`connectionId`、`childSessionId`、`state`、绑定窗口、`pipDisplay`、`preview.mounted`），点击「打开画中画预览」。
3. 若尚未绑定目标应用，在面板选择「目标窗口」并点击「授权并绑定所选窗口」。关闭预览只影响显示，不影响任务或截图。

预览关闭时，调用 `desktop_get_screenshot` 或使用面板内的「窗口截图」查看已绑定目标。验收操作时，对照动作回执、UIA 和新截图。收到 `session-lost` 后，按回执提示重新打开子会话、重新打开应用并重新截图；若重启前预览处于打开状态，重连后会在同一授权下自动尝试恢复预览。

## Verify an action with screenshots | 用截图验收

1. With a verified window bound, call `desktop_get_screenshot`, including when the native preview is closed. Inspect its image and record its `id`, `epoch`, `windowId`, geometry, UIA, and privacy status. Screenshot pixels can be sent to the configured model. [Privacy](PRIVACY.md)
2. Choose a harmless named button in the fresh evidence. Use the named target or check the coordinates on that exact frame before granting one input. [Public API](docs/PUBLIC-API.md)
3. Inspect the action receipt and a fresh image. Verify the intended UIA and relevant pixels changed. A delivered event or changed image hash alone cannot establish the intended application behavior. Stop or revoke when done.

Controlled fixture before/after verification frames (captured inside the Windows child session):

![Controlled fixture before click](docs/images/fixture-screenshot-before.png)

![Controlled fixture after authorized clicks](docs/images/fixture-screenshot-after.png)

If Harness reports `session-lost` after a restart, call `desktop_open_child_session`, reopen the application, and get a fresh observation. Wait for explicit evidence after uncertain input. Autonomous `desktop_start_task` is experimental and disabled by default.

