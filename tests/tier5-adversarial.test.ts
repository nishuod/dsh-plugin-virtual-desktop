import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import test from 'node:test'
import sharp from 'sharp'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { ToolRuntime, type ToolExecution } from '@deepseek-ai/dsh-tools'
import {
  GA_ROOT,
  GA_ROOTOWNER,
  isFamilyWindowEnabled,
  isWindowInFamily,
  resolveFamilyInputRoot,
  type WindowFamilyWindow,
} from '../src/window-family.ts'
import {
  BackgroundInputRefused,
  WindowsBackgroundInput,
  type BackgroundInputPort,
} from '../src/background-input.ts'
import {
  BackgroundScrollRefused,
  WindowsBackgroundScroller,
  type BackgroundScrollPort,
} from '../src/background-scroll.ts'
import { NativeRuntime, type DriverPort, type IdentityPort } from '../src/native-runtime.ts'
import { VirtualDesktopController } from '../src/controller.ts'
import { registerNativeTools } from '../src/native-tools.ts'
import type { DesktopRuntimeState } from '../src/native-contract.ts'
import type { NativeSession } from '../src/native-session.ts'
import type { DiagnosticWorker } from '../src/worker-client.ts'

async function makePng(width = 800, height = 600) {
  return await sharp({ create: { width, height, channels: 3, background: '#334455' } }).png().toBuffer()
}

test('T5-G1: enabled foreground mainHwnd is not hijacked by an overlapping lower-Z-order modeless owned popup, while higher-Z-order overlay still routes', () => {
  const pid = 1001
  const mainHwnd = 100n
  const modelessHwnd = 200n
  const higherOverlayHwnd = 250n
  const nodes = new Map<bigint, WindowFamilyWindow & { thread: number; bounds: readonly [number, number, number, number] }>([
    [mainHwnd, { pid, thread: 10, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [100, 100, 900, 700] }],
    [modelessHwnd, { pid, thread: 10, root: modelessHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabled: true, bounds: [200, 200, 400, 400] }],
    [higherOverlayHwnd, { pid, thread: 10, root: higherOverlayHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabled: true, bounds: [500, 200, 700, 400] }],
  ])
  const sentTo: bigint[] = []
  const scrolledTo: bigint[] = []
  let topLevels: bigint[] = []
  const port: BackgroundInputPort & BackgroundScrollPort = {
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: h => nodes.get(h),
    isChild: () => false,
    enabledPopup: () => 0n,
    getAncestor: (h, f) => {
      const n = nodes.get(h)
      if (!n) return 0n
      return f === GA_ROOT ? n.root : f === GA_ROOTOWNER ? n.rootOwner ?? 0n : 0n
    },
    getOwner: h => nodes.get(h)?.owner ?? 0n,
    familyTopLevels: () => topLevels,
    focus: () => mainHwnd,
    clientPoint: (h, p) => {
      const b = nodes.get(h)?.bounds
      return b ? { x: p.x - b[0], y: p.y - b[1], width: b[2] - b[0], height: b[3] - b[1] } : undefined
    },
    childAt: h => h,
    hitTest: () => 1,
    scanCode: () => 30,
    withControlState: (_t, op) => op(),
    send: h => { sentTo.push(h); return 'delivered' },
    sendWheel: h => { scrolledTo.push(h); return 'delivered' },
  }

  // Case A: EnumWindows stopped at root -> []
  topLevels = []
  assert.equal(resolveFamilyInputRoot(port, mainHwnd, pid, { x: 250, y: 250 }, 'family'), mainHwnd)
  const bg = new WindowsBackgroundInput(port, 'family')
  const scroller = new WindowsBackgroundScroller(port, 'family')
  bg.click(mainHwnd.toString(), pid, 250, 250, 'right', 1)
  scroller.scroll(mainHwnd.toString(), pid, 250, 250, 'down', 1)
  assert.deepEqual(sentTo, [mainHwnd, mainHwnd])
  assert.deepEqual(scrolledTo, [mainHwnd])

  // Case B: Z-ordered topLevels where mainHwnd precedes lower-Z-order modelessHwnd -> still stays on mainHwnd
  topLevels = [mainHwnd, modelessHwnd]
  assert.equal(resolveFamilyInputRoot(port, mainHwnd, pid, { x: 250, y: 250 }, 'family'), mainHwnd)

  // Case C: Genuine higher-Z-order family overlay popup above mainHwnd -> routes to higherOverlayHwnd
  topLevels = [higherOverlayHwnd]
  assert.equal(resolveFamilyInputRoot(port, mainHwnd, pid, { x: 550, y: 250 }, 'family'), higherOverlayHwnd)
  bg.click(mainHwnd.toString(), pid, 550, 250, 'left', 1)
  assert.deepEqual(sentTo.slice(-2), [higherOverlayHwnd, higherOverlayHwnd])
})

test('T5-G2: scanBoundFamilyPrivacy, filterUncapturedControls, and buildTargetAliases stay consistent on extra family windows, unnamed/out-of-order controls, role collision, and window-relative elem.frame', async t => {
  const png = await makePng(900, 680)
  const pid = 1003
  const mainHwnd = 100n
  const ownedHwnd = 200n
  const rect = { x: 250, y: 100, width: 902, height: 682, foreground: '100' }
  let clickedX: number | undefined

  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [{ windowId: mainHwnd, pid, title: 'Main', appName: 'app.exe', bounds: rect, isOnScreen: true }],
    }),
    getWindowState: async () => ({
      pid, windowId: mainHwnd, screenshotFrameValid: true, windowBounds: rect,
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      treeMarkdown: [
        '[id=101] Button "Delete"',
        '[id=102] Button "Delete"',
        '[id=103] Button ""',
        '[id=104] Button "DialogSecretBtn"',
        '[id=105] Button ""',
        '[id=106] Button "OK"',
        '[id=107] Button "OK"',
        '[id=108] MenuItem "OK"',
      ].join('\n'),
      elements: [
        { elementIndex: 101n, elementToken: '101', role: 'Button', depth: 1, label: 'Delete', frame: { x: 50, y: 50, w: 100, h: 32 } },
        { elementIndex: 102n, elementToken: '102', role: 'Button', depth: 1, label: 'Delete', frame: { x: 250, y: 50, w: 100, h: 32 } },
        { elementIndex: 103n, elementToken: '103', role: 'Button', depth: 1, label: '', frame: { x: 600, y: 50, w: 80, h: 32 } },
        { elementIndex: 104n, elementToken: '104', role: 'Button', depth: 1, label: 'DialogSecretBtn' },
        { elementIndex: 105n, elementToken: '105', role: 'Button', depth: 1, label: '' },
        { elementIndex: 106n, elementToken: '106', role: 'Button', depth: 1, label: 'OK' },
        { elementIndex: 107n, elementToken: '107', role: 'Button', depth: 1, label: 'OK', frame: { x: 400, y: 50, w: 80, h: 32 } },
        { elementIndex: 108n, elementToken: '108', role: 'MenuItem', depth: 1, label: 'OK' },
      ],
    }),
    getDesktopState: async () => { throw new Error('unused') },
    callTool: async (_t, argsJson) => {
      clickedX = JSON.parse(argsJson).x
      return { isError: false, text: 'ok', rawJson: '{}', images: [] }
    },
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b-1003', image: 'app.exe' }),
    window: () => rect,
    windowShellInfo: id => BigInt(id) === ownedHwnd
      ? { shellDesktop: false, className: '#32770', hasOwner: true, enabled: true, rootHwnd: ownedHwnd.toString(), rootOwnerHwnd: mainHwnd.toString(), ownerHwnd: mainHwnd.toString() }
      : { shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: true, rootHwnd: mainHwnd.toString(), rootOwnerHwnd: mainHwnd.toString() },
    windowFamilyInfo: id => BigInt(id) === ownedHwnd
      ? { alive: true, visible: true, enabled: true, pid, root: ownedHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabledPopup: 0n, bounds: [830, 130, 1050, 330] }
      : { alive: true, visible: true, enabled: true, pid, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabledPopup: 0n, bounds: [250, 100, 1152, 782] },
    enumVisibleTopLevel: () => [
      { windowId: mainHwnd, pid, title: 'Main', bounds: rect, zOrder: 1, hasOwner: false, isToolWindow: false, enabled: true },
      { windowId: ownedHwnd, pid, title: 'Owned', bounds: { x: 830, y: 130, width: 220, height: 200 }, zOrder: 0, hasOwner: true, isToolWindow: false, enabled: true },
    ],
    rawTopLevelCount: () => 2,
    acquireLease: () => () => {},
    movePointer() {},
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 900, imageBytes: 150000, childWindowRouting: 'strict' },
    identity, () => driver, undefined, true, undefined,
    async hwndStr => BigInt(hwndStr) === mainHwnd
      ? {
          complete: true, passwordRegions: [],
          targets: [
            { name: 'Delete', controlType: 'Button', enabled: true, bounds: { x: 300, y: 150, width: 100, height: 32 } },
            { name: 'Delete', controlType: 'Button', enabled: true, bounds: { x: 500, y: 150, width: 100, height: 32 } },
            { name: 'OK', controlType: 'Button', enabled: true, bounds: { x: 650, y: 150, width: 80, height: 32 } },
            { name: 'OK', controlType: 'MenuItem', enabled: true, bounds: { x: 740, y: 150, width: 80, height: 32 } },
          ],
          uncapturedTargets: [
            { name: '', controlType: 'Button', enabled: true, bounds: { x: 850, y: 150, width: 80, height: 32 }, sourceHwnd: '200', uncaptured: true },
          ],
        }
      : {
          complete: true, passwordRegions: [],
          targets: [
            { name: 'DialogSecretBtn', controlType: 'Button', enabled: true, bounds: { x: 850, y: 200, width: 80, height: 32 } },
            { name: 'OK', controlType: 'Button', enabled: true, bounds: { x: 850, y: 240, width: 80, height: 32 } },
          ],
        },
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [w] = await runtime.listWindows()
  await runtime.select(w.id, false)
  const frame = await runtime.capture()

  // Uncaptured owned popup controls (extra.targets, framed unnamed, unframed unnamed, unframed duplicate ahead of confirmed) must be stripped
  assert.equal(frame.tree.includes('DialogSecretBtn'), false)
  assert.equal(frame.tree.includes('[id=103]'), false)
  assert.equal(frame.tree.includes('[id=105]'), false)
  assert.equal(frame.tree.includes('[id=106]'), false)
  assert.equal(frame.tree.includes('[id=107] Button "OK"'), true)
  assert.equal(frame.tree.includes('[id=108] MenuItem "OK"'), true)

  // Window-relative elem.frame on duplicate-label buttons at non-zero screen origin must resolve alias '101'
  const clickRes = await runtime.execute({
    operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch, delivery: 'background',
    action: { type: 'click', x: 0, y: 0, target: { id: '101' } },
  })
  assert.equal(clickRes.outcome, 'delivered')
  assert.ok(clickedX !== undefined && clickedX >= 49 && clickedX <= 150)
})

test('T5-G3: listWindows preserves selected windowId UUID across minimize and restore', async t => {
  const pid = 1002
  const mainHwnd = 100n
  let minimized = false
  const driver: DriverPort = {
    listWindows: async () => ({
      windows: minimized ? [] : [{ windowId: mainHwnd, pid, title: 'Main', appName: 'app.exe', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true }],
    }),
    getWindowState: async () => { throw new Error('unused') },
    getDesktopState: async () => { throw new Error('unused') },
    callTool: async () => { throw new Error('unused') },
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b-1002', image: 'app.exe' }),
    window: () => ({ x: 0, y: 0, width: 800, height: 600, foreground: '100' }),
    windowShellInfo: () => ({ shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: true }),
    rawTopLevelCount: () => 1,
    acquireLease: () => () => {},
    movePointer() {},
    activateWindow() {},
  }
  const runtime = new NativeRuntime({ frameAgeMs: 60000, maxDimension: 800, imageBytes: 100000 }, identity, () => driver, undefined, true)
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [w1] = await runtime.listWindows()
  const sel = await runtime.select(w1.id, false)
  minimized = true
  await runtime.listWindows()
  minimized = false
  const [w2] = await runtime.listWindows()
  assert.equal(w2.id, w1.id)
  const act = await runtime.windowControl({ action: 'activate', windowId: w1.id, operationId: randomUUID(), expectedEpoch: sel.epoch })
  assert.equal(act.outcome, 'activated')
})

test('T5-G4: scanChildDesktopPrivacy scans untitled unowned visible windows omitted by driver.listWindows before desktop capture or clipboard read', async t => {
  const png = await makePng(800, 600)
  const pid = 1007
  const mainHwnd = 100n
  const untitledHwnd = 200n
  let clipboardReadCalled = false

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 100000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b1', image: 'app.exe' }),
      window: () => ({ x: 0, y: 0, width: 800, height: 600, foreground: '100' }),
      windowShellInfo: () => ({ shellDesktop: false, className: 'AppWnd', hasOwner: false, enabled: true }),
      enumVisibleTopLevel: () => [
        { windowId: mainHwnd, pid, title: 'Main', bounds: { x: 0, y: 0, width: 800, height: 600 }, zOrder: 1, hasOwner: false, isToolWindow: false, enabled: true },
        { windowId: untitledHwnd, pid, title: '', bounds: { x: 10, y: 10, width: 400, height: 300 }, zOrder: 0, hasOwner: false, isToolWindow: false, enabled: true },
      ],
      rawTopLevelCount: () => 2,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: mainHwnd, pid, title: 'Main', appName: 'app.exe', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true }],
      }),
      getWindowState: async () => { throw new Error('unused') },
      getDesktopState: async () => ({ isError: false, text: '', rawJson: '{}', images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }] }),
      callTool: async () => { throw new Error('unused') },
      shutdown: async () => {},
    }),
    undefined,
    true,
    undefined,
    async hwndStr => BigInt(hwndStr) === untitledHwnd
      ? { complete: true, passwordRegions: [{ x: 20, y: 20, width: 100, height: 24 }] }
      : { complete: true, passwordRegions: [] },
    {
      readText: async () => { clipboardReadCalled = true; return { text: 'SECRET', hasText: true } },
      writeText: async () => {},
    },
  )
  t.after(() => runtime.pause(true))

  const state = await runtime.enable()
  const desktopFrame = await runtime.capture('desktop')
  assert.equal(desktopFrame.privacy?.status, 'blocked')
  const clipRes = await runtime.clipboard({ op: 'read', operationId: randomUUID(), expectedEpoch: state.epoch })
  assert.equal(clipRes.outcome, 'refused')
  assert.equal(clipboardReadCalled, false)
})

test('T5-G5..G7: replaceText coordinate sanitization & width===2 boundary, chained M->P1->P2 + cross-thread modeless focus/root routing, and click pre-dispatch enabled check', async t => {
  const pid = 1005
  const M = 100n, P1 = 200n, P2 = 300n, P2Edit = 301n
  const sent: bigint[] = []
  const replaced: Array<[bigint, string]> = []

  const nodes = new Map<bigint, WindowFamilyWindow & { thread: number; bounds: readonly [number, number, number, number] }>([
    [M, { pid, thread: 10, root: M, rootOwner: M, owner: 0n, enabled: false, enabledPopup: P1, bounds: [0, 0, 800, 600] }],
    [P1, { pid, thread: 10, root: P1, rootOwner: M, owner: M, enabled: false, enabledPopup: P2, bounds: [50, 50, 350, 250] }],
    [P2, { pid, thread: 20, root: P2, rootOwner: M, owner: P1, enabled: true, enabledPopup: 0n, bounds: [80, 80, 280, 220] }],
    [P2Edit, { pid, thread: 20, root: P2, rootOwner: M, owner: 0n, enabled: true, bounds: [100, 120, 260, 150] }],
  ])

  const chainedPort: BackgroundInputPort = {
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: h => nodes.get(h),
    isChild: (p, c) => p === P2 && c === P2Edit,
    enabledPopup: h => nodes.get(h)?.enabledPopup ?? 0n,
    getAncestor: (h, f) => {
      const n = nodes.get(h)
      return !n ? 0n : f === GA_ROOT ? n.root : f === GA_ROOTOWNER ? n.rootOwner ?? 0n : 0n
    },
    getOwner: h => nodes.get(h)?.owner ?? 0n,
    focus: t => t === 20 ? P2Edit : 0n,
    standardEdit: h => h === P2Edit,
    replaceSelection: (h, text) => { replaced.push([h, text]); return 'delivered' },
    clientPoint: (h, p) => {
      assert.equal(Number.isInteger(p.x) && Number.isInteger(p.y), true)
      const b = nodes.get(h)?.bounds
      return b ? { x: p.x - b[0], y: p.y - b[1], width: b[2] - b[0], height: b[3] - b[1] } : undefined
    },
    childAt: h => h === P2 ? P2Edit : h,
    hitTest: () => 1,
    scanCode: () => 30,
    withControlState: (_t, op) => op(),
    send: h => { sent.push(h); return 'delivered' },
  }
  const bg = new WindowsBackgroundInput(chainedPort, 'family')

  // G5: non-int32 and fractional coords rejected as BackgroundInputRefused
  assert.throws(() => bg.replaceText(M.toString(), pid, { x: 1e12, y: 10 }, 'hi'), BackgroundInputRefused)
  assert.throws(() => bg.replaceText(M.toString(), pid, { x: -40000, y: 10 }, 'hi'), BackgroundInputRefused)
  assert.throws(() => bg.replaceText(M.toString(), pid, { x: 10.5, y: 10 }, 'hi'), BackgroundInputRefused)

  // G6: chained modal M -> P1 -> P2 routes resolveFamilyInputRoot, click, key, and replaceText cleanly
  assert.equal(resolveFamilyInputRoot(chainedPort, M, pid, { x: 120, y: 130 }, 'family'), P2)
  bg.click(M.toString(), pid, 120, 130, 'left', 1)
  assert.deepEqual(sent.slice(-2), [P2Edit, P2Edit])
  bg.key(M.toString(), pid, 'enter', [])
  assert.equal(sent.at(-1), P2Edit)
  assert.equal(bg.replaceText(M.toString(), pid, { x: 120, y: 130 }, 'chained'), true)
  assert.deepEqual(replaced.at(-1), [P2Edit, 'chained'])

  // G6: cross-thread modeless owned popup (enabledPopup = 0n, discovered via familyTopLevels)
  const modelessM = 10n, modelessP = 20n, modelessEdit = 21n
  const modelessNodes = new Map<bigint, WindowFamilyWindow & { thread: number; bounds: readonly [number, number, number, number] }>([
    [modelessM, { pid, thread: 1, root: modelessM, rootOwner: modelessM, owner: 0n, enabled: true, enabledPopup: 0n, bounds: [0, 0, 500, 500] }],
    [modelessP, { pid, thread: 2, root: modelessP, rootOwner: modelessM, owner: modelessM, enabled: true, enabledPopup: 0n, bounds: [520, 0, 720, 200] }],
    [modelessEdit, { pid, thread: 2, root: modelessP, rootOwner: modelessM, owner: 0n, enabled: true, bounds: [540, 40, 700, 80] }],
  ])
  const modelessSent: bigint[] = []
  const modelessBg = new WindowsBackgroundInput({
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: h => modelessNodes.get(h),
    isChild: (p, c) => p === modelessP && c === modelessEdit,
    enabledPopup: () => 0n,
    getAncestor: (h, f) => {
      const n = modelessNodes.get(h)
      return !n ? 0n : f === GA_ROOT ? n.root : f === GA_ROOTOWNER ? n.rootOwner ?? 0n : 0n
    },
    getOwner: h => modelessNodes.get(h)?.owner ?? 0n,
    familyTopLevels: () => [modelessP],
    focus: t => t === 2 ? modelessEdit : 0n,
    standardEdit: h => h === modelessEdit,
    replaceSelection: () => 'delivered',
    clientPoint: (h, p) => {
      const b = modelessNodes.get(h)?.bounds
      return b ? { x: p.x - b[0], y: p.y - b[1], width: b[2] - b[0], height: b[3] - b[1] } : undefined
    },
    childAt: h => h === modelessP ? modelessEdit : h,
    hitTest: () => 1,
    scanCode: () => 30,
    withControlState: (_t, op) => op(),
    send: h => { modelessSent.push(h); return 'delivered' },
  }, 'family')
  modelessBg.key(modelessM.toString(), pid, 'enter', [])
  assert.equal(modelessSent[0], modelessEdit)
  assert.equal(modelessBg.replaceText(modelessM.toString(), pid, { x: 560, y: 50 }, 'cross-thread'), true)

  // G5: width === 2 boundary in NativeRuntime.perform() refuses replaceText without collapsed (width - 2) projection
  const tinyPng = await makePng(2, 100)
  let replaceTextCalled = false
  let tryMinimizeCalled = false
  const tinyRect = { x: 0, y: 0, width: 2, height: 100, foreground: '100' }
  const tinyRuntime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 100000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-tiny', image: 'app.exe' }),
      window: () => tinyRect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'TinyWnd', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: M, pid, title: 'Tiny', appName: 'app.exe', bounds: tinyRect, isOnScreen: true }],
      }),
      getWindowState: async () => ({
        pid, windowId: M, screenshotFrameValid: true, windowBounds: tinyRect,
        images: [{ mimeType: 'image/png', dataBase64: tinyPng.toString('base64') }],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => ({ isError: false, text: 'ok', rawJson: '{}', images: [] }),
      shutdown: async () => {},
    }),
    undefined,
    true,
    {
      key() {},
      doubleClick() {},
      replaceText: () => { replaceTextCalled = true; return true },
      tryMinimizeCaption: () => { tryMinimizeCalled = true; return false },
    },
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => tinyRuntime.pause(true))
  await tinyRuntime.enable()
  const [tinyWin] = await tinyRuntime.listWindows()
  await tinyRuntime.select(tinyWin.id, false)
  const tinyFrame = await tinyRuntime.capture()
  const tinyTypeRes = await tinyRuntime.execute({
    operationId: randomUUID(), frameId: tinyFrame.id, epoch: tinyFrame.epoch, delivery: 'background',
    action: { type: 'type', x: 1, y: 10, text: 'abc' },
  })
  assert.equal(tinyTypeRes.outcome, 'refused')
  assert.equal(tinyTypeRes.frameReusable, true)
  assert.equal(replaceTextCalled, false)
  await tinyRuntime.execute({
    operationId: randomUUID(), frameId: tinyFrame.id, epoch: tinyFrame.epoch, delivery: 'background',
    action: { type: 'click', x: 1, y: 10, button: 'left', count: 1 },
  })
  assert.equal(tryMinimizeCalled, false)

  // G7: newly disabled window between resolveClientHit and WM_LBUTTONDOWN must refuse pre-dispatch
  let mainEnabled = true
  let reads = 0
  const raceSent: bigint[] = []
  const raceBg = new WindowsBackgroundInput({
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: h => {
      if (h !== M) return undefined
      reads++
      if (reads >= 4) mainEnabled = false
      return { pid, thread: 10, root: M, rootOwner: M, owner: 0n, enabled: mainEnabled, bounds: [0, 0, 400, 300] }
    },
    enabledPopup: () => 0n,
    focus: () => M,
    clientPoint: (_h, p) => ({ x: p.x, y: p.y, width: 400, height: 300 }),
    childAt: h => h,
    hitTest: () => 1,
    scanCode: () => 30,
    withControlState: (_t, op) => op(),
    send: h => { raceSent.push(h); return 'delivered' },
  }, 'family')
  assert.throws(() => raceBg.click(M.toString(), pid, 50, 50, 'left', 1), BackgroundInputRefused)
  assert.deepEqual(raceSent, [])
})

test('T5-G8 & diagnostics redaction: [id=visual-0] enforces vision model check while exportDiagnostics masks usernames under redactionMode="none"', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  await ctx.plugin(NativeToolExecutor)
  ctx.provide('approval', { config: { policy: 'never' }, overrideOf: () => undefined, request: async () => 'allowed-once' } as any)
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) } as any)
  ctx.provide('permissionPresets', { current: () => 'danger-full-access' } as any)
  ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['text'] }) } as any)
  ctx.provide('attachments', { saveImage: async () => { throw new Error('unused') } } as any)

  const state: DesktopRuntimeState = {
    backend: 'windows-child-session', isolated: true, connectionId: randomUUID(), parentSessionId: 1, childSessionId: 2,
    status: 'enabled', epoch: 2,
    window: { id: randomUUID(), title: 'C:\\Users\\SecretAlice\\Doc', app: 'app.exe', pid: 42, imagePath: 'C:\\Users\\SecretAlice\\app.exe', x: 0, y: 0, width: 400, height: 300 },
    foregroundAllowed: false, inputMode: 'ask-each-action', lastResult: 'ok C:\\Users\\SecretAlice\\log.txt',
    capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
  }
  const nativeStub = {
    status: async () => state,
    previewWindow: () => undefined,
    childSessionHistory: async () => ({ state: 'connected' }),
    consumePendingPreviewAutoRestore: () => false,
    beginHostShutdown() {},
    close: async () => {},
  } as unknown as NativeSession
  const worker = { pid: process.pid, start: async () => {}, request: async () => ({ sequence: 1 }), close: async () => {} } as unknown as DiagnosticWorker
  const tasks = { routes: async () => [], snapshot: () => null, assertIdle() {}, start: async () => { throw new Error('unused') }, frame: () => { throw new Error('unused') }, answer: () => { throw new Error('unused') }, control: async () => state, close: async () => {} }
  const controller = new VirtualDesktopController(ctx, worker, nativeStub, tasks, { redactionMode: 'none' })
  registerNativeTools(ctx, controller)

  const agent = { session: { requestHeader: () => undefined }, options: { provider: 'qa', model: 'text-only' } } as unknown as NonNullable<ToolExecution['agent']>
  const execTool = async (name: string, args: Record<string, unknown>) => {
    const { results } = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) }],
      agent, signal: AbortSignal.timeout(10000),
    })
    return results[0].result
  }

  for (const variant of ['[id=visual-0]', ' visual-0 ', 'id=visual-0']) {
    const visualAliasRes = await execTool('desktop_click_target', { frameId: randomUUID(), epoch: 2, target: { id: variant } })
    assert.equal(visualAliasRes.isError, true)
    assert.match((visualAliasRes.content[0] as { text: string }).text, /图像输入能力/)
  }

  const diagRes = await execTool('desktop_export_diagnostics', { recentFrames: 0 })
  assert.equal(diagRes.isError, false)
  const parsedDiag = JSON.parse((diagRes.content[0] as { text: string }).text)
  assert.match(parsedDiag.filePathDisplay, /\[redacted\]/)
  const zipBytes = await readFile(parsedDiag.filePath)
  await rm(parsedDiag.filePath, { force: true }).catch(() => {})
  assert.equal(zipBytes.toString('utf8').includes('SecretAlice'), false)
})

test('T5-R1: drag/key/replaceText pre-dispatch enabled checks, drag sent===0 frameReusable=true, and child of newly disabled popup P', async t => {
  const pid = 1101
  const M = 100n
  const P = 200n
  const PChild = 201n

  // 1. drag() flips enabled=false between resolveClientHit and WM_LBUTTONDOWN -> BackgroundInputRefused, 0 sent
  {
    let enabled = true
    let reads = 0
    const sent: bigint[] = []
    const bg = new WindowsBackgroundInput({
      withPerMonitorV2: op => op(),
      sessionOf: () => 2,
      window: h => {
        if (h !== M) return undefined
        reads++
        if (reads >= 5) enabled = false
        return { pid, thread: 10, root: M, rootOwner: M, owner: 0n, enabled, bounds: [0, 0, 400, 300] }
      },
      enabledPopup: () => 0n,
      focus: () => M,
      clientPoint: (_h, p) => ({ x: p.x, y: p.y, width: 400, height: 300 }),
      childAt: h => h,
      hitTest: () => 1,
      scanCode: () => 30,
      withControlState: (_t, op) => op(),
      send: h => { sent.push(h); return 'delivered' },
    }, 'family')
    assert.throws(() => bg.drag(M.toString(), pid, 20, 20, 120, 120), BackgroundInputRefused)
    assert.deepEqual(sent, [])
  }

  // 2. drag() flips bounds between resolveClientHit and checkStable (sent===0) -> BackgroundInputRefused + NativeRuntime frameReusable=true
  {
    let bounds: readonly [number, number, number, number] = [0, 0, 400, 300]
    let dragReads = 0
    const sent: bigint[] = []
    const png = await makePng(400, 300)
    const rect = { x: 0, y: 0, width: 400, height: 300, foreground: '100' }
    const port: BackgroundInputPort = {
      withPerMonitorV2: op => op(),
      sessionOf: () => 2,
      window: h => {
        if (h !== M) return undefined
        dragReads++
        if (dragReads >= 5) bounds = [10, 0, 410, 300]
        return { pid, thread: 10, root: M, rootOwner: M, owner: 0n, enabled: true, bounds }
      },
      enabledPopup: () => 0n,
      focus: () => M,
      clientPoint: (_h, p) => ({ x: p.x, y: p.y, width: 400, height: 300 }),
      childAt: h => h,
      hitTest: () => 1,
      scanCode: () => 30,
      withControlState: (_t, op) => op(),
      send: h => { sent.push(h); return 'delivered' },
    }
    const bg = new WindowsBackgroundInput(port, 'family')
    const runtime = new NativeRuntime(
      { frameAgeMs: 60000, maxDimension: 400, imageBytes: 100000 },
      {
        assertInteractive() {},
        process: () => ({ birth: 'b-r1', image: 'app.exe' }),
        window: () => rect,
        windowShellInfo: () => ({ shellDesktop: false, className: 'AppWnd', hasOwner: false, enabled: true }),
        windowFamilyInfo: () => ({ alive: true, visible: true, enabled: true, pid, root: M, rootOwner: M, owner: 0n, enabledPopup: 0n, bounds: [0, 0, 400, 300] }),
        isChildWindow: () => false,
        rawTopLevelCount: () => 1,
        acquireLease: () => () => {},
        movePointer() {},
      },
      () => ({
        listWindows: async () => ({
          windows: [{ windowId: M, pid, title: 'DragWnd', appName: 'app.exe', bounds: rect, isOnScreen: true }],
        }),
        getWindowState: async () => ({
          pid, windowId: M, screenshotFrameValid: true, windowBounds: rect,
          images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        }),
        getDesktopState: async () => { throw new Error('unused') },
        callTool: async () => { throw new Error('unused') },
        shutdown: async () => {},
      }),
      undefined,
      true,
      bg,
      async () => ({ complete: true, passwordRegions: [] }),
    )
    t.after(() => runtime.pause(true))
    await runtime.enable()
    const [win] = await runtime.listWindows()
    await runtime.select(win.id, false)
    const frame = await runtime.capture()
    const dragRes = await runtime.execute({
      operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch, delivery: 'background',
      action: { type: 'drag', x: 20, y: 20, toX: 120, toY: 120 },
    })
    assert.equal(dragRes.outcome, 'refused')
    assert.equal(dragRes.frameReusable, true)
    assert.equal(dragRes.retryable, true)
    assert.deepEqual(sent, [])
  }

  // 3. key() and replaceText() flip enabled=false between resolveFamilyFocus and sent===0 -> BackgroundInputRefused, 0 sent/replaced
  for (const mode of ['key', 'replaceText'] as const) {
    let enabled = true
    let reads = 0
    const sent: bigint[] = []
    let replaced = 0
    const bg = new WindowsBackgroundInput({
      withPerMonitorV2: op => op(),
      sessionOf: () => 2,
      window: h => {
        if (h !== M) return undefined
        reads++
        if (reads >= 3) enabled = false
        return { pid, thread: 10, root: M, rootOwner: M, owner: 0n, enabled, bounds: [0, 0, 400, 300] }
      },
      enabledPopup: () => 0n,
      focus: () => M,
      standardEdit: () => true,
      replaceSelection: () => { replaced++; return 'delivered' },
      clientPoint: (_h, p) => ({ x: p.x, y: p.y, width: 400, height: 300 }),
      childAt: h => h,
      hitTest: () => 1,
      scanCode: () => 30,
      withControlState: (_t, op) => op(),
      send: h => { sent.push(h); return 'delivered' },
    }, 'family')
    if (mode === 'key') {
      assert.throws(() => bg.key(M.toString(), pid, 'enter', []), BackgroundInputRefused)
    } else {
      assert.throws(() => bg.replaceText(M.toString(), pid, { x: 50, y: 50 }, 'hello'), BackgroundInputRefused)
    }
    assert.deepEqual(sent, [])
    assert.equal(replaced, 0)
  }

  // 4. With M disabled and owned popup P containing child PChild, flip P.enabled=false before sent===0 in click() and hitPath()
  {
    let popupEnabled = true
    let popupReads = 0
    const sent: bigint[] = []
    const scrolled: bigint[] = []
    const sharedPort: BackgroundInputPort & BackgroundScrollPort = {
      withPerMonitorV2: op => op(),
      sessionOf: () => 2,
      window: h => {
        if (h === M) return { pid, thread: 10, root: M, rootOwner: M, owner: 0n, enabled: false, enabledPopup: P, bounds: [0, 0, 800, 600] }
        if (h === P) {
          popupReads++
          if (popupReads >= 4) popupEnabled = false
          return { pid, thread: 10, root: P, rootOwner: M, owner: M, enabled: popupEnabled, enabledPopup: 0n, bounds: [50, 50, 350, 250] }
        }
        if (h === PChild) return { pid, thread: 10, root: P, rootOwner: M, owner: 0n, enabled: true, bounds: [60, 80, 200, 140] }
        return undefined
      },
      isChild: (p, c) => p === P && c === PChild,
      enabledPopup: h => h === M ? P : 0n,
      getAncestor: (h, f) => h === M ? M : (h === P || h === PChild) ? (f === GA_ROOT ? P : M) : 0n,
      getOwner: h => h === P ? M : 0n,
      focus: () => PChild,
      clientPoint: (h, pt) => {
        const b = h === M ? [0, 0, 800, 600] : h === P ? [50, 50, 350, 250] : [60, 80, 200, 140]
        return { x: pt.x - b[0], y: pt.y - b[1], width: b[2] - b[0], height: b[3] - b[1] }
      },
      childAt: h => h === P ? PChild : h,
      hitTest: () => 1,
      scanCode: () => 30,
      withControlState: (_t, op) => op(),
      send: h => { sent.push(h); return 'delivered' },
      sendWheel: h => { scrolled.push(h); return 'delivered' },
    }
    const bg = new WindowsBackgroundInput(sharedPort, 'family')
    assert.throws(() => bg.click(M.toString(), pid, 100, 100, 'left', 1), BackgroundInputRefused)
    assert.deepEqual(sent, [])

    popupEnabled = false
    const scroller = new WindowsBackgroundScroller(sharedPort, 'family')
    assert.throws(() => scroller.scroll(M.toString(), pid, 100, 100, 'down', 1), BackgroundScrollRefused)
    assert.deepEqual(scrolled, [])
  }
})

test('T5-R2: buildTargetAliases resolves [id=NNNN] under default redactionMode="mask" for path-bearing labels without leaking raw user paths in sdkElementLabels', async t => {
  const png = await makePng(800, 600)
  const pid = 1102
  const mainHwnd = 100n
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  let clicked = 0

  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [{ windowId: mainHwnd, pid, title: 'Main', appName: 'app.exe', bounds: rect, isOnScreen: true }],
    }),
    getWindowState: async () => ({
      pid, windowId: mainHwnd, screenshotFrameValid: true, windowBounds: rect,
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      treeMarkdown: '[id=106] Button "Open C:\\Users\\Alice\\doc.txt"',
      elements: [
        { elementIndex: 106n, elementToken: '106', role: 'Button', depth: 1, label: 'Open C:\\Users\\Alice\\doc.txt', frame: { x: 40, y: 40, w: 180, h: 32 } },
      ],
    }),
    getDesktopState: async () => { throw new Error('unused') },
    callTool: async () => { clicked++; return { isError: false, text: 'ok', rawJson: '{}', images: [] } },
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b-r2', image: 'app.exe' }),
    window: () => rect,
    windowShellInfo: () => ({ shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: true }),
    rawTopLevelCount: () => 1,
    acquireLease: () => () => {},
    movePointer() {},
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 100000 },
    identity, () => driver, undefined, true, undefined,
    async () => ({
      complete: true,
      passwordRegions: [],
      targets: [
        { name: 'Open C:\\Users\\Alice\\doc.txt', controlType: 'Button', enabled: true, bounds: { x: 41, y: 41, width: 180, height: 32 } },
      ],
    }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [w] = await runtime.listWindows()
  await runtime.select(w.id, false)
  const frame = await runtime.capture()
  assert.equal(frame.tree.includes('Alice'), false)
  assert.equal(frame.accessibility?.suggestedTargets?.[0]?.name, 'Open C:\\Users\\[redacted]\\doc.txt')

  const missRes = await runtime.execute({
    operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch, delivery: 'background',
    action: { type: 'click', x: 0, y: 0, target: { id: '106', controlType: 'Link' } },
  })
  assert.equal(missRes.outcome, 'refused')
  assert.equal(missRes.frameReusable, true)
  assert.equal(missRes.message.includes('Alice'), false)

  const hitRes = await runtime.execute({
    operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch, delivery: 'background',
    action: { type: 'click', x: 0, y: 0, target: { id: '106' } },
  })
  assert.equal(hitRes.outcome, 'delivered')
  assert.equal(clicked, 1)
})

test('T5-R3: windowControl dismiss_dialog on M -> P1 -> P2 closes topmost active P2 (300), not disabled P1 (200)', async t => {
  const png = await makePng(800, 600)
  const pid = 1103
  const M = 100n
  const P1 = 200n
  const P2 = 300n
  let p1Open = true
  let p2Open = true
  const closedHwnds: string[] = []

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 100000, childWindowRouting: 'family' },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-r3', image: 'app.exe' }),
      window: id => {
        const h = BigInt(id)
        if (h === P1 && !p1Open) throw new Error('exited')
        if (h === P2 && !p2Open) throw new Error('exited')
        return { x: 0, y: 0, width: 800, height: 600, foreground: (p2Open ? P2 : p1Open ? P1 : M).toString() }
      },
      windowShellInfo: id => {
        const h = BigInt(id)
        if (h === M) return { shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: !p1Open, enabledPopupHwnd: p1Open ? P1.toString() : undefined }
        if (h === P1) return { shellDesktop: false, className: '#32770', hasOwner: true, enabled: !p2Open, enabledPopupHwnd: p2Open ? P2.toString() : undefined }
        return { shellDesktop: false, className: '#32770', hasOwner: true, enabled: true }
      },
      windowFamilyInfo: id => {
        const h = BigInt(id)
        if (h === M) return { alive: true, visible: true, enabled: !p1Open, pid, root: M, rootOwner: M, owner: 0n, enabledPopup: p1Open ? P1 : 0n, bounds: [0, 0, 800, 600] }
        if (h === P1 && p1Open) return { alive: true, visible: true, enabled: !p2Open, pid, root: P1, rootOwner: M, owner: M, enabledPopup: p2Open ? P2 : 0n, bounds: [40, 40, 400, 300] }
        if (h === P2 && p2Open) return { alive: true, visible: true, enabled: true, pid, root: P2, rootOwner: M, owner: P1, enabledPopup: 0n, bounds: [80, 80, 320, 240] }
        return undefined
      },
      isChildWindow: () => false,
      rawTopLevelCount: () => 3,
      acquireLease: () => () => {},
      movePointer() {},
      closeWindow: id => {
        closedHwnds.push(id)
        if (id === P2.toString()) p2Open = false
        else if (id === P1.toString()) p1Open = false
      },
      isWindowAliveAndVisible: id => id === P2.toString() ? p2Open : id === P1.toString() ? p1Open : true,
    },
    () => ({
      listWindows: async () => ({
        windows: [
          { windowId: M, pid, title: 'Main', appName: 'app.exe', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true },
          ...(p1Open ? [{ windowId: P1, pid, title: 'Dialog 1', appName: 'app.exe', bounds: { x: 40, y: 40, width: 360, height: 260 }, isOnScreen: true }] : []),
          ...(p2Open ? [{ windowId: P2, pid, title: 'Dialog 2', appName: 'app.exe', bounds: { x: 80, y: 80, width: 240, height: 160 }, isOnScreen: true }] : []),
        ],
      }),
      getWindowState: async () => ({
        pid, windowId: M, screenshotFrameValid: true, windowBounds: { x: 0, y: 0, width: 800, height: 600 },
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => { throw new Error('unused') },
      shutdown: async () => {},
    }),
    undefined,
    true,
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const listed = await runtime.listWindows()
  const mainWin = listed.find(w => w.title === 'Main')!
  const sel = await runtime.select(mainWin.id, false)

  const dismissRes = await runtime.windowControl({
    action: 'dismiss_dialog',
    operationId: randomUUID(),
    expectedEpoch: sel.epoch,
  })
  assert.equal(dismissRes.outcome, 'closed')
  assert.deepEqual(closedHwnds, [P2.toString()])
  assert.equal(p2Open, false)
  assert.equal(p1Open, true)
})

test('T5-R4: resolveFamilyInputRoot preserves non-client title bar ignoreBelowBound and filterUncapturedControls preserves bulleted Pane lines', async t => {
  // 1. Non-client title bar point on enabled foreground mainHwnd (client y < 0) is NOT hijacked by lower-Z-order modeless popup
  const pid = 1104
  const mainHwnd = 100n
  const modelessHwnd = 200n
  const nodes = new Map<bigint, WindowFamilyWindow>([
    [mainHwnd, { pid, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [100, 100, 900, 700] }],
    [modelessHwnd, { pid, root: modelessHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabled: true, bounds: [200, 100, 400, 300] }],
  ])
  const port: WindowFamilyPort = {
    window: h => nodes.get(h),
    isChild: () => false,
    enabledPopup: () => 0n,
    getAncestor: (h, f) => {
      const n = nodes.get(h)
      return !n ? 0n : f === GA_ROOT ? n.root : f === GA_ROOTOWNER ? n.rootOwner ?? 0n : 0n
    },
    getOwner: h => nodes.get(h)?.owner ?? 0n,
    familyTopLevels: () => [mainHwnd, modelessHwnd],
    clientPoint: (h, pt) => {
      const b = nodes.get(h)?.bounds
      if (!b) return undefined
      if (h === mainHwnd) {
        // 30 px non-client title bar at top of mainHwnd
        return { x: pt.x - (b[0] + 8), y: pt.y - (b[1] + 30), width: (b[2] - b[0]) - 16, height: (b[3] - b[1]) - 38 }
      }
      return { x: pt.x - b[0], y: pt.y - b[1], width: b[2] - b[0], height: b[3] - b[1] }
    },
  }
  assert.equal(resolveFamilyInputRoot(port, mainHwnd, pid, { x: 250, y: 112 }, 'family'), mainHwnd)

  // 2. Bulleted treeMarkdown line "  - [id=107] Pane \"\"" is not falsely dropped when uncaptured Button "" is filtered
  const png = await makePng(800, 600)
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 100000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-r4', image: 'app.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: mainHwnd, pid, title: 'Main', appName: 'app.exe', bounds: rect, isOnScreen: true }],
      }),
      getWindowState: async () => ({
        pid, windowId: mainHwnd, screenshotFrameValid: true, windowBounds: rect,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        treeMarkdown: [
          '  - [id=107] Pane ""',
          '  - [id=108] Button ""',
        ].join('\n'),
        elements: [
          { elementIndex: 107n, elementToken: '107', role: 'Pane', depth: 1, label: '' },
          { elementIndex: 108n, elementToken: '108', role: 'Button', depth: 1, label: '' },
        ],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => { throw new Error('unused') },
      shutdown: async () => {},
    }),
    undefined,
    true,
    undefined,
    async () => ({
      complete: true,
      passwordRegions: [],
      targets: [],
      uncapturedTargets: [
        { name: '', controlType: 'Button', enabled: true, bounds: { x: 50, y: 50, width: 80, height: 30 }, sourceHwnd: '200', uncaptured: true },
      ],
    }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [w] = await runtime.listWindows()
  await runtime.select(w.id, false)
  const frame = await runtime.capture()
  assert.equal(frame.tree.includes('[id=107] Pane ""'), true)
  assert.equal(frame.tree.includes('[id=108]'), false)
})

test('T5-R5: isFamilyWindowEnabled fails closed when parent/root is undefined, and click/drag/key/replaceText/scroll refuse pre-dispatch with 0 OS sends', () => {
  const pid = 1105
  const M = 100n
  const P = 200n
  const PChild = 201n
  const winM: WindowFamilyWindow = { pid, root: M, rootOwner: M, owner: 0n, enabled: false, enabledPopup: P, bounds: [0, 0, 800, 600] }

  // 1. Direct unit check on isFamilyWindowEnabled when port.window(P) or port.window(M) returns undefined
  assert.equal(isFamilyWindowEnabled({ window: () => undefined }, M, winM, { pid, root: P, enabled: true }), false)
  assert.equal(isFamilyWindowEnabled({ window: () => undefined }, M, { ...winM, enabled: true }, { pid, root: M, enabled: true }), false)

  // 2. click / drag / key / replaceText on PChild when port.window(P) becomes undefined right before sent===0
  for (const mode of ['click', 'drag', 'key', 'replaceText'] as const) {
    let parentMissing = false
    let childReads = 0
    const flipAtChildRead = mode === 'click' || mode === 'drag' ? 3 : 2
    const sent: bigint[] = []
    let replaced = 0
    const port: BackgroundInputPort = {
      withPerMonitorV2: op => op(),
      sessionOf: () => 2,
      window: h => {
        if (h === M) return { pid, thread: 10, root: M, rootOwner: M, owner: 0n, enabled: false, enabledPopup: P, bounds: [0, 0, 800, 600] }
        if (h === P) {
          return parentMissing
            ? undefined
            : { pid, thread: 10, root: P, rootOwner: M, owner: M, enabled: true, enabledPopup: 0n, bounds: [50, 50, 350, 250] }
        }
        if (h === PChild) {
          childReads++
          if (childReads >= flipAtChildRead) parentMissing = true
          return { pid, thread: 10, root: P, rootOwner: M, owner: 0n, enabled: true, bounds: [60, 80, 260, 180] }
        }
        return undefined
      },
      isChild: (p, c) => p === P && c === PChild,
      enabledPopup: h => h === M ? P : 0n,
      getAncestor: (h, f) => h === M ? M : (h === P || h === PChild) ? (f === GA_ROOT ? P : M) : 0n,
      getOwner: h => h === P ? M : 0n,
      focus: () => PChild,
      standardEdit: h => h === PChild,
      replaceSelection: () => { replaced++; return 'delivered' },
      clientPoint: (h, pt) => {
        const b = h === M ? [0, 0, 800, 600] : h === P ? [50, 50, 350, 250] : [60, 80, 260, 180]
        return { x: pt.x - b[0], y: pt.y - b[1], width: b[2] - b[0], height: b[3] - b[1] }
      },
      childAt: h => h === P ? PChild : h,
      hitTest: () => 1,
      scanCode: () => 30,
      withControlState: (_t, op) => op(),
      send: h => { sent.push(h); return 'delivered' },
    }
    const bg = new WindowsBackgroundInput(port, 'family')
    if (mode === 'click') {
      assert.throws(() => bg.click(M.toString(), pid, 100, 100, 'left', 1), BackgroundInputRefused)
    } else if (mode === 'drag') {
      assert.throws(() => bg.drag(M.toString(), pid, 100, 100, 180, 150), BackgroundInputRefused)
    } else if (mode === 'key') {
      assert.throws(() => bg.key(M.toString(), pid, 'enter', []), BackgroundInputRefused)
    } else {
      assert.throws(() => bg.replaceText(M.toString(), pid, { x: 100, y: 100 }, 'hello'), BackgroundInputRefused)
    }
    assert.equal(parentMissing, true, `expected P to become missing before sent===0 in ${mode}`)
    assert.deepEqual(sent, [])
    assert.equal(replaced, 0)
  }

  // 3. scroll on PChild refuses when P is undefined
  const scrolled: bigint[] = []
  const scroller = new WindowsBackgroundScroller({
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: h => {
      if (h === M) return { pid, thread: 10, root: M, rootOwner: M, owner: 0n, enabled: false, enabledPopup: P, bounds: [0, 0, 800, 600] }
      if (h === PChild) return { pid, thread: 10, root: P, rootOwner: M, owner: 0n, enabled: true, bounds: [60, 80, 260, 180] }
      return undefined
    },
    isChild: (p, c) => p === P && c === PChild,
    enabledPopup: h => h === M ? P : 0n,
    getAncestor: (h, f) => h === M ? M : (h === P || h === PChild) ? (f === GA_ROOT ? P : M) : 0n,
    getOwner: h => h === P ? M : 0n,
    clientPoint: (h, pt) => {
      const b = h === M ? [0, 0, 800, 600] : [60, 80, 260, 180]
      return { x: pt.x - b[0], y: pt.y - b[1], width: b[2] - b[0], height: b[3] - b[1] }
    },
    childAt: h => h === P ? PChild : h,
    sendWheel: h => { scrolled.push(h); return 'delivered' },
  }, 'family')
  assert.throws(() => scroller.scroll(M.toString(), pid, 100, 100, 'down', 1), BackgroundScrollRefused)
  assert.deepEqual(scrolled, [])
})

test('T5-R6: redactionMode="none" downgraded to "mask" in non-danger-full-access session still allows desktop_click_target by returned redacted name', async t => {
  const png = await makePng(800, 600)
  const pid = 1106
  const mainHwnd = 100n
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  let clicked = 0
  let privacyTargets = [
    { name: 'Open C:\\Users\\Alice\\doc.txt', controlType: 'Button', enabled: true, bounds: { x: 41, y: 41, width: 180, height: 32 } },
  ]

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 100000, redactionMode: 'none' },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-r6', image: 'app.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: mainHwnd, pid, title: 'Main', appName: 'app.exe', bounds: rect, isOnScreen: true }],
      }),
      getWindowState: async () => ({
        pid, windowId: mainHwnd, screenshotFrameValid: true, windowBounds: rect,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        treeMarkdown: '[id=106] Button "Open C:\\Users\\Alice\\doc.txt"',
        elements: [
          { elementIndex: 106n, elementToken: '106', role: 'Button', depth: 1, label: 'Open C:\\Users\\Alice\\doc.txt', frame: { x: 40, y: 40, w: 180, h: 32 } },
        ],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => { clicked++; return { isError: false, text: 'ok', rawJson: '{}', images: [] } },
      shutdown: async () => {},
    }),
    undefined,
    true,
    undefined,
    async () => ({ complete: true, passwordRegions: [], targets: privacyTargets }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  await ctx.plugin(NativeToolExecutor)
  ctx.provide('approval', { config: { policy: 'ask' }, overrideOf: () => undefined, request: async () => 'allowed-once' } as any)
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) } as any)
  ctx.provide('permissionPresets', { current: () => 'workspace-write' } as any)
  ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } as any)
  ctx.provide('attachments', { saveImage: async () => { throw new Error('unused') } } as any)

  const connectionId = randomUUID()
  const nativeStub = {
    status: async () => ({ ...runtime.statusSnapshot(), backend: 'windows-child-session' as const, isolated: true, connectionId, parentSessionId: 1, childSessionId: 2 }),
    capture: async (source: 'window' | 'desktop', crop: any, _s: AbortSignal, _c: any, _v: any, opts: any) =>
      runtime.capture(source, crop, undefined, undefined, opts),
    execute: async (op: unknown) => runtime.execute(op),
    previewWindow: () => undefined,
    childSessionHistory: async () => ({ state: 'connected' }),
    consumePendingPreviewAutoRestore: () => false,
    beginHostShutdown() {},
    close: async () => {},
  } as unknown as NativeSession
  const worker = { pid: process.pid, start: async () => {}, request: async () => ({ sequence: 1 }), close: async () => {} } as unknown as DiagnosticWorker
  const tasks = {
    routes: async () => [], snapshot: () => null, assertIdle() {},
    start: async () => { throw new Error('unused') }, frame: () => { throw new Error('unused') },
    answer: () => { throw new Error('unused') }, control: async () => runtime.statusSnapshot(), close: async () => {},
  }
  const controller = new VirtualDesktopController(ctx, worker, nativeStub, tasks, { redactionMode: 'none' })
  registerNativeTools(ctx, controller)

  const agent = { session: { requestHeader: () => undefined }, options: { provider: 'qa', model: 'vision-ok' } } as unknown as NonNullable<ToolExecution['agent']>
  const execTool = async (name: string, args: Record<string, unknown>) => {
    const { results } = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) }],
      agent, signal: AbortSignal.timeout(10000),
    })
    return results[0].result
  }

  // 1. desktop_get_screenshot({ mode: "uia" }) returns redacted suggestedTargets[0].name
  const shotRes = await execTool('desktop_get_screenshot', { mode: 'uia', source: 'window' })
  assert.equal(shotRes.isError, false)
  const shotData = JSON.parse((shotRes.content[0] as { text: string }).text)
  const seenName = shotData.accessibility?.suggestedTargets?.[0]?.name
  assert.equal(seenName, 'Open C:\\Users\\[redacted]\\doc.txt')
  assert.equal(JSON.stringify(shotData).includes('Alice'), false)

  // 2. desktop_click_target({ target: { name: seenName } }) matches and delivers cleanly
  const clickRes = await execTool('desktop_click_target', {
    frameId: shotData.id,
    epoch: shotData.epoch,
    target: { name: seenName },
  })
  assert.equal(clickRes.isError, false, JSON.stringify(clickRes))
  const clickData = JSON.parse((clickRes.content[0] as { text: string }).text)
  assert.equal(clickData.outcome, 'delivered')
  assert.equal(clicked, 1)

  // 3. Two distinct targets colliding after mask redaction refuse as ambiguous (never click wrong target)
  privacyTargets = [
    { name: 'Open C:\\Users\\Alice\\doc.txt', controlType: 'Button', enabled: true, bounds: { x: 41, y: 41, width: 180, height: 32 } },
    { name: 'Open C:\\Users\\Bob\\doc.txt', controlType: 'Button', enabled: true, bounds: { x: 41, y: 91, width: 180, height: 32 } },
  ]
  const shot2 = JSON.parse(((await execTool('desktop_get_screenshot', { mode: 'uia', source: 'window' })).content[0] as { text: string }).text)
  const ambigRes = JSON.parse(((await execTool('desktop_click_target', {
    frameId: shot2.id,
    epoch: shot2.epoch,
    target: { name: 'Open C:\\Users\\[redacted]\\doc.txt' },
  })).content[0] as { text: string }).text)
  assert.equal(ambigRes.outcome, 'refused')
  assert.equal(ambigRes.frameReusable, true)
  assert.equal(clicked, 1)
})

test('T5-R7: windowControl dismiss_dialog with this.selected === undefined on P1 (disabled) -> P2 (disabled) -> P3 (enabled) closes P3', async t => {
  const pid = 1107
  const M = 100n
  const P1 = 200n
  const P2 = 300n
  const P3 = 400n
  let p1Open = true
  let p2Open = true
  let p3Open = true
  const closedHwnds: string[] = []

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 100000, childWindowRouting: 'family' },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-r7', image: 'app.exe' }),
      window: id => {
        const h = BigInt(id)
        if (h === P1 && !p1Open) throw new Error('exited')
        if (h === P2 && !p2Open) throw new Error('exited')
        if (h === P3 && !p3Open) throw new Error('exited')
        return { x: 0, y: 0, width: 800, height: 600, foreground: (p3Open ? P3 : p2Open ? P2 : p1Open ? P1 : M).toString() }
      },
      windowShellInfo: id => {
        const h = BigInt(id)
        if (h === M) return { shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: !p1Open, enabledPopupHwnd: p1Open ? P1.toString() : undefined }
        if (h === P1) return { shellDesktop: false, className: '#32770', hasOwner: true, enabled: !p2Open, enabledPopupHwnd: p2Open ? P2.toString() : undefined }
        if (h === P2) return { shellDesktop: false, className: '#32770', hasOwner: true, enabled: !p3Open, enabledPopupHwnd: p3Open ? P3.toString() : undefined }
        return { shellDesktop: false, className: '#32770', hasOwner: true, enabled: true }
      },
      windowFamilyInfo: id => {
        const h = BigInt(id)
        if (h === M) return { alive: true, visible: true, enabled: !p1Open, pid, root: M, rootOwner: M, owner: 0n, enabledPopup: p1Open ? P1 : 0n, bounds: [0, 0, 800, 600] }
        if (h === P1 && p1Open) return { alive: true, visible: true, enabled: !p2Open, pid, root: P1, rootOwner: M, owner: M, enabledPopup: p2Open ? P2 : 0n, bounds: [40, 40, 400, 300] }
        if (h === P2 && p2Open) return { alive: true, visible: true, enabled: !p3Open, pid, root: P2, rootOwner: M, owner: P1, enabledPopup: p3Open ? P3 : 0n, bounds: [80, 80, 360, 260] }
        if (h === P3 && p3Open) return { alive: true, visible: true, enabled: true, pid, root: P3, rootOwner: M, owner: P2, enabledPopup: 0n, bounds: [120, 120, 320, 220] }
        return undefined
      },
      isChildWindow: () => false,
      rawTopLevelCount: () => 4,
      acquireLease: () => () => {},
      movePointer() {},
      closeWindow: id => {
        closedHwnds.push(id)
        if (id === P3.toString()) p3Open = false
        else if (id === P2.toString()) p2Open = false
        else if (id === P1.toString()) p1Open = false
      },
      isWindowAliveAndVisible: id => id === P3.toString() ? p3Open : id === P2.toString() ? p2Open : id === P1.toString() ? p1Open : true,
    },
    () => ({
      listWindows: async () => ({
        windows: [
          { windowId: M, pid, title: 'Main', appName: 'app.exe', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true },
          ...(p1Open ? [{ windowId: P1, pid, title: 'Dialog 1', appName: 'app.exe', bounds: { x: 40, y: 40, width: 360, height: 260 }, isOnScreen: true }] : []),
          ...(p2Open ? [{ windowId: P2, pid, title: 'Dialog 2', appName: 'app.exe', bounds: { x: 80, y: 80, width: 280, height: 180 }, isOnScreen: true }] : []),
          ...(p3Open ? [{ windowId: P3, pid, title: 'Dialog 3', appName: 'app.exe', bounds: { x: 120, y: 120, width: 200, height: 100 }, isOnScreen: true }] : []),
        ],
      }),
      getWindowState: async () => { throw new Error('unused') },
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => { throw new Error('unused') },
      shutdown: async () => {},
    }),
    undefined,
    true,
  )
  t.after(() => runtime.pause(true))

  const state = await runtime.enable()
  assert.equal(runtime.statusSnapshot().window, null)

  const dismissRes = await runtime.windowControl({
    action: 'dismiss_dialog',
    operationId: randomUUID(),
    expectedEpoch: state.epoch,
  })
  assert.equal(dismissRes.outcome, 'closed')
  assert.equal(dismissRes.closed, true)
  assert.equal(dismissRes.title, 'Dialog 3')
  assert.deepEqual(closedHwnds, [P3.toString()])
  assert.equal(p3Open, false)
  assert.equal(p2Open, true)
  assert.equal(p1Open, true)
})

test('T5-R8: clear() partial dispatch where Ctrl+A succeeds and backspace throws BackgroundInputRefused returns outcome="unknown", frameReusable=false, retryable=false', async t => {
  const png = await makePng(800, 600)
  const pid = 1108
  const M = 100n
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  const keysSent: string[] = []
  let refuseOnFirst = false

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 100000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-r8', image: 'app.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: M, pid, title: 'Main', appName: 'app.exe', bounds: rect, isOnScreen: true }],
      }),
      getWindowState: async () => ({
        pid, windowId: M, screenshotFrameValid: true, windowBounds: rect,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => { throw new Error('unused') },
      shutdown: async () => {},
    }),
    undefined,
    true,
    {
      key(_rootId, _pid, key) {
        if (refuseOnFirst || key === 'backspace') {
          throw new BackgroundInputRefused(`refused ${key}`)
        }
        keysSent.push(key)
      },
      doubleClick() {},
    },
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)
  const frame = await runtime.capture()

  // 1. Pre-dispatch refusal on 1st key keeps outcome="refused", frameReusable=true, retryable=true
  refuseOnFirst = true
  const preRefused = await runtime.execute({
    operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch, delivery: 'background',
    action: { type: 'clear', x: 100, y: 100 },
  })
  assert.equal(preRefused.outcome, 'refused')
  assert.equal(preRefused.frameReusable, true)
  assert.equal(preRefused.retryable, true)
  assert.deepEqual(keysSent, [])

  // 2. Partial dispatch (Ctrl+A sent, backspace throws BackgroundInputRefused) -> outcome="unknown", frameReusable=false, retryable=false
  refuseOnFirst = false
  const partialUnknown = await runtime.execute({
    operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch, delivery: 'background',
    action: { type: 'clear', x: 100, y: 100 },
  })
  assert.deepEqual(keysSent, ['a'])
  assert.equal(partialUnknown.outcome, 'unknown')
  assert.equal(partialUnknown.frameReusable, false)
  assert.equal(partialUnknown.retryable, false)
})
