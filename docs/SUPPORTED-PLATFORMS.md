# Supported platforms & backends

## Platform matrix

| Platform | Execution support | Evidence |
| --- | --- | --- |
| Windows 11 Pro x64 (25H2) | Supported target | Live PiP verification across rc.1–rc.6 + rc.7 deterministic 4-window/fault-injection fixture, window-family routing (`childWindowRouting`), golden contract & C-7 benchmark verification; clean-machine installation pending |
| Windows 10 x64 | Target platform, acceptance pending | No Windows 10 live evidence in this checkout; do not represent it as tested |
| Windows ARM64 / x86 | Unsupported | Structured `unsupported-platform` result |
| macOS / Linux | Unsupported | Structured `unsupported-platform` result; no fallback executor |

Required: DeepSeek Harness `^0.3.0-rc.2 || 0.4.0-alpha.1`, Node `^24.22.1 || >=26.13.1` for the plugin, .NET 8 Desktop Runtime x64 and Windows Child Sessions. The standalone Harness CLI requires Node `^24.22.3 || >=26.13.1`. Building requires the .NET 8 SDK. PiP remains subject to Windows edition and policy support; remote sessions are not a sandbox from the user's files.

## Backend capability & authorization matrix (REQ-11)

`desktop_get_diagnostics` reports two backend identifiers: `windows-child-session` (default, production isolated backend) and `windows-attended` (panel-only non-isolated local debug mode). When no session is active, `desktop.activeBackend` is `null` and live capture capabilities report `false`.

| Capability / Policy | `windows-child-session` (Default · Recommended) | `windows-attended` (Panel-only Debug Mode) |
| --- | --- | --- |
| **Session isolation (`isolated`)** | `true` — dedicated Windows RDP Child Session; never steals host focus or cursor | `false` — observes the user's live main Windows desktop; foreground actions move real cursor/focus |
| **How it can be started** | Chat tools (`desktop_open_child_session` / `desktop_open_application`) OR Harness panel | **Harness panel manual opt-in only** (explicit checkbox). Chat tools never start or fall back to `windows-attended` |
| **Authorization model** | Follows Harness session policy (`danger-full-access` + `never` auto-grants; otherwise per-action approval) | Strictly `ask-each-action` manual approval; foreground delivery requires explicit opt-in checkbox in panel |
| **Window-family routing (`childWindowRouting`, `1.0.0-rc.7`)** | Supported (`"family"` default / `"strict"` `1.0.0-rc.6` parity). `desktop_select_window` binds the Win32 window family: owned popups & child HWNDs route without a second `select_window`, whereas independent same-PID top-level windows require explicit `select_window` | Single bound window only (`strict`-equivalent local debug mode; no owned-popup family routing) |
| **Window capture (`source="window"`)** | Supported (background, family-wide privacy-scanned) | Supported (single bound window, privacy-scanned) |
| **Desktop capture (`source="desktop"`)** | Supported (observational only, scans up to 16 visible child-session windows) | Blocked (`desktop-privacy-boundary` whole-frame block by design) |
| **Clipboard (`desktop_clipboard`)** | Supported (`capabilities.clipboard: true`; child-session plain text only, privacy-gated read, 2 MiB write cap, no host clipboard redirect) | Unsupported (`capabilities.clipboard: false`) |
| **Window control (`desktop_window_control`)** | Supported (`activate` / `close` / `dismiss_dialog` inside child session) | Unsupported (refused with `no-session`) |
| **Child launch & VMware commands** | Supported (`desktop_launch_in_child_session`, optional `args[]` when `allowLaunchArgs: true`; `desktop_vm_command`) | Unsupported |
| **Read-only PiP preview window** | Supported (`desktop_open_preview` / `Alt+Shift+P` / `previewAutoRestored`) | Not applicable (already on host desktop) |
| **Intended use** | All normal agent tasks and unattended automation | Local single-window debugging by an operator in the panel only |

See [installation](INSTALL.md), [known limitations](KNOWN-LIMITATIONS.md), [child-window design](CHILD-WINDOW-DESIGN.md), [rc.1 session evidence](TEST_REPORT_SESSION_RECOVERY_RC1.md) and [historical live evidence](TEST_REPORT_PREVIEW13_20261111.md). A healthy diagnostic worker is not proof that a desktop target is connected, authorized or ready.
