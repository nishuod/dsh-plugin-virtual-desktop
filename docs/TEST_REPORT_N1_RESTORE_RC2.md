# 实机回归报告 · N1 窗口恢复回执

验证环境为 Windows x64、VMware Workstation Pro 17 和 Windows 子会话。实机脚本通过实际 Cordis 工具注册执行，并为每次已选定的测试操作提供一次授权的测试替身。实机过程不发模型请求。

## 改前复现

用户在 `1.0.0-rc.1` 构建 `075c35d79862` 的真实聊天回执中看到 `status:"enabled"`、`window:{x:-32000,y:-32000,width:129,height:28}` 和「目标窗口已恢复并重新绑定」。紧随其后的截图自动重绑，返回了新几何。该记录来自用户提供的回执。

定向回归用两个独立采样值重现了这个窗口：首次 `IsIconic` 返回 false，而紧随其后的 `GetWindowRect` 仍为哨兵矩形。未修复代码直接接受了矩形，测试报出 `Missing expected exception`。模拟一直处于最小化的窗口时，旧代码超时抛出 `fixture still iconic` 错误。改前日志为 `evidence/n1-restore-before.log`。

## 改后结果

2026-11-16 19:11–19:12（北京时间）的受控实机回归连续完成 **10/10** 次最小化及恢复。每次最小化都由 Win32 确认为 `HTMINBUTTON`，投递 `WM_SYSCOMMAND/SC_MINIMIZE`，且动作后原窗口不可截图。

- 十条恢复回执均为 `state:"restored", verified:true`，外框均为 `{x:128,y:128,width:1359,height:859}`。测得的单次工具用时为 60.36–72.35 ms。
- 十张后续 JPEG 均为 1280×808，`visualCandidates.clientArea` 均为 `{x:0,y:28,width:1280,height:780}`。原图 1357×857 加上四周各一像素的 SDK 内缩，与恢复回执外框尺寸一致。随后的状态回执也与恢复回执的外框完全一致。第 2–10 轮最小化的独立 Win32 命中回执均给出原点 `(128,128)`。
- 每一轮在取得新帧之前和之后重试旧帧，均被拒绝。十次截图保持相同窗口 ID 和 PID，最终状态为 `stopped`，Windows 子会话关联为空。

慢窗口分支通过模拟验证。窗口超过 1500 ms 仍最小化时，公开回执只有 `{state:"restoring",retryAfterMs:200,nextTool:"desktop_get_screenshot"}`。旧帧无法输入。模拟窗口随后恢复并改变位置时，新的截图仍返回自动重绑的 `notice`。定向回归 **74/74** 通过，包含撤权时拒绝延迟回执和旧许可等原有断言。

实机回执见 `evidence/n1/live.json`，构建日志见 `evidence/rc2-n1-live-build.log`，慢窗口和撤权用例见 `evidence/n1-restore-after.log`。

## 重跑实机验收

```powershell
npm run build
node tests/restore-window.live.mjs --allow-owned-vmware
```

脚本复制已构建的 Host、桥接器和执行器，记录运行文件的 SHA256，并拒绝采用已有 Windows 子会话。它只打开并操作本轮拥有的 VMware 窗口，测试结束后重置此会话。

恢复后的 `window` 是物理屏幕窗口外框，而 `visualCandidates.clientArea` 是当前 JPEG 内的客户区。脚本反算 JPEG 客户区到原始截图坐标并检查其边界。尺寸比对计入 SDK 的单像素内缩，并允许 Win32 外框与 DWM 可见外框之间的隐藏边框。脚本还核对同次恢复后的状态外框，并用下一轮 Win32 命中回执独立复核屏幕原点及边框偏移。这些检查不把截图客户区当作窗口物理外框。
