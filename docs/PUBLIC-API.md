# Public API — 1.0.0-rc.7

This release candidate defines the intended v1 API targeting DeepSeek Harness `^0.2.2-rc.5`. Generate [tool arguments](PUBLIC-API.schema.json), [response records](PUBLIC-API.responses.schema.json) and [configuration](PUBLIC-API.config.schema.json) with `node scripts/export-public-api.mjs` after building. CI checks schema drift. Tools reject unknown input fields. Application-adapter registration remains internal until the 1.1 SDK release. See [KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md) for security boundaries and caveats.

## Tools and inputs

| Tool | Inputs | Result |
| --- | --- | --- |
| `desktop_get_diagnostics` | `{}` | `diagnosticChannel` (`role:"ipc-health-only"`), `platform`, `desktop` (authoritative live backend state), `pipProfile` (`clipboard:true`), `preview`, `childSessionHistory`, `childStartPermission`, `nextTool`, `guidance`, `completionPolicy`, optional `plugin` |
| `desktop_open_application` | Exactly one of `appId:"vmware-workstation"`, absolute local `.exe` `path`; optional UUID `operationId`, optional `clearConflict` | Application receipt below |
| `desktop_open_child_session` | `{}` | Child connection, discovered windows and `preview`; window binding and input remain separately authorized |
| `desktop_open_preview` | Optional UUID `operationId` | Mounts the local read-only preview window for the active child connection under the same session authorization; idempotent (`already:true` when mounted); structured errors `no-session` / `denied` / `panel-unavailable` |
| `desktop_clipboard` | `op:"read"\|"write"`, `text` (required for `write`, <= 2 MiB plain text), optional UUID `operationId` | Child-session-only isolated plain-text clipboard access. `read` passes a full child-session privacy scan before reading (`outcome:"refused"` if password/blacklist triggers, reading nothing). Never touches host clipboard. |
| `desktop_window_control` | `action:"activate"\|"close"\|"dismiss_dialog"`, optional UUID `windowId`, optional UUID `operationId` | Child-session-only controlled window activation, graceful `WM_CLOSE`, or automatic owned-dialog dismissal (`outcome:"activated"\|"closed"\|"close-requested"\|"no-dialog"`) |
| `desktop_wait` | `mode:"window"\|"idle"`, optional `timeoutMs` (500–30000), `pollMs` (200–2000), `titleContains`, `appContains`, `windowClass`, `pid` | Read-only wait receipt (`matched`/`stable`, `elapsedMs`, `polls`, optional `window`) |
| `desktop_reset_child_session` | Optional UUID `operationId` | Reset receipt with `operationId,state,releasedPids` and stopped runtime state |
| `desktop_launch_in_child_session` | `path`, optional `args:string[]` (only when config `allowLaunchArgs:true`, direct argv, no shell metacharacters, <=512/item, <=2048 total), optional UUID `operationId` | `operationId,path,pid,outcome,message`, optional `args` |
| `desktop_get_windows` | optional `includeDiagnostics` | Window array (with optional `hasOwner,isToolWindow,enabled,zOrder` traits and supplemented owned popups), or `{windows,windowDiscovery}` |
| `desktop_select_window` | UUID `windowId` (`additionalProperties: false`, 100% legacy-compatible) | Runtime state; binds the target window (`strict`) or its Win32 window family (`family`, default). In child session, brings bound window to front inside the isolated session |
| `desktop_restore_window` | UUID `connectionId,windowId`, integer `epoch,pid` | Verified restored window or a pending result with screenshot retry guidance |
| `desktop_get_task_status` | `{}` | Runtime state plus `childInputPermission`, `task`, `preview` and `childSessionHistory`. A lost connection adds recovery guidance. |
| `desktop_get_screenshot` | optional `source:window\|desktop`, `crop:{x,y,width,height}`, `mode:image\|uia\|changed`, `includeTree`, `maxTreeChars`, `includeTargets` | Frame metadata and admitted image, or text-only UIA/unchanged observation. `source:"desktop"` returns `windowId:null`; `includeTree:false` returns `accessibility.status:"omitted"`. |
| `desktop_execute_action` | **[Canonical]** UUID `frameId`, positive `epoch`, optional UUID `operationId`, `delivery:background\|foreground`, optional `compactAfter`, discriminated `action` | Action receipt (`frameReusable`, `retryable`) and fresh observation when available. Pre-dispatch `refused` returns `frameReusable:true, retryable:true`; `delivered`/`unknown` returns `frameReusable:false`. |
| `desktop_click_target` | **[Canonical]** UUID `frameId`, positive `epoch`, optional UUID `operationId`, `target:{id?,name?,controlType?,allowCoordinateFallback?}`, optional `fallback:{x,y}`, optional `compactAfter` | UIA-first action receipt (also accepts `[id=NNNN]` aliases and returns `did you mean` hints on miss). Visual proposals require exact `visual-*` IDs. |
| `desktop_click` | **[DEPRECATED — use `desktop_execute_action`]** `frameId,epoch,x,y`; optional `operationId,button,count,delivery,compactAfter` | Action receipt with `deprecated:true, replacement:"desktop_execute_action"` (hidden when `includeDeprecatedTools:false`) |
| `desktop_type_text` | **[DEPRECATED — use `desktop_execute_action`]** `frameId,epoch,x,y,text`; optional `operationId,delivery,compactAfter` | Action receipt with `deprecated:true, replacement:"desktop_execute_action"` |
| `desktop_press_key` | **[DEPRECATED — use `desktop_execute_action`]** `frameId,epoch,x,y,key`; optional `operationId,modifiers,delivery,compactAfter` | Action receipt with `deprecated:true, replacement:"desktop_execute_action"` |
| `desktop_scroll` | **[DEPRECATED — use `desktop_execute_action`]** `frameId,epoch,x,y,direction`; optional `operationId,amount,delivery,compactAfter` | Action receipt with `deprecated:true, replacement:"desktop_execute_action"` |
| `desktop_move_mouse` | **[DEPRECATED — use `desktop_execute_action`]** `frameId,epoch,x,y`; optional `operationId,delivery,compactAfter` | Action receipt with `deprecated:true, replacement:"desktop_execute_action"`; unsupported in PiP |
| `desktop_pause_task`, `desktop_resume_task`, `desktop_stop_task` | `{}` | Runtime state; stopping revokes input even if cleanup fails |
| `desktop_export_diagnostics` | optional integer `recentFrames:0..5`, default 0 | Local `filePath,filePathDisplay,sha256,frames,logWriteFailures` (logs and ZIP always `mask`-redacted) |
| `desktop_vm_command` | `appId:vmware-workstation`, optional UUID `operationId`, `command:list\|start\|stop\|suspend\|reset`, `vm` required except list, optional `fallback:ui` | Verified command receipt; fixed vmrun vectors only |
| `desktop_start_task` | Goal, acceptance and bounded task budgets, as specified by schema | Experimental task snapshot; disabled unless `experimentalTasks:true`; owner review remains required |

## Returned records

Runtime state: `backend`, `isolated`, `status`, `epoch`, nullable `window`, `foregroundAllowed`, `inputMode`, `lastResult`, `capabilities`; optional `connectionId`, `parentSessionId`, `childSessionId`, `pipDisplay`, `windowDiscovery`. Status is `disabled|observing|enabled|pausing|paused|stopping|stopped|failed`. Diagnostic-channel `ready` means IPC health, not permission to control a desktop. Unsupported native platforms return `reason:unsupported-platform`; diagnostics remain available.

`plugin` identifies the running build in both `desktop_get_diagnostics` and `desktop_open_application`. It contains `version`, a 12-character hexadecimal `buildHash`, and RFC 3339 `builtAt` in UTC. The build injects these values once. Source execution without the build step omits the object. The first JSONL record in each current or rotated log included in a diagnostic ZIP has `event:"plugin-build"` and the same `plugin` object. `buildHash` identifies a specific build output (independent of the release tarball's SHA256) so operators and diagnostics can distinguish builds unambiguously. **Transitional note:** during pre-publication `rc` iterations prior to `1.0.0-rc.3`, multiple local builds shared the same `1.0.0-rc.2` version string and were distinguished via `buildHash`; starting with `1.0.0-rc.3`, package version, tarball filename (`dsh-plugin-virtual-desktop-1.0.0-rc.3.tgz`), and release tag (`v1.0.0-rc.3`) increment together and stay strictly 1:1.

Window: opaque UUID `id`, `title`, `app`, `pid`, `x,y,width,height`; optional verified `imagePath,windowClass,responsive`. IDs, PIDs and epochs never authorize across connections. Receipts redact diagnostic usernames in paths; executable authorization compares original paths internally.

Restore receipt uses `state:"restored",verified:true,nextTool:"desktop_get_screenshot"` plus runtime state and a verified `window` on success. Its rectangle is in physical screen pixels and must fit within the virtual screen. Windows compositor bounds may exclude invisible resize borders. Screenshot `visualCandidates.clientArea` describes the client area in JPEG pixels, after projection, scaling and cropping. Restoration waits up to 1500 ms for usable geometry, polling at intervals of up to 50 ms. If it is still pending, the tool returns only `{state:"restoring",retryAfterMs:200,nextTool:"desktop_get_screenshot"}`. Wait for the hint before requesting a fresh frame. Old frames remain invalidated, and capture reports later geometry changes with the automatic rebind `notice`.

Reset receipt includes `state:"idle",releasedPids:[]` when there is no owned cleanup to perform. Successful owned cleanup returns `state:"released"` with the broker PIDs this plugin retained and confirmed clean. A broker may have exited before its stale association was released. The tool accepts no PID or session selector. Concurrent calls share teardown, and a retry with the same `operationId` returns the cached receipt for this host without affecting a later connection. If omitted, chat derives the ID from the tool call. The owner panel remote accepts an explicit operation ID.

Child-session open receipt: `{state,windows,preview}` with optional `nextTool,guidance` when the discovered window list is empty.

Application receipt: `operationId,status,stage,path,message,preview`, optional `connectionId,childSessionId,epoch,pid,window,reused,pipDisplay,filePath,filePathDisplay,scale,nextTool`. Status: `ready|needs_review|app_error|instance_conflict|timed_out|unknown`. Ready requires stable process/window identity, positive visual evidence and adapter UIA evidence. VMware has specific menu evidence; generic applications require nontruncated UIA controls. Ambiguous windows never auto-bind.

### Preview visibility

Normal results from `desktop_open_child_session` and `desktop_open_application`, plus `desktop_get_task_status` and `desktop_get_diagnostics`, include `preview`. The host enumerates top-level windows on its Windows desktop and verifies the preview window's ownership, Win32 visibility, and geometry for the current connection. A visible preview reports `mounted:true`, a decimal-string `hwnd`, and `rect:{x,y,width,height}` in physical screen pixels. The coordinates can be negative on a secondary monitor. Another window can cover a visible preview.

When the host cannot verify a visible preview, the result includes the unified `hint` (with `nextTool:"desktop_open_preview"` and `nextToolArgs:{}` when an active child session exists, or `nextTool:"desktop_get_diagnostics"` when disconnected):

```json
{
  "mounted": false,
  "hwnd": null,
  "rect": null,
  "hint": "预览未打开：点击 Harness 右下角「打开画中画预览」（快捷键 Alt+Shift+V）后在面板内开启，也可批准调用 desktop_open_preview；若该按钮不可见，请先收起遮挡它的面板",
  "nextTool": "desktop_open_preview",
  "nextToolArgs": {}
}
```

When `preview.mounted` is `false` on an active connection, `desktop_open_child_session` (when windows are already present) and `desktop_open_application` also set top-level `nextTool:"desktop_open_preview"` and `nextToolArgs:{}` so the model can request mounting the preview instead of stalling.

`desktop_open_preview({ operationId? })` requests mounting the local read-only preview window for the active child connection without creating a new session, changing bindings, advancing epochs, or stealing host foreground focus:
- Follows the exact same session authorization as other child-session tools (triggers a one-time approval prompt unless verified Full Access + never-ask).
- Returns `{ operationId, connectionId, mounted: true, already: boolean, hwnd, rect, preview, nextTool }` on verified mount (`already: true` on idempotent repeats while already visible).
- Structured failure reasons: `no-session` (`nextTool:"desktop_open_child_session"`), `denied` (`nextTool:"desktop_get_diagnostics"`), and `panel-unavailable` (`nextTool:"desktop_get_diagnostics"` with a manual hint; never fakes `mounted:true`).

Relay `preview.hint` to the user if manual action is needed. In Harness, click **打开画中画预览** (Open PiP preview) in the lower right (or press `Alt+Shift+V` / search 「画中画」 in shortcuts; `Alt+Shift+P` toggles the preview window directly when connected). The preview shows the live child desktop locally and remains strictly read-only. Opening or hiding the preview changes display only and never blocks `desktop_get_screenshot`, binding, input, `restore`, or `reset`.

**Preview state memory across restarts (R6):** explicit open/hide choices are persisted as an advisory boolean (`previewPreferred`) in the local session history checkpoint (never storing credentials, bindings, PIDs, or epochs). When a user restarts Harness while preview was open (`session-lost`) and later authorizes reconnecting, the host automatically attempts to restore the preview under that same reconnect authorization (`previewAutoRestored:true` when verified mounted, or `previewAutoRestored:false` with `previewRestoreReason` / `previewRestoreHint` without altering screenshot capability or silently overwriting the user's preference).

### Child session history

`desktop_get_task_status` and `desktop_get_diagnostics` return `childSessionHistory`. State can be `never-connected`, `connected`, `released` after explicit cleanup, or `session-lost` when a previous connection was active and the new host cannot resume it. The lost record includes `lastConnectionId`, `lastChildSessionId`, `lostAt` (time the host detected the loss, in UTC), `hint`, and `nextTool:"desktop_open_child_session"`.

When the executor is inactive and history is `session-lost`, the task-status receipt also returns top-level `status:"session-lost"`, `lastConnectionId`, `lastChildSessionId`, `lostAt`, `hint`, and `nextTool`. Diagnostics uses `guidance` and `nextTool` to point users to the same recovery. Open a new child session, reopen the application, and obtain a new frame. Prior window bindings, frame IDs, and approvals have expired.

When a result includes a verified bound window (`ready` or post-capture `needs_review`), `pid` identifies that window's process. A launcher can hand off to another verified process of the same executable; the original launcher PID is not the input target. Pausing for review advances the epoch, so any attached earlier frame is observational and cannot authorize input after resuming.

Frame: `id`, nullable `windowId` (`null` for `source:"desktop"`), `epoch,capturedAt,width,height,mimeType,source,tree`, optional `scale,visualContent,valueCheck,notice,privacy,accessibility,filePath,filePathDisplay`. Image bytes travel through the host attachment service. `imageMode:attachment|unavailable|uia-only|unchanged` describes delivery. A failed image admission can return `attachmentError,nextTool,nextToolArgs`. Crop input is in raw source image pixels.

| Screenshot mode | Pixels | Available target metadata |
| --- | --- | --- |
| `image` | Attachment or local `read_image` fallback | UIA and eligible visual proposals |
| `changed` | Attachment or fallback for a changed image. An identical image returns `imageMode:"unchanged"` | UIA and eligible visual proposals |
| `uia` | No pixels or image path. The runtime still checks privacy and frame authorization locally | UIA only. `note` reads `省流模式不含自绘控件候选；点击卡片等区域请改用 mode=image` |

`privacy`: `status:clear|redacted|blocked`, `passwordRegions`, `configuredRegions`, `titleMatched`, optional `reason`. Pixels are solid-overwritten before crop/resize/persistence. Production blocks the entire frame and input when password controls or exclusion rectangles exist, a title matches, or a scan is incomplete. UIA/HWND physical-bound agreement does not prove SDK bitmap alignment for all DPI modes; `sensitive-geometry-unverified` identifies this conservative fallback. Selective-region masking is not enabled in the production runtime. Text/targets are withheld with blocked pixels.

`accessibility`: `status:available|limited|unavailable|omitted` (`omitted` when `includeTree:false`), `scope:window`, `treeTruncated`, `guidance`, optional `unnamedButtons,suggestedTargets,visualCandidates`. Targets have a frame-local `id`, `name` (possibly empty), `controlType`, JPEG-pixel `bbox`, `basis` and `crop` describing a region in the same JPEG. **Use a bounding box only with the frame that returned it. Fetch a new frame and use its coordinates after any capture, mode change, move or resize.** Similar IDs in different frames provide no continuity guarantee.

For a UIA target, `stable` reports agreement between two samples roughly 30 ms apart when checked. A change greater than 4 JPEG pixels on any dimension, origin or edge, or an unavailable follow-up sample, sets `stable:false` and adds `bboxEvidence:{first,second,deltaPx}`. The second box and delta are null if a second bound could not be verified. Pure coordinate clicks and coordinate fallback refuse points in either sampled unstable box. The action includes evidence and `nextTool:"desktop_click_target"` when the control can be selected explicitly. A targeted minimize still verifies the actual Win32 hit and permission. Other UIA targets retain revalidation of the matching authorized element and its current bounds.

Visual proposals use `basis:"visual"`, an empty name, `controlType:"region"` and `confidence` from 0 to 1. Parent rectangles use `id:"visual-N"`. Eligible high-contrast components of 16–64 JPEG pixels can appear as separate entries with `id:"visual-N.icon-M"` and `parent:"visual-N"`. The detector gives existing parents priority under the shared count and time limits, with up to three icons per parent. A click on a parent ID uses the parent region. Pass an icon's exact current-frame ID to select that icon's center. Shapes have no semantic label, and an app can handle an icon and its enclosing card as the same control. A proposal overlapping an equivalent UIA target identifies it with `shadowedBy` and remains observational.

`visualCandidates` reports `elapsedMs,truncated` and optional `reason,clientArea` in JPEG pixels. The detector runs on a privacy-cleared image of the verified window client area. A full budget timeout omits visual proposals and keeps UIA results. If only the optional icon search runs out of its time allotment, `reason:"icon-budget-exceeded"` identifies partial results. Image-aware callers must check a proposal against the image and pass its exact `target.id` under the existing input approval. Named input refuses ambiguous matches.

Action receipt includes `operationId,outcome:delivered|refused|unknown,message`, `frameReusable` (`true` on pre-dispatch `refused` when `frame.used` was rolled back; `false` once dispatched or `unknown`), optional `retryable` (`true` when `frameReusable:true`), optional `deprecated` / `replacement` (set on deprecated action aliases), and a fresh observation when available. Text or UIA-only receipts use nullable `after`. Image receipts carry the observation fields at the top level and include `frameId`. Optional fields include `coordinates,sourcePoint,effectivePoint,effectivePointSpace,sourceScale,hitTest,delivery,postAction,evidence,visualVerification,nextTool`. Evidence entries have `channel:uia|visual|coordinates|verification`, `result` and optional `targetId,bboxEvidence`. Identical operation IDs replay the cached receipt without dispatch or a reusable frame.

`effectivePoint` is the point supplied to the executor. `effectivePointSpace` is `sdk-image-pixels` for SDK dispatch or `physical-screen-pixels` for native dispatch. `sourcePoint` is the inverse JPEG-to-SDK image projection, and `sourceScale` describes the input frame. `hitTest.point` uses window-relative physical pixels with `windowRelative:true`. The record also includes `screenPoint,windowOrigin,class,code` for the actual Win32 hit test. For a verified minimize button, `class:"HTMINBUTTON"` and `delivery:{kind:"WM_SYSCOMMAND",command:"SC_MINIMIZE"}` identify the routed system command. Its position is the physical screen point used for hit testing. Other delivery kinds have `command:null`. A hit test by itself does not establish successful delivery.

On Windows child sessions, standard UIA caption targets use bounds confirmed with the owned HWND. A minimize target must still report `HTMINBUTTON` immediately before the system command is sent. The executor refuses a changed or unverified hit for that target. The child-session title bar supports named dispatch for Minimize. Calibrated Maximize and Close targets are observational in this route.

For a visual click, `visualVerification` reports `targetId,beforeScreenshotSha256,elapsedMs` and, when recapture succeeds, `afterScreenshotSha256,changedRegion`. The bounds use screenshot pixels and are null when no pixel difference is measured. Use the hashes and region together with the resulting UI state to verify the effect.

Background keys in a verified standard Win32/WinForms EDIT control complete Enter/Backspace/Space with fixed `WM_CHAR` messages and Ctrl+A with fixed `EM_SETSEL(0,-1)`. Other control classes keep the key-message route and still require result verification. This does not expose arbitrary messages or bypass the existing key whitelist. See Microsoft's [WM_CHAR](https://learn.microsoft.com/en-us/windows/win32/inputdev/wm-char) and [edit text operations](https://learn.microsoft.com/en-us/windows/win32/controls/edit-controls-text-operations) for the underlying message semantics.

When `desktop_type_text` addresses the already focused standard EDIT control in an owned child session, it preserves the selection and sends a fixed `EM_REPLACESEL` with the validated text. It does not reclick and erase a preceding Ctrl+A selection. Target PID, session, root, focus, bounds and control class are rechecked. The existing SDK route is used only if this focused-control route sends no message and reports unsupported; refusal or unknown delivery never falls through or replays.

Failures include `error,reason,nextTool`, optional `retryAfterMs,association`. Child association is `active|orphan|unknown`; a proven orphan points to reset, an active child points to status. Reset cannot clear a legacy or foreign association without ownership proof. Failed tools never recommend themselves. Window reasons include `minimized|hidden|resized|exited|identity-changed`. Permission/frame validation failures retain `request-failed` unless a specific reason is available.

## Redacted fields & redaction modes (`REQ-7`)

`redactionMode` defaults to `mask` (`C:\Users\<user>` -> `C:\Users\[redacted]`). Setting `redactionMode:"fold"` folds user profile paths to `%USERPROFILE%` in operational tool receipts while preserving direct path resolvability. Setting `redactionMode:"none"` lifts user-path redaction **only** inside verified `danger-full-access` sessions (other sessions automatically downgrade to `mask`). Credential values (`password`, `token`, `secret`, `api_key`, `nonce`, `authorization`, `vmrun -gu/-gp`) remain masked in all modes, and persistent logs / exported ZIP diagnostics (`desktop_export_diagnostics`) **always** enforce `mask`.

When a tool returns `filePath`, it is the real absolute local path for an image or diagnostics archive. Pass it verbatim to the local reader while the file still exists. Attachment fallback passes the same value as `nextToolArgs.file_path`. `filePathDisplay` is the redacted representation for presentation. See [PRIVACY](PRIVACY.md) for retention and cleanup.

## Configuration and transport boundary

`childWindowRouting` defaults to `"family"` (`"family" | "strict"`). Set `childWindowRouting: "strict"` to restore `1.0.0-rc.6` single-HWND validation. `experimentalTasks` defaults false. `allowLaunchArgs` defaults false (when true, `desktop_launch_in_child_session` accepts validated non-shell `args[]` passed directly via `ArgumentList`, further scoped by optional `launchAllowedRoots`). `redactionMode` defaults `"mask"` (`"mask"|"fold"|"none"`). `includeDeprecatedTools` defaults true (set false to hide the 5 deprecated action aliases immediately). Privacy config accepts up to 64 physical-screen `excludedRectangles` and 64 case-insensitive literal `windowTitleBlacklist` substrings. `screenshotMaxDimension` is 320–1920 (default 1280), `screenshotMaxBytes` 32000–512000 (default 512000), and frame age 1000–120000 ms. JPEG quality adapts internally from 75 downward to meet the byte cap. VMware roots/inventory and deadlines are described in SECURITY.md.

### Window-Family Routing & `select_window` Secondary-Authorization Policy (`1.0.0-rc.7`)

- **Backward compatibility**: `desktop_select_window({ windowId })` retains its exact input schema (`{ windowId: uuid }`, `additionalProperties: false`) so legacy clients require zero changes.
- **Win32 window-family membership (`C-2`)**: Membership is resolved by a single shared Win32 classifier using `GetAncestor(hwnd, GA_ROOT)` / `GA_ROOTOWNER` / `GetWindow(hwnd, GW_OWNER)` / `GW_ENABLEDPOPUP` and `IsChild`, with strict same-PID verification at every hop and **zero same-PID shortcut**.
- **族内切换是否需要二次授权（Secondary-Authorization Policy）**:
  - **`childWindowRouting: "family"`（默认）**：Calling `desktop_select_window({ windowId })` on main window `M` binds `M`'s Win32 window family. **Owned popups** (`ShowDialog` with `Owner = M`, `GW_OWNER` chain) and **child-HWND controls** inside `M` route directly without calling `desktop_select_window` again (no secondary `select_window` authorization required). By contrast, **independent unowned same-PID top-level windows** (`Owner = null`) are outside the family and are refused until the caller explicitly invokes `desktop_select_window({ windowId })` (and `desktop_window_control({ action: "activate", windowId })` if focus activation is needed).
  - **`childWindowRouting: "strict"`**：Restores `1.0.0-rc.6` single-HWND parity (`GA_ROOT === boundRootHwnd` or `IsChild`). Owned popups are refused pre-dispatch (`frameReusable: true, retryable: true`) until explicitly selected via `desktop_select_window({ windowId })`.
- **Safety boundaries (`C-3`)**: `source: "desktop"` frames always return `windowId: null`, remain observational only, and never authorize input; child-session failures never fall back to the host desktop.

`visualCandidates.enabled` defaults true, `maxCandidates` defaults to 8 (1–8), and `budgetMs` defaults to 120 (1–120). The text-shape filter drops a region when its height is below `minRegionHeightPx` (default 32, integer 24–256 in JPEG pixels) or its width divided by its height exceeds `maxRegionAspectRatio` (default 8, range 1–32). Filtering runs before confidence ranking and the count limit.

Owner-only panel Remote endpoints are implementation transport, not an external SDK. New endpoints in this candidate are `resetChildSession`, `exportDiagnostics(recentFrames)`, `applicationStatus`, and the preview display control. `applicationStatus` returns `status,stage,startedAt,elapsedMs,operationId` or null. Connection/PID/epoch validation, single-frame consumption, immediate revocation and no fallback to the main desktop remain mandatory across all surfaces.
