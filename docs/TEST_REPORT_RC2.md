# 1.0.0-rc.2 跟进验收

日期：2026-11-16。基线为实际安装的 `1.0.0-rc.1` 归档 `dsh-plugin-virtual-desktop-1.0.0-rc.1-075c35d79862.tgz`。此前实测结果和通用发布门禁见 [rc.1 集成报告](TEST_REPORT_RC1_20261114.md)。

| 检查 | 证据 |
| --- | --- |
| N1 恢复回执 | VMware 子会话 10 次均返回已核实外框，后续截图核对通过。慢窗口模拟返回不含几何的 pending 回执。[最小化与恢复验收](TEST_REPORT_N1_RESTORE_RC2.md) |
| N2 视觉候选文本过滤 | 同一张实机 JPEG 的标题误报消失，三张卡片最大边界误差为 2、4、1 px，置信度均高于 0.93，检测耗时 22.89 ms。[同图回放和阈值回归](TEST_REPORT_N2_RC2.md) |
| N3 产物版本 | 改前两个归档内都为 `1.0.0-rc.1`，SHA256 分别以 `7fce0fd8fb8b` 和 `075c35d79862` 开头。原始字节核对见 `evidence/n3-rc1-before.json`。这次使清单、锁文件和归档名统一为 `1.0.0-rc.2`，以版本识别运行候选包 |

执行 `npm run release:prepare` 构建和测试，并从实际归档核对版本、检查 SHA256 和完成隔离依赖安装。候选产物目录为 `artifacts/releases/1.0.0-rc.2/`，包含归档、`SHA256SUMS`、`release.json` 和经复核的本地 rc.1 回退包。运行中的候选版本可按 [README](../README.md) 通过 Harness profile 的已安装包列表核对。

npm 的候选 dist-tag 发布及 registry 干净 profile 冒烟仍是 v1.0 的出口条件。此候选从本地 tarball 安装。视觉候选识别矩形区域，圆形图标仍需在已授权帧中按区域点击并核对结果。
