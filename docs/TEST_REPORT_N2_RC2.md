# 回归报告 · N2 视觉候选过滤标题文字

验证日期 2026-11-16（Asia/Shanghai）。以 rc.1 实机留存的 VMware Workstation Pro 17 首页 JPEG 为输入，在 Windows x64 上离线重跑同一个检测器。复跑不连接 Windows 子会话，也不发送输入。

## 改前

`evidence/b4/vmware-before-click.jpg` 的 SHA256 与 `evidence/b4/click.json` 所记录的点击前 SHA256 相同，为 `293fe15cc496bb880155dd1c8a36b8715b271d59df655a4abf5949489b238e4a`。使用原回执中的客户区和 UIA 候选，改前二进制解码与检测耗时 22.60 ms。检测器同时返回三张卡片和标题文字 `(540,167,256,28)`，标题置信度为 0.795。新回归因返回该区域而失败。见 `evidence/n2/before.log`。

合成场景包含三张卡片、一个矮区域和一个宽区域。候选上限为 3 时，改前两个误报挤掉了两张卡片。见 `evidence/n2/before-unit.log`。

## 改后

在评分和候选上限之前丢弃高度低于 `visualCandidates.minRegionHeightPx` 或宽高比大于 `visualCandidates.maxRegionAspectRatio` 的框。默认阈值分别为 32 个 JPEG 像素和 8。过滤保留剩余候选的置信度计算和排序。候选截断仍按过滤后的总数和检测时间预算判断。

同一张实机 JPEG 的检测器重跑返回三张卡片，`truncated:false`，耗时 22.89 ms。标题框消失。卡片边界和置信度与改前相同。这里的耗时包含 JPEG 解码和提取，不含绑定窗口采图和输入前复核。见 `evidence/n2/after.log`。

| 卡片 | bbox（x, y, w, h） | 最大单边误差 | 置信度 |
| --- | --- | --- | --- |
| Create a New Virtual Machine | 436, 219, 188, 172 | 2 px | 0.933 |
| Open a Virtual Machine | 636, 215, 192, 176 | 4 px | 0.939 |
| Connect to a Remote Server | 840, 219, 188, 172 | 1 px | 0.942 |

9 项定向测试通过，覆盖两条阈值独立调整、数量上限和原有预算、隐私、授权等断言。阈值依据矩形几何，无法识别文字内容。圆形图标仍需通过已授权区域交互并核对结果。见 `evidence/n2/after-tests.log`。

## 重跑

```powershell
node --import tsx tests/visual-text-filter.replay.mjs
node --import tsx --test tests/visual-targets.test.ts
```
