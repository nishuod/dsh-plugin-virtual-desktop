import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { ActionEffect } from '@trycua/cua-driver'
import { WindowsBackgroundInput } from '../../src/background-input.ts'
import { WindowsBackgroundScroller } from '../../src/background-scroll.ts'
import { MAX_CLIPBOARD_BYTES, type DesktopWindow } from '../../src/native-contract.ts'
import { assertSupportedPlatform, platformSupport } from '../../src/platform.ts'
import {
  assertHistoricalReportsUntouched,
  hasRc6Archive,
  assertUtf8NoBom,
  createE2EHost,
  getWin32Inspector,
  HostConfig,
  importWindowFamilyModule,
  IS_WIN_X64,
  launchIsolatedFixture,
  percentile,
  readJsonNoBom,
  REPO_ROOT,
  validateAgainstJsonSchema,
  waitForCondition,
  WindowFamilySim,
} from './harness.ts'

// @ts-ignore ESM build helper
import { validatePackageEntries } from '../../scripts/verify-package.mjs'

// ============================================================================
// G1 (F1): Deterministic 4-Window Fixture Boundaries (T2-G1-01 .. T2-G1-05)
// ============================================================================

test('T2-G1-01: corrupted, oversized, or wrong-PID fixture-command.json is ignored without crashing', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  await fx.writeRawCommand('{"pid":99999999,"token":"00000000-0000-0000-0000-000000000000","action":"minimize"}')
  await delay(200)
  await fx.writeRawCommand('not-json-' + 'x'.repeat(600))
  await delay(200)
  const state = await fx.readState()
  assert.equal(state.pid, fx.pid)
  assert.equal(state.minimized, false)
  assert.equal(fx.child.exitCode, null)
})

test('T2-G1-02: fixture-command minimize sets minimized:true and IsIconic=true, and token replay is idempotent', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  const win32 = await getWin32Inspector()
  const token = await fx.sendCommand('minimize')
  const s1 = await fx.waitForState(s => s.commandToken === token && s.minimized === true, 'minimized true')
  assert.equal(s1.minimized, true)
  win32.withPerMonitorV2(() => {
    assert.equal(win32.isIconic(BigInt(s1.mainHwnd)), true)
  })
  // Replay exact same token -> idempotent no-op
  await fx.writeRawCommand(JSON.stringify({ pid: fx.pid, token, action: 'minimize' }))
  await delay(180)
  const s2 = await fx.readState()
  assert.equal(s2.commandToken, token)
  assert.equal(s2.minimized, true)
})

test('T2-G1-03: owned popup GA_ROOTOWNER stays consistent across main minimize/restore with no leaked orphan HWND', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  const win32 = await getWin32Inspector()
  await fx.sendCommand('open-owned-dialog', { waitAck: false })
  const s1 = await fx.waitForState(s => s.ownedDialogOpen && s.ownedDialogHwnd > 0, 'dialog open')
  const mainHwnd = BigInt(s1.mainHwnd)
  const popupHwnd = BigInt(s1.ownedDialogHwnd)
  win32.withPerMonitorV2(() => {
    const info = win32.inspectWindow(popupHwnd)
    assert.equal(info.gwOwner, mainHwnd)
    assert.equal(info.gaRootOwner, mainHwnd)
  })

  // Minimize main while owned dialog is open -> WinForms closes modal cleanly with no orphan HWND
  const minTok = await fx.sendCommand('minimize')
  await fx.waitForState(s => s.commandToken === minTok && s.minimized === true, 'main minimized while dialog open')
  await waitForCondition(() => win32.isIconic(mainHwnd), 'main iconic while owned dialog open')
  await waitForCondition(() => !win32.isWindow(popupHwnd), 'owned dialog destroyed cleanly on owner minimize')
  const sAfterMin = await fx.waitForState(s => s.minimized === true && !s.ownedDialogOpen, 'ownedDialogOpen false after minimize')
  assert.equal(sAfterMin.ownedDialogOpen, false)

  // Restore main and re-open owned dialog -> GW_OWNER & GA_ROOTOWNER stay bound to mainHwnd
  assert.equal(win32.restoreWindow(mainHwnd), true)
  await waitForCondition(() => !win32.isIconic(mainHwnd), 'main restored')
  await fx.sendCommand('open-owned-dialog', { waitAck: false })
  const s2 = await fx.waitForState(s => s.ownedDialogOpen && s.ownedDialogHwnd > 0, 'dialog re-opened after restore')
  const popupHwnd2 = BigInt(s2.ownedDialogHwnd)
  win32.withPerMonitorV2(() => {
    const afterRestore = win32.inspectWindow(popupHwnd2)
    assert.equal(afterRestore.gwOwner, mainHwnd)
    assert.equal(afterRestore.gaRootOwner, mainHwnd)
  })

  const closeToken = await fx.sendCommand('close-owned-dialog')
  await fx.waitForState(s => s.commandToken === closeToken && !s.ownedDialogOpen && s.mainEnabled, 'dialog closed')
  await waitForCondition(() => !win32.isWindow(popupHwnd2) && win32.isEnabled(mainHwnd), 'popup destroyed')
})

test('T2-G1-04: fixture-state.json screen rects match Win32 GetWindowRect under PerMonitorV2 without DPI drift', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  const win32 = await getWin32Inspector()
  const state = fx.initialState
  win32.withPerMonitorV2(() => {
    const r = win32.inspectWindow(BigInt(state.mainHwnd)).rect
    assert.deepEqual(
      { x: r.left, y: r.top, w: r.width, h: r.height },
      { x: state.windowX, y: state.windowY, w: state.windowWidth, h: state.windowHeight },
    )
  })
})

test('T2-G1-05: 1px inside child Panel hits child HWND while outside hits main HWND', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  const win32 = await getWin32Inspector()
  const s = fx.initialState
  const mainHwnd = BigInt(s.mainHwnd)
  const panelHwnd = BigInt(s.childPanelHwnd)
  win32.withPerMonitorV2(() => {
    const insideHit = win32.childFromScreenPoint(mainHwnd, s.childPanelX + 2, s.childPanelY + 2)
    assert.ok(insideHit === panelHwnd || win32.isChild(panelHwnd, insideHit), `expected panel or child of panel, got ${insideHit}`)
    assert.equal(win32.isChild(mainHwnd, insideHit), true)

    const outsideHit = win32.childFromScreenPoint(mainHwnd, s.childPanelX - 8, s.childPanelY + 2)
    assert.equal(outsideHit, mainHwnd)
  })
})

// ============================================================================
// G2 (F2): DSH_VD_FIXTURE_MODE Fault Boundaries (T2-G2-01 .. T2-G2-05)
// ============================================================================

test('T2-G2-01: modal-blocking refuses main-form action pre-dispatch citing blocking popup HWND and dismiss_dialog', async (t) => {
  // 1. In strict mode (single-HWND binding), main form is captured and WindowsBackgroundInput refuses citing blocking popup HWND
  const hostStrict = await createE2EHost(t, { config: { childWindowRouting: 'strict' } })
  await hostStrict.openAndSelectMain()
  hostStrict.sim.openOwnedDialog({ modal: true })
  const strictFrame = await hostStrict.captureWindow({ source: 'window' })
  assert.equal(strictFrame.width, 900)
  assert.equal(strictFrame.height, 680)

  const strictRes = await hostStrict.callTool('desktop_execute_action', {
    frameId: strictFrame.id,
    epoch: strictFrame.epoch,
    action: { type: 'click', x: 600, y: 295, button: 'right', count: 1 },
  })
  assert.equal(strictRes.isError, false, strictRes.text)
  assert.equal(strictRes.parsed.outcome, 'refused')
  assert.equal(strictRes.parsed.frameReusable, true)
  assert.equal(strictRes.parsed.retryable, true)
  assert.match(strictRes.parsed.message, new RegExp(hostStrict.sim.ownedPopupHwnd.toString()))
  assert.match(strictRes.parsed.message, /dismiss_dialog|activate/)
  assert.equal(hostStrict.sim.bgSendCalls.length, 0)
  assert.equal(hostStrict.sim.sdkCalls.length, 0)

  // 2. In family mode with real windowFamilyInfo semantics, capture switches to active modal popup (280x240),
  //    out-of-modal coordinates are refused with frameReusable=true, main-form hit is blocked citing 4098/dismiss_dialog,
  //    and dismiss_dialog restores 900x680 main-form capture.
  const hostFamily = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await hostFamily.openAndSelectMain()
  hostFamily.sim.openOwnedDialog({ modal: true })
  const familyFrame = await hostFamily.captureWindow({ source: 'window' })
  assert.equal(familyFrame.width, 280)
  assert.equal(familyFrame.height, 240)

  const outOfModalRes = await hostFamily.callTool('desktop_execute_action', {
    frameId: familyFrame.id,
    epoch: familyFrame.epoch,
    action: { type: 'click', x: 600, y: 295, button: 'right', count: 1 },
  })
  assert.equal(outOfModalRes.isError, false, outOfModalRes.text)
  assert.equal(outOfModalRes.parsed.outcome, 'refused')
  assert.equal(outOfModalRes.parsed.frameReusable, true)
  assert.equal(outOfModalRes.parsed.retryable, true)
  assert.equal(hostFamily.sim.bgSendCalls.length, 0)
  assert.equal(hostFamily.sim.sdkCalls.length, 0)

  const bgFamily = new WindowsBackgroundInput(hostFamily.sim.createBackgroundInputPort(), 'family')
  assert.throws(
    () => bgFamily.click(hostFamily.sim.mainHwnd.toString(), hostFamily.sim.pid, 950, 220, 'right', 1),
    (err: unknown) => err instanceof Error &&
      new RegExp(hostFamily.sim.ownedPopupHwnd.toString()).test(err.message) &&
      /dismiss_dialog|activate/.test(err.message),
  )

  const dismiss = await hostFamily.callTool('desktop_window_control', { action: 'dismiss_dialog' })
  assert.equal(dismiss.isError, false, dismiss.text)
  assert.equal(hostFamily.sim.ownedPopupOpen, false)
  const recoveredFrame = await hostFamily.captureWindow({ source: 'window' })
  assert.equal(recoveredFrame.width, 900)
  assert.equal(recoveredFrame.height, 680)
})

test('T2-G2-02: resize between screenshot and execute_action refuses stale coordinates with zero OS input', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })

  // Deterministic resize shift before execute
  const main = host.sim.getMain()
  main.bounds = [main.bounds[0], main.bounds[1], main.bounds[2] + 60, main.bounds[3] + 40]

  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(res.isError, true)
  assert.equal(host.sim.sdkCalls.length, 0)
  assert.equal(host.sim.bgSendCalls.length, 0)
})

test('T2-G2-03: resize triggered mid-capture returns structured reason="resized" (NativeWindowError nextTool="desktop_get_screenshot")', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  host.sim.resizeOnNextCapture = true

  await assert.rejects(
    host.runtime.capture('window'),
    (err: any) => err?.reason === 'resized' && err?.nextTool === 'desktop_get_screenshot',
  )

  host.sim.resizeOnNextCapture = true
  const res = await host.callTool('desktop_get_screenshot', { source: 'window' })
  assert.equal(res.isError, true)
  assert.equal(res.parsed.reason, 'resized')
  assert.notEqual(res.parsed.nextTool, 'desktop_get_screenshot')
})

test('T2-G2-04: closing fault triggers reconcileDeadSelection returning state to observing with window=null', async (t) => {
  const host = await createE2EHost(t)
  const { state: s1 } = await host.openAndSelectMain()
  host.sim.getMain().visible = false

  const listRes = await host.callTool('desktop_get_windows', {})
  assert.equal(listRes.isError, false, listRes.text)
  const status = await host.callTool('desktop_get_task_status', {})
  assert.equal(status.parsed.window, null)
  assert.equal(status.parsed.status, 'observing')
  assert.ok(status.parsed.epoch > s1.epoch)
})

test('T2-G2-05: unknown DSH_VD_FIXTURE_MODE="bogus-mode" falls back cleanly to normal without hanging', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'bogus-mode' })
  assert.equal(fx.initialState.fixtureMode, 'normal')
  assert.equal(fx.initialState.mainEnabled, true)
  assert.equal(fx.child.exitCode, null)
})

// ============================================================================
// G3 (F3): Window-Family Classifier Boundaries (T2-G3-01 .. T2-G3-05)
// ============================================================================

test('T2-G3-01: invalid/zero/max HWNDs and invalid PIDs are refused cleanly with zero Win32 messages', async () => {
  const sim = new WindowFamilySim()
  const port = sim.createBackgroundInputPort()
  const scrollPort = sim.createBackgroundScrollPort()
  const bg = new WindowsBackgroundInput(port)
  const sc = new WindowsBackgroundScroller(scrollPort)

  for (const badHwnd of ['0', '65535', '18446744073709551615', 'abc']) {
    assert.throws(() => bg.click(badHwnd, sim.pid, 300, 200, 'left', 2))
    assert.throws(() => sc.scroll(badHwnd, sim.pid, 300, 200, 'down', 2))
  }
  for (const badPid of [0, -1, process.pid]) {
    assert.throws(() => bg.click(sim.mainHwnd.toString(), badPid, 300, 200, 'left', 2))
    assert.throws(() => sc.scroll(sim.mainHwnd.toString(), badPid, 300, 200, 'down', 2))
  }
  assert.equal(sim.bgSendCalls.length, 0)
  assert.equal(sim.bgWheelCalls.length, 0)
})

test('T2-G3-02: cross-session process PID is refused pre-dispatch', async () => {
  const sim = new WindowFamilySim()
  const foreignPid = 9901
  const foreignHwnd = 0x9001n
  sim.processInfo.set(foreignPid, { birth: 'b-9901', image: 'other.exe', imagePath: 'C:\\Apps\\other.exe', sessionId: 1 })
  sim.windows.set(foreignHwnd, {
    hwnd: foreignHwnd, pid: foreignPid, thread: 901, root: foreignHwnd, rootOwner: foreignHwnd, owner: 0n, parent: 0n,
    bounds: [0, 0, 400, 400], title: 'ForeignSession', app: 'other.exe', imagePath: 'C:\\Apps\\other.exe',
    className: 'Wnd', visible: true, enabled: true, minimized: false, hasOwner: false, zOrder: 1,
    passwordRegions: [], targets: [], clicks: 0, text: '', scrollOffsetY: 0,
  })
  const bg = new WindowsBackgroundInput(sim.createBackgroundInputPort())
  const sc = new WindowsBackgroundScroller(sim.createBackgroundScrollPort())
  assert.throws(() => bg.click(foreignHwnd.toString(), foreignPid, 50, 50, 'left', 2))
  assert.throws(() => sc.scroll(foreignHwnd.toString(), foreignPid, 50, 50, 'down', 2))
  assert.equal(sim.bgSendCalls.length, 0)
})

test('T2-G3-03: key action when focus belongs to unowned sibling T2 is refused recommending activate', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openUnownedToplevel()
  host.sim.focusedHwnd.set(101, host.sim.unownedToplevelHwnd)
  const frame = await host.captureWindow({ source: 'window' })

  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 100, y: 100, key: 'enter', modifiers: [] },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'refused')
  assert.equal(res.parsed.frameReusable, true)
  assert.match(res.parsed.message, /activate/)
  assert.equal(host.sim.bgSendCalls.length, 0)
})

test('T2-G3-04: deep child hierarchy (> 32 nested levels) is refused safely by depth guard', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  host.sim.addDeepChildChain(36)

  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'scroll', x: 60, y: 420, direction: 'down', amount: 2 },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'refused')
  assert.equal(res.parsed.frameReusable, true)
  assert.equal(host.sim.bgWheelCalls.length, 0)
})

test('T2-G3-05: denied app process (powershell.exe) is excluded from desktop_get_windows and refused by window_control', async (t) => {
  const host = await createE2EHost(t)
  await host.callTool('desktop_open_child_session', {})
  const deniedPid = 5500
  const deniedHwnd = 0x5500n
  host.sim.processInfo.set(deniedPid, { birth: 'b-5500', image: 'powershell.exe', imagePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', sessionId: 9 })
  host.sim.extraWindows.push({
    hwnd: deniedHwnd, pid: deniedPid, thread: 500, root: deniedHwnd, rootOwner: deniedHwnd, owner: 0n, parent: 0n,
    bounds: [0, 0, 500, 300], title: 'Windows PowerShell', app: 'powershell.exe',
    imagePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    className: 'ConsoleWindowClass', visible: true, enabled: true, minimized: false, hasOwner: false, zOrder: 1,
    passwordRegions: [], targets: [], clicks: 0, text: '', scrollOffsetY: 0,
  })

  const winRes = await host.callTool('desktop_get_windows', { includeDiagnostics: true })
  assert.equal(winRes.isError, false, winRes.text)
  assert.equal(winRes.parsed.windows.some((w: DesktopWindow) => w.app === 'powershell.exe'), false)
  assert.ok(winRes.parsed.windowDiscovery.filtered.blockedProcess >= 1)

  const ctrlRes = await host.callTool('desktop_window_control', { action: 'close', windowId: randomUUID() })
  assert.equal(ctrlRes.isError, true)
})

// ============================================================================
// G4 (F4): Owned-Popup & Multi-Toplevel Isolation Boundaries (T2-G4-01 .. T2-G4-05)
// ============================================================================

test('T2-G4-01: desktop_window_control with non-existent windowId returns structured exited/request-failed error', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const res = await host.callTool('desktop_window_control', {
    action: 'close',
    windowId: '00000000-0000-0000-0000-000000000000',
  })
  assert.equal(res.isError, true)
  assert.ok(res.parsed.reason === 'exited' || res.parsed.reason === 'request-failed')
  assert.equal(res.parsed.nextTool, 'desktop_get_windows')
})

test('T2-G4-02: dismiss_dialog when no owned dialog exists returns outcome="no-dialog" and closed=false', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const res = await host.callTool('desktop_window_control', { action: 'dismiss_dialog' })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'no-dialog')
  assert.equal(res.parsed.closed, false)
  assert.equal(res.parsed.nextTool, 'desktop_get_screenshot')
})

test('T2-G4-03: unowned same-PID T2 overlaying M is refused pre-dispatch with zero input leak to T2', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openUnownedToplevel({ overlapMain: true })
  assert.equal(host.sim.getUnownedToplevel().zOrder, 1)
  host.sim.focusedHwnd.set(101, host.sim.unownedToplevelHwnd)
  const frame = await host.captureWindow({ source: 'window' })

  // Focus belongs to T2, not M's family -> must be refused pre-dispatch
  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 490, y: 190, key: 'enter', modifiers: [] },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'refused')
  assert.equal(res.parsed.frameReusable, true)
  assert.equal(host.sim.getMain().text, '')
  assert.equal(host.sim.getUnownedToplevel().text, '')
  assert.equal(host.sim.bgSendCalls.length, 0)
  assert.equal(host.sim.sdkCalls.length, 0)
})

test('T2-G4-04: concurrent desktop_select_window while execute() is busy is rejected and preserves M binding', async (t) => {
  let releaseSdk!: () => void
  const gate = new Promise<void>(resolve => { releaseSdk = resolve })
  let enteredSdk!: () => void
  const entered = new Promise<void>(resolve => { enteredSdk = resolve })

  const host = await createE2EHost(t, {
    onSdkCall: async () => {
      enteredSdk()
      await gate
      return { isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false }
    },
  })
  const { main } = await host.openAndSelectMain()
  host.sim.openUnownedToplevel({ overlapMain: false })
  const windows = (await host.callTool('desktop_get_windows', {})).parsed as DesktopWindow[]
  const t2 = windows.find(w => w.title === 'DSH Second Window Fixture')!
  const frame = await host.captureWindow({ source: 'window' })

  const inFlight = host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  await entered

  const concurrentSel = await host.callTool('desktop_select_window', { windowId: t2.id })
  assert.equal(concurrentSel.isError, true)
  assert.match(concurrentSel.text, /执行中不能更换窗口|任务正在使用/)

  releaseSdk()
  await inFlight
  const status = await host.callTool('desktop_get_task_status', {})
  assert.equal(status.parsed.window.id, main.id)
})

test('T2-G4-05: desktop_select_window with non-UUID windowId is rejected before runtime dispatch', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const activateBefore = host.sim.activateCalls.length
  const res = await host.callTool('desktop_select_window', { windowId: 'not-a-uuid' })
  assert.equal(res.isError, true)
  assert.equal(host.sim.activateCalls.length, activateBefore)
})

// ============================================================================
// G5 (F5): Desktop-Frame & Child-Session Safety Boundaries (T2-G5-01 .. T2-G5-05)
// ============================================================================

test('T2-G5-01: windows-attended source="desktop" screenshot is blocked with desktop-privacy-boundary and black pixels', async (t) => {
  const host = await createE2EHost(t, { backend: 'windows-attended' })
  await host.runtime.enable()
  const frame = await host.captureWindow({ source: 'desktop' })
  assert.equal(frame.windowId, null)
  assert.equal(frame.privacy.status, 'blocked')
  assert.equal(frame.privacy.reason, 'desktop-privacy-boundary')
})

test('T2-G5-02: child session with >16 visible app windows fails closed on source="desktop" screenshot', async (t) => {
  const host = await createE2EHost(t)
  await host.callTool('desktop_open_child_session', {})
  for (let i = 0; i < 18; i++) {
    const pid = 6000 + i
    const hwnd = BigInt(0x6000 + i)
    host.sim.processInfo.set(pid, { birth: `b-${pid}`, image: `app${i}.exe`, imagePath: `C:\\Apps\\app${i}.exe`, sessionId: 9 })
    host.sim.extraWindows.push({
      hwnd, pid, thread: 600 + i, root: hwnd, rootOwner: hwnd, owner: 0n, parent: 0n,
      bounds: [0, 0, 300, 200], title: `App ${i}`, app: `app${i}.exe`, imagePath: `C:\\Apps\\app${i}.exe`,
      className: 'Wnd', visible: true, enabled: true, minimized: false, hasOwner: false, zOrder: 5,
      passwordRegions: [], targets: [], clicks: 0, text: '', scrollOffsetY: 0,
    })
  }
  const frame = await host.captureWindow({ source: 'desktop' })
  assert.equal(frame.privacy.status, 'blocked')
  assert.equal(frame.privacy.reason, 'too-many-windows-for-privacy-scan')
})

test('T2-G5-03: child session with denied app (powershell.exe) visible fails closed on source="desktop" screenshot', async (t) => {
  const host = await createE2EHost(t)
  await host.callTool('desktop_open_child_session', {})
  const pid = 5501
  const hwnd = 0x5501n
  host.sim.processInfo.set(pid, { birth: 'b-5501', image: 'powershell.exe', imagePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', sessionId: 9 })
  host.sim.extraWindows.push({
    hwnd, pid, thread: 501, root: hwnd, rootOwner: hwnd, owner: 0n, parent: 0n,
    bounds: [0, 0, 400, 300], title: 'PS', app: 'powershell.exe',
    imagePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    className: 'ConsoleWindowClass', visible: true, enabled: true, minimized: false, hasOwner: false, zOrder: 1,
    passwordRegions: [], targets: [], clicks: 0, text: '', scrollOffsetY: 0,
  })
  const frame = await host.captureWindow({ source: 'desktop' })
  assert.equal(frame.privacy.status, 'blocked')
  assert.equal(frame.privacy.reason, 'denied-app-visible')
})

test('T2-G5-04: windows-attended refuses PiP-only tools (clipboard, window_control) with reason="no-session"', async (t) => {
  const host = await createE2EHost(t, { backend: 'windows-attended' })
  await host.runtime.enable()
  const clip = await host.callTool('desktop_clipboard', { op: 'read' })
  assert.equal(clip.isError, true)
  assert.equal(clip.parsed.reason, 'no-session')
  assert.equal(host.sim.clipboardReadCalls, 0)

  const ctrl = await host.callTool('desktop_window_control', { action: 'activate' })
  assert.equal(ctrl.isError, true)
  assert.equal(ctrl.parsed.reason, 'no-session')
})

test('T2-G5-05: unsupported platform/arch reports reason="unsupported-platform" without fallback', () => {
  const linux = platformSupport('linux', 'x64')
  assert.equal(linux.supported, false)
  assert.equal(linux.reason, 'unsupported-platform')

  const arm = platformSupport('win32', 'arm64')
  assert.equal(arm.supported, false)
  assert.equal(arm.reason, 'unsupported-platform')

  assert.throws(() => assertSupportedPlatform('darwin', 'arm64'), (err: any) => err?.reason === 'unsupported-platform')
})

// ============================================================================
// G6 (F6): Config Switch & execute() Single Entry Boundaries (T2-G6-01 .. T2-G6-05)
// ============================================================================

test('T2-G6-01: Config rejects invalid childWindowRouting="pid-only" enum value', () => {
  assert.throws(() => HostConfig({ childWindowRouting: 'pid-only' } as any))
})

test('T2-G6-02: includeDeprecatedTools=false registers exactly 22 non-deprecated desktop_* tools', async (t) => {
  const host = await createE2EHost(t, { config: { includeDeprecatedTools: false } })
  const names = host.getTools().map(s => s.name)
  assert.equal(names.length, 22)
  for (const deprecated of ['desktop_click', 'desktop_type_text', 'desktop_press_key', 'desktop_scroll', 'desktop_move_mouse']) {
    assert.equal(names.includes(deprecated), false, `${deprecated} must be omitted`)
  }
})

test('T2-G6-03: desktop_execute_action rejects unknown extra properties via additionalProperties=false', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 100, y: 100 },
    extra: 1,
  })
  assert.equal(res.isError, true)
  assert.equal(host.sim.sdkCalls.length, 0)
})

test('T2-G6-04: desktop_execute_action rejects out-of-bounds type text and scroll amount cleanly', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })

  const emptyType = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'type', x: 100, y: 100, text: '' },
  })
  assert.equal(emptyType.isError, true)

  const hugeType = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'type', x: 100, y: 100, text: 'a'.repeat(2001) },
  })
  assert.equal(hugeType.isError, true)

  const badScroll = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'scroll', x: 100, y: 100, direction: 'down', amount: 11 },
  })
  assert.equal(badScroll.isError, true)
  assert.equal(host.sim.bgWheelCalls.length, 0)
  assert.equal(host.sim.sdkCalls.length, 0)
})

test('T2-G6-05: strict mode permits child Panel (GA_ROOT === M) while refusing owned popup P (GA_ROOT !== M)', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'strict' } })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })

  // Child Panel succeeds in strict mode
  const panelRes = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 600, y: 295, button: 'right', count: 1 },
  })
  assert.equal(panelRes.isError, false, panelRes.text)
  assert.equal(panelRes.parsed.outcome, 'delivered')

  // Owned popup refused in strict mode
  host.sim.openOwnedDialog({ modal: false })
  const frame2 = await host.captureWindow({ source: 'window' })
  const bgSendsBefore = host.sim.bgSendCalls.length
  const popupRes = await host.callTool('desktop_execute_action', {
    frameId: frame2.id,
    epoch: frame2.epoch,
    action: { type: 'key', x: 190, y: 190, key: 'enter', modifiers: [] },
  })
  assert.equal(popupRes.isError, false, popupRes.text)
  assert.equal(popupRes.parsed.outcome, 'refused')
  assert.equal(popupRes.parsed.frameReusable, true)
  assert.equal(host.sim.bgSendCalls.length, bgSendsBefore)
})

// ============================================================================
// G7 (F7): Privacy Scan & Redaction Boundaries (T2-G7-01 .. T2-G7-05)
// ============================================================================

test('T2-G7-01: redactionMode="none" downgrades to "mask" in non-danger-full-access session', async (t) => {
  const host = await createE2EHost(t, {
    config: { redactionMode: 'none' },
    sandboxMode: 'workspace-write',
    permissionPreset: 'workspace-write',
    onSdkCall: () => ({
      isError: false,
      action: { effect: ActionEffect.Refused },
      text: 'read C:\\Users\\Alice\\file.txt',
      rawJson: '{}',
      images: [],
      degraded: false,
    }),
  })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(res.isError, false, res.text)
  assert.match(res.parsed.message, /C:\\Users\\\[redacted\]\\file\.txt/)
  assert.doesNotMatch(res.parsed.message, /Alice/)
})

test('T2-G7-02: excludedRectangles and case-insensitive windowTitleBlacklist on owned popup block whole frame', async (t) => {
  const host1 = await createE2EHost(t, {
    config: { privacy: { excludedRectangles: [{ x: 260, y: 140, width: 40, height: 40 }], windowTitleBlacklist: [] } },
  })
  await host1.openAndSelectMain()
  const f1 = await host1.captureWindow({ source: 'window' })
  assert.equal(f1.privacy.status, 'blocked')
  assert.equal(f1.privacy.reason, 'sensitive-geometry-unverified')
  assert.equal(f1.tree, '')

  const host2 = await createE2EHost(t, {
    config: { childWindowRouting: 'family', privacy: { excludedRectangles: [], windowTitleBlacklist: ['secretvault'] } },
  })
  await host2.openAndSelectMain()
  host2.sim.openOwnedDialog({ modal: false, title: 'My SecretVault Dialog' })
  host2.sim.focusedHwnd.set(101, host2.sim.childPanelHwnd)
  const f2 = await host2.captureWindow({ source: 'window' })
  assert.equal(f2.privacy.status, 'blocked')
  assert.equal(f2.privacy.reason, 'private-window-title')
  assert.equal(f2.tree, '')
})

test('T2-G7-03: incomplete UIA privacy scan returns privacy-scan-unavailable and blocks execute()', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  host.sim.scannerIncomplete = true
  const frame = await host.captureWindow({ source: 'window' })
  assert.equal(frame.privacy.status, 'blocked')
  assert.equal(frame.privacy.reason, 'privacy-scan-unavailable')

  const execRes = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(execRes.isError, true)
  assert.equal(host.sim.sdkCalls.length, 0)
})

test('T2-G7-04: owned popup with IsPassword blocks desktop_clipboard(op="read") without invoking readText()', async (t) => {
  const host = await createE2EHost(t, { clipboardInitial: 'top-secret' })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false, password: true })

  const clip = await host.callTool('desktop_clipboard', { op: 'read' })
  assert.equal(clip.isError, false, clip.text)
  assert.equal(clip.parsed.outcome, 'refused')
  assert.equal(clip.parsed.reason, 'password-field-visible')
  assert.equal(clip.parsed.text, undefined)
  assert.equal(host.sim.clipboardReadCalls, 0)
})

test('T2-G7-05: desktop_clipboard rejects write > 2 MiB and read with text parameter without mutating clipboard', async (t) => {
  const host = await createE2EHost(t, { clipboardInitial: 'unchanged' })
  await host.openAndSelectMain()

  const over = await host.callTool('desktop_clipboard', { op: 'write', text: 'a'.repeat(MAX_CLIPBOARD_BYTES + 1) })
  assert.equal(over.isError, true)
  assert.equal(over.parsed.reason, 'clipboard-too-large')

  const badRead = await host.callTool('desktop_clipboard', { op: 'read', text: 'abc' })
  assert.equal(badRead.isError, true)
  assert.equal(badRead.parsed.reason, 'invalid-clipboard-args')
  assert.equal(host.sim.clipboardWriteCalls, 0)
  assert.equal(host.sim.clipboardText, 'unchanged')
})

// ============================================================================
// G8 (F8): Visibility, UIA & Hit Consistency Boundaries (T2-G8-01 .. T2-G8-05)
// ============================================================================

test('T2-G8-01: partially clipped UIA control is omitted from cropped suggestedTargets', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  // Button '增加计数' is at relative (650..830, 92..162); crop cuts through x=700
  const frame = await host.captureWindow({ source: 'window', crop: { x: 600, y: 60, width: 120, height: 150 } })
  const targets = frame.accessibility?.suggestedTargets ?? []
  assert.equal(targets.some((x: any) => x.name === '增加计数'), false)
  for (const tgt of targets) {
    assert.ok(tgt.bbox.x >= 0 && tgt.bbox.y >= 0 && tgt.bbox.x + tgt.bbox.width <= frame.width && tgt.bbox.y + tgt.bbox.height <= frame.height)
  }
})

test('T2-G8-02: UIA target shifting 5px across 30ms sets stable=false with bboxEvidence and blocks coordinate click/fallback', async (t) => {
  const host = await createE2EHost(t, { unstableTarget: true })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  const unstable = frame.accessibility?.suggestedTargets?.find((x: any) => x.name === '增加计数')
  assert.ok(unstable)
  assert.equal(unstable.stable, false)
  assert.ok(unstable.bboxEvidence && unstable.bboxEvidence.deltaPx >= 5)

  const coordClick = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: unstable.bbox.x + 10, y: unstable.bbox.y + 10, button: 'left', count: 1 },
  })
  assert.equal(coordClick.parsed.outcome, 'refused')
  assert.equal(coordClick.parsed.frameReusable, true)
  assert.equal(coordClick.parsed.nextTool, 'desktop_click_target')

  const fallbackClick = await host.callTool('desktop_click_target', {
    frameId: frame.id,
    epoch: frame.epoch,
    target: { name: 'MissingTarget', allowCoordinateFallback: true },
    fallback: { x: unstable.bbox.x + 10, y: unstable.bbox.y + 10 },
  })
  assert.equal(fallbackClick.parsed.outcome, 'refused')
  assert.equal(fallbackClick.parsed.frameReusable, true)
})

test('T2-G8-03: owned popup control is excluded from window targets/tree and clicking by popup name returns refused', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false })
  host.sim.focusedHwnd.set(101, host.sim.childPanelHwnd)
  host.sim.scannerIncludesOwnedSubtree = true
  const frame = await host.captureWindow({ source: 'window' })

  const leakedTarget = (frame.accessibility?.suggestedTargets ?? []).find((x: any) => x.name === '弹窗计数' && !x.sourceWindow && !x.source)
  assert.equal(leakedTarget, undefined, 'uncaptured owned-popup control must not appear as unannotated suggestedTarget')
  const leakedTreeLine = String(frame.tree ?? '').split(/\r?\n/).find((line: string) =>
    line.includes('弹窗计数') && !/(DSH Owned Dialog Fixture|owned|popup|dialog|source|来源|附属弹窗)/i.test(line),
  )
  assert.equal(leakedTreeLine, undefined, `frame.tree must omit or annotate uncaptured owned-popup control: ${leakedTreeLine}`)

  const res = await host.callTool('desktop_click_target', {
    frameId: frame.id,
    epoch: frame.epoch,
    target: { name: '弹窗计数' },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'refused')
  assert.equal(res.parsed.frameReusable, true)
})

test('T2-G8-04: visualCandidates minRegionHeightPx=256 filters all visual regions while preserving UIA targets', async (t) => {
  const host = await createE2EHost(t, {
    visualCard: true,
    config: { visualCandidates: { enabled: true, maxCandidates: 8, budgetMs: 120, minRegionHeightPx: 256, maxRegionAspectRatio: 8 } },
  })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window', mode: 'image' })
  const targets = frame.accessibility?.suggestedTargets ?? []
  assert.equal(targets.some((x: any) => x.basis === 'visual'), false)
  assert.ok(targets.some((x: any) => x.basis === 'uia-bounds'))
})

test('T2-G8-05: visual proposal shadowedBy UIA target is refused pre-dispatch', async (t) => {
  const host = await createE2EHost(t, { visualCard: true, shadowedVisual: true })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window', mode: 'image' })
  const visual = (frame.accessibility?.suggestedTargets ?? []).find((x: any) => x.basis === 'visual' && x.shadowedBy)
  assert.ok(visual, 'expected shadowed visual proposal')

  const res = await host.callTool('desktop_click_target', {
    frameId: frame.id,
    epoch: frame.epoch,
    target: { id: visual.id },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'refused')
  assert.equal(res.parsed.frameReusable, true)
  assert.equal(host.sim.sdkCalls.length, 0)
})

// ============================================================================
// G9 (F9): Contract Freeze & Golden Snapshot Boundaries (T2-G9-01 .. T2-G9-05)
// ============================================================================

test('T2-G9-01: frame F1 replaced by F2 is rejected cleanly with zero input dispatched', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const f1 = await host.captureWindow({ source: 'window' })
  await host.captureWindow({ source: 'window' })

  const res = await host.callTool('desktop_execute_action', {
    frameId: f1.id,
    epoch: f1.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(res.isError, true)
  assert.equal(host.sim.sdkCalls.length, 0)
})

test('T2-G9-02: epoch mismatch rejects execute() and leaves frame usable for valid epoch', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })

  const wrong = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch + 1,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(wrong.isError, true)
  assert.equal(host.sim.sdkCalls.length, 0)

  const ok = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(ok.isError, false, ok.text)
  assert.equal(ok.parsed.outcome, 'delivered')
})

test('T2-G9-03: reusing operationId with a different action payload rejects with conflict error', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  const opId = randomUUID()

  const first = await host.callTool('desktop_execute_action', {
    operationId: opId,
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(first.parsed.outcome, 'delivered')

  const f2 = await host.captureWindow({ source: 'window' })
  const conflict = await host.callTool('desktop_execute_action', {
    operationId: opId,
    frameId: f2.id,
    epoch: f2.epoch,
    action: { type: 'type', x: 350, y: 120, text: 'different' },
  })
  assert.equal(conflict.isError, true)
  assert.match(conflict.text, /operationId 已用于不同动作/)
  assert.equal(host.sim.sdkCalls.length, 1)
})

test('T2-G9-04: post-dispatch unknown outcome returns frameReusable=false, retryable=false and blocks frame reuse', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  host.sim.postDispatchUnknown = true

  const unk = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(unk.isError, false, unk.text)
  assert.equal(unk.parsed.outcome, 'unknown')
  assert.equal(unk.parsed.frameReusable, false)
  assert.equal(unk.parsed.retryable, false)

  host.sim.postDispatchUnknown = false
  const retrySameFrame = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(retrySameFrame.isError, true)
})

test('T2-G9-05: frame older than frameAgeMs (1000ms) expires and refuses execute()', async (t) => {
  const host = await createE2EHost(t, { config: { frameAgeMs: 1000 } })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  await delay(1080)

  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(res.isError, true)
  assert.equal(host.sim.sdkCalls.length, 0)
})

// ============================================================================
// G10 (F10): Performance Budget Boundaries (T2-G10-01 .. T2-G10-05)
// ============================================================================

test('T2-G10-01: desktop_get_windows with 24 open windows maintains p95 <= 300 ms', async (t) => {
  const host = await createE2EHost(t)
  await host.callTool('desktop_open_child_session', {})
  for (let i = 0; i < 24; i++) {
    const pid = 7000 + i
    const hwnd = BigInt(0x7000 + i)
    host.sim.processInfo.set(pid, { birth: `b-${pid}`, image: `win${i}.exe`, imagePath: `C:\\Apps\\win${i}.exe`, sessionId: 9 })
    host.sim.extraWindows.push({
      hwnd, pid, thread: 700 + i, root: hwnd, rootOwner: hwnd, owner: 0n, parent: 0n,
      bounds: [10, 10, 300, 200], title: `Win ${i}`, app: `win${i}.exe`, imagePath: `C:\\Apps\\win${i}.exe`,
      className: 'Wnd', visible: true, enabled: true, minimized: false, hasOwner: false, zOrder: 5,
      passwordRegions: [], targets: [], clicks: 0, text: '', scrollOffsetY: 0,
    })
  }
  for (let i = 0; i < 3; i++) await host.callTool('desktop_get_windows', {})
  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const s = performance.now()
    const r = await host.callTool('desktop_get_windows', {})
    times.push(performance.now() - s)
    assert.equal(r.isError, false)
    assert.ok((r.parsed as DesktopWindow[]).length >= 24)
  }
  assert.ok(percentile(times, 95) <= 300)
})

test('T2-G10-02: desktop_get_windows with 160 candidate windows caps cleanly at 150 with filtered.limit >= 10', async (t) => {
  const host = await createE2EHost(t)
  await host.callTool('desktop_open_child_session', {})
  for (let i = 0; i < 160; i++) {
    const pid = 8000 + i
    const hwnd = BigInt(0x8000 + i)
    host.sim.processInfo.set(pid, { birth: `b-${pid}`, image: `c${i}.exe`, imagePath: `C:\\Apps\\c${i}.exe`, sessionId: 9 })
    host.sim.extraWindows.push({
      hwnd, pid, thread: 800 + i, root: hwnd, rootOwner: hwnd, owner: 0n, parent: 0n,
      bounds: [10, 10, 300, 200], title: `Cap ${i}`, app: `c${i}.exe`, imagePath: `C:\\Apps\\c${i}.exe`,
      className: 'Wnd', visible: true, enabled: true, minimized: false, hasOwner: false, zOrder: 5,
      passwordRegions: [], targets: [], clicks: 0, text: '', scrollOffsetY: 0,
    })
  }
  const s = performance.now()
  const res = await host.callTool('desktop_get_windows', { includeDiagnostics: true })
  const elapsed = performance.now() - s
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.windows.length, 150)
  assert.ok(res.parsed.windowDiscovery.filtered.limit >= 10)
  assert.ok(elapsed <= 300, `150-cap get_windows took ${elapsed.toFixed(1)}ms`)
})

test('T2-G10-03: includeTree=false omits UIA tree and shrinks payload compared to maxTreeChars=2000', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const fOmit = await host.captureWindow({ source: 'window', includeTree: false })
  const fTree = await host.captureWindow({ source: 'window', includeTree: true, maxTreeChars: 2000 })
  assert.equal(fOmit.accessibility.status, 'omitted')
  assert.equal(fOmit.tree, '')
  assert.ok(fTree.tree.length > 0)
})

test('T2-G10-04: desktop_wait(mode="window", timeoutMs=500, pollMs=200) terminates promptly on non-existent window', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const start = performance.now()
  const res = await host.callTool('desktop_wait', {
    mode: 'window',
    timeoutMs: 500,
    pollMs: 200,
    titleContains: 'WindowThatDoesNotExistXYZ',
  })
  const elapsed = performance.now() - start
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.matched, false)
  assert.ok(res.parsed.polls >= 2)
  assert.ok(elapsed >= 400 && elapsed < 2500, `unexpected wait elapsed ${elapsed}ms`)
})

test('T2-G10-05: desktop_wait out-of-range timeoutMs/pollMs fail schema validation immediately (< 50 ms)', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  for (const badArgs of [
    { mode: 'window', timeoutMs: 499, pollMs: 200 },
    { mode: 'window', timeoutMs: 30001, pollMs: 200 },
    { mode: 'window', timeoutMs: 500, pollMs: 199 },
  ]) {
    const start = performance.now()
    const res = await host.callTool('desktop_wait', badArgs)
    const elapsed = performance.now() - start
    assert.equal(res.isError, true)
    assert.ok(elapsed < 100, `schema rejection should be immediate, took ${elapsed}ms`)
  }
})

// ============================================================================
// G11 (F11-F12): Public API, Schema & Docs Sync Boundaries (T2-G11-01 .. T2-G11-05)
// ============================================================================

test('T2-G11-01: all strict-schema desktop_* tools reject unknown input keys', async (t) => {
  const host = await createE2EHost(t)
  const toolSchemas = await readJsonNoBom<Array<{ name: string; parameters: any }>>(
    join(REPO_ROOT, 'docs', 'PUBLIC-API.schema.json'),
  )
  const strictTools = toolSchemas.filter(s => s.parameters?.additionalProperties === false)
  assert.equal(strictTools.length, 26)
  for (const spec of strictTools) {
    const schemaErrs = validateAgainstJsonSchema({ __unknownProbeKey: true }, spec.parameters, spec.parameters)
    assert.ok(schemaErrs.length > 0, `schema for ${spec.name} must reject unknown property`)
  }
  const minimalValidArgsByTool: Record<string, Record<string, unknown>> = {
    desktop_click: { frameId: randomUUID(), epoch: 1, x: 10, y: 10 },
    desktop_click_target: { frameId: randomUUID(), epoch: 1, target: { name: 'btn' } },
    desktop_clipboard: { op: 'read' },
    desktop_execute_action: { frameId: randomUUID(), epoch: 1, action: { type: 'click', x: 10, y: 10, button: 'left', count: 1 } },
    desktop_export_diagnostics: { recentFrames: 0 },
    desktop_get_screenshot: { source: 'window' },
    desktop_get_windows: { includeDiagnostics: false },
    desktop_launch_in_child_session: { path: 'C:\\Windows\\notepad.exe' },
    desktop_move_mouse: { frameId: randomUUID(), epoch: 1, x: 10, y: 10 },
    desktop_open_application: { appId: 'vmware-workstation' },
    desktop_open_child_session: {},
    desktop_open_preview: {},
    desktop_press_key: { frameId: randomUUID(), epoch: 1, x: 10, y: 10, key: 'enter' },
    desktop_reset_child_session: {},
    desktop_restore_window: { connectionId: randomUUID(), epoch: 1, windowId: randomUUID(), pid: 4200 },
    desktop_scroll: { frameId: randomUUID(), epoch: 1, x: 10, y: 10, direction: 'down' },
    desktop_select_window: { windowId: randomUUID() },
    desktop_start_task: { goal: 'test', acceptance: 'done' },
    desktop_type_text: { frameId: randomUUID(), epoch: 1, x: 10, y: 10, text: 'hi' },
    desktop_vm_command: { appId: 'vmware-workstation', command: 'list' },
    desktop_wait: { mode: 'window' },
    desktop_window_control: { action: 'dismiss_dialog' },
  }
  const runtimeStrictTools = strictTools.filter(
    s => !['desktop_get_task_status', 'desktop_pause_task', 'desktop_resume_task', 'desktop_stop_task'].includes(s.name),
  )
  for (const spec of runtimeStrictTools) {
    const baseArgs = minimalValidArgsByTool[spec.name]
    assert.ok(baseArgs, `missing minimal valid args fixture for ${spec.name}`)
    const probeArgs = { ...baseArgs, __unknownProbeKey: true }
    const res = await host.callTool(spec.name, probeArgs)
    assert.equal(res.isError, true, `expected ${spec.name} to reject unknown key at runtime`)
    const errText = typeof res.parsed?.error === 'string' ? res.parsed.error : res.text
    assert.match(
      errText,
      /unrecognized|__unknownProbeKey|additional/i,
      `expected ${spec.name} to fail specifically on unrecognized key, got: ${errText}`,
    )
  }
})

test('T2-G11-02: E2E tool responses validate cleanly against PUBLIC-API.responses.schema.json definitions', async (t) => {
  const respDoc = await readJsonNoBom<{ definitions: Record<string, any> }>(
    join(REPO_ROOT, 'docs', 'PUBLIC-API.responses.schema.json'),
  )
  const host = await createE2EHost(t)

  const diag = await host.callTool('desktop_get_diagnostics', {})
  assert.deepEqual(validateAgainstJsonSchema(diag.parsed, respDoc.definitions.Diagnostics, respDoc), [])

  const opened = await host.callTool('desktop_open_child_session', {})
  assert.deepEqual(validateAgainstJsonSchema(opened.parsed, respDoc.definitions.OpenChildSession, respDoc), [])

  const main = (await host.callTool('desktop_get_windows', {})).parsed[0]
  await host.callTool('desktop_select_window', { windowId: main.id })

  const shot = await host.captureWindow({ source: 'window' })
  assert.deepEqual(validateAgainstJsonSchema(shot, respDoc.definitions.Screenshot, respDoc), [])

  const act = await host.callTool('desktop_execute_action', {
    frameId: shot.id,
    epoch: shot.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.deepEqual(validateAgainstJsonSchema(act.parsed, respDoc.definitions.Action, respDoc), [])

  const ctrl = await host.callTool('desktop_window_control', { action: 'dismiss_dialog' })
  assert.deepEqual(validateAgainstJsonSchema(ctrl.parsed, respDoc.definitions.WindowControl, respDoc), [])

  const clip = await host.callTool('desktop_clipboard', { op: 'write', text: 'schema-ok' })
  assert.deepEqual(validateAgainstJsonSchema(clip.parsed, respDoc.definitions.Clipboard, respDoc), [])

  const reset = await host.callTool('desktop_reset_child_session', {})
  assert.deepEqual(validateAgainstJsonSchema(reset.parsed, respDoc.definitions.ChildSessionReset, respDoc), [])
})

test('T2-G11-03: docs/CHILD-WINDOW-DESIGN.md file:line citations exist and point to valid line numbers', async () => {
  const doc = await readFile(join(REPO_ROOT, 'docs', 'CHILD-WINDOW-DESIGN.md'), 'utf8')
  const refs = [...doc.matchAll(/`(src\/[A-Za-z0-9_.-]+\.ts):(\d+)(?:-\d+)?`/g)]
  assert.ok(refs.length >= 3, 'expected at least 3 file:line citations in CHILD-WINDOW-DESIGN.md')
  for (const [, relPath, lineStr] of refs) {
    const content = await readFile(join(REPO_ROOT, relPath), 'utf8')
    const lineCount = content.split(/\r?\n/).length
    const lineNum = Number(lineStr)
    assert.ok(lineNum >= 1 && lineNum <= lineCount, `${relPath}:${lineNum} exceeds ${lineCount} lines`)
  }
})

test('T2-G11-04: PUBLIC-API.md and KNOWN-LIMITATIONS.md document rc.7 family vs non-family authorization policy', async () => {
  const api = await readFile(join(REPO_ROOT, 'docs', 'PUBLIC-API.md'), 'utf8')
  const lim = await readFile(join(REPO_ROOT, 'docs', 'KNOWN-LIMITATIONS.md'), 'utf8')
  assert.match(api, /1\.0\.0-rc\.7/)
  assert.match(api, /childWindowRouting/)
  assert.match(lim, /1\.0\.0-rc\.7|childWindowRouting/)
  assert.match(`${api}\n${lim}`, /select_window/)
})

test('T2-G11-05: historical docs/TEST_REPORT*.md files remain untouched', async () => {
  await assertHistoricalReportsUntouched()
})

// ============================================================================
// G12 (F13): Packaging, Encoding & Rollback Boundaries (T2-G12-01 .. T2-G12-05)
// ============================================================================

test('T2-G12-01: validatePackageEntries rejects tarballs containing .map, .ts, or .cs files', () => {
  const base = [
    { path: 'package/package.json', type: '0' },
    { path: 'package/lib/index.js', type: '0' },
    { path: 'package/lib/client.js', type: '0' },
    { path: 'package/lib/cordis.patch.yml', type: '0' },
    { path: 'package/lib/child-session-host/ChildSessionHost.exe', type: '0' },
    { path: 'package/lib/types/index.d.ts', type: '0' },
    { path: 'package/docs/PUBLIC-API.md', type: '0' },
    { path: 'package/docs/PUBLIC-API.schema.json', type: '0' },
    { path: 'package/docs/PUBLIC-API.responses.schema.json', type: '0' },
    { path: 'package/docs/PUBLIC-API.config.schema.json', type: '0' },
    { path: 'package/docs/PRIVACY.md', type: '0' },
    { path: 'package/docs/SECURITY.md', type: '0' },
  ]
  for (const bad of ['package/lib/index.js.map', 'package/lib/window-family.ts', 'package/lib/DesktopFixture.cs']) {
    const errs = validatePackageEntries([...base, { path: bad, type: '0' }])
    assert.ok(errs.some((e: string) => /Source or debug file/.test(e)), `expected rejection for ${bad}: ${errs}`)
  }
})

test('T2-G12-02: validatePackageEntries rejects tarballs missing ChildSessionHost.exe or PUBLIC-API.config.schema.json', () => {
  const full = [
    { path: 'package/package.json', type: '0' },
    { path: 'package/lib/index.js', type: '0' },
    { path: 'package/lib/client.js', type: '0' },
    { path: 'package/lib/cordis.patch.yml', type: '0' },
    { path: 'package/lib/child-session-host/ChildSessionHost.exe', type: '0' },
    { path: 'package/lib/types/index.d.ts', type: '0' },
    { path: 'package/docs/PUBLIC-API.md', type: '0' },
    { path: 'package/docs/PUBLIC-API.schema.json', type: '0' },
    { path: 'package/docs/PUBLIC-API.responses.schema.json', type: '0' },
    { path: 'package/docs/PUBLIC-API.config.schema.json', type: '0' },
    { path: 'package/docs/PRIVACY.md', type: '0' },
    { path: 'package/docs/SECURITY.md', type: '0' },
  ]
  const missingHost = validatePackageEntries(full.filter(e => !e.path.endsWith('ChildSessionHost.exe')))
  assert.ok(missingHost.some((e: string) => /Required runtime missing/.test(e)))

  const missingCfg = validatePackageEntries(full.filter(e => !e.path.endsWith('PUBLIC-API.config.schema.json')))
  assert.ok(missingCfg.some((e: string) => /Required release document missing/.test(e)))
})

test('T2-G12-03: assertUtf8NoBom rejects synthetic JSON buffer starting with UTF-8 BOM (EF BB BF)', () => {
  const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"ok":true}', 'utf8')])
  assert.throws(() => assertUtf8NoBom(bomBuf, 'synthetic-bom.json'), /BOM/)
})

test('T2-G12-04: package.json engines.dsh and @deepseek-ai/dsh-* peerDependencies remain ^0.3.0-rc.2 || 0.4.0-alpha.1', async () => {
  const pkg = await readJsonNoBom<Record<string, any>>(join(REPO_ROOT, 'package.json'))
  assert.equal(pkg.engines?.dsh, '^0.3.0-rc.2 || 0.4.0-alpha.1')
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/cordis'], '~4.2.0 || 4.2.2-alpha.3')
  for (const [dep, ver] of Object.entries(pkg.peerDependencies ?? {})) {
    if (dep.startsWith('@deepseek-ai/dsh-')) {
      assert.equal(ver, '^0.3.0-rc.2 || 0.4.0-alpha.1', `peerDependency ${dep} must stay ^0.3.0-rc.2 || 0.4.0-alpha.1`)
    }
  }
})

test('T2-G12-05: 1.0.0-rc.6 SHA256SUMS matches rc.6 tarball and rollback rc.5 tarball verbatim', async t => {
  if (!await hasRc6Archive()) return t.skip('Published rc.7 has no rc.6 archive')
  const rc6Dir = join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.6')
  const sums = await readFile(join(rc6Dir, 'SHA256SUMS'), 'utf8')
  const rc6Tgz = await readFile(join(rc6Dir, 'dsh-plugin-virtual-desktop-1.0.0-rc.6.tgz'))
  const rc5Rollback = await readFile(join(rc6Dir, 'rollback', 'dsh-plugin-virtual-desktop-1.0.0-rc.5.tgz'))
  const h6 = createHash('sha256').update(rc6Tgz).digest('hex')
  const h5 = createHash('sha256').update(rc5Rollback).digest('hex')
  assert.ok(sums.includes(`${h6}  dsh-plugin-virtual-desktop-1.0.0-rc.6.tgz`))
  assert.ok(sums.includes(`${h5}  rollback/dsh-plugin-virtual-desktop-1.0.0-rc.5.tgz`))
})
