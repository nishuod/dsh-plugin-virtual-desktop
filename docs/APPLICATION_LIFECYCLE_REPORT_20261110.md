# 应用启动与接管验收 — 2026-11-10

版本：0.5.0-preview.9。实现依据：PIP_APPLICATION_LIFECYCLE_PLAN.md。

## 实现

- 原生 AppBroker 在 Windows 子会话原登录环境启动程序；Node worker 不再直接创建目标 GUI 应用。
- desktop_open_application({appId:"vmware-workstation"}) 从注册表解析路径，一次请求建立 PiP、启动、等待稳定主窗口、校验进程路径及子会话、绑定、核验截图和 VMware 菜单。
- 面板的「在 PiP 打开并绑定应用」使用同一生命周期服务。
- 完全权限与 never-ask 的启动、窗口绑定和直接输入使用实时会话授权；有限权限无隐式放行。连接或授权变化拒绝后续动作。
- 相同操作 ID 不重放；同一路径的不确定启动在当前连接阻止换 ID 自动重试。窗口错误、通用窗口需要人工检查与正常主框架分开处理。

## 自动化验证

npm run build 编译 C#、Host、Client 和 Remote 协议通过。npm test 共 115 项通过，含新生命周期、真实 Cordis 工具适配、重复请求、授权拒绝、撤销、取消、错误窗口、超时、输入权限与连接变更测试。

## 本机实测

证据目录相对仓库根 outputs/dsh-child-session-preview：

- vmware-native-20261110-143430：原生入口已显示 VMware Workstation Pro 17 正常主界面，人工查看保存截图确认；这轮只有链路测试，不能替代任务验收。
- vmware-lifecycle-20261110-193844：统一工具在既有 PiP 中返回 ready，核验 VMUIFrame、响应、菜单、有效截图及绑定。
- vmware-cold-20261110-194325：从未连接状态，单次 desktop_open_application appId 调用建立子会话、启动、绑定并返回 ready。进程确在子会话；没有启动任何 VM。
- native-broker-minimized-20261110-194413：原生入口启动受控 WinForms fixture，聊天在 Full Access + never-ask 绑定，面板再绑定并重连。外层 PiP 最小化后，截图与窗口身份保持；实际点击计数从 0 到 1、文本读回 PiP native broker QA、滚动位移 360 像素。每步核验主桌面焦点与鼠标坐标不变，预览仍为最小化，聊天没有产生批准请求。测试 finally 关闭自有子会话。

较早 vmware-cold-20261110-194159 因测试遗留“打开后 window 为 null”断言失败，实际已经完成自动绑定；修正断言后保留失败记录并重跑，未篡改旧报告。早期空会话断言的额外窗口是子会话登录自启动的豆包；没有擅自修改用户启动项。真正零普通窗口的启动前提由受控单元测试覆盖，实机使用新建子会话但不保证无自启动应用。

## 适用边界与未验证项

- 上述实机使用真实插件、执行器、Windows 会话与 Cordis ToolRuntime，权限服务由测试夹具显式提供。尚未让真实 DSH GUI 中的模型自主完成一次完整应用任务；不得将测试权限服务等同于用户当前 GUI 会话的权限。
- VMware 验证了正常主界面的启动、绑定和截图，未验证打开/启动 VM，也未改动 VMware 配置。最小化真实输入验证对象为受控 fixture，不代表 VMware 所有控件均支持后台操作。
- 目前自动 ready 适配仅含 VMware 主窗口。其他 exe 可启动，但返回 needs_review，由用户在面板核对并授权。单实例转发、启动器立即退出可能返回 unknown，没有自动切换另一路径重启。
- 面板多步任务保持逐步人工确认。完全权限免逐次审批适用于直接桌面输入工具；需要支持图像输入的模型才能使用截图和输入工具。
- 待后续扩展：可查询的异步启动进度、更丰富的应用目录、应用特定错误截图、真实 GUI 模型端到端验收。当前同步生命周期有界等待并明确返回结果。

## 部署后检查

已通过 DSH CLI 安装到 desktop profile，版本 0.5.0-preview.9，60 个已安装 lib 文件的 SHA-256 与构建目录一致。原 preview.8 包与更新前 profile/插件备份保留。

installed-electron-20261110-194921：使用 DSH 自带 Electron 44.7.0 / Node 24.21.0 加载已安装包，经单次 appId 请求建立 PiP、启动 VMware、绑定与截图，返回 ready 并清理会话。测试夹具提供与宿主同版本的共享 SDK 模块和明确权限服务，没有修改用户 profile 依赖来补测试。

首次独立加载失败于缺少 Host 提供的 @deepseek-ai/dsh-tools，尚未进入插件处理；补充测试夹具的共享模块解析后通过。此记录不代表真实 GUI 中 LLM 的自主规划验收。

