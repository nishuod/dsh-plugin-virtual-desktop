# 1.0.0-rc.1 集成验收与剩余发布门禁

创建于 2026-11-14，更新于 2026-11-16。基线为 `0.5.0-preview.14`，当前为**未发布的 rc.1 候选包**。目录没有 Git 元数据。下表保留 11 月 15 日的验收结果，11 月 16 日的后续修复和发布进度见文末。

## 已验证结果

| 检查 | 结果与证据 |
| --- | --- |
| 构建与类型检查 | `npm run build` 通过；.NET Host 0 warnings / 0 errors；[构建日志](../evidence/rc1-build.log) |
| 完整自动化回归 | **221 passed / 0 failed / 0 skipped**；[完整日志](../evidence/rc1-final-tests.log)。包含原有授权、连接代次、PID、帧一次性消费、撤权、禁止主桌面回退等断言 |
| 独立依赖安装 | 新建OS临时目录，npm安装实际tarball和宿主测试依赖，禁用生命周期脚本；Sharp/Koffi/CUA加载成功、23个工具注册、诊断通道ready、桌面disabled。当前机器隔离依赖测试，不冒充干净Windows或registry已发布；[结果](../artifacts/install-smoke/latest.json) |
| 公共 API | 23 个桌面工具的注册 schema 已生成并通过 `--check`；[契约](PUBLIC-API.md)、[机器可读 schema](PUBLIC-API.schema.json)。CI/发布准备检查 schema 漂移 |
| 真 orphan 自愈 | 杀掉测试自身持有的 Host 后 association 仍存在，reset 清除；真实 stop→open **20/20**，无记录到的 EPIPE，最终 association=null；[详细报告](TEST_REPORT_SESSION_RECOVERY_RC1.md) |
| 恢复后通用应用 | 一次 open 得到 `ready`；按 `增加计数`/Button 名称点击后独立计数0→1，UIA 和截图变化；[最终实机证据](../evidence/rc1-recovery-application-final.json) |
| 外部应用就绪 | VMware ready且身份一致；Notepad因UIA截断needs_review；Calculator截图阶段DriverError.Tool；均清理至association=null。[实测报告](TEST_REPORT_EXTERNAL_APPS_RC1.md)，不把就绪检查计作动作eval |
| 20场景目录实跑 | **15通过、0失败、5跳过**；执行项通过率100%，覆盖率75%，runErrors为空。收紧故障断言后复跑一致；`--require-live`正确返回1，不满足完整发布门禁。[评测报告](TEST_REPORT_EVAL_RC1.md) |
| 密码隐私 | 实机检测 IsPassword 和根密码控件；最终生产策略输出**整帧全黑**、隐藏 UIA/targets 并禁止输入；空树/外部 PID 拒绝；[报告与前后图](TEST_REPORT_PRIVACY_RC1.md) |
| 诊断 ZIP | 使用真实 journal 导出后，独立 .NET ZipArchive 解包并解析 JSON，检查测试密码和用户名不在导出内容中；[验证](../evidence/rc1-diagnostics-verified.json)。这是可控失败记录测试，不是任意生产故障都可独立定位的证明 |
| 本地动作基准 | 1280上限20步均值2233.90ms、36876.60 JPEG bytes；640上限20步均值2164.39ms、22097.55 bytes；40步均核验计数/UIA/截图，最终无关联；[完整基准](TEST_REPORT_DESKTOP_BENCHMARK_RC1.md) |

基准包含本地执行、UIA复核、动作后隐私检查/截图/编码/落盘，不含人工审批、模型推理和网络延迟。字节量降低40.08%；单次顺序实验的时延差不构成普遍加速承诺。token列仅为明确标注的估算，不是模型账单或benchmark分数。

## 清单状态

| 项目 | 本次落地 | 仍未满足的完整出口 |
| --- | --- | --- |
| P0-1 分发 | rc.1版本、registry semver示例、包白名单、真实tar校验、SHA256、回退保留和tag流水线 | npm尚未发布，需包所有权/凭据、正式仓库和干净Windows安装验收；历史本机QA profile保留原配置，未将已安装环境切向不存在的registry包 |
| P0-2 自愈 | 幂等并发reset、active/orphan/unknown、无自指nextTool、终结stop、watchdog；实机20循环与恢复后open通过 | 仅清理当前插件能证明归属的会话；重启后丢失归属能力的历史orphan不能强制释放 |
| P0-3 通用适配 | 内部适配器注册表、通用 ready、UIA 候选和显式坐标回退。受控通用 exe 实测通过。11 月 16 日新增视觉候选，VMware 三张自绘卡片实机验证通过 | 新版 Notepad UIA 截断、Calculator 截图报错已复现。其它 DPI 和主题待验证。crop 是当前 JPEG 内的区域描述 |
| P0-4 隐私 | 密码扫描、配置矩形/标题、整帧保护、日志脱敏、公开数据流与威胁模型 | **选择性局部遮蔽未验收**：实测SDK位图映射不可靠，生产保守阻断敏感整帧；私密漏洞报告渠道需正式仓库启用并测试 |
| P1-5 可观测性 | 每Host滚动日志、最近最多5帧的本地诊断ZIP、状态和耗时面板、失败日志 | 完整生产事故包独立诊断流程仍需使用者验收；日志/ZIP保留与清理政策见PRIVACY |
| P1-6 成本延迟 | 原有crop/自适应编码配置、UIA文本输出、相同帧不重复发送、真实20+20步基准 | `changed`仅抑制相同整帧；未实现只传变化矩形；UIA模式仍在本地采图，不是零截图执行器 |
| P1-7 平台 | 非Windows/x64结构化错误、Windows11实机证据、支持矩阵 | Windows10明确列为待验证，未冒称已测 |
| P2-8 文档协作 | 英文README/quickstart、贡献指南、行为准则、issue/PR模板、Windows CI和独立发布workflow | 正式公开仓库、维护者私密报告入口、远端CI运行待配置 |
| P2-9 评测 | 20场景目录、证据校验runner、随仓库提供的显式启用fixture driver | 不能把skip计作通过；完整20项含外部应用/额外失败路径尚未完成，见下方最新评测报告 |
| P2-10 SDK | 内部注册表保持固定动作/命令边界 | 对外第三方SDK按原计划留在1.1，不导出任意路径/参数执行能力 |

最新独立场景执行结果在 [eval live report](TEST_REPORT_EVAL_RC1.md)，保留改前6过4失败、修复中7过3失败和十项全过的原始记录；扩展driver十五项全部通过，五项跳过。40次相同按钮的基准不是20项不同场景的eval，不混算覆盖率。

## 关键修正与证据边界

原通用ready只认VMware；修正后的通用ready同时要求稳定身份、正向图像、非截断UIA，SDK标记limited时还必须有独立原生UIA的命名交互目标和clear隐私状态。不能用“有窗口”代替ready。

密码遮蔽先后暴露空UIA树误判和两次共享错误坐标假设的测试误判。最终没有降低隐私要求来让测试通过，而是停止使用未证实的局部投影：遇到敏感区域整帧覆盖并禁止输入。合成测试仍保留局部像素保护断言，明确只证明已知映射的位图算法。这个策略牺牲敏感窗口的可操作性。

所有归属清理测试只持有并终止本轮创建的进程句柄；没有按名称扫描并终止其它Host，没有清理未知关联。授权失败、身份改变、目标歧义和不确定派发均不会自动重放。

后台标准EDIT的Enter/Backspace/Space补固定字符消息，Ctrl+A固定全选；随后输入保留现有选择范围，避免SDK再点击使替换退化为追加。新增焦点、身份、几何、非有限坐标和不确定派发的回归断言。发布workflow另修复了只有一行SHA256SUMS时PowerShell把首字符当整个hash的问题；单行/双行读取均已验证。

## 产物与复跑

执行 `npm run release:prepare` 会重新构建/测试、核对schema、打包并检查真实归档，再从该tarball进行独立依赖安装验证。最终目录为 `artifacts/releases/1.0.0-rc.1/`，包含新rc tarball、`SHA256SUMS`、`release.json` 和可获得的上一版回退包。**无可执行TS/C#源码、source map或evidence的保证只针对新rc tarball**；本地preview.14回退包按原字节保留，可能含旧调试内容，不能当作新的合规发布包。

普通CI不启动真实桌面输入。live probes使用显式开关和专属测试程序；完整eval发布门禁应使用 `--require-live`，让遗漏场景产生非零退出。此候选包没有执行发布，也没有在未测机器上宣称可安装。

## 发布验收（2026-11-16）

公开 registry 查询 `npm view dsh-plugin-virtual-desktop versions --json` 返回 `E404`，`npm whoami` 返回 `ENEEDAUTH`。因此 registry 版本和 registry tarball SHA256 暂无记录，`next`／`latest` 发布、从 registry 安装和干净 Windows 机器验收待完成。原始返回记录在 `evidence/rc1-npm-view.log` 与 `evidence/rc1-npm-auth.log`。

当前安装方式及命令见 [README](../README.md) 和 [安装文档](INSTALL.md)。本地候选包的实际 SHA256 写入 `artifacts/releases/1.0.0-rc.1/SHA256SUMS`，同机隔离安装的版本、SHA256 和诊断结果写入 `artifacts/install-smoke/latest.json`。隔离测试使用空依赖树，真实应用启动另由 Windows 专属子会话实测。

后续修复证据见 [B1 重置报告](TEST_REPORT_B1_RC1.md)、[B2 路径报告](TEST_REPORT_B2_RC1.md)、[B3 命中回执报告](TEST_REPORT_B3_RC1.md) 和 [B4 视觉候选报告](TEST_REPORT_B4_RC1.md)。
