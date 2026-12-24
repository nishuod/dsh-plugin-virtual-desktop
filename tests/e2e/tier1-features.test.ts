import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { WindowsBackgroundInput } from '../../src/background-input.ts'
import { BackgroundScrollRefused, WindowsBackgroundScroller } from '../../src/background-scroll.ts'
import type { DesktopWindow } from '../../src/native-contract.ts'
import { NativeSession } from '../../src/native-session.ts'
import { ActionEffect } from '@trycua/cua-driver'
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
  runNodeScript,
  runNpmScript,
  waitForCondition,
  WindowFamilySim,
} from './harness.ts'

// @ts-ignore ESM build helper
import { verifyTarball } from '../../scripts/verify-package.mjs'

async function collectJsonFiles(dir: string, skipDirs = new Set(['node_modules', '.git', 'evidence'])): Promise<string[]> {
  const out: string[] = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) {
        out.push(...await collectJsonFiles(full, skipDirs))
      }
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      out.push(full)
    }
  }
  return out
}

// ============================================================================
// G1 (F1): Deterministic 4-Window Fixture (T1-G1-01 .. T1-G1-05)
// ============================================================================

test('T1-G1-01: fixture launches in clean temp dir and writes UTF-8 no-BOM fixture-state.json with deterministic main rect', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: '' })
  const rawBuf = await readFile(fx.statePath)
  assertUtf8NoBom(rawBuf, 'fixture-state.json')
  const state = await fx.readState()
  assert.equal(state.pid, fx.pid)
  assert.ok(state.pid > 0)
  assert.equal(state.windowX, 250)
  assert.equal(state.windowY, 100)
  assert.equal(state.windowWidth, 900)
  assert.equal(state.windowHeight, 680)
  assert.ok(state.mainHwnd > 0)
})

test('T1-G1-02: main form is visible, enabled, non-minimized, with GA_ROOT(hwnd) === hwnd and hasOwner === false', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  const win32 = await getWin32Inspector()
  const mainHwnd = BigInt(fx.initialState.mainHwnd)
  win32.withPerMonitorV2(() => {
    const info = win32.inspectWindow(mainHwnd)
    assert.equal(info.pid, fx.pid)
    assert.equal(info.title, 'DSH Desktop Test Fixture')
    assert.equal(info.visible, true)
    assert.equal(info.enabled, true)
    assert.equal(info.iconic, false)
    assert.equal(info.gaRoot, mainHwnd)
    assert.equal(info.gwOwner, 0n)
  })
})

test('T1-G1-03: owned ShowDialog popup has GW_OWNER === mainHwnd, GA_ROOTOWNER === mainHwnd, and fixed geometry', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  const win32 = await getWin32Inspector()
  await fx.sendCommand('open-owned-dialog', { waitAck: false })
  const state = await fx.waitForState(s => s.ownedDialogOpen && s.ownedDialogHwnd > 0, 'owned dialog open')
  const mainHwnd = BigInt(state.mainHwnd)
  const popupHwnd = BigInt(state.ownedDialogHwnd)
  win32.withPerMonitorV2(() => {
    const info = win32.inspectWindow(popupHwnd)
    assert.equal(info.pid, fx.pid)
    assert.equal(info.visible, true)
    assert.equal(info.gwOwner, mainHwnd)
    assert.equal(info.gaRoot, popupHwnd)
    assert.equal(info.gaRootOwner, mainHwnd)
    assert.deepEqual(
      { left: info.rect.left, top: info.rect.top, width: info.rect.width, height: info.rect.height },
      { left: 5, top: 100, width: 240, height: 220 },
    )
  })
})

test('T1-G1-04: second top-level form shares PID with distinct HWND, GW_OWNER === 0, GA_ROOTOWNER === self, and fixed geometry', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  const win32 = await getWin32Inspector()
  await fx.sendCommand('open-second-window')
  const state = await fx.waitForState(s => s.secondWindowOpen && s.secondWindowHwnd > 0, 'second top-level open')
  const mainHwnd = BigInt(state.mainHwnd)
  const secondHwnd = BigInt(state.secondWindowHwnd)
  assert.notEqual(secondHwnd, mainHwnd)
  win32.withPerMonitorV2(() => {
    const info = win32.inspectWindow(secondHwnd)
    assert.equal(info.pid, fx.pid)
    assert.equal(info.visible, true)
    assert.equal(info.gwOwner, 0n)
    assert.equal(info.gaRoot, secondHwnd)
    assert.equal(info.gaRootOwner, secondHwnd)
    assert.deepEqual(
      { left: info.rect.left, top: info.rect.top, width: info.rect.width, height: info.rect.height },
      { left: 5, top: 340, width: 240, height: 220 },
    )
  })
})

test('T1-G1-05: main form contains child Panel with distinct child HWND (IsChild && GA_ROOT === mainHwnd) and PerMonitorV2 manifest', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  const win32 = await getWin32Inspector()
  const mainHwnd = BigInt(fx.initialState.mainHwnd)
  const panelHwnd = BigInt(fx.initialState.childPanelHwnd)
  assert.ok(panelHwnd > 0n)
  assert.notEqual(panelHwnd, mainHwnd)
  win32.withPerMonitorV2(() => {
    assert.equal(win32.isChild(mainHwnd, panelHwnd), true)
    const panelInfo = win32.inspectWindow(panelHwnd)
    assert.equal(panelInfo.gaRoot, mainHwnd)
  })
  const manifestText = await readFile(join(REPO_ROOT, 'tests', 'fixtures', 'fixture.manifest'), 'utf8')
  assert.match(manifestText, /PerMonitorV2/)
})

// ============================================================================
// G2 (F2): Deterministic Fault Injection (T1-G2-01 .. T1-G2-05)
// ============================================================================

test('T1-G2-01: DSH_VD_FIXTURE_MODE=normal operates without modal lock', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'normal' })
  assert.equal(fx.initialState.fixtureMode, 'normal')
  assert.equal(fx.initialState.mainEnabled, true)
  assert.equal(fx.initialState.ownedDialogOpen, false)
  assert.equal(fx.initialState.closing, false)
})

test('T1-G2-02: DSH_VD_FIXTURE_MODE=modal-blocking opens owned modal dialog and disables main form', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'modal-blocking' })
  const win32 = await getWin32Inspector()
  const state = await fx.waitForState(
    s => s.fixtureMode === 'modal-blocking' && s.ownedDialogOpen && s.ownedDialogHwnd > 0 && !s.mainEnabled,
    'modal-blocking active',
  )
  const mainHwnd = BigInt(state.mainHwnd)
  const popupHwnd = BigInt(state.ownedDialogHwnd)
  win32.withPerMonitorV2(() => {
    assert.equal(win32.isEnabled(mainHwnd), false)
    assert.equal(win32.isEnabled(popupHwnd), true)
    assert.equal(win32.inspectWindow(popupHwnd).visible, true)
    assert.equal(win32.inspectWindow(mainHwnd).gwEnabledPopup, popupHwnd)
  })
})

test('T1-G2-03: DSH_VD_FIXTURE_MODE=resize deterministically changes dimensions and updates fixture-state.json', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'resize' })
  const state = await fx.waitForState(
    s => s.fixtureMode === 'resize' && s.resized && s.resizeCount >= 1 && (s.windowWidth === 960 || s.windowWidth === 1000),
    'resize fault triggered',
  )
  assert.ok(state.windowWidth === 960 || state.windowWidth === 1000)
  assert.ok(state.windowHeight === 700 || state.windowHeight === 720)
})

test('T1-G2-04: DSH_VD_FIXTURE_MODE=closing enters closing state and closes cleanly without orphan hang', { skip: !IS_WIN_X64 }, async (t) => {
  const fx = await launchIsolatedFixture(t, { mode: 'closing' })
  const win32 = await getWin32Inspector()
  const state = await fx.waitForState(
    s => s.fixtureMode === 'closing' && s.closing && s.closingPhase === 'closing' && !s.mainEnabled,
    'closing phase entered',
  )
  const mainHwnd = BigInt(state.mainHwnd)
  const closedPromise = once(fx.child, 'close')
  assert.equal(win32.postClose(mainHwnd), true)
  const [exitCode] = await closedPromise as [number | null, NodeJS.Signals | null]
  assert.equal(exitCode, 0)
  const finalState = await fx.readState()
  assert.equal(finalState.closingPhase, 'closed')
  assert.equal(finalState.closed, true)
})

test('T1-G2-05: modal-blocking launch followed by isolated normal launch has zero cross-run state leakage', { skip: !IS_WIN_X64 }, async (t) => {
  const fx1 = await launchIsolatedFixture(t, { mode: 'modal-blocking' })
  await fx1.waitForState(s => s.ownedDialogOpen && !s.mainEnabled, 'first run modal')
  await fx1.close()

  const fx2 = await launchIsolatedFixture(t, { mode: 'normal' })
  assert.equal(fx2.initialState.fixtureMode, 'normal')
  assert.equal(fx2.initialState.mainEnabled, true)
  assert.equal(fx2.initialState.ownedDialogOpen, false)
  assert.equal(fx2.initialState.windowWidth, 900)
  assert.equal(fx2.initialState.windowHeight, 680)
})

// ============================================================================
// G3 (F3): Single-Source Window-Family Classifier (T1-G3-01 .. T1-G3-05)
// ============================================================================

test('T1-G3-01: bound main window M in family mode delivers click and consumes frame', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'delivered')
  assert.equal(res.parsed.frameReusable, false)
  assert.equal(host.sim.getMain().clicks, 1)
})

test('T1-G3-02: child Panel HWND C (IsChild(M, C)) routes background click and scroll identically across modules', async (t) => {
  const wf = await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()

  // Verify shared module is imported by background-input, background-scroll, and native-runtime without same-PID shortcut
  const [biSrc, bsSrc, nrSrc] = await Promise.all([
    readFile(join(REPO_ROOT, 'src', 'background-input.ts'), 'utf8'),
    readFile(join(REPO_ROOT, 'src', 'background-scroll.ts'), 'utf8'),
    readFile(join(REPO_ROOT, 'src', 'native-runtime.ts'), 'utf8'),
  ])
  assert.match(biSrc, /window-family/)
  assert.match(bsSrc, /window-family/)
  assert.match(nrSrc, /window-family/)
  assert.equal(typeof wf.isWindowInFamily, 'function')

  const frame1 = await host.captureWindow({ source: 'window' })
  // childPanel bounds [810, 355, 1080, 470] -> frame offset (600, 295)
  const clickRes = await host.callTool('desktop_execute_action', {
    frameId: frame1.id,
    epoch: frame1.epoch,
    action: { type: 'click', x: 600, y: 295, button: 'right', count: 1 },
  })
  assert.equal(clickRes.isError, false, clickRes.text)
  assert.equal(clickRes.parsed.outcome, 'delivered')
  assert.equal(host.sim.getChildPanel().clicks, 1)

  const frame2 = await host.captureWindow({ source: 'window' })
  const scrollRes = await host.callTool('desktop_execute_action', {
    frameId: frame2.id,
    epoch: frame2.epoch,
    action: { type: 'scroll', x: 600, y: 295, direction: 'down', amount: 2 },
  })
  assert.equal(scrollRes.isError, false, scrollRes.text)
  assert.equal(scrollRes.parsed.outcome, 'delivered')
  assert.equal(host.sim.getChildPanel().scrollOffsetY, 120)
})

test('T1-G3-03: owned popup P (GA_ROOTOWNER(P) === GA_ROOTOWNER(M)) routes action without second select_window', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false })
  const frame = await host.captureWindow({ source: 'window' })

  const keyRes = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 190, y: 190, key: 'enter', modifiers: [] },
  })
  assert.equal(keyRes.isError, false, keyRes.text)
  assert.equal(keyRes.parsed.outcome, 'delivered')
  assert.ok(host.sim.bgSendCalls.some(c => c.hwnd === host.sim.ownedPopupHwnd))
})

test('T1-G3-04: nested owned dialog P2 (Owner=P1, Owner(P1)=M) shares GA_ROOTOWNER(M) and routes in family mode', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openNestedOwnedDialog()
  const frame = await host.captureWindow({ source: 'window' })
  assert.equal(frame.width, 200)
  assert.equal(frame.height, 160)

  const keyRes = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 100, y: 80, key: 'enter', modifiers: [] },
  })
  assert.equal(keyRes.isError, false, keyRes.text)
  assert.equal(keyRes.parsed.outcome, 'delivered')
  assert.ok(host.sim.bgSendCalls.some(c => c.hwnd === host.sim.ownedPopup2Hwnd))
})

test('T1-G3-05: same-PID independent top-level T2 (Owner=null) is refused pre-dispatch with zero same-PID shortcut', async (t) => {
  const wf = await importWindowFamilyModule()
  const sim = new WindowFamilySim()
  sim.openUnownedToplevel()
  const port = sim.createBackgroundInputPort()
  const scrollPort = sim.createBackgroundScrollPort()

  // Direct family classifier check
  assert.equal(wf.isWindowInFamily(port, sim.mainHwnd, sim.pid, sim.unownedToplevelHwnd, 'family'), false)

  // BackgroundInput & BackgroundScroller must both refuse unowned same-PID top-level
  const bgInput = new WindowsBackgroundInput(port)
  const bgScroll = new WindowsBackgroundScroller(scrollPort)
  sim.focusedHwnd.set(101, sim.unownedToplevelHwnd)
  assert.throws(() => bgInput.key(sim.mainHwnd.toString(), sim.pid, 'enter', []))
  assert.throws(
    () => bgScroll.scroll(sim.mainHwnd.toString(), sim.pid, 20, 380, 'down', 2),
    (err: unknown) => err instanceof BackgroundScrollRefused && /未命中|授权|窗口族|family|未发送输入/i.test(err.message),
  )

  // Opaque-box tool check when focus belongs to unowned T2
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
  assert.equal(res.parsed.retryable, true)
  assert.equal(host.sim.bgSendCalls.length, 0)
})

// ============================================================================
// G4 (F4): Owned-Popup Routing & Multi-Toplevel Isolation (T1-G4-01 .. T1-G4-05)
// ============================================================================

test('T1-G4-01: desktop_get_windows(includeDiagnostics=true) discovers M, owned popup P (hasOwner=true), and unowned T2 (hasOwner=false)', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.callTool('desktop_open_child_session', {})
  host.sim.openOwnedDialog({ modal: false, overlapMain: false })
  host.sim.openUnownedToplevel({ overlapMain: false })

  const res = await host.callTool('desktop_get_windows', { includeDiagnostics: true })
  assert.equal(res.isError, false, res.text)
  const { windows, windowDiscovery } = res.parsed as { windows: DesktopWindow[]; windowDiscovery: any }
  const main = windows.find(w => w.title === 'DSH Desktop Test Fixture')
  const popup = windows.find(w => w.title === 'DSH Owned Dialog Fixture')
  const second = windows.find(w => w.title === 'DSH Second Window Fixture')
  assert.ok(main && main.hasOwner === false)
  assert.ok(popup && popup.hasOwner === true)
  assert.ok(second && second.hasOwner === false)
  assert.ok(windowDiscovery && windowDiscovery.workerEligible >= 3)
})

test('T1-G4-02: with M selected in family mode, action routes to owned popup P without second select_window approval', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  const { main } = await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false })
  const frame = await host.captureWindow({ source: 'window' })

  const selectRequestsBefore = host.requests.filter(r => r.toolName === 'desktop_select_window').length
  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'type', x: 190, y: 190, text: 'confirmed' },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'delivered')
  assert.equal(host.sim.getOwnedPopup().text, 'confirmed')
  assert.equal(host.sim.bgReplaceCalls.some(c => c.hwnd === host.sim.ownedPopupHwnd), true)
  assert.equal(host.sim.sdkCalls.length, 0)
  assert.equal(host.requests.filter(r => r.toolName === 'desktop_select_window').length, selectRequestsBefore)
  const status = await host.callTool('desktop_get_task_status', {})
  assert.equal(status.parsed.window.id, main.id)
})

test('T1-G4-03: explicit desktop_select_window(T2.id) advances epoch and routes new screenshot/action to T2', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  const { state: s1 } = await host.openAndSelectMain()
  host.sim.openUnownedToplevel({ overlapMain: false })
  const listRes = await host.callTool('desktop_get_windows', {})
  const t2 = (listRes.parsed as DesktopWindow[]).find(w => w.title === 'DSH Second Window Fixture')
  assert.ok(t2)

  const sel2 = await host.callTool('desktop_select_window', { windowId: t2.id })
  assert.equal(sel2.isError, false, sel2.text)
  assert.equal(sel2.parsed.epoch, s1.epoch + 1)
  assert.equal(sel2.parsed.window.id, t2.id)

  const frame2 = await host.captureWindow({ source: 'window' })
  assert.equal(frame2.windowId, t2.id)
  const actRes = await host.callTool('desktop_execute_action', {
    frameId: frame2.id,
    epoch: frame2.epoch,
    action: { type: 'click', x: 80, y: 60, button: 'left', count: 1 },
  })
  assert.equal(actRes.isError, false, actRes.text)
  assert.equal(actRes.parsed.outcome, 'delivered')
  assert.equal(host.sim.getUnownedToplevel().clicks, 1)
})

test('T1-G4-04: dismiss_dialog closes blocking owned modal P while preserving main window M binding', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  const { main } = await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: true })

  const ctrlRes = await host.callTool('desktop_window_control', { action: 'dismiss_dialog' })
  assert.equal(ctrlRes.isError, false, ctrlRes.text)
  assert.equal(ctrlRes.parsed.action, 'dismiss_dialog')
  assert.ok(ctrlRes.parsed.outcome === 'closed' || ctrlRes.parsed.outcome === 'close-requested')
  assert.equal(ctrlRes.parsed.state.window.id, main.id)
  assert.equal(host.sim.ownedPopupOpen, false)
})

test('T1-G4-05: desktop_window_control(activate, windowId=T2.id) activates T2 and recommends desktop_select_window', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openUnownedToplevel({ overlapMain: false })
  const windows = (await host.callTool('desktop_get_windows', {})).parsed as DesktopWindow[]
  const t2 = windows.find(w => w.title === 'DSH Second Window Fixture')!

  const ctrlRes = await host.callTool('desktop_window_control', { action: 'activate', windowId: t2.id })
  assert.equal(ctrlRes.isError, false, ctrlRes.text)
  assert.equal(ctrlRes.parsed.outcome, 'activated')
  assert.equal(ctrlRes.parsed.windowId, t2.id)
  assert.equal(ctrlRes.parsed.nextTool, 'desktop_select_window')
})

// ============================================================================
// G5 (F5): Desktop-Frame & Child-Session Safety Boundaries (T1-G5-01 .. T1-G5-05)
// ============================================================================

test('T1-G5-01: desktop_get_screenshot(source="desktop") returns windowId: null, privacy.status: "clear", imageMode: "attachment"', async (t) => {
  const host = await createE2EHost(t)
  await host.callTool('desktop_open_child_session', {})
  const frame = await host.captureWindow({ source: 'desktop' })
  assert.equal(frame.source, 'desktop')
  assert.equal(frame.windowId, null)
  assert.equal(frame.privacy?.status, 'clear')
  assert.ok(frame.imageMode === 'attachment' || frame.imageMode === 'unavailable')
})

test('T1-G5-02: frame from source="desktop" (windowId: null) is rejected by execute() with zero OS/SDK input', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const desktopFrame = await host.captureWindow({ source: 'desktop' })
  assert.equal(desktopFrame.windowId, null)

  const res = await host.callTool('desktop_execute_action', {
    frameId: desktopFrame.id,
    epoch: desktopFrame.epoch,
    action: { type: 'click', x: 100, y: 100, button: 'left', count: 1 },
  })
  assert.equal(res.isError, true)
  assert.equal(typeof res.parsed.reason, 'string')
  assert.equal(typeof res.parsed.nextTool, 'string')
  assert.equal(host.sim.sdkCalls.length, 0)
  assert.equal(host.sim.bgSendCalls.length, 0)
})

test('T1-G5-03: child-session disconnect reports session-lost and never falls back to windows-attended', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  host.disconnectTransport()

  const taskStatus = await host.callTool('desktop_get_task_status', {})
  assert.equal(taskStatus.isError, false, taskStatus.text)
  assert.equal(taskStatus.parsed.childSessionHistory.state, 'session-lost')
  assert.equal(taskStatus.parsed.nextTool, 'desktop_open_child_session')
  assert.notEqual(taskStatus.parsed.backend, 'windows-attended')

  const diag = await host.callTool('desktop_get_diagnostics', {})
  assert.equal(diag.isError, false, diag.text)
  assert.equal(diag.parsed.childSessionHistory.state, 'session-lost')
  assert.equal(diag.parsed.nextTool, 'desktop_open_child_session')
  assert.notEqual(diag.parsed.desktop.activeBackend, 'windows-attended')
})

test('T1-G5-04: real cursor move action is refused in PiP without consuming frame and with zero movePointer calls', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })

  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'move', x: 50, y: 50 },
  })
  assert.equal(res.isError, true)
  assert.equal(host.sim.movePointerCalls.length, 0)
  // Frame remains unconsumed and reusable
  const followUp = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(followUp.isError, false, followUp.text)
  assert.equal(followUp.parsed.outcome, 'delivered')
})

test('T1-G5-05: Alt+F4 and Alt+Tab system shortcuts are refused pre-dispatch in PiP without sending keys', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })

  const f4 = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 50, y: 50, key: 'F4', modifiers: ['alt'] },
  })
  assert.equal(f4.isError, true)

  const tab = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 50, y: 50, key: 'tab', modifiers: ['alt'] },
  })
  assert.equal(tab.isError, true)
  assert.equal(host.sim.bgSendCalls.length, 0)
  assert.equal(host.sim.sdkCalls.length, 0)

  // Frame remains unconsumed
  const followUp = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(followUp.parsed.outcome, 'delivered')
})

// ============================================================================
// G6 (F6): childWindowRouting Config Switch & execute() Single Entry (T1-G6-01 .. T1-G6-05)
// ============================================================================

test('T1-G6-01: default Config omits childWindowRouting -> defaults to "family", plumbs through NativeSession/worker, and routes owned popup', async (t) => {
  const parsedConfig = HostConfig({} as any) as unknown as Record<string, unknown>
  assert.equal(parsedConfig.childWindowRouting, 'family')
  const strictConfig = HostConfig({ childWindowRouting: 'strict' } as any) as unknown as Record<string, unknown>
  assert.equal(strictConfig.childWindowRouting, 'strict')

  // Verify src/index.ts -> NativeSession -> native-worker.ts limitsSchema plumbing
  const [indexSrc, sessionSrc] = await Promise.all([
    readFile(join(REPO_ROOT, 'src', 'index.ts'), 'utf8'),
    readFile(join(REPO_ROOT, 'src', 'native-session.ts'), 'utf8'),
  ])
  assert.match(indexSrc, /new\s+NativeSession\s*\([\s\S]*childWindowRouting/)
  assert.match(sessionSrc, /stateCall\s*\(\s*['"]enable['"][\s\S]*childWindowRouting/)

  let forwardedPayload: Record<string, unknown> | undefined
  const probeSession = new NativeSession({
    timeoutMs: 5000,
    frameAgeMs: 60_000,
    maxDimension: 1280,
    imageBytes: 512_000,
    childWindowRouting: 'strict',
  } as any)
  ;(probeSession as any).client = {
    async call(method: string, payload: unknown) {
      if (method === 'enable') forwardedPayload = payload as Record<string, unknown>
      return {
        backend: 'windows-attended',
        isolated: false,
        status: 'observing',
        epoch: 1,
        window: null,
        foregroundAllowed: false,
        inputMode: 'ask-each-action',
        lastResult: 'ok',
        capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: false, autonomousTask: false },
      }
    },
    async close() {},
  }
  await probeSession.enable(AbortSignal.timeout(5000), 'windows-attended')
  assert.equal(forwardedPayload?.childWindowRouting, 'strict', 'NativeSession.enable must forward childWindowRouting')

  // Real IPC check against src/native-worker.ts limitsSchema
  const workerProc = spawn(process.execPath, ['--import', 'tsx', join(REPO_ROOT, 'src', 'native-worker.ts')], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  })
  t.after(async () => {
    if (workerProc.exitCode === null && workerProc.signalCode === null) {
      try { workerProc.send({ version: 1, id: randomUUID(), method: 'shutdown', payload: null }) } catch {}
      await Promise.race([once(workerProc, 'close').catch(() => {}), new Promise(r => setTimeout(r, 2000))])
      if (workerProc.exitCode === null && workerProc.signalCode === null) {
        try { workerProc.kill() } catch {}
      }
    }
  })
  const rpcWorker = (method: string, payload: unknown) => new Promise<any>((resolve, reject) => {
    const id = randomUUID()
    const timer = setTimeout(() => reject(new Error(`worker ${method} timed out`)), 8000)
    const onMsg = (msg: any) => {
      if (msg && msg.id === id) {
        clearTimeout(timer)
        workerProc.off('message', onMsg)
        resolve(msg)
      }
    }
    workerProc.on('message', onMsg)
    workerProc.send({ version: 1, id, method, payload })
  })

  const invalidWorkerEnable = await rpcWorker('enable', {
    frameAgeMs: 60_000,
    maxDimension: 1280,
    imageBytes: 512_000,
    childWindowRouting: 'pid-only',
  })
  assert.equal(invalidWorkerEnable.ok, false, 'native-worker limitsSchema must reject invalid childWindowRouting')

  const validWorkerEnable = await rpcWorker('enable', {
    frameAgeMs: 60_000,
    maxDimension: 1280,
    imageBytes: 512_000,
    childWindowRouting: 'strict',
  })
  if (process.platform === 'win32' && process.arch === 'x64') {
    assert.equal(validWorkerEnable.ok, true, `native-worker limitsSchema must accept childWindowRouting: ${validWorkerEnable.error}`)
    assert.equal(validWorkerEnable.value?.status, 'observing')
  } else {
    assert.equal(validWorkerEnable.ok, false)
    assert.match(validWorkerEnable.error, /requires Windows 10\/11 x64/)
    assert.doesNotMatch(invalidWorkerEnable.error, /requires Windows/)
  }
  await rpcWorker('shutdown', null).catch(() => {})

  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false })
  const frame = await host.captureWindow({ source: 'window' })

  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 190, y: 190, key: 'enter', modifiers: [] },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'delivered')
})

test('T1-G6-02: explicit childWindowRouting="family" routes action to owned popup P', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false })
  const frame = await host.captureWindow({ source: 'window' })

  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 190, y: 190, key: 'enter', modifiers: [] },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'delivered')
})

test('T1-G6-03: childWindowRouting="strict" delivers action targeting main window M itself', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'strict' } })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })

  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'delivered')
  assert.equal(host.sim.getMain().clicks, 1)
})

test('T1-G6-04: childWindowRouting="strict" refuses owned popup P restoring 1.0.0-rc.6 single-HWND boundary', async (t) => {
  await importWindowFamilyModule()
  const host = await createE2EHost(t, { config: { childWindowRouting: 'strict' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false })
  const frame = await host.captureWindow({ source: 'window' })

  const res = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'key', x: 190, y: 190, key: 'enter', modifiers: [] },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'refused')
  assert.equal(res.parsed.frameReusable, true)
  assert.equal(res.parsed.retryable, true)
  assert.equal(host.sim.bgSendCalls.length, 0)
})

test('T1-G6-05: desktop_click, desktop_click_target, and desktop_execute_action all flow through execute() single entry', async (t) => {
  const host = await createE2EHost(t, { config: { includeDeprecatedTools: true } })
  await host.openAndSelectMain()

  const f1 = await host.captureWindow({ source: 'window' })
  const dep = await host.callTool('desktop_click', { frameId: f1.id, epoch: f1.epoch, x: 740, y: 127 })
  assert.equal(dep.isError, false, dep.text)
  assert.equal(dep.parsed.deprecated, true)
  assert.equal(dep.parsed.replacement, 'desktop_execute_action')
  assert.equal(dep.parsed.outcome, 'delivered')

  // Frame f1 is consumed
  const reuse = await host.callTool('desktop_execute_action', {
    frameId: f1.id,
    epoch: f1.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(reuse.isError, true)

  const f2 = await host.captureWindow({ source: 'window' })
  const opId = randomUUID()
  const canon = await host.callTool('desktop_execute_action', {
    operationId: opId,
    frameId: f2.id,
    epoch: f2.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(canon.isError, false, canon.text)
  assert.equal(canon.parsed.deprecated, undefined)
  assert.equal(canon.parsed.outcome, 'delivered')

  const f3 = await host.captureWindow({ source: 'window' })
  const uia = await host.callTool('desktop_click_target', {
    frameId: f3.id,
    epoch: f3.epoch,
    target: { id: 'uia-0' },
  })
  assert.equal(uia.isError, false, uia.text)
  assert.equal(uia.parsed.outcome, 'delivered')
})

// ============================================================================
// G7 (F7): Family-Wide Privacy Scan & Redaction (T1-G7-01 .. T1-G7-05)
// ============================================================================

test('T1-G7-01: clean window family returns privacy.status === "clear", passwordRegions === 0, titleMatched === false', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false, password: false })
  const frame = await host.captureWindow({ source: 'window' })
  assert.equal(frame.privacy.status, 'clear')
  assert.equal(frame.privacy.passwordRegions, 0)
  assert.equal(frame.privacy.titleMatched, false)
})

test('T1-G7-02: family-wide privacy scan detects IsPassword in owned popup and blocks entire frame with black pixels', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false, password: true })
  host.sim.focusedHwnd.set(101, host.sim.childPanelHwnd)
  const frame = await host.captureWindow({ source: 'window' })
  assert.equal(frame.privacy.status, 'blocked')
  assert.ok(frame.privacy.passwordRegions >= 1)
  assert.equal(frame.privacy.reason, 'sensitive-geometry-unverified')
  assert.equal(frame.tree, '')

  const savedBuf = [...host.attachmentsSaved.values()].at(-1)!
  const { data } = await sharp(savedBuf).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  for (let i = 0; i < data.length; i++) {
    assert.ok(data[i] <= 12, `expected blacked-out pixel byte <= 12, got ${data[i]}`)
  }
})

test('T1-G7-03: redactionMode="mask" masks C:\\Users\\Alice\\... and password=secret123', async (t) => {
  const host = await createE2EHost(t, {
    config: { redactionMode: 'mask' },
    onSdkCall: () => ({
      isError: false,
      action: { effect: ActionEffect.Refused },
      text: 'saved C:\\Users\\Alice\\test.txt with password=secret123',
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
  assert.match(res.parsed.message, /C:\\Users\\\[redacted\]\\test\.txt/)
  assert.match(res.parsed.message, /password=\[redacted\]/)
  assert.doesNotMatch(res.parsed.message, /Alice/)
  assert.doesNotMatch(res.parsed.message, /secret123/)
})

test('T1-G7-04: redactionMode="fold" folds user paths to %USERPROFILE% while still masking credentials', async (t) => {
  const host = await createE2EHost(t, {
    config: { redactionMode: 'fold' },
    onSdkCall: () => ({
      isError: false,
      action: { effect: ActionEffect.Refused },
      text: 'saved C:\\Users\\Alice\\test.txt with token=tok123',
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
  assert.match(res.parsed.message, /%USERPROFILE%\\test\.txt/)
  assert.match(res.parsed.message, /token=\[redacted\]/)
  assert.doesNotMatch(res.parsed.message, /tok123/)
})

test('T1-G7-05: redactionMode="none" in danger-full-access preserves paths in operational receipts while export_diagnostics enforces mask', async (t) => {
  const host = await createE2EHost(t, {
    config: { redactionMode: 'none' },
    sandboxMode: 'danger-full-access',
    permissionPreset: 'danger-full-access',
    onSdkCall: () => ({
      isError: false,
      action: { effect: ActionEffect.Refused },
      text: 'saved C:\\Users\\Alice\\test.txt with secret=abc',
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
  assert.match(res.parsed.message, /C:\\Users\\Alice\\test\.txt/)
  assert.match(res.parsed.message, /secret=\[redacted\]/)

  const exp = await host.callTool('desktop_export_diagnostics', { recentFrames: 0 })
  assert.equal(exp.isError, false, exp.text)
  assert.match(exp.parsed.filePathDisplay, /\[redacted\]|C:\\/)
  assert.doesNotMatch(exp.parsed.filePathDisplay, /Users\\[^[\r\n]+\\/)
  const zipBytes = await readFile(exp.parsed.filePath)
  assert.equal(createHash('sha256').update(zipBytes).digest('hex'), exp.parsed.sha256)
  assert.equal(zipBytes.includes(Buffer.from('secret=abc')), false)
})

// ============================================================================
// G8 (F8): Visibility, UIA & Hit Consistency (T1-G8-01 .. T1-G8-05)
// ============================================================================

test('T1-G8-01: all suggestedTargets bbox values lie 100% inside captured frame bounds', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window', mode: 'image' })
  const targets = frame.accessibility?.suggestedTargets ?? []
  assert.ok(targets.length >= 2)
  for (const tgt of targets) {
    assert.ok(tgt.bbox.x >= 0)
    assert.ok(tgt.bbox.y >= 0)
    assert.ok(tgt.bbox.width >= 2)
    assert.ok(tgt.bbox.height >= 2)
    assert.ok(tgt.bbox.x + tgt.bbox.width <= frame.width)
    assert.ok(tgt.bbox.y + tgt.bbox.height <= frame.height)
  }
})

test('T1-G8-02: cropped screenshot projects contained button bbox inside cropped frame dimensions', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  // Button '增加计数' is at screen (900, 192, 180x70) -> relative to main (250, 100): (650, 92, 180x70)
  const frame = await host.captureWindow({ source: 'window', crop: { x: 600, y: 60, width: 280, height: 180 } })
  const targets = frame.accessibility?.suggestedTargets ?? []
  const btn = targets.find((x: any) => x.name === '增加计数')
  assert.ok(btn, 'fully contained button must appear in cropped suggestedTargets')
  assert.deepEqual(btn.crop, btn.bbox)
  assert.ok(btn.bbox.x >= 0 && btn.bbox.y >= 0)
  assert.ok(btn.bbox.x + btn.bbox.width <= frame.width)
  assert.ok(btn.bbox.y + btn.bbox.height <= frame.height)
})

test('T1-G8-03: window-level suggestedTargets and frame.tree do not leak uncaptured owned-popup controls unannotated', async (t) => {
  const host = await createE2EHost(t, { config: { childWindowRouting: 'family' } })
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false })
  host.sim.focusedHwnd.set(101, host.sim.childPanelHwnd)
  host.sim.scannerIncludesOwnedSubtree = true

  const frame = await host.captureWindow({ source: 'window' })
  const targets = frame.accessibility?.suggestedTargets ?? []
  const leakedTarget = targets.find((x: any) => x.name === '弹窗计数' && !x.sourceWindow && !x.source)
  assert.equal(leakedTarget, undefined, 'uncaptured owned-popup control must not appear as unannotated window target')
  const treeLines = String(frame.tree ?? '').split(/\r?\n/)
  const leakedTreeLine = treeLines.find((line: string) =>
    line.includes('弹窗计数') && !/(DSH Owned Dialog Fixture|owned|popup|dialog|source|来源|附属弹窗)/i.test(line),
  )
  assert.equal(leakedTreeLine, undefined, `frame.tree must omit or annotate uncaptured owned-popup control: ${leakedTreeLine}`)
  assert.match(frame.accessibility.guidance, /desktop_window_control|desktop_get_windows|source='desktop'|弹窗/)
})

test('T1-G8-04: stable UIA controls carry stable === true and no bboxEvidence mismatch', async (t) => {
  const host = await createE2EHost(t, { unstableTarget: false })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  const targets = (frame.accessibility?.suggestedTargets ?? []).filter((x: any) => x.basis === 'uia-bounds')
  assert.ok(targets.length >= 1)
  for (const tgt of targets) {
    assert.equal(tgt.stable, true)
    assert.equal(tgt.bboxEvidence, undefined)
  }
})

test('T1-G8-05: visualCandidates detects card region and desktop_click_target(visual-0) returns visualVerification', async (t) => {
  const host = await createE2EHost(t, { visualCard: true })
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window', mode: 'image' })
  assert.ok(frame.accessibility?.visualCandidates)
  assert.ok(frame.accessibility.visualCandidates.elapsedMs >= 0)
  const area = frame.accessibility.visualCandidates.clientArea
  assert.ok(area && area.x >= 0 && area.y >= 0 && area.x + area.width <= frame.width && area.y + area.height <= frame.height)
  const visual = (frame.accessibility.suggestedTargets ?? []).find((x: any) => x.basis === 'visual')
  assert.ok(visual, 'expected visual-0 candidate')

  const res = await host.callTool('desktop_click_target', {
    frameId: frame.id,
    epoch: frame.epoch,
    target: { id: visual.id },
  })
  assert.equal(res.isError, false, res.text)
  assert.equal(res.parsed.outcome, 'delivered')
  assert.equal(res.parsed.visualVerification?.targetId, visual.id)
  assert.match(res.parsed.visualVerification?.beforeScreenshotSha256 ?? '', /^[0-9a-f]{64}$/)
  assert.match(res.parsed.visualVerification?.afterScreenshotSha256 ?? '', /^[0-9a-f]{64}$/)
  assert.ok(res.parsed.visualVerification?.changedRegion)
})

// ============================================================================
// G9 (F9): Contract Freeze & Golden Snapshot (T1-G9-01 .. T1-G9-05)
// ============================================================================

test('T1-G9-01: golden schema snapshot validates 27 tools, 13 response definitions with frozen receipt fields, and childWindowRouting config schema', async () => {
  const toolSchemas = await readJsonNoBom<Array<{ name: string; inputSchema?: any; parameters?: any }>>(
    join(REPO_ROOT, 'docs', 'PUBLIC-API.schema.json'),
  )
  const expectedToolNames = [
    'desktop_click', 'desktop_click_target', 'desktop_clipboard', 'desktop_execute_action',
    'desktop_export_diagnostics', 'desktop_get_diagnostics', 'desktop_get_screenshot',
    'desktop_get_task_status', 'desktop_get_windows', 'desktop_launch_in_child_session',
    'desktop_move_mouse', 'desktop_open_application', 'desktop_open_child_session',
    'desktop_open_preview', 'desktop_pause_task', 'desktop_press_key', 'desktop_reset_child_session',
    'desktop_restore_window', 'desktop_resume_task', 'desktop_scroll', 'desktop_select_window',
    'desktop_start_task', 'desktop_stop_task', 'desktop_type_text', 'desktop_vm_command',
    'desktop_wait', 'desktop_window_control',
  ]
  assert.deepEqual(toolSchemas.map(s => s.name).sort(), expectedToolNames)

  const respSchemas = await readJsonNoBom<{ definitions: Record<string, any> }>(
    join(REPO_ROOT, 'docs', 'PUBLIC-API.responses.schema.json'),
  )
  const expectedDefs = [
    'Action', 'ChildSessionReset', 'Clipboard', 'Diagnostics', 'DiagnosticsExport',
    'OpenApplication', 'OpenChildSession', 'OpenPreview', 'RestoreWindow',
    'Screenshot', 'TaskStatus', 'Wait', 'WindowControl',
  ]
  assert.deepEqual(Object.keys(respSchemas.definitions).sort(), expectedDefs)

  // Golden field freeze on critical response records (C-4)
  const actionBranches = respSchemas.definitions.Action.anyOf as any[]
  assert.equal(actionBranches.length, 2)
  assert.deepEqual(actionBranches[0].required, ['operationId', 'outcome', 'message', 'after'])
  assert.deepEqual(Object.keys(actionBranches[0].properties).sort(), [
    'after', 'coordinates', 'delivery', 'deprecated', 'effectivePoint', 'effectivePointSpace',
    'evidence', 'frameReusable', 'hitTest', 'message', 'nextTool', 'operationId', 'outcome',
    'postAction', 'replacement', 'retryable', 'sourcePoint', 'sourceScale', 'visualVerification',
  ])
  for (const branch of actionBranches) {
    for (const frozenField of ['frameReusable', 'retryable', 'operationId', 'hitTest', 'delivery']) {
      assert.ok(frozenField in branch.properties, `Action branch missing frozen field ${frozenField}`)
    }
  }

  const shotBranches = respSchemas.definitions.Screenshot.anyOf as any[]
  assert.equal(shotBranches.length, 2)
  for (const branch of shotBranches) {
    for (const frozenField of ['id', 'windowId', 'epoch', 'capturedAt', 'width', 'height', 'mimeType', 'source', 'tree', 'accessibility', 'privacy', 'scale', 'imageMode', 'screenshotSha256']) {
      assert.ok(frozenField in branch.properties, `Screenshot branch missing frozen field ${frozenField}`)
    }
    assert.deepEqual(branch.properties.accessibility.properties.status.enum, ['available', 'limited', 'unavailable', 'omitted'])
    assert.ok('windowId' in branch.properties)
    assert.ok('privacy' in branch.properties)
  }

  assert.deepEqual(respSchemas.definitions.WindowControl.required, ['operationId', 'action', 'outcome', 'message', 'state'])
  assert.deepEqual(Object.keys(respSchemas.definitions.WindowControl.properties).sort(), [
    'action', 'closed', 'message', 'nextTool', 'operationId', 'outcome', 'pid', 'state', 'title', 'windowId',
  ])

  assert.deepEqual(respSchemas.definitions.Clipboard.required, ['operationId', 'op', 'outcome', 'message'])
  assert.deepEqual(Object.keys(respSchemas.definitions.Clipboard.properties).sort(), [
    'byteLength', 'hasText', 'message', 'op', 'operationId', 'outcome', 'reason', 'text',
  ])

  assert.deepEqual(respSchemas.definitions.Diagnostics.required, [
    'diagnosticChannel', 'platform', 'desktop', 'pipProfile', 'childStartPermission',
    'preview', 'childSessionHistory', 'nextTool', 'guidance', 'completionPolicy',
  ])
  assert.deepEqual(Object.keys(respSchemas.definitions.Diagnostics.properties).sort(), [
    'childSessionHistory', 'childStartPermission', 'completionPolicy', 'desktop',
    'diagnosticChannel', 'guidance', 'nextTool', 'pipProfile', 'platform', 'plugin', 'preview',
  ])

  const configSchema = await readJsonNoBom<{ properties: Record<string, any> }>(
    join(REPO_ROOT, 'docs', 'PUBLIC-API.config.schema.json'),
  )
  assert.ok(configSchema.properties.childWindowRouting, 'PUBLIC-API.config.schema.json must export childWindowRouting')
  assert.deepEqual(configSchema.properties.childWindowRouting.enum, ['family', 'strict'])
  assert.equal(configSchema.properties.childWindowRouting.default, 'family')
})

test('T1-G9-02: pre-dispatch refusal returns frameReusable=true, retryable=true and same frameId succeeds on retry', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })

  const refused = await host.callTool('desktop_click_target', {
    frameId: frame.id,
    epoch: frame.epoch,
    target: { name: 'NonExistentButton' },
  })
  assert.equal(refused.isError, false, refused.text)
  assert.equal(refused.parsed.outcome, 'refused')
  assert.equal(refused.parsed.frameReusable, true)
  assert.equal(refused.parsed.retryable, true)
  assert.equal(host.sim.sdkCalls.length, 0)

  const retried = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(retried.isError, false, retried.text)
  assert.equal(retried.parsed.outcome, 'delivered')
  assert.equal(retried.parsed.frameReusable, false)
  assert.equal(host.sim.sdkCalls.length, 1)
})

test('T1-G9-03: identical operationId replays cached receipt (after: null) without dispatching second input', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  const opId = randomUUID()
  const args = {
    operationId: opId,
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  }
  const first = await host.callTool('desktop_execute_action', args)
  assert.equal(first.parsed.outcome, 'delivered')
  assert.equal(host.sim.sdkCalls.length, 1)

  const replay = await host.callTool('desktop_execute_action', args)
  assert.equal(replay.isError, false, replay.text)
  assert.equal(replay.parsed.operationId, opId)
  assert.equal(replay.parsed.outcome, 'delivered')
  assert.equal(replay.parsed.after, null)
  assert.equal(host.sim.sdkCalls.length, 1, 'replayed operationId must not dispatch a second OS/SDK input')
})

test('T1-G9-04: includeTree=false omits UIA tree with accessibility.status="omitted" and treeTruncated=false', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window', includeTree: false })
  assert.equal(frame.tree, '')
  assert.equal(frame.accessibility.status, 'omitted')
  assert.equal(frame.accessibility.treeTruncated, false)
})

test('T1-G9-05: desktop_stop_task invokes releaseLease, clears bound window, and refuses subsequent execute()', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  const frame = await host.captureWindow({ source: 'window' })
  assert.equal(host.sim.leaseCount, 1)
  assert.equal(host.sim.leaseReleaseCount, 0)

  const stopped = await host.callTool('desktop_stop_task', {})
  assert.equal(stopped.isError, false, stopped.text)
  assert.equal(stopped.parsed.status, 'stopped')
  assert.equal(stopped.parsed.window, null)
  assert.equal(host.sim.leaseReleaseCount, 1)

  const afterStop = await host.callTool('desktop_execute_action', {
    frameId: frame.id,
    epoch: frame.epoch,
    action: { type: 'click', x: 740, y: 127, button: 'left', count: 1 },
  })
  assert.equal(afterStop.isError, true)
})

// ============================================================================
// G10 (F10): Performance Budget & Benchmarks (T1-G10-01 .. T1-G10-05)
// ============================================================================

test('T1-G10-01: desktop_get_windows & real Win32 koffi enumeration p95 <= 300 ms across 20 iterations', async (t) => {
  const host = await createE2EHost(t)
  await host.openAndSelectMain()
  host.sim.openOwnedDialog({ modal: false, overlapMain: false })
  host.sim.openUnownedToplevel({ overlapMain: false })

  for (let i = 0; i < 3; i++) await host.callTool('desktop_get_windows', {})
  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    const res = await host.callTool('desktop_get_windows', {})
    const elapsed = performance.now() - start
    assert.equal(res.isError, false)
    assert.ok(Array.isArray(res.parsed) && res.parsed.length >= 3)
    times.push(elapsed)
  }
  const p95 = percentile(times, 95)
  assert.ok(p95 <= 300, `desktop_get_windows p95=${p95.toFixed(2)}ms exceeded 300ms`)

  if (IS_WIN_X64) {
    const fx = await launchIsolatedFixture(t, { mode: 'normal' })
    const win32 = await getWin32Inspector()
    for (let i = 0; i < 3; i++) {
      const hwnds = win32.listVisibleTopLevelForPid(fx.pid)
      for (const h of hwnds) win32.inspectWindow(h)
    }
    const win32Times: number[] = []
    for (let i = 0; i < 20; i++) {
      const start = performance.now()
      const hwnds = win32.listVisibleTopLevelForPid(fx.pid)
      assert.ok(hwnds.length >= 1)
      for (const h of hwnds) win32.inspectWindow(h)
      win32Times.push(performance.now() - start)
    }
    const win32P95 = percentile(win32Times, 95)
    assert.ok(win32P95 <= 300, `real Win32 koffi enumeration p95=${win32P95.toFixed(2)}ms exceeded 300ms`)
  }
})

test('T1-G10-02: pre-input window-family + hit-test validation overhead p95 <= 50 ms (sim + real Win32 koffi)', async (t) => {
  const wf = await importWindowFamilyModule()
  const sim = new WindowFamilySim()
  const port = sim.createBackgroundInputPort()
  const bg = new WindowsBackgroundInput(port)

  for (let i = 0; i < 3; i++) {
    wf.isWindowInFamily(port, sim.mainHwnd, sim.pid, sim.childPanelHwnd, 'family')
    bg.click(sim.mainHwnd.toString(), sim.pid, 850, 390, 'right', 1)
  }
  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    assert.equal(wf.isWindowInFamily(port, sim.mainHwnd, sim.pid, sim.childPanelHwnd, 'family'), true)
    bg.click(sim.mainHwnd.toString(), sim.pid, 850, 390, 'right', 1)
    times.push(performance.now() - start)
  }
  const p95 = percentile(times, 95)
  assert.ok(p95 <= 50, `pre-input check p95=${p95.toFixed(2)}ms exceeded 50ms`)

  if (IS_WIN_X64) {
    const fx = await launchIsolatedFixture(t, { mode: 'normal' })
    const win32 = await getWin32Inspector()
    const realPort = win32.createRealWin32Port()
    const mainHwnd = BigInt(fx.initialState.mainHwnd)
    const panelHwnd = BigInt(fx.initialState.childPanelHwnd)
    const hitX = fx.initialState.childPanelX + 2
    const hitY = fx.initialState.childPanelY + 2

    win32.withPerMonitorV2(() => {
      for (let i = 0; i < 3; i++) {
        wf.isWindowInFamily(realPort, mainHwnd, fx.pid, panelHwnd, 'family')
        win32.childFromScreenPoint(mainHwnd, hitX, hitY)
      }
      const win32Times: number[] = []
      for (let i = 0; i < 20; i++) {
        const start = performance.now()
        assert.equal(wf.isWindowInFamily(realPort, mainHwnd, fx.pid, panelHwnd, 'family'), true)
        const hit = win32.childFromScreenPoint(mainHwnd, hitX, hitY)
        assert.ok(hit === panelHwnd || win32.isChild(panelHwnd, hit))
        win32Times.push(performance.now() - start)
      }
      const win32P95 = percentile(win32Times, 95)
      assert.ok(win32P95 <= 50, `real Win32 koffi pre-input check p95=${win32P95.toFixed(2)}ms exceeded 50ms`)
    })
  }
})

test('T1-G10-03: family-mode pre-input check with owned popup open p95 <= 50 ms', async () => {
  const wf = await importWindowFamilyModule()
  const sim = new WindowFamilySim()
  sim.openOwnedDialog({ modal: false })
  const port = sim.createBackgroundInputPort()
  const bg = new WindowsBackgroundInput(port)

  for (let i = 0; i < 3; i++) {
    wf.isWindowInFamily(port, sim.mainHwnd, sim.pid, sim.ownedPopupHwnd, 'family')
    bg.key(sim.mainHwnd.toString(), sim.pid, 'enter', [])
  }
  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    assert.equal(wf.isWindowInFamily(port, sim.mainHwnd, sim.pid, sim.ownedPopupHwnd, 'family'), true)
    bg.key(sim.mainHwnd.toString(), sim.pid, 'enter', [])
    times.push(performance.now() - start)
  }
  const p95 = percentile(times, 95)
  assert.ok(p95 <= 50, `family-mode pre-input p95=${p95.toFixed(2)}ms exceeded 50ms`)
})

test('T1-G10-04: strict-mode pre-input check p95 <= 50 ms', async () => {
  const wf = await importWindowFamilyModule()
  const sim = new WindowFamilySim()
  const port = sim.createBackgroundInputPort()
  const bg = new WindowsBackgroundInput(port)

  for (let i = 0; i < 3; i++) {
    wf.isWindowInFamily(port, sim.mainHwnd, sim.pid, sim.childPanelHwnd, 'strict')
    bg.click(sim.mainHwnd.toString(), sim.pid, 850, 390, 'right', 1)
  }
  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    assert.equal(wf.isWindowInFamily(port, sim.mainHwnd, sim.pid, sim.childPanelHwnd, 'strict'), true)
    bg.click(sim.mainHwnd.toString(), sim.pid, 850, 390, 'right', 1)
    times.push(performance.now() - start)
  }
  const p95 = percentile(times, 95)
  assert.ok(p95 <= 50, `strict-mode pre-input p95=${p95.toFixed(2)}ms exceeded 50ms`)
})

test('T1-G10-05: benchmark suite/artifact records rc.7 pre-input and get_windows p50/p95 metrics within budget', { skip: !IS_WIN_X64 }, async () => {
  const latestPath = join(REPO_ROOT, 'artifacts', 'bench', 'latest.json')
  const report = await readJsonNoBom<Record<string, any>>(latestPath)
  assert.ok(report.environment && report.environment.platform === 'win32')

  const findMetricEntry = (obj: unknown, keyPattern: RegExp): Record<string, any> | undefined => {
    if (!obj || typeof obj !== 'object') return undefined
    if (Array.isArray(obj)) {
      for (const item of obj) {
        if (item && typeof item === 'object' && keyPattern.test(String((item as any).name ?? (item as any).metric ?? ''))) {
          return item as Record<string, any>
        }
        const nested = findMetricEntry(item, keyPattern)
        if (nested) return nested
      }
      return undefined
    }
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (keyPattern.test(k) && v && typeof v === 'object') return v as Record<string, any>
      const nested = findMetricEntry(v, keyPattern)
      if (nested) return nested
    }
    return undefined
  }

  const preInput = findMetricEntry(report, /pre[-_]?input|window[-_]?family/i)
  const getWindows = findMetricEntry(report, /get[-_]?windows/i)
  assert.ok(preInput, 'artifacts/bench/latest.json must record preInput/windowFamily metric')
  assert.ok(getWindows, 'artifacts/bench/latest.json must record get_windows/getWindows metric')

  const preInputP95 = typeof preInput.p95 === 'number' ? preInput.p95 : preInput.p95Ms
  const getWindowsP95 = typeof getWindows.p95 === 'number' ? getWindows.p95 : getWindows.p95Ms
  assert.equal(typeof preInputP95, 'number', 'preInput metric must include numeric p95')
  assert.equal(typeof getWindowsP95, 'number', 'get_windows metric must include numeric p95')

  const tradeoff = String(report.tradeoff ?? report.overBudgetReason ?? preInput.tradeoff ?? getWindows.tradeoff ?? '')
  assert.ok(preInputP95 <= 50 || tradeoff.length > 0, `preInput p95=${preInputP95}ms > 50ms without tradeoff explanation`)
  assert.ok(getWindowsP95 <= 300 || tradeoff.length > 0, `get_windows p95=${getWindowsP95}ms > 300ms without tradeoff explanation`)
})

// ============================================================================
// G11 (F11-F12): Paper Design Doc, Public API & Docs Sync (T1-G11-01 .. T1-G11-05)
// ============================================================================

test('T1-G11-01: export-public-api.mjs --check passes with zero schema drift', async () => {
  const { stdout } = await runNodeScript(join(REPO_ROOT, 'scripts', 'export-public-api.mjs'), ['--check'])
  assert.match(stdout, /Verified 27 desktop tool schemas/)
})

test('T1-G11-02: docs/CHILD-WINDOW-DESIGN.md maps UI-TARS-2 (2509.02544v2) & UFO² (2504.14603v2) mechanisms to file:line', async () => {
  const docPath = join(REPO_ROOT, 'docs', 'CHILD-WINDOW-DESIGN.md')
  const text = await readFile(docPath, 'utf8')
  assert.match(text, /UI-TARS-2|2509\.02544/)
  assert.match(text, /UFO|2504\.14603/)
  assert.match(text, /\|.*\|.*\|/)
  assert.match(text, /src\/[a-z0-9-]+\.ts:\d+/i)
})

test('T1-G11-03: docs/PUBLIC-API.md and PUBLIC-API.config.schema.json document childWindowRouting and family-switch policy', async () => {
  const apiDoc = await readFile(join(REPO_ROOT, 'docs', 'PUBLIC-API.md'), 'utf8')
  assert.match(apiDoc, /1\.0\.0-rc\.7/)
  assert.match(apiDoc, /childWindowRouting/)
  assert.match(apiDoc, /family/)
  assert.match(apiDoc, /strict/)
  assert.match(apiDoc, /select_window/)

  const cfg = await readJsonNoBom<{ properties: Record<string, any> }>(
    join(REPO_ROOT, 'docs', 'PUBLIC-API.config.schema.json'),
  )
  assert.ok(cfg.properties.childWindowRouting)
})

test('T1-G11-04: CHANGELOG.md, KNOWN-LIMITATIONS.md, and SUPPORTED-PLATFORMS.md include 1.0.0-rc.7 sync updates', async () => {
  const [changelog, limitations, platforms] = await Promise.all([
    readFile(join(REPO_ROOT, 'docs', 'CHANGELOG.md'), 'utf8'),
    readFile(join(REPO_ROOT, 'docs', 'KNOWN-LIMITATIONS.md'), 'utf8'),
    readFile(join(REPO_ROOT, 'docs', 'SUPPORTED-PLATFORMS.md'), 'utf8'),
  ])
  assert.match(changelog, /1\.0\.0-rc\.7/)
  assert.match(limitations, /childWindowRouting|1\.0\.0-rc\.7/)
  assert.match(platforms, /1\.0\.0-rc\.7|childWindowRouting|window-family|窗口族/)
  if (existsSync(join(REPO_ROOT, 'CHANGELOG.md'))) {
    const rootChangelog = await readFile(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8')
    assert.match(rootChangelog, /1\.0\.0-rc\.7/)
  }
})

test('T1-G11-05: historical docs/TEST_REPORT*.md files remain unmodified', async () => {
  await assertHistoricalReportsUntouched()
})

// ============================================================================
// G12 (F13): Version 1.0.0-rc.9, Packaging & Rollback Retention (T1-G12-01 .. T1-G12-05)
// ============================================================================

test('T1-G12-01: package.json and package-lock.json match 1.0.0-rc.9 and engines.dsh === "^0.3.0-rc.2 || 0.4.0-alpha.1"', async () => {
  const pkg = await readJsonNoBom<Record<string, any>>(join(REPO_ROOT, 'package.json'))
  const lock = await readJsonNoBom<Record<string, any>>(join(REPO_ROOT, 'package-lock.json'))
  assert.equal(pkg.version, '1.0.0-rc.9')
  assert.equal(lock.version, '1.0.0-rc.9')
  assert.equal(lock.packages?.['']?.version, '1.0.0-rc.9')
  assert.equal(pkg.engines?.dsh, '^0.3.0-rc.2 || 0.4.0-alpha.1')
  assert.equal(pkg.engines?.node, '^24.22.1 || >=26.13.1')
})

test('T1-G12-02: all repository JSON files are valid UTF-8 without BOM', async () => {
  const files = await collectJsonFiles(REPO_ROOT)
  assert.ok(files.length >= 6)
  for (const file of files) {
    await readJsonNoBom(file)
  }
})

test('T1-G12-03: npm run verify:package passes with zero .map/.ts/.cs/src/tests entries', async () => {
  const { stdout } = await runNpmScript(['run', 'verify:package'])
  const parsed = JSON.parse(stdout.trim().split(/\r?\n/).slice(-5).join('\n').match(/\{[\s\S]*\}$/)?.[0] ?? stdout)
  assert.equal(parsed.status, 'passed')
})

test('T1-G12-04: rc.9 tarball passes verifyTarball and install-smoke probe confirms 1.0.0-rc.9 ready', async () => {
  const tgz = join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.9', 'dsh-plugin-virtual-desktop-1.0.0-rc.9.tgz')
  const verified = await verifyTarball(tgz)
  assert.equal(verified.package, 'dsh-plugin-virtual-desktop')
  assert.equal(verified.version, '1.0.0-rc.9')

  const smoke = await readJsonNoBom<Record<string, any>>(join(REPO_ROOT, 'artifacts', 'install-smoke', 'latest.json'))
  assert.equal(smoke.status, 'passed')
  assert.equal(smoke.version, '1.0.0-rc.9')
  assert.equal(smoke.probe?.plugin?.version, '1.0.0-rc.9')
  assert.equal(smoke.probe?.diagnosticChannel, 'ready')
  const actualSha = createHash('sha256').update(await readFile(tgz)).digest('hex')
  assert.equal(smoke.sha256, actualSha)
})

test('T1-G12-05: rc.6 checksum and rollback in local rc.7 archives', async t => {
  if (!await hasRc6Archive()) return t.skip('Published rc.7 has no rc.6 rollback')
  const rc6Dir = join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.6')
  const rc6Tgz = join(rc6Dir, 'dsh-plugin-virtual-desktop-1.0.0-rc.6.tgz')
  const rc6Sums = await readFile(join(rc6Dir, 'SHA256SUMS'), 'utf8')
  const rc6Hash = createHash('sha256').update(await readFile(rc6Tgz)).digest('hex')
  assert.ok(rc6Sums.includes(`${rc6Hash}  dsh-plugin-virtual-desktop-1.0.0-rc.6.tgz`))

  const rc7Dir = join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.7')
  const rc6InRc7 = join(rc7Dir, 'rollback', 'dsh-plugin-virtual-desktop-1.0.0-rc.6.tgz')
  assert.equal(createHash('sha256').update(await readFile(rc6InRc7)).digest('hex'), rc6Hash)
})

test('T1-G12-05: rc.7 checksum and rollback in rc.8', async () => {
  const rc7Dir = join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.7')
  const rc7Tgz = join(rc7Dir, 'dsh-plugin-virtual-desktop-1.0.0-rc.7.tgz')
  const rc7Sums = await readFile(join(rc7Dir, 'SHA256SUMS'), 'utf8')
  const rc7Hash = createHash('sha256').update(await readFile(rc7Tgz)).digest('hex')
  assert.ok(rc7Sums.includes(`${rc7Hash}  dsh-plugin-virtual-desktop-1.0.0-rc.7.tgz`))

  const rc7InRc8 = join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.8', 'rollback', 'dsh-plugin-virtual-desktop-1.0.0-rc.7.tgz')
  assert.equal(createHash('sha256').update(await readFile(rc7InRc8)).digest('hex'), rc7Hash)
})

test('T1-G12-05: rc.8 checksum and rollback in rc.9', async () => {
  const rc8Dir = join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.8')
  const rc8Tgz = join(rc8Dir, 'dsh-plugin-virtual-desktop-1.0.0-rc.8.tgz')
  const rc8Sums = await readFile(join(rc8Dir, 'SHA256SUMS'), 'utf8')
  const rc8Hash = createHash('sha256').update(await readFile(rc8Tgz)).digest('hex')
  assert.ok(rc8Sums.includes(`${rc8Hash}  dsh-plugin-virtual-desktop-1.0.0-rc.8.tgz`))

  const rc8InRc9 = join(REPO_ROOT, 'artifacts', 'releases', '1.0.0-rc.9', 'rollback', 'dsh-plugin-virtual-desktop-1.0.0-rc.8.tgz')
  assert.equal(createHash('sha256').update(await readFile(rc8InRc9)).digest('hex'), rc8Hash)
})
