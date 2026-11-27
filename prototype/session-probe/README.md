# Child-session fixture probe

The Windows child-session launcher starts this probe after Windows identifies an active child and the host observer is ready. Run the launcher from its parent session. It supplies the session IDs returned by Windows and starts Node in the child session.

```powershell
node prototype/session-probe/probe.mjs --host-session <parent-id> --child-session <child-id> --evidence <absolute-output-directory>
```

For manual startup in the child, also supply `--ready-file <absolute-path>` and `--start-file <absolute-path>`. The probe prepares the fixture, verifies its saved state and checks that its exact window is in the child foreground before writing the readiness marker. It then waits up to 40 seconds. The host can create the start marker after its observer is sampling. The native worker starts after the marker and a fresh session, fixture state and foreground check.

The source checkout needs its installed Node dependencies, the compiled `lib/native-client.js` and `lib/native-worker.js`, and `tests/fixtures/dsh-desktop-fixture.exe`. Use a child display large enough to show the fixture entirely, such as 1440 × 900.

The probe checks its own session, the active RDP connection and the `Default` input desktop before launching the fixture. During preparation it can make a bounded Windows activation request for its visible fixture window. Before each input it checks both owned process IDs and the exact foreground window. It works on one freshly copied fixture and captures only that window. The existing Harness worker delivers one click, a Chinese text string and a scroll. The fixture's saved state verifies each action separately. The host observer supplies independent evidence about the host cursor, focus and fixture state.

Each run creates `session-probe.json` with Unix millisecond timestamps, process and session IDs, action receipts, saved fixture counts and the two screenshot hashes. A successful run also saves `child-before.jpg` and `child-after.jpg`. The command exits with code 1 if any check fails. Session association comes from the launcher’s Windows query. The probe independently checks that it landed in that session.
