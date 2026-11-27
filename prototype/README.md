# Windows 子会话验证原型

这个原型用 Windows Remote Desktop ActiveX 在本机开画中画子会话。它用现有的 Harness Windows 执行器操作专用测试窗口。宿主同时采样主会话光标、焦点和另一个测试窗口的状态。

需要启用了 Child Sessions 的 Windows、.NET 8 Desktop Runtime。构建需要 .NET 8 SDK。输入测试还需要 Node 24、项目依赖、已构建的 `lib/native-client.js` 和已编译的 `tests/fixtures/dsh-desktop-fixture.exe`。

以下命令在插件根目录运行。

```powershell
dotnet build .\prototype\ChildSessionHost\ChildSessionHost.csproj -c Release
.\prototype\Invoke-ChildSessionProbe.ps1 -Evidence D:\test\pip-connection
.\prototype\Invoke-ChildSessionProbe.ps1 -Evidence D:\test\pip-input -RunInput -TemporaryStartup -Delivery mixed
```

每次运行使用新的证据目录。单独的连接测试会连接、确认子会话 ID 并关闭窗口。输入测试开始时，先在画中画内点击测试窗口的空白输入框。主桌面出现第二个测试窗口后，将它切到前台。监测启动后保持鼠标静止和窗口焦点，测试会自动完成。前台焦点被切走、采样间隔过长或会话身份变化都会使验证失败。

`-Delivery mixed` 对点击和输入使用后台投递，对滚动使用子会话前台投递。也可以用 `foreground` 或 `background` 单独复测对应的投递路径。

`-RunInput` 默认尝试用 Task Scheduler 的交互式任务在指定子会话启动探针。`-TemporaryStartup` 改用一个临时的当前用户启动快捷方式。它只会为本轮已验证的子会话启动探针，完成启动后即删除。运行器拒绝在已有子会话时启动。结束时它关闭自己的预览器，并尝试注销本次验证到的子会话。

- `prototype-result.json` 汇总连接、操作验证和清理状态。
- `viewer-connected.json` 记录连接时 Windows 父、子会话 ID。
- `session-probe.json` 记录执行器、测试窗口所属会话、动作及独立读取的测试状态。前后截图只含子会话测试窗口。
- `host-observation.json` 记录主会话采样结果和采样间隔。它能验证采样点上的焦点、光标和专用测试窗口状态。

正式插件中的会话路由、权限面板和重连行为需要单独验收。
