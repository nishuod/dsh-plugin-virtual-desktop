# rc.1 B1 reset tool acceptance

Date: 2026-11-16. Windows x64. The live test used the built Cordis registration and a plugin-owned Windows child session.

## Before

The reported chat symptom was a missing reset tool. The saved chat request's latest tool header already contains `desktop_reset_child_session` alongside `desktop_click_target` and `desktop_export_diagnostics`. The filtered header evidence is in `evidence/b1-chat-tool-headers-before.json` (sequence 1202). It reveals an empty input schema in the original build. The original successful reset returned runtime status without `state` or `releasedPids`. The header establishes registration for that request only.

A separate regression exposed a concurrency issue in the first patch. The 257th distinct pending reset bypassed the 256-entry limit. See `evidence/b1-reset-cap-before.log`.

## After

Run `npm run build` then `node tests/rc1-reset-and-paths.live.mjs --run-owned-test`. The test refuses a pre-existing Windows association. Cordis advertised only optional `operationId`. An idle call succeeded with `state:"idle",releasedPids:[]`. The test terminated its exact broker handle (PID 25420), observed that child session 5 was still associated, then invoked the chat reset once. It returned `state:"released",releasedPids:[25420]` and Windows reported no association. A single subsequent chat `desktop_open_application` reached VMware `ready`. Replaying the same reset ID preserved that new association. Final cleanup left no child association.

The machine receipt is `evidence/b1-b2-live.json`. It also records valid JPEG decodes of both real tool paths and omission of the UIA-only path. The run used a local test approval service scoped to the opt-in test, and did not send model requests.

The focused Cordis and session tests cover ownership, pending/settled operation IDs, failed cleanup and retry, and the generated owner Remote's argument codec. See `evidence/b1-reset-cap-after.log`.
