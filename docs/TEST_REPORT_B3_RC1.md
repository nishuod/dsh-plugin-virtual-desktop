# RC.1 verification of title bar input receipts

Verified on 2026-11-16 (Asia/Shanghai) with VMware Workstation 17 in an owned Windows child session.

## Before

The earlier receipt used the SDK image coordinate as `effectivePoint` and omitted the Win32 hit and input message. The same regression tests failed when looking for `HTMINBUTTON` and `HTMAXBUTTON` in the earlier runtime. See [before-receipt.log](../evidence/b3/before-receipt.log).

The real VMware run exposed a separate geometry issue. The accessibility proxy put the Minimize target at `{x:1193,y:7,width:27,height:27}` in the 1280-pixel JPEG. Its center mapped to SDK point `(1279.08,21.74)` and screen point `(1408,150)`. The target HWND returned `HTMAXBUTTON` for that screen point. The SDK delivered the click through its own mapping and the window minimized. The two routes had distinct evidence for the same request. The run stopped at the first discrepancy and released the child. See [before-live-mapping.json](../evidence/b3/before-live-mapping.json).

## Change

For recognized standard title bar controls in the child session, UIA still supplies the control name and identity. A bounded read-only `WM_NCHITTEST` scan supplies a conservative hit rectangle in the same physical screen coordinates as window bounds. The scan checks the owned top-level HWND and PID before and after sampling. It keeps only regions with the expected class at the sampled row and corners. This corrects the JPEG candidate even when the UIA proxy bounds are displaced. A DWM caption rectangle was empty for this VMware window, so the scan uses a bounded band derived from its UIA title bar controls. See [DWM observation](../evidence/b3/before-dwm.jsonl), [Win32 hit-test reference](https://learn.microsoft.com/en-us/windows/win32/inputdev/wm-nchittest), and [Windows UIA title bar proxy](https://raw.githubusercontent.com/dotnet/wpf/main/src/Microsoft.DotNet.Wpf/src/UIAutomation/UIAutomationClientSideProviders/MS/Internal/AutomationProxies/WindowsTitleBar.cs).

A minimize request uses the existing single-use frame, PID, epoch and window guards. The worker rechecks the chosen point with `WM_NCHITTEST` and sends the fixed `WM_SYSCOMMAND/SC_MINIMIZE` only when the HWND confirms `HTMINBUTTON`. A conflicting hit refuses input for a recognized Minimize target. Named Maximize or Close requests for recognized title bar controls are refused because their SDK delivery has no verified mapping on this surface. The frame continues to report the corresponding UIA candidates when their bounds are verified. General UIA controls and their existing approvals are preserved.

The receipt reports the image-mapping intermediate as `sourcePoint`, the coordinate used by the delivery route as `effectivePoint` with its coordinate space, and the physical hit point in both screen and window coordinates. In a minimize receipt, the physical `effectivePoint` is also packed into the system command's `lParam`. `GetWindowRect` and `WM_NCHITTEST` use the same Per Monitor V2 DPI context. The new DPI scope test reproduced the earlier mismatch and now passes. See [before-dpi-scope.log](../evidence/b3/before-dpi-scope.log).

## After

```powershell
node --import tsx --test tests/caption-evidence.test.ts tests/caption-coordinates.test.ts tests/background-input.test.ts tests/privacy.test.ts tests/release-observability.test.ts
node tests/caption-evidence.live.mjs --allow-owned-vmware
```

The focused suite passed 28 tests. It verifies exact signed `lParam` packing, different max/close classes, DPI context, a rejected changed hit with no fallback, uncertain dispatch without replay and existing privacy guards. Host and client typechecks passed. See [focused test log](../evidence/b3/after.log) and [typecheck log](../evidence/b3/typecheck.log).

The probe refused to run unless Windows reported no existing child session. It opened VMware in its own child, captured the currently visible Minimize bbox separately for each click, and restored the same HWND binding and PID before the next observation. A minimized-window failure after each click confirmed the resulting state. The rectangle changed on restore, so the probe used each latest frame’s bbox.

| Point on the latest bbox | JPEG point | Screen point sent | Hit point relative to the window | Class and delivery |
| --- | --- | --- | --- | --- |
| Center | (1138, 21) | (1335, 151) | (1207, 23) | `HTMINBUTTON`, `WM_SYSCOMMAND/SC_MINIMIZE` |
| Top left | (1149, 18) | (1347, 148) | (1219, 20) | `HTMINBUTTON`, `WM_SYSCOMMAND/SC_MINIMIZE` |
| Bottom right, inclusive image pixel | (1186, 23) | (1386, 153) | (1258, 25) | `HTMINBUTTON`, `WM_SYSCOMMAND/SC_MINIMIZE` |

All three clicks returned `delivered` with `postAction.reason=minimized`. Every consumed frame stayed rejected after restore. Final state was `stopped` with no Windows child association. The probe exercised the real child broker, UIA and native input receipts without sending a model request or exercising Harness's approval UI. See [live.json](../evidence/b3/live.json).
