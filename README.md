# dsh-plugin-virtual-desktop

English · [简体中文](README.zh-CN.md)

An auditable, model-independent Windows desktop execution layer for **DeepSeek Harness**. It opens a verified application in a Windows picture-in-picture (PiP) child session, shows the window through screenshots and UI Automation (UIA), and returns evidence and failure reasons for each authorized action.

Use the matching candidate tarball and SHA256SUMS, or [build from source](docs/RELEASING.md). [Known limitations](docs/KNOWN-LIMITATIONS.md) · [Child-window design](docs/CHILD-WINDOW-DESIGN.md)

## Install and verify

Use Windows 11 Pro x64 with Windows Child Sessions enabled, DeepSeek Harness `^0.3.0-rc.2 || 0.4.0-alpha.1`, Node.js `^24.22.1 || >=26.13.1`, and the .NET 8 Desktop Runtime x64. Windows 10 x64 remains a target with live acceptance pending. See the [platform matrix](docs/SUPPORTED-PLATFORMS.md) and [installation guide](docs/INSTALL.md).

1. Place `dsh-plugin-virtual-desktop-1.0.0-rc.9.tgz` and `SHA256SUMS` in the same folder. On a fresh installation, open Harness once to initialize its desktop profile. Quit Harness from the application menu, then run PowerShell in the download folder. Use the **Desktop-supplied CLI** for the reserved `desktop` profile. The standalone npm CLI requires Node.js `^24.22.3 || >=26.13.1`. For that CLI, use `--profile web` and launch `dsh web`.

   ```powershell
   $name = 'dsh-plugin-virtual-desktop-1.0.0-rc.9.tgz'
   $archive = (Resolve-Path -LiteralPath $name -ErrorAction Stop).Path
   $entry = Get-Content -LiteralPath 'SHA256SUMS' -ErrorAction Stop |
     Where-Object { $_ -match ('^[0-9a-f]{64}\s+' + [regex]::Escape($name) + '$') }
   $expected = $entry -split '\s+' | Select-Object -First 1
   if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256 -ErrorAction Stop).Hash -ne $expected) {
     throw 'Release checksum does not match SHA256SUMS.'
   }
   dsh plugin --profile desktop add $archive --ignore-scripts
   ```

2. Keep the built-in Computer Use provider off to avoid a provider conflict. Reopen Harness. In **Plugins**, enable `dsh-plugin-virtual-desktop`. Click **打开画中画预览** (Open PiP preview), select the Windows child session backend, and approve startup when prompted.

3. Call `desktop_get_diagnostics` and check `plugin.version`, `plugin.buildHash`, and `plugin.builtAt`. Then call `desktop_open_application` with `{"appId":"vmware-workstation"}` if VMware Workstation is installed, or pass the absolute `path` to an allowed application. After the window is ready and authorized, call `desktop_get_screenshot` for a fresh frame. See the [quickstart](docs/QUICKSTART.md) for one authorized click and its evidence.

Keep the tarball at the installed path while your profile uses it. Replace `desktop` in the CLI command if you use another profile. To roll back to a matching older Harness and plugin pair, quit Harness, verify your retained rc.8 tarball against its trusted checksum, and run the following from the folder containing it.

```powershell
$rollback = (Resolve-Path -LiteralPath 'dsh-plugin-virtual-desktop-1.0.0-rc.8.tgz' -ErrorAction Stop).Path
dsh plugin --profile desktop add $rollback --ignore-scripts
dsh plugin --profile desktop list dsh-plugin-virtual-desktop --depth 0
```

The list should show `dsh-plugin-virtual-desktop@1.0.0-rc.8`. Reopen Harness and authorize the window again.

## How to see the picture | 如何看到画面

Start a Windows child session and open the application you want to see. If you already have a ready application receipt, use that connection.

1. In Harness, click the persistent **打开画中画预览** (Open PiP preview) button in the lower right (showing `未连接 / 已连接·预览关闭 / 已连接·预览中`), or on Harness Desktop press **`Alt+Shift+V`** (search 「画中画」 in shortcuts). If the button is hidden behind another panel, collapse that panel first.
2. Once connected, open the local read-only preview window by either:
   - Approving the model's `desktop_open_preview({})` tool request in chat;
   - Clicking **显示预览窗口** in the lower-right dock or pressing **`Alt+Shift+P`** on Harness Desktop;
   - Clicking **打开画中画预览** inside the panel (the top summary card shows `connectionId`, `childSessionId`, `state`, bound window title/PID, `pipDisplay`, and `preview.mounted`).
3. If the application is not yet bound, select **目标窗口** and click **授权并绑定所选窗口**.

Opening or hiding the preview changes display only and never interrupts `desktop_get_screenshot`, binding, input, `restore`, or `reset`. If Harness restarts while preview was open, reconnecting automatically attempts to restore the preview under the same reconnect authorization. [Quickstart](docs/QUICKSTART.md)

## Capabilities

- **Observe and act.** Capture a window frame with UIA metadata, select a named control or a visual candidate, and inspect the resulting action receipt. Each frame authorizes at most one input. Use image mode for custom-drawn controls. UIA-only mode omits pixels and visual candidates.
- **Manage applications and sessions.** Open and restore verified windows, rebind after geometry changes, and recover from an orphan child session confirmed to belong to this plugin. VMware Workstation 17 has a dedicated adapter. Generic executables may require manual review. [Application support](docs/SUPPORTED-APPS.md)
- **Diagnose problems.** Inspect connection and build identity, turn failures into structured reasons, and export a local diagnostic ZIP. [Public API](docs/PUBLIC-API.md)

Harness controls which model receives screenshot pixels or UIA text. This data can leave the machine depending on the configured provider. A detected password field, privacy exclusion, or incomplete scan blocks the frame and input. Windows file permissions still govern the child session. Files saved to shared local paths can remain visible in the main session after PiP closes. [Privacy](docs/PRIVACY.md) · [Security](docs/SECURITY.md)

`desktop_start_task` is experimental and disabled by default. Application commands use a fixed executable and argument allowlist. The public API includes [tool schemas](docs/PUBLIC-API.schema.json) and [response schemas](docs/PUBLIC-API.responses.schema.json).

## Build and contribute

Build from source on Windows x64 with Node.js `^24.22.1 || >=26.13.1` and the .NET 8 SDK.

```powershell
npm ci --ignore-scripts
npm run build
npm test
npm run verify:package
npm run release:prepare
```

`npm test` runs automated tests including Windows fixture checks (`348/348` passing in `1.0.0-rc.9`). Real-desktop live acceptance for `rc.9` runs separately on an active Windows user desktop after installing the verified tarball. `npm run eval` defaults to catalog mode. [RC4 fixes report](docs/TEST_REPORT_RC4_FIXES.md) · [Known limitations](docs/KNOWN-LIMITATIONS.md) · [Evaluation guide](docs/EVALUATION.md) · [Contributing](docs/CONTRIBUTING.md) · [Release workflow](docs/RELEASING.md)

Released under the [MIT license](LICENSE). See [third-party notices](docs/THIRD_PARTY_NOTICES.md) for bundled dependencies.
