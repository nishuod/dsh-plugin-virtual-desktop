# 实机回归报告 · B4 自绘区域视觉候选

验证日期：2026-11-16（Asia/Shanghai）。环境：Windows x64、VMware Workstation Pro 17、Windows 子会话、1280×808 JPEG。测试仅在没有已有子会话关联时启动自有会话。文件对话框测试在打开窗口后结束，没有选择 VMX 文件或运行 VM 命令。

## 改前复现

在已授权的 VMware 首页抓取同一范围。初始 probe 记录 39 个无名按钮和 38 个 UIA 候选，三张首页卡片均没有候选。早期视觉提取超过 120 ms 预算，回执为 `elapsedMs:120.61,truncated:true,reason:"budget-exceeded"`。首次优化识别出三张卡片，但键盘焦点边框的压缩伪影使中间卡片上缘比可见边界高 12px。测试拒绝了这次点击并清除了子会话关联。

证据：`evidence/b4/capture.json`、`evidence/b4/vmware-home.jpg`、`evidence/b4/before-refinement.json`。

## 改后结果

在客户端区域对本地 JPEG 分格采样。采样保留低对比度色块和细边框，去除压缩伪影突出的窄行列。候选区域不经过 OCR 或模型。视觉验证还会在派发前重新读取同一窗口图像并复核隐私状态、授权和窗口身份。视觉分析或证明准备超时丢弃全部视觉候选，仍返回有效截图和 UIA 候选。若视觉区域被等价 UIA 区域覆盖，回执用 `shadowedBy` 指向 UIA ID 并禁止以该视觉 ID 派发。

实测视觉候选准备耗时 33.31 ms，`truncated:false`。将每条候选的四边与原图人工标注比对，全部小于 8px。下表名称来自图像人工核对，API 候选的 `name` 均为空。

| 卡片 | 本帧 ID | bbox（x, y, w, h） | 最大单边误差 | confidence |
| --- | --- | --- | --- | --- |
| Create a New Virtual Machine | `visual-2` | 436, 219, 188, 172 | 2px | 0.933 |
| Open a Virtual Machine | `visual-1` | 636, 215, 192, 176 | 4px | 0.939 |
| Connect to a Remote Server | `visual-3` | 840, 219, 188, 172 | 1px | 0.942 |

通过真实 Cordis 工具投影调用 `desktop_click_target`，只提交本帧 `target.id`。验证脚本为单次点击提供图像路由和一次批准的测试替身，底层派发和窗口核验在真实 Windows 子会话中执行。工具返回 `outcome:delivered`、`evidence.channel:visual`、`targetId:visual-1`，并核实 UIA 和 JPEG 有变化。

- 点击前 JPEG SHA256 `293fe15cc496bb880155dd1c8a36b8715b271d59df655a4abf5949489b238e4a`。
- 点击后 JPEG SHA256 `80910c21ab898c4f88a5cd86b7a8eb64962238fe3c30b753e0595d635a403503`。
- 变化区域 `{x:638,y:216,width:190,height:176}`。此范围属于原绑定窗口截图。新出现的同 PID `#32770` 窗口标题是「打开」，由窗口列表独立确认。
- 停止后 `WTSGetChildSessionId` 无关联。

同一张真实 JPEG 离线设置 1 ms 预算时，检测在解码完成后返回 `targets:[],truncated:true,reason:"budget-exceeded"`。实际耗时 6.43 ms，因为已开始的本地 JPEG 解码不可在 1 ms 中断。证据在 `evidence/b4/budget.json`。

证据：`evidence/b4/click.json`、`evidence/b4/vmware-before-click.jpg`、`evidence/b4/vmware-after-click.jpg`。

## 重跑

```powershell
node --import tsx --test tests/visual-targets.test.ts
node tests/visual-candidates.live.mjs --allow-owned-vmware --open-file-dialog
```

8 项定向测试覆盖暗色 JPEG、稀疏边框、预算、候选上限、UIA 去重、精确 ID、单帧一次性、隐私复核、客户端几何缺失及纯 UIA 工具投影。实机脚本使用已审核的 `evidence/b4/vmware-home.jpg` 验证首页卡片内容。窗口尺寸或卡片像素不同会在输入前退出。视觉候选是矩形区域提议，可能包括装饰区域。单个场景的边界误差适用于本次窗口比例和主题。
