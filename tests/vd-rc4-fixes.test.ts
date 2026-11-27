import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { test } from 'node:test'
import sharp from 'sharp'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, type SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { ToolRuntime, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { NativeRuntime, type DriverPort, type IdentityPort } from '../src/native-runtime.ts'
import { WindowsBackgroundInput, BackgroundInputRefused, type BackgroundInputPort } from '../src/background-input.ts'
import { WindowsBackgroundScroller, type BackgroundScrollPort } from '../src/background-scroll.ts'
import { ApplicationLifecycle, applicationWindowKind, pickPrimaryMainWindow } from '../src/application-lifecycle.ts'
import { PreviewWindows } from '../src/windows-preview.ts'
import { VirtualDesktopController } from '../src/controller.ts'
import { DesktopTasks } from '../src/desktop-tasks.ts'
import { registerNativeTools } from '../src/native-tools.ts'
import { DIAGNOSTIC_CONTRACT_VERSION } from '../src/diagnostics.ts'
import type { DesktopFrame, DesktopRuntimeState, DesktopWindow } from '../src/native-contract.ts'
import type { NativeSession } from '../src/native-session.ts'
import type { DiagnosticWorker } from '../src/worker-client.ts'
import { windowsPreview } from '../src/windows-preview.ts'

async function makePng(width = 800, height = 600, bg = '#6688aa') {
  return await sharp({ create: { width, height, channels: 3, background: bg } }).png().toBuffer()
}

test('VD-01: pre-dispatch InputRefused keeps frame reusable; delivered and unknown still consume once', async t => {
  const png = await makePng(800, 600)
  let sdkCalls = 0
  let failMode: 'none' | 'refuse-bg' | 'unknown-bg' = 'none'
  const driver: DriverPort = {
    listWindows: async () => ({ windows: [{ windowId: 1n, pid: 42, title: 'App', appName: 'App', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true }] }),
    getWindowState: async () => ({
      pid: 42, windowId: 1n, screenshotFrameValid: true, windowBounds: { x: 0, y: 0, width: 800, height: 600 },
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }], treeMarkdown: '[id=66646] Button "Save"',
      elements: [{ elementIndex: 66646n, role: 'Button', depth: 1, label: 'Save', frame: { x: 100, y: 100, w: 80, h: 30 } }],
    }),
    getDesktopState: async () => ({ isError: false, text: '', rawJson: '{}', images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }], degraded: false }),
    callTool: async () => { sdkCalls++; return { isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false } },
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {}, process: () => ({ birth: 'b1', image: 'app.exe' }),
    window: () => ({ x: 0, y: 0, width: 800, height: 600, foreground: '1' }),
    windowShellInfo: () => ({ shellDesktop: false, className: 'AppWindow' }),
    rawTopLevelCount: () => 1, acquireLease: () => () => {}, movePointer() {},
  }
  const bgInput = {
    key() {
      if (failMode === 'refuse-bg') throw new BackgroundInputRefused('refused before send')
      if (failMode === 'unknown-bg') throw new Error('timed out mid-send')
    },
    doubleClick() {},
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 200000 }, identity, () => driver, undefined, true, bgInput,
    async () => ({ complete: true, passwordRegions: [], targets: [{ name: 'Save', controlType: 'Button', enabled: true, bounds: { x: 100, y: 100, width: 80, height: 30 } }] }),
  )
  t.after(() => runtime.pause(true))
  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)

  // 1. Out-of-frame refusal leaves frame reusable for a corrected click.
  const frame1 = await runtime.capture()
  const badCoord = await runtime.execute({ operationId: randomUUID(), frameId: frame1.id, epoch: frame1.epoch, delivery: 'background', action: { type: 'click', x: 9999, y: 10 } })
  assert.equal(badCoord.outcome, 'refused')
  assert.equal(sdkCalls, 0)

  // 2. BackgroundInputRefused also leaves frame reusable.
  failMode = 'refuse-bg'
  const badKey = await runtime.execute({ operationId: randomUUID(), frameId: frame1.id, epoch: frame1.epoch, delivery: 'background', action: { type: 'key', x: 10, y: 10, key: 'enter', modifiers: [] } })
  assert.equal(badKey.outcome, 'refused')

  // 3. Corrected click on the SAME frame succeeds without recapturing!
  failMode = 'none'
  const ok = await runtime.execute({ operationId: randomUUID(), frameId: frame1.id, epoch: frame1.epoch, delivery: 'background', action: { type: 'click', x: 140, y: 115 } })
  assert.equal(ok.outcome, 'delivered')
  assert.equal(sdkCalls, 1)

  // 4. Delivered frame is strictly consumed.
  await assert.rejects(runtime.execute({ operationId: randomUUID(), frameId: frame1.id, epoch: frame1.epoch, delivery: 'background', action: { type: 'click', x: 140, y: 115 } }), /截图已过期/)

  // 5. Unknown outcome strictly consumes the frame and never allows retry on same frame.
  const frame2 = await runtime.capture()
  failMode = 'unknown-bg'
  const unknownRes = await runtime.execute({ operationId: randomUUID(), frameId: frame2.id, epoch: frame2.epoch, delivery: 'background', action: { type: 'key', x: 10, y: 10, key: 'enter', modifiers: [] } })
  assert.equal(unknownRes.outcome, 'unknown')
  await assert.rejects(runtime.execute({ operationId: randomUUID(), frameId: frame2.id, epoch: frame2.epoch, delivery: 'background', action: { type: 'click', x: 140, y: 115 } }), /截图已过期/)
})

test('VD-02 & VD-03: child desktop capture enforces privacy/deniedApps; windowControl activates/closes/dismisses owned dialogs', async t => {
  const png = await makePng(800, 600)
  let popupAlive = true
  let deniedVisible = false
  let hasPassword = false
  const activated: string[] = []
  const closed: string[] = []
  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [
        { windowId: 10n, pid: 100, title: 'Main App', appName: 'App', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true },
        ...(popupAlive ? [{ windowId: 20n, pid: 100, title: 'Confirm Dialog', appName: 'App', bounds: { x: 200, y: 200, width: 300, height: 200 }, isOnScreen: true }] : []),
        ...(deniedVisible ? [{ windowId: 30n, pid: 300, title: 'KeePass', appName: 'KeePass', bounds: { x: 0, y: 0, width: 400, height: 400 }, isOnScreen: true }] : []),
      ],
    }),
    getWindowState: async (req) => ({
      pid: req.pid ?? 100, windowId: req.windowId ?? 10n, screenshotFrameValid: true, windowBounds: { x: 0, y: 0, width: 800, height: 600 },
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }], treeMarkdown: 'Button "OK"',
    }),
    getDesktopState: async () => ({ isError: false, text: '', rawJson: '{}', images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }], degraded: false }),
    callTool: async () => ({ isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false }),
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: (pid) => pid === 300 ? { birth: 'b3', image: 'keepass.exe' } : { birth: 'b1', image: 'app.exe', imagePath: 'C:\\Apps\\app.exe' },
    window: (id) => id === '20'
      ? { x: 200, y: 200, width: 300, height: 200, foreground: '20' }
      : { x: 0, y: 0, width: 800, height: 600, foreground: '10' },
    windowShellInfo: (id) => id === '20'
      ? { shellDesktop: false, className: '#32770', hasOwner: true, isToolWindow: false, enabled: true }
      : { shellDesktop: false, className: 'MainWnd', hasOwner: false, isToolWindow: false, enabled: !popupAlive, ...(popupAlive ? { enabledPopupHwnd: '20' } : {}) },
    rawTopLevelCount: () => popupAlive ? 2 : 1,
    acquireLease: () => () => {},
    movePointer() {},
    activateWindow: (id) => { activated.push(id) },
    closeWindow: (id) => { closed.push(id); if (id === '20') popupAlive = false },
    isWindowAliveAndVisible: (id) => id === '20' ? popupAlive : true,
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 200000 }, identity, () => driver, undefined, true, undefined,
    async () => ({ complete: true, passwordRegions: hasPassword ? [{ x: 10, y: 10, width: 100, height: 20 }] : [], ownedPopupTargets: popupAlive ? 2 : 0 }),
  )
  t.after(() => runtime.pause(true))
  await runtime.enable()

  // Child desktop capture works even before selecting a window when privacy passes.
  const desktopFrame = await runtime.capture('desktop')
  assert.equal(desktopFrame.source, 'desktop')
  assert.equal(desktopFrame.privacy?.status, 'clear')
  assert.match(desktopFrame.tree, /Confirm Dialog/)

  // Denied app visible -> child desktop capture fails closed.
  deniedVisible = true
  const deniedFrame = await runtime.capture('desktop')
  assert.equal(deniedFrame.privacy?.status, 'blocked')
  assert.equal(deniedFrame.privacy?.reason, 'denied-app-visible')
  deniedVisible = false

  // Password field visible -> child desktop capture fails closed.
  hasPassword = true
  const pwFrame = await runtime.capture('desktop')
  assert.equal(pwFrame.privacy?.status, 'blocked')
  hasPassword = false

  // Select main window -> auto-activates inside child session; VD-06 notes ownedPopupTargets in guidance.
  const listed = await runtime.listWindows()
  const main = listed.find(w => w.title === 'Main App')!
  const popup = listed.find(w => w.title === 'Confirm Dialog')!
  assert.equal(popup.hasOwner, true)
  const selected = await runtime.select(main.id, false)
  assert.deepEqual(activated, ['10'])
  const winFrame = await runtime.capture('window')
  assert.match(winFrame.accessibility?.guidance ?? '', /附属弹窗控件/)

  // Desktop frame still cannot authorize input.
  const obsDesktop = await runtime.capture('desktop')
  await assert.rejects(runtime.execute({ operationId: randomUUID(), frameId: obsDesktop.id, epoch: obsDesktop.epoch, delivery: 'background', action: { type: 'click', x: 50, y: 50 } }), /截图已过期/)

  // windowControl activate & dismiss_dialog (auto-finds owned modal popup #20!).
  const actRes = await runtime.windowControl({ action: 'activate', windowId: popup.id, operationId: randomUUID(), expectedEpoch: selected.epoch })
  assert.equal(actRes.outcome, 'activated')
  assert.equal(activated.at(-1), '20')

  const dismissRes = await runtime.windowControl({ action: 'dismiss_dialog', operationId: randomUUID(), expectedEpoch: selected.epoch })
  assert.equal(dismissRes.outcome, 'closed')
  assert.equal(dismissRes.closed, true)
  assert.equal(dismissRes.title, 'Confirm Dialog')
  assert.deepEqual(closed, ['20'])

  // When no dialog remains, dismiss_dialog reports no-dialog cleanly.
  const noDialog = await runtime.windowControl({ action: 'dismiss_dialog', operationId: randomUUID(), expectedEpoch: selected.epoch })
  assert.equal(noDialog.outcome, 'no-dialog')
})

test('VD-03, VD-12 & VD-20: modal-blocked error message, same-PID sub-frame, right/middle/drag/hwheel, and post-dblclick stability', () => {
  const root = 0x100n, subRoot = 0x150n, child = 0x200n, modal = 0x300n, pid = 500
  let rootEnabled = true
  let childBounds: [number, number, number, number] = [20, 20, 300, 300]
  const sent: Array<[bigint, number, bigint, bigint]> = []
  const port: BackgroundInputPort = {
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: (hwnd) => {
      if (hwnd === root) return { pid, thread: 1, root, bounds: [0, 0, 500, 400], enabled: rootEnabled }
      if (hwnd === subRoot) return { pid, thread: 1, root, bounds: [10, 10, 400, 350], enabled: true }
      if (hwnd === child) return { pid, thread: 1, root, bounds: childBounds, enabled: true }
      return undefined
    },
    isChild: (p, c) => (p === subRoot && c === child) || (p === root && (c === subRoot || c === child)),
    enabledPopup: (h) => h === root && !rootEnabled ? modal : 0n,
    focus: () => child,
    clientPoint: (hwnd, p) => {
      const b = hwnd === child ? childBounds : [0, 0, 500, 400]
      return { x: p.x - b[0], y: p.y - b[1], width: b[2] - b[0], height: b[3] - b[1] }
    },
    childAt: (hwnd) => hwnd === child ? child : child,
    hitTest: () => 1,
    scanCode: () => 30,
    withControlState: (_t, op) => op(),
    send(hwnd, msg, wParam, lParam) {
      sent.push([hwnd, msg, wParam, lParam])
      // VD-20: Simulate double-click (0x203) opening a table/tab that changes child bounds before trailing WM_LBUTTONUP!
      if (msg === 0x203) childBounds = [20, 40, 320, 340]
      return 'delivered'
    },
  }
  const input = new WindowsBackgroundInput(port)

  // VD-03: Disabled owner reports blocking modal popup HWND clearly.
  rootEnabled = false
  assert.throws(() => input.click(root.toString(), pid, 50, 50, 'right', 1), err =>
    err instanceof BackgroundInputRefused && /模态弹窗禁用/.test(err.message) && err.message.includes(modal.toString()))
  assert.equal(sent.length, 0)
  rootEnabled = true

  // VD-03: Same-PID sub-frame (GA_ROOT = root of same PID) succeeds instead of throwing mutual refusal.
  input.click(subRoot.toString(), pid, 50, 50, 'right', 1)
  assert.deepEqual(sent.map(([, msg]) => msg), [0x204, 0x205])

  // VD-12: Middle click & drag deliver targeted Win32 messages.
  sent.length = 0
  input.click(root.toString(), pid, 50, 50, 'middle', 1)
  assert.deepEqual(sent.map(([, msg]) => msg), [0x207, 0x208])

  sent.length = 0
  input.drag(root.toString(), pid, 50, 50, 150, 100, 4)
  assert.equal(sent[0][1], 0x201)
  assert.equal(sent.filter(([, msg]) => msg === 0x200).length, 4)
  assert.equal(sent.at(-1)?.[1], 0x202)

  // VD-20: Double-click that shifts child bounds on WM_LBUTTONDBLCLK stays delivered (does NOT throw unknown!).
  sent.length = 0
  input.doubleClick(root.toString(), pid, 50, 50)
  assert.deepEqual(sent.map(([, msg]) => msg), [0x201, 0x202, 0x203, 0x202])

  // VD-12: Horizontal wheel support.
  const hwheels: bigint[] = []
  const scroller = new WindowsBackgroundScroller({
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: (hwnd) => hwnd === root ? { pid, thread: 1, root, bounds: [0, 0, 500, 400] } : undefined,
    clientPoint: (_h, p) => ({ x: p.x, y: p.y, width: 500, height: 400 }),
    childAt: (h) => h,
    sendWheel: () => 'delivered',
    sendHWheel: (_h, wParam) => { hwheels.push(wParam); return 'delivered' },
  } as BackgroundScrollPort)
  scroller.scroll(root.toString(), pid, 100, 100, 'right', 2)
  assert.equal(hwheels.length, 1)
})

test('VD-04, VD-05 & VD-11: auxiliary popups separated, dominant window chosen, stale conflicts auto-clear, large generic UIA ready', async () => {
  const mainWin: DesktopWindow = { id: randomUUID(), pid: 70, app: 'dbstudio.exe', imagePath: 'C:\\Apps\\dbstudio.exe', windowClass: 'Qt6Window', responsive: true, hasOwner: false, zOrder: 1, title: 'DBStudio - Production', x: 0, y: 0, width: 1400, height: 900 }
  const recoveryWin: DesktopWindow = { id: randomUUID(), pid: 70, app: 'dbstudio.exe', imagePath: 'C:\\Apps\\dbstudio.exe', windowClass: 'Qt6Window', responsive: true, hasOwner: false, zOrder: 0, title: 'Session Recovery', x: 300, y: 300, width: 420, height: 260 }
  const smallAuxWin: DesktopWindow = { id: randomUUID(), pid: 70, app: 'dbstudio.exe', imagePath: 'C:\\Apps\\dbstudio.exe', windowClass: 'Qt6Window', responsive: true, hasOwner: false, zOrder: 0, title: 'Quick Note', x: 300, y: 300, width: 320, height: 220 }
  const peerMain2: DesktopWindow = { id: randomUUID(), pid: 71, app: 'dbstudio.exe', imagePath: 'C:\\Apps\\dbstudio.exe', windowClass: 'Qt6Window', responsive: true, hasOwner: false, zOrder: 0, title: 'Workspace B', x: 50, y: 50, width: 1380, height: 880 }

  // VD-04: Recovery dialog is classified as popup, not main.
  assert.equal(applicationWindowKind(recoveryWin, 'generic'), 'popup')
  assert.equal(applicationWindowKind(mainWin, 'generic'), 'main')
  // VD-04: Decisively larger main window wins over smaller unowned auxiliary window.
  assert.equal(pickPrimaryMainWindow([smallAuxWin, mainWin], 'C:\\Apps\\dbstudio.exe')?.id, mainWin.id)
  // Equal-sized peers still require explicit selection unless stem matches uniquely.
  const peerA: DesktopWindow = { ...peerMain2, id: randomUUID(), title: 'Workspace A' }
  assert.equal(pickPrimaryMainWindow([peerA, peerMain2], 'C:\\Apps\\dbstudio.exe'), undefined)

  // VD-05 & VD-11: End-to-end lifecycle test for conflict auto-clear + large truncated UIA tree ready.
  const connectionId = randomUUID()
  const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: 'white' } }).composite([{ input: Buffer.from('<svg width="40" height="40"><rect width="20" height="40" fill="black"/></svg>') }]).jpeg().toBuffer()
  let state: DesktopRuntimeState = { backend: 'windows-child-session', isolated: true, connectionId, parentSessionId: 1, childSessionId: 9, status: 'observing', epoch: 1, window: null, foregroundAllowed: false, inputMode: 'ask-each-action', lastResult: '', capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: false, autonomousTask: false } }
  let liveWindows: DesktopWindow[] = [peerA, peerMain2]
  let launches = 0
  const lifecycle = new ApplicationLifecycle({
    status: async () => structuredClone(state),
    enable: async () => structuredClone(state),
    windows: async () => structuredClone(liveWindows),
    launch: async (path, operationId) => { launches++; liveWindows = [mainWin]; return { path, operationId, pid: mainWin.pid, outcome: 'started', message: 'started' } },
    select: async (id) => { const w = liveWindows.find(item => item.id === id)!; state = { ...state, status: 'enabled', epoch: state.epoch + 1, window: w }; return structuredClone(state) },
    capture: async (): Promise<DesktopFrame> => ({
      id: randomUUID(), windowId: state.window!.id, epoch: state.epoch, capturedAt: Date.now(), width: 40, height: 40, mimeType: 'image/jpeg',
      data: bytes.toString('base64'), source: 'window', tree: 'Button "Query"; DataGrid "student"', visualContent: true,
      privacy: { status: 'clear', passwordRegions: 0, configuredRegions: 0, titleMatched: false },
      // VD-11: Large truncated tree with clear privacy + named targets should be ready (no false pause!).
      accessibility: {
        status: 'limited', scope: 'window', treeTruncated: true, guidance: 'ok',
        suggestedTargets: [{ id: 'uia-0', name: 'Query', controlType: 'Button', basis: 'uia-bounds', bbox: { x: 2, y: 2, width: 10, height: 10 }, crop: { x: 2, y: 2, width: 10, height: 10 } }],
      },
    }),
    control: async () => { state = { ...state, status: 'paused', epoch: state.epoch + 1 }; return structuredClone(state) },
  }, async () => ({ path: 'C:\\Apps\\dbstudio.exe', adapter: 'generic' }), 1500)

  // First call hits genuine instance_conflict on equal peers.
  const conflict = await lifecycle.open({ path: 'C:\\Apps\\dbstudio.exe', operationId: randomUUID() }, async () => {}, AbortSignal.timeout(5000))
  assert.equal(conflict.status, 'instance_conflict')
  assert.match(conflict.message, /Workspace A/)

  // Kill/close all windows -> VD-05 auto-clears conflict marker and launches cleanly!
  liveWindows = []
  const healed = await lifecycle.open({ path: 'C:\\Apps\\dbstudio.exe', operationId: randomUUID() }, async () => {}, AbortSignal.timeout(5000))
  assert.equal(healed.status, 'ready')
  assert.equal(healed.window?.id, mainWin.id)
  assert.equal(launches, 1)
})

test('VD-07, VD-10 & VD-16: target ID aliases + did-you-mean, dead window auto-reconcile, slim capture options', async t => {
  const png = await makePng(800, 600)
  let alive = true
  let sdkCalls = 0
  const driver: DriverPort = {
    listWindows: async () => ({ windows: alive ? [{ windowId: 1n, pid: 42, title: 'Editor', appName: 'Editor', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true }] : [] }),
    getWindowState: async () => ({
      pid: 42, windowId: 1n, screenshotFrameValid: true, windowBounds: { x: 0, y: 0, width: 800, height: 600 },
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      treeMarkdown: '[id=66646] Button "Execute SQL"\n' + 'x'.repeat(2000),
      elements: [{ elementIndex: 66646n, role: 'Button', depth: 1, label: 'Execute SQL', frame: { x: 100, y: 100, w: 120, h: 32 } }],
    }),
    getDesktopState: async () => { throw new Error('unused') },
    callTool: async () => { sdkCalls++; return { isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false } },
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => { if (!alive) throw new Error('目标进程不可查询；可能已退出或受保护'); return { birth: 'b1', image: 'editor.exe' } },
    window: () => ({ x: 0, y: 0, width: 800, height: 600, foreground: '1' }),
    windowShellInfo: () => ({ shellDesktop: false, className: 'EditorWnd' }),
    rawTopLevelCount: () => alive ? 1 : 0, acquireLease: () => () => {}, movePointer() {},
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 200000 }, identity, () => driver, undefined, true, undefined,
    async () => ({ complete: true, passwordRegions: [], targets: [{ name: 'Execute SQL', controlType: 'Button', enabled: true, bounds: { x: 100, y: 100, width: 120, height: 32 } }] }),
  )
  t.after(() => runtime.pause(true))
  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)

  // VD-16: includeTree=false omits bulky tree while preserving internal target resolution.
  const slim = await runtime.capture('window', undefined, undefined, false, { includeTree: false, includeTargets: false })
  assert.equal(slim.tree, '')
  assert.equal(slim.accessibility?.suggestedTargets, undefined)

  // VD-07: Unknown id gives actionable "did you mean: uia-0 (...)" and does NOT consume frame (VD-01)!
  const miss = await runtime.execute({ operationId: randomUUID(), frameId: slim.id, epoch: slim.epoch, delivery: 'background', action: { type: 'click', x: 0, y: 0, target: { id: '99999', allowCoordinateFallback: false } } })
  assert.equal(miss.outcome, 'refused')
  assert.match(miss.message, /did you mean: uia-0/i)

  // VD-07: SDK element id "66646" resolves via alias to uia-0 on the SAME frame!
  const hit = await runtime.execute({ operationId: randomUUID(), frameId: slim.id, epoch: slim.epoch, delivery: 'background', action: { type: 'click', x: 0, y: 0, target: { id: '66646', allowCoordinateFallback: false } } })
  assert.equal(hit.outcome, 'delivered')
  assert.equal(sdkCalls, 1)

  // VD-10: When bound process exits and listWindows() returns [], state.window automatically clears!
  alive = false
  const empty = await runtime.listWindows()
  assert.deepEqual(empty, [])
  const afterExit = runtime.statusSnapshot()
  assert.equal(afterExit.window, null)
  assert.equal(afterExit.status, 'observing')
})

test('VD-08, VD-09, VD-14, VD-18, VD-21 & VD-23: preview drop telemetry, consistent status, desktop_wait, optional operationId & diagnostics', async t => {
  // VD-21: lib/diagnostics.js has runtime export (non-zero bytes).
  assert.equal(DIAGNOSTIC_CONTRACT_VERSION, 1)
  const diagFile = await stat(new URL('../lib/diagnostics.js', import.meta.url))
  assert.ok(diagFile.size > 0, 'lib/diagnostics.js must not be 0 bytes')

  // VD-08: PreviewWindows.inspect reports exact unmount reasons.
  let reason: 'hidden' | 'minimized' | 'cloaked' | undefined = undefined
  const pw = new PreviewWindows({
    isOwnedTopLevel: () => true,
    visibleRect: () => reason ? undefined : { x: 0, y: 0, width: 800, height: 600 },
    inspectVisible: () => reason ? { reason } : { rect: { x: 0, y: 0, width: 800, height: 600 } },
    show() {},
  })
  assert.equal(pw.inspect({ pid: 1, hwnd: '100' }).status.mounted, true)
  reason = 'minimized'
  assert.equal(pw.inspect({ pid: 1, hwnd: '100' }).reason, 'minimized')
  reason = 'cloaked'
  assert.equal(pw.inspect({ pid: 1, hwnd: '100' }).reason, 'cloaked')

  // Tool surface test for VD-08/VD-09/VD-14/VD-18/VD-23.
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  await ctx.plugin(NativeToolExecutor)
  ctx.provide('approval', { config: { policy: 'never' }, overrideOf: () => undefined, request: async () => 'allowed-once' } as unknown as Context['approval'])
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) } as unknown as Context['sandboxPolicy'])
  ctx.provide('permissionPresets', { current: () => 'danger-full-access' } as unknown as Context['permissionPresets'])
  ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } as unknown as Context['llm'])
  ctx.provide('attachments', {
    saveImage: async (i: SaveImageAttachment) => ({ attachmentId: AttachmentId(createHash('sha256').update(i.data).digest('hex')), mediaType: i.mediaType, width: 10, height: 10, bytes: i.data.length }),
  } as unknown as Context['attachments'])

  const connectionId = randomUUID()
  const winId = randomUUID()
  const frameId = randomUUID()
  const win: DesktopWindow = { id: winId, pid: 123, app: 'app.exe', title: 'Target Ready', x: 0, y: 0, width: 800, height: 600 }
  const state: DesktopRuntimeState = { backend: 'windows-child-session', isolated: true, connectionId, parentSessionId: 1, childSessionId: 8, status: 'enabled', epoch: 2, window: win, foregroundAllowed: false, inputMode: 'ask-each-action', lastResult: 'ok', capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: false, autonomousTask: false } }
  const executedOps: Array<{ operationId: string }> = []
  let pollCount = 0
  const fakeJpeg = (await sharp({ create: { width: 10, height: 10, channels: 3, background: '#123456' } }).jpeg().toBuffer()).toString('base64')
  const native = {
    status: async () => structuredClone(state),
    windows: async () => (++pollCount >= 2 ? [win] : []),
    previewWindow: (id?: string) => id === connectionId ? { pid: 999, hwnd: '888888' } : undefined,
    childSessionHistory: async () => ({ state: 'connected' as const }),
    consumePendingPreviewAutoRestore: () => false,
    capture: async () => ({ id: frameId, windowId: winId, epoch: 2, capturedAt: Date.now(), width: 10, height: 10, mimeType: 'image/jpeg' as const, data: fakeJpeg, source: 'window' as const, tree: 'Button "OK"' }),
    execute: async (op: { operationId: string }) => { executedOps.push(op); return { operationId: op.operationId, outcome: 'delivered' as const, message: 'ok', after: null } },
    beginHostShutdown() {},
    close: async () => {},
  } as unknown as NativeSession
  const worker = { pid: process.pid, start: async () => {}, request: async () => ({ sequence: 1 }), close: async () => {} } as unknown as DiagnosticWorker
  const tasks = new DesktopTasks(native, { routes: async () => [], plan: async () => { throw new Error('unused') } })
  const controller = new VirtualDesktopController(ctx, worker, native, tasks)
  registerNativeTools(ctx, controller)

  // VD-23: diagnosticChannel explicitly identifies itself as ipc-health-only.
  const snap = controller.snapshot()
  assert.equal(snap.role, 'ipc-health-only')
  assert.match(snap.note ?? '', /desktop/)

  // VD-08: Unexpected preview drop increments droppedCount and surfaces reason.
  const previewApi = windowsPreview()
  if (previewApi) {
    let mounted = true
    t.mock.method(previewApi, 'status', () => mounted ? { mounted: true as const, hwnd: '888888', rect: { x: 0, y: 0, width: 640, height: 480 } } : { mounted: false as const, hwnd: null, rect: null, hint: 'x', nextTool: 'desktop_open_preview' as const, reason: 'minimized' as const })
    assert.equal(controller.previewStatus(connectionId).mounted, true)
    mounted = false
    const dropped = controller.previewStatus(connectionId)
    assert.equal(dropped.mounted, false)
    if (!dropped.mounted) {
      assert.equal(dropped.reason, 'minimized')
      assert.equal(dropped.droppedCount, 1)
    }
  }

  const agent = { session: { requestHeader: () => undefined }, options: { provider: 'qa', model: 'vision' } } as unknown as NonNullable<ToolExecution['agent']>
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const { results } = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) }], agent, signal: AbortSignal.timeout(5000) })
    const res = results[0].result
    const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    return { isError: Boolean(res.isError), value: text ? JSON.parse(text) : res.structuredContent }
  }

  // VD-14: desktop_wait(mode="window") polls until window appears.
  const waited = await callTool('desktop_wait', { mode: 'window', titleContains: 'Target', timeoutMs: 2000, pollMs: 200 })
  assert.equal(waited.isError, false, JSON.stringify(waited.value))
  assert.equal(waited.value.matched, true)
  assert.equal(waited.value.polls, 2)
  assert.equal(waited.value.window.id, winId)

  // VD-18: desktop_click works WITHOUT passing operationId (auto-derived UUID!).
  const clickRes = await callTool('desktop_click', { frameId, epoch: 2, x: 5, y: 5 })
  assert.equal(clickRes.isError, false, JSON.stringify(clickRes.value))
  assert.equal(executedOps.length, 1)
  assert.match(executedOps[0].operationId, /^[0-9a-f-]{36}$/i)
})
