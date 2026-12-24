# DeepSeek Harness compatibility

## Reproduction

The old SDK imports failed to build with Harness 0.3. The provider brand subpath and native tool executor were unavailable. Session preparation expected writable session data. On Linux the worker attempted to load a Windows library, diagnostic display paths contained home directory names, and the simulated preview test depended on a Windows singleton.

## Regression checks

- Run `npm ci --ignore-scripts`, `npm run build`, `node scripts/export-public-api.mjs --check`, `npm run bench` and `npm test`. The SDK baseline is 0.3.0-rc.5. Public API verification covered 27 tools and 13 response records.
- Cordis and task tests passed against 0.3.0-rc.4, 0.3.0-rc.5 and 0.4.0-alpha.1. They exercise tool registration, execution, record flush, failed persistence, session removal and revocation during journal creation.
- Revoking window access during journal creation sends one generic rejection record to the session flush hook. The task stays inactive and performs no capture.
- The worker IPC tests cover invalid routing, explicit platform refusal and shutdown. Path tests cover separate operational and display paths.
- `npm run test:preview-soak` exercised 20 simulated window switches, three injected preview faults and three reconnects. All three reconnects restored the preview.

## Integration

On Ubuntu x64 with Node 24.22.3, cross-compile the child host with .NET 8 before packaging:

```sh
dotnet build prototype/ChildSessionHost/ChildSessionHost.csproj -c Release -o lib/child-session-host -p:DebugType=None -p:EnableWindowsTargeting=true -r win-x64 --no-self-contained
```

The isolated package install returned ready diagnostics, a disabled desktop and an idle reset. The standalone Harness CLI loaded the plugin worker in an isolated web profile. Desktop profile management requires the CLI shipped with Desktop.

Harness validates every shortcut profile during registration. The Web defaults for Alt+Shift+V/P caused an activation exception. With those defaults scoped to Desktop, a fresh Web installation on 0.3.0-rc.5 showed the disconnected dock. Clicking it opened the panel with input and capture disabled. The diagnostic counter advanced from 0 to 1 after IPC feedback. Returning to the conversation restored the dock. Desktop key handling still needs interactive verification.

For the release tests, put the preceding published archive, SHA256SUMS and release.json in the matching version directory under `artifacts/releases`. Run `npm run release:prepare` and `node --import tsx --test --test-concurrency=1 tests/e2e/*.test.ts`. The preceding public release declares no rollback package. Checks requiring the earlier local archives were skipped. The current candidate's rollback and checksum were verified.

## Live coverage

Interactive Windows session creation, real preview, input, screen capture and Win32 performance budgets remain unverified. The default evaluation command enumerated 20 cases and skipped them without an opt-in live driver.
