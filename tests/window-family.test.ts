import assert from 'node:assert/strict'
import { fork, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import sharp from 'sharp'
import {
  GA_ROOT,
  GA_ROOTOWNER,
  GW_ENABLEDPOPUP,
  GW_OWNER,
  WindowFamilyRefused,
  childWindowRoutingSchema,
  isWindowInFamily,
  resolveFamilyInputRoot,
  resolveWindowFamily,
  type WindowFamilyPort,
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
import { WindowsIdentity } from '../src/windows-identity.ts'
import { NativeRuntime, type DriverPort, type IdentityPort } from '../src/native-runtime.ts'
import { createChildDispatcher } from '../src/child-session-bridge.ts'
import { Config, VirtualDesktopController } from '../src/index.ts'
import { DesktopTasks } from '../src/desktop-tasks.ts'
import type { NativeSession } from '../src/native-session.ts'
import type { DiagnosticWorker } from '../src/worker-client.ts'
import { NativeWindowError, type DesktopRuntimeState } from '../src/native-contract.ts'
import { hasInteractiveWindowsDesktop } from '../scripts/windows-desktop-tests.mjs'

const isWinX64 = hasInteractiveWindowsDesktop
const fixtureExeSource = resolve('tests/fixtures/dsh-desktop-fixture.exe')

async function makePng(width = 800, height = 600, bg = '#5577aa') {
  return await sharp({ create: { width, height, channels: 3, background: bg } }).png().toBuffer()
}

// ============================================================================
// Part A: Single-Source Window-Family Classifier, Input/Scroll, Runtime, Bridge & Config
// ============================================================================

test('single-source check: input, scroll, windows-identity, and native-runtime import window-family.ts without same-PID fallback', async () => {
  const [inputSrc, scrollSrc, identitySrc, runtimeSrc] = await Promise.all([
    readFile(resolve('src/background-input.ts'), 'utf8'),
    readFile(resolve('src/background-scroll.ts'), 'utf8'),
    readFile(resolve('src/windows-identity.ts'), 'utf8'),
    readFile(resolve('src/native-runtime.ts'), 'utf8'),
  ])

  for (const [name, src] of [
    ['background-input.ts', inputSrc],
    ['background-scroll.ts', scrollSrc],
    ['windows-identity.ts', identitySrc],
    ['native-runtime.ts', runtimeSrc],
  ]) {
    assert.match(src, /from ['"]\.\/window-family\.ts['"]/, `${name} must import from ./window-family.ts`)
    assert.match(src, /isWindowInFamily/, `${name} must use shared isWindowInFamily`)
  }
  assert.doesNotMatch(
    runtimeSrc,
    /known\.find\(w\s*=>\s*w\.public\.pid\s*===\s*boundPid/,
    'native-runtime.ts must not retain the old same-PID dismiss_dialog fallback',
  )
})

test('resolveWindowFamily & isWindowInFamily handle GA_ROOT/GA_ROOTOWNER/GW_OWNER chains, FixedDialog without WS_POPUP, UAC Input Indicator, cycles, and zero same-PID shortcut', () => {
  const pid = 1234
  const foreignPid = 9999
  const mainHwnd = 0x1000n
  const childHwnd = 0x1100n
  const ownedPopupHwnd = 0x2000n
  const ownedPopupChildHwnd = 0x2100n
  const nestedDialogHwnd = 0x2200n
  const fixedDialogNoPopupHwnd = 0x3000n
  const fixedDialogChildHwnd = 0x3100n
  const secondToplevelHwnd = 0x4000n
  const uacIndicatorHwnd = 0x5000n
  const crossPidOwnedHwnd = 0x6000n
  const cycleAHwnd = 0x7000n
  const cycleBHwnd = 0x7001n

  const nodes = new Map<bigint, WindowFamilyWindow>([
    [mainHwnd, { pid, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [250, 100, 1150, 780] }],
    [childHwnd, { pid, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [810, 325, 1080, 440] }],
    [ownedPopupHwnd, { pid, root: ownedPopupHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabled: true, bounds: [5, 100, 245, 320] }],
    [ownedPopupChildHwnd, { pid, root: ownedPopupHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [17, 176, 213, 202] }],
    [nestedDialogHwnd, { pid, root: nestedDialogHwnd, rootOwner: mainHwnd, owner: ownedPopupHwnd, enabled: true, bounds: [20, 120, 220, 280] }],
    // M1 advisory #1: WinForms FixedDialog without WS_POPUP has GA_ROOTOWNER == self while GW_OWNER == mainHwnd
    [fixedDialogNoPopupHwnd, { pid, root: fixedDialogNoPopupHwnd, rootOwner: fixedDialogNoPopupHwnd, owner: mainHwnd, enabled: true, bounds: [20, 20, 220, 220] }],
    [fixedDialogChildHwnd, { pid, root: fixedDialogNoPopupHwnd, rootOwner: fixedDialogNoPopupHwnd, owner: 0n, enabled: true, bounds: [30, 50, 180, 90] }],
    // Unowned sibling top-level window of same PID
    [secondToplevelHwnd, { pid, root: secondToplevelHwnd, rootOwner: secondToplevelHwnd, owner: 0n, enabled: true, bounds: [5, 340, 245, 560] }],
    // M1 advisory #2: OS-injected UAC Input Indicator under same PID
    [uacIndicatorHwnd, { pid, root: uacIndicatorHwnd, rootOwner: uacIndicatorHwnd, owner: 0n, enabled: true, bounds: [0, 0, 64, 32] }],
    // Cross-PID window claiming mainHwnd as owner must NEVER pass
    [crossPidOwnedHwnd, { pid: foreignPid, root: crossPidOwnedHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabled: true, bounds: [0, 0, 200, 200] }],
    // Circular GW_OWNER chain must terminate safely
    [cycleAHwnd, { pid, root: cycleAHwnd, rootOwner: cycleAHwnd, owner: cycleBHwnd, enabled: true, bounds: [0, 0, 100, 100] }],
    [cycleBHwnd, { pid, root: cycleBHwnd, rootOwner: cycleBHwnd, owner: cycleAHwnd, enabled: true, bounds: [0, 0, 100, 100] }],
  ])

  const port: WindowFamilyPort = {
    window: hwnd => nodes.get(hwnd),
    isChild: (parent, child) =>
      (parent === mainHwnd && child === childHwnd) ||
      (parent === ownedPopupHwnd && child === ownedPopupChildHwnd) ||
      (parent === fixedDialogNoPopupHwnd && child === fixedDialogChildHwnd),
    getAncestor: (hwnd, flags) => {
      const n = nodes.get(hwnd)
      if (!n) return 0n
      return flags === GA_ROOT ? n.root : flags === GA_ROOTOWNER ? n.rootOwner ?? 0n : 0n
    },
    getOwner: hwnd => nodes.get(hwnd)?.owner ?? 0n,
  }

  // Family mode
  assert.equal(resolveWindowFamily(port, mainHwnd, mainHwnd)?.kind, 'main')
  assert.equal(resolveWindowFamily(port, childHwnd, mainHwnd)?.kind, 'child-control')
  assert.equal(resolveWindowFamily(port, ownedPopupHwnd, mainHwnd)?.kind, 'owned-popup')
  assert.equal(resolveWindowFamily(port, ownedPopupChildHwnd, mainHwnd)?.kind, 'owned-popup')
  assert.equal(resolveWindowFamily(port, nestedDialogHwnd, mainHwnd)?.kind, 'owned-popup')
  assert.equal(resolveWindowFamily(port, fixedDialogNoPopupHwnd, mainHwnd)?.kind, 'owned-popup')
  assert.equal(resolveWindowFamily(port, fixedDialogChildHwnd, mainHwnd)?.kind, 'owned-popup')
  assert.equal(resolveWindowFamily(port, secondToplevelHwnd, mainHwnd)?.kind, 'independent-toplevel')
  assert.equal(resolveWindowFamily(port, uacIndicatorHwnd, mainHwnd)?.kind, 'independent-toplevel')
  assert.equal(resolveWindowFamily(port, crossPidOwnedHwnd, mainHwnd)?.kind, 'independent-toplevel')

  assert.equal(isWindowInFamily(port, mainHwnd, pid, mainHwnd, 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, childHwnd, 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, ownedPopupHwnd, 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, ownedPopupChildHwnd, 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, nestedDialogHwnd, 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, fixedDialogNoPopupHwnd, 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, fixedDialogChildHwnd, 'family'), true)

  // Strict mode rejects owned popups while preserving main + child-control
  assert.equal(isWindowInFamily(port, mainHwnd, pid, mainHwnd, 'strict'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, childHwnd, 'strict'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, ownedPopupHwnd, 'strict'), false)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, ownedPopupChildHwnd, 'strict'), false)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, fixedDialogNoPopupHwnd, 'strict'), false)

  // Zero same-PID shortcut in BOTH modes
  for (const mode of ['family', 'strict'] as const) {
    assert.equal(isWindowInFamily(port, mainHwnd, pid, secondToplevelHwnd, mode), false)
    assert.equal(isWindowInFamily(port, mainHwnd, pid, uacIndicatorHwnd, mode), false)
    assert.equal(isWindowInFamily(port, mainHwnd, pid, crossPidOwnedHwnd, mode), false)
    assert.equal(isWindowInFamily(port, mainHwnd, pid, cycleAHwnd, mode), false)
    assert.equal(isWindowInFamily(port, mainHwnd, pid, 0n, mode), false)
    assert.equal(isWindowInFamily(port, mainHwnd, pid, 0x9999n, mode), false)
  }

  // Cross-PID GW_OWNER hop stops cleanly at PID boundary
  const crossOwnerPopup = 0x8000n
  nodes.set(crossOwnerPopup, { pid, root: crossOwnerPopup, rootOwner: crossOwnerPopup, owner: crossPidOwnedHwnd, enabled: true })
  assert.equal(isWindowInFamily(port, mainHwnd, pid, crossOwnerPopup, 'family'), false)

  // Legacy minimal mock (rootOwner & owner omitted) falls back to info.root, NEVER to same-PID
  const minimalPort: WindowFamilyPort = {
    window: hwnd => {
      if (hwnd === mainHwnd) return { pid, root: mainHwnd }
      if (hwnd === childHwnd) return { pid, root: mainHwnd }
      if (hwnd === secondToplevelHwnd) return { pid, root: secondToplevelHwnd }
      return undefined
    },
  }
  assert.equal(isWindowInFamily(minimalPort, mainHwnd, pid, childHwnd, 'family'), true)
  assert.equal(isWindowInFamily(minimalPort, mainHwnd, pid, secondToplevelHwnd, 'family'), false)

  // VD-03 sub-frame: boundHwnd !== boundInfo.root allows its own IsChild children, rejects sibling outside sub-frame
  const subFrameHwnd = 0x1500n
  const subChildHwnd = 0x1510n
  const outsideSubHwnd = 0x1600n
  const subPort: WindowFamilyPort = {
    window: hwnd => {
      if (hwnd === mainHwnd || hwnd === subFrameHwnd || hwnd === subChildHwnd || hwnd === outsideSubHwnd) {
        return { pid, root: mainHwnd }
      }
      return undefined
    },
    isChild: (parent, child) => parent === subFrameHwnd && child === subChildHwnd,
  }
  assert.equal(isWindowInFamily(subPort, subFrameHwnd, pid, subFrameHwnd, 'strict'), true)
  assert.equal(isWindowInFamily(subPort, subFrameHwnd, pid, subChildHwnd, 'strict'), true)
  assert.equal(isWindowInFamily(subPort, subFrameHwnd, pid, outsideSubHwnd, 'strict'), false)

  // Constants parity
  assert.equal(GA_ROOT, 2)
  assert.equal(GA_ROOTOWNER, 3)
  assert.equal(GW_OWNER, 4)
  assert.equal(GW_ENABLEDPOPUP, 6)
})

test('WindowsBackgroundInput & WindowsBackgroundScroller share family routing, fix replaceText, honor strict switch, and block unowned same-PID top-level windows', () => {
  const pid = 5001
  const mainHwnd = 0x100n
  const childPanelHwnd = 0x110n
  const childEditHwnd = 0x112n
  const ownedDialogHwnd = 0x200n
  const ownedEditHwnd = 0x210n
  const ownedScrollHwnd = 0x220n
  const secondHwnd = 0x300n
  const secondEditHwnd = 0x310n

  let mainEnabled = true
  let focusHwnd = childEditHwnd
  let focusThread = 10
  const sentMsgs: Array<[bigint, number, bigint, bigint]> = []
  const replacedTexts: Array<[bigint, string]> = []
  const scrolledMsgs: Array<[bigint, bigint]> = []

  const winMap = new Map<bigint, { pid: number; thread: number; root: bigint; rootOwner?: bigint; owner?: bigint; enabled?: boolean; bounds: readonly [number, number, number, number] }>([
    [mainHwnd, { pid, thread: 10, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [250, 100, 1150, 780] }],
    [childPanelHwnd, { pid, thread: 10, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [810, 325, 1080, 440] }],
    [childEditHwnd, { pid, thread: 10, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [950, 367, 1068, 395] }],
    [ownedDialogHwnd, { pid, thread: 20, root: ownedDialogHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabled: true, bounds: [5, 100, 245, 320] }],
    [ownedEditHwnd, { pid, thread: 20, root: ownedDialogHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [17, 176, 213, 202] }],
    [ownedScrollHwnd, { pid, thread: 20, root: ownedDialogHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [17, 210, 213, 300] }],
    [secondHwnd, { pid, thread: 30, root: secondHwnd, rootOwner: secondHwnd, owner: 0n, enabled: true, bounds: [5, 340, 245, 560] }],
    [secondEditHwnd, { pid, thread: 30, root: secondHwnd, rootOwner: secondHwnd, owner: 0n, enabled: true, bounds: [17, 416, 213, 442] }],
  ])

  const sharedPort: BackgroundInputPort & BackgroundScrollPort = {
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: hwnd => {
      const item = winMap.get(hwnd)
      if (!item) return undefined
      return hwnd === mainHwnd ? { ...item, enabled: mainEnabled } : item
    },
    isChild: (parent, child) =>
      (parent === mainHwnd && (child === childPanelHwnd || child === childEditHwnd)) ||
      (parent === ownedDialogHwnd && (child === ownedEditHwnd || child === ownedScrollHwnd)) ||
      (parent === secondHwnd && child === secondEditHwnd),
    enabledPopup: hwnd => hwnd === mainHwnd && !mainEnabled ? ownedDialogHwnd : 0n,
    getAncestor: (hwnd, flags) => {
      const w = winMap.get(hwnd)
      if (!w) return 0n
      return flags === GA_ROOT ? w.root : flags === GA_ROOTOWNER ? w.rootOwner ?? 0n : 0n
    },
    getOwner: hwnd => winMap.get(hwnd)?.owner ?? 0n,
    familyTopLevels: root => root === mainHwnd ? [ownedDialogHwnd, secondHwnd] : [],
    focus: thread => thread === focusThread ? focusHwnd : 0n,
    standardEdit: hwnd => hwnd === childEditHwnd || hwnd === ownedEditHwnd || hwnd === secondEditHwnd,
    replaceSelection: (hwnd, text) => { replacedTexts.push([hwnd, text]); return 'delivered' },
    clientPoint: (hwnd, p) => {
      const b = winMap.get(hwnd)?.bounds
      if (!b) return undefined
      return { x: p.x - b[0], y: p.y - b[1], width: b[2] - b[0], height: b[3] - b[1] }
    },
    childAt: (hwnd, clientPt) => {
      const w = winMap.get(hwnd)
      if (!w) return 0n
      const sx = w.bounds[0] + clientPt.x
      const sy = w.bounds[1] + clientPt.y
      const hit = (cand: bigint) => {
        const b = winMap.get(cand)!.bounds
        return sx >= b[0] && sx < b[2] && sy >= b[1] && sy < b[3]
      }
      if (hwnd === mainHwnd && hit(childPanelHwnd)) return childPanelHwnd
      if (hwnd === childPanelHwnd && hit(childEditHwnd)) return childEditHwnd
      if (hwnd === ownedDialogHwnd && hit(ownedEditHwnd)) return ownedEditHwnd
      if (hwnd === ownedDialogHwnd && hit(ownedScrollHwnd)) return ownedScrollHwnd
      if (hwnd === secondHwnd && hit(secondEditHwnd)) return secondEditHwnd
      return hwnd
    },
    hitTest: () => 1,
    scanCode: () => 30,
    withControlState: (_t, op) => op(),
    send: (hwnd, msg, wParam, lParam) => { sentMsgs.push([hwnd, msg, wParam, lParam]); return 'delivered' },
    sendWheel: (hwnd, wParam) => { scrolledMsgs.push([hwnd, wParam]); return 'delivered' },
  }

  const familyInput = new WindowsBackgroundInput(sharedPort, 'family')
  const strictInput = new WindowsBackgroundInput(sharedPort, 'strict')
  const familyScroller = new WindowsBackgroundScroller(sharedPort, 'family')
  const strictScroller = new WindowsBackgroundScroller(sharedPort, 'strict')

  // 1. childPanel inside mainHwnd succeeds in both family & strict modes
  familyInput.click(mainHwnd.toString(), pid, 980, 380, 'left', 1)
  assert.equal(sentMsgs.at(-1)?.[0], childEditHwnd)
  assert.equal(familyInput.replaceText(mainHwnd.toString(), pid, { x: 980, y: 380 }, 'panel-text'), true)
  assert.deepEqual(replacedTexts.at(-1), [childEditHwnd, 'panel-text'])
  strictInput.click(mainHwnd.toString(), pid, 980, 380, 'left', 1)

  // 2. Modal ownedDialog disables mainHwnd:
  //    - family mode routes click, key, replaceText, scroll into ownedDialog
  //    - clicking disabled mainHwnd itself still throws 模态弹窗禁用 with popup HWND
  //    - strict mode rejects ownedDialog completely
  mainEnabled = false
  focusHwnd = ownedEditHwnd
  focusThread = 20

  sentMsgs.length = 0
  familyInput.click(mainHwnd.toString(), pid, 50, 185, 'left', 1)
  assert.equal(sentMsgs[0][0], ownedEditHwnd)

  familyInput.key(mainHwnd.toString(), pid, 'enter', [])
  assert.equal(sentMsgs.at(-1)?.[0], ownedEditHwnd)

  assert.equal(familyInput.replaceText(mainHwnd.toString(), pid, { x: 50, y: 185 }, 'dialog-text'), true)
  assert.deepEqual(replacedTexts.at(-1), [ownedEditHwnd, 'dialog-text'])

  scrolledMsgs.length = 0
  familyScroller.scroll(mainHwnd.toString(), pid, 50, 250, 'down', 2)
  assert.equal(scrolledMsgs.length, 1)
  assert.equal(scrolledMsgs[0][0], ownedScrollHwnd)

  assert.throws(
    () => familyInput.click(mainHwnd.toString(), pid, 980, 380, 'right', 1),
    err => err instanceof BackgroundInputRefused && /模态弹窗禁用/.test(err.message) && err.message.includes(ownedDialogHwnd.toString()),
  )
  assert.throws(() => strictInput.click(mainHwnd.toString(), pid, 50, 185, 'left', 1), BackgroundInputRefused)
  assert.throws(() => strictInput.replaceText(mainHwnd.toString(), pid, { x: 50, y: 185 }, 'blocked'), BackgroundInputRefused)
  assert.throws(() => strictScroller.scroll(mainHwnd.toString(), pid, 50, 250, 'down', 1), BackgroundScrollRefused)

  // 3. Unowned same-PID secondHwnd is ALWAYS refused in both modes (even when main is enabled)
  mainEnabled = true
  focusHwnd = secondEditHwnd
  focusThread = 30
  assert.throws(() => familyInput.click(mainHwnd.toString(), pid, 50, 425, 'left', 1), BackgroundInputRefused)
  assert.throws(() => familyInput.key(mainHwnd.toString(), pid, 'enter', []), BackgroundInputRefused)
  assert.equal(familyInput.replaceText(mainHwnd.toString(), pid, { x: 50, y: 425 }, 'nope'), false)
  assert.throws(() => familyScroller.scroll(mainHwnd.toString(), pid, 50, 425, 'down', 1), BackgroundScrollRefused)
  assert.throws(() => strictInput.click(mainHwnd.toString(), pid, 50, 425, 'left', 1), BackgroundInputRefused)

  // Ensure resolveFamilyInputRoot throws WindowFamilyRefused when disabled owner is hit directly
  mainEnabled = false
  assert.throws(
    () => resolveFamilyInputRoot(sharedPort, mainHwnd, pid, { x: 400, y: 200 }, 'family'),
    err => err instanceof WindowFamilyRefused && err.blockingPopup === ownedDialogHwnd,
  )
})

test('NativeRuntime routes owned-popup captures/actions without second select_window, blocks secondWindow, removes dismiss_dialog same-PID fallback, and preserves C-3/C-4 invariants', async t => {
  const png = await makePng(800, 600)
  const mainHwnd = 100n
  const ownedHwnd = 200n
  const secondHwnd = 300n
  const secondPopupHwnd = 310n
  const pid = 777

  let ownedOpen = false
  let secondOpen = true
  let secondPopupOpen = false
  let foregroundHwnd = mainHwnd
  const capturedIds: bigint[] = []
  const bgClicks: Array<[string, number, number, number, string, number]> = []
  const bgReplaces: Array<[string, number, { x: number; y: number }, string]> = []
  const bgScrolls: Array<[string, number, number, number, string, number]> = []
  const closedHwnds: string[] = []
  let sdkCalls = 0

  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [
        { windowId: mainHwnd, pid, title: 'Main Fixture', appName: 'fixture.exe', bounds: { x: 250, y: 100, width: 900, height: 680 }, isOnScreen: true },
        ...(ownedOpen ? [{ windowId: ownedHwnd, pid, title: 'Owned Dialog', appName: 'fixture.exe', bounds: { x: 5, y: 100, width: 240, height: 220 }, isOnScreen: true }] : []),
        ...(secondOpen ? [{ windowId: secondHwnd, pid, title: 'Second TopLevel', appName: 'fixture.exe', bounds: { x: 5, y: 340, width: 240, height: 220 }, isOnScreen: true }] : []),
        ...(secondPopupOpen ? [{ windowId: secondPopupHwnd, pid, title: 'Second Owned Popup', appName: 'fixture.exe', bounds: { x: 10, y: 360, width: 180, height: 140 }, isOnScreen: true }] : []),
      ],
    }),
    getWindowState: async req => {
      capturedIds.push(req.windowId)
      const bounds = req.windowId === ownedHwnd
        ? { x: 5, y: 100, width: 240, height: 220 }
        : req.windowId === secondHwnd
          ? { x: 5, y: 340, width: 240, height: 220 }
          : { x: 250, y: 100, width: 900, height: 680 }
      return {
        pid: req.pid ?? pid,
        windowId: req.windowId,
        screenshotFrameValid: true,
        windowBounds: bounds,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        treeMarkdown: req.windowId === ownedHwnd ? 'Button "弹窗计数"' : 'Button "增加计数"',
      }
    },
    getDesktopState: async () => ({ isError: false, text: '', rawJson: '{}', images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }], degraded: false }),
    callTool: async () => { sdkCalls++; return { isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false } },
    shutdown: async () => {},
  }

  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b-777', image: 'fixture.exe', imagePath: 'C:\\Test\\fixture.exe' }),
    window: id => {
      const h = BigInt(id)
      if (h === ownedHwnd) {
        if (!ownedOpen) throw new Error('exited')
        return { x: 5, y: 100, width: 240, height: 220, foreground: foregroundHwnd.toString() }
      }
      if (h === secondHwnd) {
        return { x: 5, y: 340, width: 240, height: 220, foreground: foregroundHwnd.toString() }
      }
      if (h === secondPopupHwnd) {
        return { x: 10, y: 360, width: 180, height: 140, foreground: foregroundHwnd.toString() }
      }
      return { x: 250, y: 100, width: 900, height: 680, foreground: foregroundHwnd.toString() }
    },
    windowShellInfo: id => {
      const h = BigInt(id)
      if (h === ownedHwnd) return { shellDesktop: false, className: '#32770', hasOwner: true, isToolWindow: false, enabled: true }
      if (h === secondHwnd) return { shellDesktop: false, className: 'SecondWnd', hasOwner: false, isToolWindow: false, enabled: !secondPopupOpen, ...(secondPopupOpen ? { enabledPopupHwnd: secondPopupHwnd.toString() } : {}) }
      if (h === secondPopupHwnd) return { shellDesktop: false, className: '#32770', hasOwner: true, isToolWindow: false, enabled: true }
      return { shellDesktop: false, className: 'MainWnd', hasOwner: false, isToolWindow: false, enabled: !ownedOpen, ...(ownedOpen ? { enabledPopupHwnd: ownedHwnd.toString() } : {}) }
    },
    windowFamilyInfo: id => {
      const h = BigInt(id)
      if (h === mainHwnd) return { alive: true, visible: true, enabled: !ownedOpen, pid, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabledPopup: ownedOpen ? ownedHwnd : 0n, bounds: [250, 100, 1150, 780] }
      if (h === ownedHwnd && ownedOpen) return { alive: true, visible: true, enabled: true, pid, root: ownedHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabledPopup: 0n, bounds: [5, 100, 245, 320] }
      if (h === secondHwnd && secondOpen) return { alive: true, visible: true, enabled: !secondPopupOpen, pid, root: secondHwnd, rootOwner: secondHwnd, owner: 0n, enabledPopup: secondPopupOpen ? secondPopupHwnd : 0n, bounds: [5, 340, 245, 560] }
      if (h === secondPopupHwnd && secondPopupOpen) return { alive: true, visible: true, enabled: true, pid, root: secondPopupHwnd, rootOwner: secondHwnd, owner: secondHwnd, enabledPopup: 0n, bounds: [10, 360, 190, 500] }
      return undefined
    },
    isChildWindow: () => false,
    rawTopLevelCount: () => 2,
    acquireLease: () => () => {},
    movePointer() {},
    activateWindow: id => { foregroundHwnd = BigInt(id) },
    closeWindow: id => {
      closedHwnds.push(id)
      if (id === ownedHwnd.toString()) ownedOpen = false
      if (id === secondHwnd.toString()) secondOpen = false
    },
    isWindowAliveAndVisible: id => (id === ownedHwnd.toString() ? ownedOpen : id === secondHwnd.toString() ? secondOpen : true),
  }

  const bgInput = {
    key() {},
    doubleClick() {},
    click: (rootId: string, p: number, x: number, y: number, btn: 'left' | 'right' | 'middle', count: 1 | 2) => {
      bgClicks.push([rootId, p, x, y, btn, count])
    },
    replaceText: (rootId: string, p: number, pt: { x: number; y: number }, text: string) => {
      bgReplaces.push([rootId, p, pt, text])
      return true
    },
  }
  const bgScroller = {
    scroll: (rootId: string, p: number, x: number, y: number, dir: 'up' | 'down' | 'left' | 'right', amount: number) => {
      bgScrolls.push([rootId, p, x, y, dir, amount])
    },
  }

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 200000, childWindowRouting: 'family' },
    identity,
    () => driver,
    bgScroller,
    true,
    bgInput,
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const listed = await runtime.listWindows()
  const mainWin = listed.find(w => w.title === 'Main Fixture')!
  const secondWin = listed.find(w => w.title === 'Second TopLevel')!
  const selState = await runtime.select(mainWin.id, false)

  // 1. C-3: source: 'desktop' always returns windowId: null and refuses execute()
  const desktopFrame = await runtime.capture('desktop')
  assert.equal(desktopFrame.windowId, null)
  await assert.rejects(
    runtime.execute({ operationId: randomUUID(), frameId: desktopFrame.id, epoch: desktopFrame.epoch, delivery: 'background', action: { type: 'click', x: 10, y: 10 } }),
    /截图已过期/,
  )

  // 2. dismiss_dialog with only secondWindow (same PID, no owner) returns no-dialog and NEVER closes secondWindow
  const noDialog = await runtime.windowControl({ action: 'dismiss_dialog', operationId: randomUUID(), expectedEpoch: selState.epoch })
  assert.equal(noDialog.outcome, 'no-dialog')
  assert.equal(noDialog.closed, false)
  assert.equal(secondOpen, true)
  assert.deepEqual(closedHwnds, [])

  // Even when secondWindow opens its OWN dialog, dismiss_dialog bound to mainHwnd must ignore it
  secondPopupOpen = true
  const ignoreForeignDialog = await runtime.windowControl({ action: 'dismiss_dialog', operationId: randomUUID(), expectedEpoch: selState.epoch })
  assert.equal(ignoreForeignDialog.outcome, 'no-dialog')
  assert.deepEqual(closedHwnds, [])
  secondPopupOpen = false

  // Passing secondWindow's id to dismiss_dialog while main is selected is refused
  await assert.rejects(
    runtime.windowControl({ action: 'dismiss_dialog', windowId: secondWin.id, operationId: randomUUID(), expectedEpoch: selState.epoch }),
    /不属于当前绑定窗口族/,
  )

  // 3. Open ownedDialog -> capture/execute routes to ownedHwnd WITHOUT second select_window,
  //    keeping frame.windowId === mainWin.id and preserving mainWin geometry
  ownedOpen = true
  foregroundHwnd = ownedHwnd
  const popupFrame = await runtime.capture('window', undefined, undefined, false, { includeTree: false })
  assert.equal(capturedIds.at(-1), ownedHwnd)
  assert.equal(popupFrame.windowId, mainWin.id)
  assert.equal(popupFrame.accessibility?.status, 'omitted')
  assert.equal(runtime.snapshot().window?.width, 900)
  assert.equal(runtime.snapshot().window?.x, 250)

  // Execute click on ownedDialog (left single click routes via backgroundInput.click to ownedHwnd)
  const opId = randomUUID()
  const clickOp = { operationId: opId, frameId: popupFrame.id, epoch: popupFrame.epoch, delivery: 'background', action: { type: 'click', x: 50, y: 50, button: 'left', count: 1 } }
  const receipt = await runtime.execute(clickOp)
  assert.equal(receipt.outcome, 'delivered')
  assert.equal(bgClicks.length, 1)
  assert.equal(bgClicks[0][0], ownedHwnd.toString())
  assert.equal(receipt.after?.windowId, mainWin.id)
  assert.equal(sdkCalls, 0)

  // C-4: operationId dedup returns cached receipt without re-dispatching; different payload with same operationId throws
  const dupReceipt = await runtime.execute(clickOp)
  assert.equal(dupReceipt.outcome, 'delivered')
  assert.equal(bgClicks.length, 1)
  await assert.rejects(
    runtime.execute({ ...clickOp, action: { type: 'click', x: 60, y: 60, button: 'left', count: 1 } }),
    /operationId 已用于不同动作/,
  )

  // Type & scroll on ownedDialog
  const typeFrame = await runtime.capture('window')
  const typeRes = await runtime.execute({ operationId: randomUUID(), frameId: typeFrame.id, epoch: typeFrame.epoch, delivery: 'background', action: { type: 'type', x: 50, y: 50, text: 'hello' } })
  assert.equal(typeRes.outcome, 'delivered')
  assert.equal(bgReplaces.at(-1)?.[0], ownedHwnd.toString())

  const scrollFrame = await runtime.capture('window')
  const scrollRes = await runtime.execute({ operationId: randomUUID(), frameId: scrollFrame.id, epoch: scrollFrame.epoch, delivery: 'background', action: { type: 'scroll', x: 50, y: 50, direction: 'down', amount: 1 } })
  assert.equal(scrollRes.outcome, 'delivered')
  assert.equal(bgScrolls.at(-1)?.[0], ownedHwnd.toString())

  // C-4: pre-dispatch InputRefused marks frameReusable: true, retryable: true and keeps frame usable
  const reuseFrame = await runtime.capture('window')
  const badRes = await runtime.execute({ operationId: randomUUID(), frameId: reuseFrame.id, epoch: reuseFrame.epoch, delivery: 'background', action: { type: 'click', x: 9999, y: 9999 } })
  assert.equal(badRes.outcome, 'refused')
  assert.equal(badRes.frameReusable, true)
  assert.equal(badRes.retryable, true)

  // Detect modal state mutation between capture & execute (popup closes before execute)
  ownedOpen = false
  foregroundHwnd = mainHwnd
  await assert.rejects(
    runtime.execute({ operationId: randomUUID(), frameId: reuseFrame.id, epoch: reuseFrame.epoch, delivery: 'background', action: { type: 'click', x: 20, y: 20 } }),
    /脱离当前绑定窗口族|活动目标已改变|已退出/,
  )

  // Subsequent capture seamlessly returns to mainHwnd
  const backToMain = await runtime.capture('window')
  assert.equal(capturedIds.at(-1), mainHwnd)
  assert.equal(backToMain.windowId, mainWin.id)

  // Explicit select(secondWin.id) switches cleanly to secondHwnd
  await runtime.select(secondWin.id, false)
  const secondFrame = await runtime.capture('window')
  assert.equal(capturedIds.at(-1), secondHwnd)
  assert.equal(secondFrame.windowId, secondWin.id)
})

test('NativeRuntime strict mode locks capture/execute to bound HWND even when owned dialog is open', async t => {
  const png = await makePng(800, 600)
  const mainHwnd = 100n
  const ownedHwnd = 200n
  const pid = 888
  const capturedIds: bigint[] = []

  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [
        { windowId: mainHwnd, pid, title: 'Main', appName: 'app.exe', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true },
        { windowId: ownedHwnd, pid, title: 'Dialog', appName: 'app.exe', bounds: { x: 10, y: 10, width: 200, height: 150 }, isOnScreen: true },
      ],
    }),
    getWindowState: async req => {
      capturedIds.push(req.windowId)
      return {
        pid,
        windowId: req.windowId,
        screenshotFrameValid: true,
        windowBounds: { x: 0, y: 0, width: 800, height: 600 },
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        treeMarkdown: 'Button "OK"',
      }
    },
    getDesktopState: async () => { throw new Error('unused') },
    callTool: async () => ({ isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false }),
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b-888', image: 'app.exe' }),
    window: () => ({ x: 0, y: 0, width: 800, height: 600, foreground: ownedHwnd.toString() }),
    windowShellInfo: id => BigInt(id) === ownedHwnd
      ? { shellDesktop: false, className: '#32770', hasOwner: true, enabled: true }
      : { shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: false, enabledPopupHwnd: ownedHwnd.toString() },
    windowFamilyInfo: id => BigInt(id) === ownedHwnd
      ? { alive: true, visible: true, enabled: true, pid, root: ownedHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabledPopup: 0n, bounds: [10, 10, 210, 160] }
      : { alive: true, visible: true, enabled: false, pid, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabledPopup: ownedHwnd, bounds: [0, 0, 800, 600] },
    isChildWindow: () => false,
    rawTopLevelCount: () => 2,
    acquireLease: () => () => {},
    movePointer() {},
  }

  const strictRuntime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 200000, childWindowRouting: 'strict' },
    identity,
    () => driver,
    undefined,
    true,
    undefined,
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => strictRuntime.pause(true))

  await strictRuntime.enable()
  const [main] = await strictRuntime.listWindows()
  await strictRuntime.select(main.id, false)
  await strictRuntime.capture('window')
  assert.deepEqual(capturedIds, [mainHwnd])
})

test('child-session-bridge enforces strict windowId on capture/execute and rejects tampered windowControl state', async () => {
  const mainId = randomUUID()
  const otherId = randomUUID()
  const frameId = randomUUID()
  const opId = randomUUID()
  const mainWin = { id: mainId, pid: 400, app: 'app.exe', title: 'Main', x: 0, y: 0, width: 800, height: 600 }
  let state: DesktopRuntimeState = {
    backend: 'windows-attended',
    isolated: false,
    status: 'observing',
    epoch: 1,
    window: null,
    foregroundAllowed: false,
    inputMode: 'ask-each-action',
    lastResult: 'ok',
    capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
  }
  const fakeJpeg = (await sharp({ create: { width: 10, height: 10, channels: 3, background: '#112233' } }).jpeg().toBuffer()).toString('base64')
  let tamperWindowControl = false

  const dispatch = createChildDispatcher(
    { childSessionId: 9, assertSession() {}, assertPid() {} },
    async (method, payload) => {
      if (method === 'windows') return [mainWin]
      if (method === 'select') {
        state = { ...state, status: 'enabled', epoch: 2, window: mainWin }
        return state
      }
      if (method === 'capture') {
        return {
          id: frameId,
          windowId: mainId,
          epoch: 2,
          capturedAt: Date.now(),
          width: 10,
          height: 10,
          mimeType: 'image/jpeg',
          data: fakeJpeg,
          source: 'window',
          tree: 'Button "Popup"',
        }
      }
      if (method === 'execute') {
        return {
          operationId: opId,
          outcome: 'delivered',
          message: 'delivered',
          after: {
            id: randomUUID(),
            windowId: mainId,
            epoch: 2,
            capturedAt: Date.now(),
            width: 10,
            height: 10,
            mimeType: 'image/jpeg',
            data: fakeJpeg,
            source: 'window',
            tree: 'Button "OK"',
          },
        }
      }
      if (method === 'windowControl') {
        const req = payload as { operationId: string; action: 'activate' | 'close' | 'dismiss_dialog' }
        return {
          operationId: req.operationId,
          action: req.action,
          outcome: 'no-dialog',
          closed: false,
          message: 'none',
          state: tamperWindowControl ? { ...state, window: { ...mainWin, id: otherId } } : state,
        }
      }
      return state
    },
  )

  await dispatch({ version: 1, id: randomUUID(), method: 'windows', payload: null }, AbortSignal.timeout(2000))
  await dispatch({ version: 1, id: randomUUID(), method: 'select', payload: { windowId: mainId, foreground: false } }, AbortSignal.timeout(2000))
  const frame = await dispatch({ version: 1, id: randomUUID(), method: 'capture', payload: { source: 'window' } }, AbortSignal.timeout(2000)) as { windowId: string }
  assert.equal(frame.windowId, mainId)

  const receipt = await dispatch({
    version: 1,
    id: randomUUID(),
    method: 'execute',
    payload: { operationId: opId, frameId, epoch: 2, delivery: 'background', action: { type: 'click', x: 5, y: 5 } },
  }, AbortSignal.timeout(2000)) as { after: { windowId: string } }
  assert.equal(receipt.after.windowId, mainId)

  tamperWindowControl = true
  await assert.rejects(
    dispatch({
      version: 1,
      id: randomUUID(),
      method: 'windowControl',
      payload: { action: 'dismiss_dialog', operationId: randomUUID(), expectedEpoch: 2 },
    }, AbortSignal.timeout(2000)),
    /不同的子会话窗口/,
  )
})

test('Bug 1 regression: cross-PID intermediate GW_OWNER cannot be bypassed via GA_ROOTOWNER; 16-hop passes, 17-hop and cycles fail', () => {
  const pid = 1000
  const foreignPid = 2000
  const mainHwnd = 0x100n
  const foreignBridge = 0x3000n
  const crossPopup = 0x3002n
  const crossPopupChild = 0x3003n
  const spoofedUnowned = 0x3004n
  const fixedDialog = 0x3005n
  const selfLoop = 0x3006n
  const cycleA = 0x3007n
  const cycleB = 0x3008n

  const nodes = new Map<bigint, WindowFamilyWindow>([
    [mainHwnd, { pid, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true }],
    [foreignBridge, { pid: foreignPid, root: foreignBridge, rootOwner: mainHwnd, owner: mainHwnd, enabled: true }],
    [crossPopup, { pid, root: crossPopup, rootOwner: mainHwnd, owner: foreignBridge, enabled: true }],
    [crossPopupChild, { pid, root: crossPopup, rootOwner: mainHwnd, owner: 0n, enabled: true }],
    [spoofedUnowned, { pid, root: spoofedUnowned, rootOwner: mainHwnd, owner: 0n, enabled: true }],
    [fixedDialog, { pid, root: fixedDialog, rootOwner: fixedDialog, owner: mainHwnd, enabled: true }],
    [selfLoop, { pid, root: selfLoop, rootOwner: mainHwnd, owner: selfLoop, enabled: true }],
    [cycleA, { pid, root: cycleA, rootOwner: mainHwnd, owner: cycleB, enabled: true }],
    [cycleB, { pid, root: cycleB, rootOwner: mainHwnd, owner: cycleA, enabled: true }],
  ])

  // Build 17-hop chain: mainHwnd <- h1 <- h2 <- ... <- h17 (all with GA_ROOTOWNER = mainHwnd)
  const chain: bigint[] = []
  let prev = mainHwnd
  for (let i = 1; i <= 17; i++) {
    const h = 0x4000n + BigInt(i)
    nodes.set(h, { pid, root: h, rootOwner: mainHwnd, owner: prev, enabled: true })
    chain.push(h)
    prev = h
  }

  const port: WindowFamilyPort = {
    window: hwnd => nodes.get(hwnd),
    isChild: (parent, child) => parent === crossPopup && child === crossPopupChild,
    getAncestor: (hwnd, flags) => {
      const n = nodes.get(hwnd)
      if (!n) return 0n
      return flags === GA_ROOT ? n.root : flags === GA_ROOTOWNER ? n.rootOwner ?? 0n : 0n
    },
    getOwner: hwnd => nodes.get(hwnd)?.owner ?? 0n,
  }

  // Cross-PID intermediate GW_OWNER must fail even though GA_ROOTOWNER === mainHwnd
  assert.equal(isWindowInFamily(port, mainHwnd, pid, crossPopup, 'family'), false)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, crossPopupChild, 'family'), false)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, spoofedUnowned, 'family'), false)

  // FixedDialog without WS_POPUP (GA_ROOTOWNER == self, GW_OWNER == mainHwnd) still passes in family mode
  assert.equal(isWindowInFamily(port, mainHwnd, pid, fixedDialog, 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, fixedDialog, 'strict'), false)

  // 16-hop same-PID chain passes; 17-hop fails even when GA_ROOTOWNER == mainHwnd
  assert.equal(isWindowInFamily(port, mainHwnd, pid, chain[15], 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, chain[16], 'family'), false)

  // Cycles terminate safely and return false (both against mainHwnd and between cycle nodes)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, selfLoop, 'family'), false)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, cycleA, 'family'), false)
  assert.equal(isWindowInFamily(port, cycleA, pid, cycleB, 'family'), false)

  // Minimal mock without owner / getOwner still supports rootOwner (same-PID verified)
  const minPopup = 0x5001n
  const minimalPort: WindowFamilyPort = {
    window: hwnd => {
      if (hwnd === mainHwnd) return { pid, root: mainHwnd, rootOwner: mainHwnd }
      if (hwnd === minPopup) return { pid, root: minPopup, rootOwner: mainHwnd }
      return undefined
    },
  }
  assert.equal(isWindowInFamily(minimalPort, mainHwnd, pid, minPopup, 'family'), true)
})

test('Bug 2 regression: NativeRuntime.windowControl dismiss_dialog rejects bound main window and unselected non-dialog windows', async t => {
  const png = await makePng(800, 600)
  const mainHwnd = 100n
  const ownedHwnd = 200n
  const secondHwnd = 300n
  const pid = 909
  let ownedAlive = true
  const closedHwnds: string[] = []

  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [
        { windowId: mainHwnd, pid, title: 'Main App', appName: 'app.exe', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true },
        ...(ownedAlive ? [{ windowId: ownedHwnd, pid, title: 'Confirm Dialog', appName: 'app.exe', bounds: { x: 100, y: 100, width: 250, height: 180 }, isOnScreen: true }] : []),
        { windowId: secondHwnd, pid, title: 'Second TopLevel', appName: 'app.exe', bounds: { x: 50, y: 50, width: 400, height: 300 }, isOnScreen: true },
      ],
    }),
    getWindowState: async req => ({
      pid, windowId: req.windowId, screenshotFrameValid: true, windowBounds: { x: 0, y: 0, width: 800, height: 600 },
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }], treeMarkdown: '',
    }),
    getDesktopState: async () => { throw new Error('unused') },
    callTool: async () => ({ isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false }),
    shutdown: async () => {},
  }

  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b-909', image: 'app.exe', imagePath: 'C:\\Apps\\app.exe' }),
    window: id => {
      const h = BigInt(id)
      if (h === ownedHwnd && !ownedAlive) throw new Error('exited')
      return { x: 0, y: 0, width: 800, height: 600, foreground: id }
    },
    windowShellInfo: id => {
      const h = BigInt(id)
      if (h === ownedHwnd) return { shellDesktop: false, className: '#32770', hasOwner: true, enabled: true }
      if (h === secondHwnd) return { shellDesktop: false, className: 'SecondWnd', hasOwner: false, enabled: true }
      return { shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: !ownedAlive, ...(ownedAlive ? { enabledPopupHwnd: ownedHwnd.toString() } : {}) }
    },
    windowFamilyInfo: id => {
      const h = BigInt(id)
      if (h === mainHwnd) return { alive: true, visible: true, enabled: !ownedAlive, pid, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabledPopup: ownedAlive ? ownedHwnd : 0n, bounds: [0, 0, 800, 600] }
      if (h === ownedHwnd && ownedAlive) return { alive: true, visible: true, enabled: true, pid, root: ownedHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabledPopup: 0n, bounds: [100, 100, 350, 280] }
      if (h === secondHwnd) return { alive: true, visible: true, enabled: true, pid, root: secondHwnd, rootOwner: secondHwnd, owner: 0n, enabledPopup: 0n, bounds: [50, 50, 450, 350] }
      return undefined
    },
    isChildWindow: () => false,
    rawTopLevelCount: () => 3,
    acquireLease: () => () => {},
    movePointer() {},
    closeWindow: id => {
      closedHwnds.push(id)
      if (id === ownedHwnd.toString()) ownedAlive = false
    },
    isWindowAliveAndVisible: id => (id === ownedHwnd.toString() ? ownedAlive : true),
  }

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 200000, childWindowRouting: 'family' },
    identity,
    () => driver,
    undefined,
    true,
    undefined,
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => runtime.pause(true))

  const observing = await runtime.enable()
  const listed = await runtime.listWindows()
  const mainWin = listed.find(w => w.title === 'Main App')!
  const ownedWin = listed.find(w => w.title === 'Confirm Dialog')!
  const secondWin = listed.find(w => w.title === 'Second TopLevel')!

  // 1. Unselected (this.selected === undefined): reject explicit secondWin and mainWin; allow owned dialog
  await assert.rejects(
    runtime.windowControl({ action: 'dismiss_dialog', windowId: secondWin.id, operationId: randomUUID(), expectedEpoch: observing.epoch }),
    /不是可关闭的附属弹窗|action="close"/,
  )
  await assert.rejects(
    runtime.windowControl({ action: 'dismiss_dialog', windowId: mainWin.id, operationId: randomUUID(), expectedEpoch: observing.epoch }),
    /不是可关闭的附属弹窗|action="close"/,
  )
  assert.deepEqual(closedHwnds, [])
  const unselectedDismiss = await runtime.windowControl({ action: 'dismiss_dialog', windowId: ownedWin.id, operationId: randomUUID(), expectedEpoch: observing.epoch })
  assert.equal(unselectedDismiss.outcome, 'closed')
  assert.deepEqual(closedHwnds, [ownedHwnd.toString()])
  ownedAlive = true
  closedHwnds.length = 0
  await runtime.listWindows()

  // 2. Selected mainWin: reject explicit mainWin.id and secondWin.id; allow explicit ownedWin.id
  const selected = await runtime.select(mainWin.id, false)
  await assert.rejects(
    runtime.windowControl({ action: 'dismiss_dialog', windowId: mainWin.id, operationId: randomUUID(), expectedEpoch: selected.epoch }),
    /dismiss_dialog.*主窗口|action="close"/,
  )
  await assert.rejects(
    runtime.windowControl({ action: 'dismiss_dialog', windowId: secondWin.id, operationId: randomUUID(), expectedEpoch: selected.epoch }),
    /不属于当前绑定窗口族/,
  )
  assert.deepEqual(closedHwnds, [])

  const dismissed = await runtime.windowControl({ action: 'dismiss_dialog', windowId: ownedWin.id, operationId: randomUUID(), expectedEpoch: selected.epoch })
  assert.equal(dismissed.outcome, 'closed')
  assert.equal(dismissed.closed, true)
  assert.deepEqual(closedHwnds, [ownedHwnd.toString()])
})

test('Bug 3 regression: child-session-bridge rejects non-null state.window on windowControl when selected is undefined', async () => {
  const otherWin = { id: randomUUID(), pid: 400, app: 'app.exe', title: 'Spoofed', x: 0, y: 0, width: 800, height: 600 }
  let spoofWindow: typeof otherWin | null = otherWin
  const baseState: DesktopRuntimeState = {
    backend: 'windows-attended',
    isolated: false,
    status: 'observing',
    epoch: 1,
    window: null,
    foregroundAllowed: false,
    inputMode: 'ask-each-action',
    lastResult: 'ok',
    capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
  }

  const dispatch = createChildDispatcher(
    { childSessionId: 9, assertSession() {}, assertPid() {} },
    async (method, payload) => {
      if (method === 'windowControl') {
        const req = payload as { operationId: string; action: 'activate' | 'close' | 'dismiss_dialog' }
        return {
          operationId: req.operationId,
          action: req.action,
          outcome: 'no-dialog',
          closed: false,
          message: 'none',
          state: { ...baseState, window: spoofWindow },
        }
      }
      return baseState
    },
  )

  await assert.rejects(
    dispatch({
      version: 1,
      id: randomUUID(),
      method: 'windowControl',
      payload: { action: 'dismiss_dialog', operationId: randomUUID(), expectedEpoch: 1 },
    }, AbortSignal.timeout(2000)),
    /不同的子会话窗口/,
  )

  // Null state.window when selected === undefined succeeds cleanly
  spoofWindow = null
  const ok = await dispatch({
    version: 1,
    id: randomUUID(),
    method: 'windowControl',
    payload: { action: 'dismiss_dialog', operationId: randomUUID(), expectedEpoch: 1 },
  }, AbortSignal.timeout(2000)) as { outcome: string; state: DesktopRuntimeState }
  assert.equal(ok.outcome, 'no-dialog')
  assert.equal(ok.state.window, null)
})

test('Challenger r2b Bug 1 regression: directional ownership blocks reverse/upward classification, dismiss_dialog on main when owned is selected, and modeless upward routing', async t => {
  const pid = 5150
  const mainHwnd = 100n
  const mainChildHwnd = 110n
  const ownedHwnd = 200n
  const ownedChildHwnd = 210n
  const siblingOwnedHwnd = 220n
  const nestedOwnedHwnd = 230n

  const nodes = new Map<bigint, WindowFamilyWindow & { thread: number; bounds: readonly [number, number, number, number] }>([
    [mainHwnd, { pid, thread: 10, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [0, 0, 800, 600] }],
    [mainChildHwnd, { pid, thread: 10, root: mainHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [50, 50, 300, 300] }],
    [ownedHwnd, { pid, thread: 20, root: ownedHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabled: true, bounds: [820, 100, 1060, 320] }],
    [ownedChildHwnd, { pid, thread: 20, root: ownedHwnd, rootOwner: mainHwnd, owner: 0n, enabled: true, bounds: [840, 140, 1020, 260] }],
    [siblingOwnedHwnd, { pid, thread: 21, root: siblingOwnedHwnd, rootOwner: mainHwnd, owner: mainHwnd, enabled: true, bounds: [820, 340, 1060, 540] }],
    [nestedOwnedHwnd, { pid, thread: 22, root: nestedOwnedHwnd, rootOwner: mainHwnd, owner: ownedHwnd, enabled: true, bounds: [1080, 100, 1200, 220] }],
  ])

  const sentClicks: bigint[] = []
  const sentScrolls: bigint[] = []
  const port: BackgroundInputPort & BackgroundScrollPort = {
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: hwnd => nodes.get(hwnd),
    isChild: (parent, child) =>
      (parent === mainHwnd && child === mainChildHwnd) ||
      (parent === ownedHwnd && child === ownedChildHwnd),
    enabledPopup: () => 0n,
    getAncestor: (hwnd, flags) => {
      const n = nodes.get(hwnd)
      if (!n) return 0n
      return flags === GA_ROOT ? n.root : flags === GA_ROOTOWNER ? n.rootOwner ?? 0n : 0n
    },
    getOwner: hwnd => nodes.get(hwnd)?.owner ?? 0n,
    familyTopLevels: () => [mainHwnd, ownedHwnd, siblingOwnedHwnd, nestedOwnedHwnd],
    focus: () => ownedChildHwnd,
    clientPoint: (hwnd, p) => {
      const b = nodes.get(hwnd)?.bounds
      if (!b) return undefined
      return { x: p.x - b[0], y: p.y - b[1], width: b[2] - b[0], height: b[3] - b[1] }
    },
    childAt: (hwnd, clientPt) => {
      const w = nodes.get(hwnd)
      if (!w) return 0n
      const sx = w.bounds[0] + clientPt.x
      const sy = w.bounds[1] + clientPt.y
      const hit = (c: bigint) => {
        const b = nodes.get(c)!.bounds
        return sx >= b[0] && sx < b[2] && sy >= b[1] && sy < b[3]
      }
      if (hwnd === mainHwnd && hit(mainChildHwnd)) return mainChildHwnd
      if (hwnd === ownedHwnd && hit(ownedChildHwnd)) return ownedChildHwnd
      return hwnd
    },
    hitTest: () => 1,
    scanCode: () => 30,
    withControlState: (_t, op) => op(),
    send: hwnd => { sentClicks.push(hwnd); return 'delivered' },
    sendWheel: hwnd => { sentScrolls.push(hwnd); return 'delivered' },
  }

  // 1. Directional classification when ownedHwnd is bound:
  //    mainHwnd, mainChildHwnd, and siblingOwnedHwnd MUST classify as independent-toplevel (false),
  //    while nestedOwnedHwnd (owned BY ownedHwnd) stays owned-popup (true).
  assert.equal(resolveWindowFamily(port, mainHwnd, ownedHwnd)?.kind, 'independent-toplevel')
  assert.equal(resolveWindowFamily(port, mainChildHwnd, ownedHwnd)?.kind, 'independent-toplevel')
  assert.equal(resolveWindowFamily(port, siblingOwnedHwnd, ownedHwnd)?.kind, 'independent-toplevel')
  assert.equal(resolveWindowFamily(port, nestedOwnedHwnd, ownedHwnd)?.kind, 'owned-popup')
  assert.equal(resolveWindowFamily(port, ownedChildHwnd, ownedHwnd)?.kind, 'child-control')

  assert.equal(isWindowInFamily(port, ownedHwnd, pid, mainHwnd, 'family'), false)
  assert.equal(isWindowInFamily(port, ownedHwnd, pid, mainChildHwnd, 'family'), false)
  assert.equal(isWindowInFamily(port, ownedHwnd, pid, siblingOwnedHwnd, 'family'), false)
  assert.equal(isWindowInFamily(port, ownedHwnd, pid, nestedOwnedHwnd, 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, ownedHwnd, 'family'), true)
  assert.equal(isWindowInFamily(port, mainHwnd, pid, nestedOwnedHwnd, 'family'), true)

  // 2. Modeless owned popup bound: click/scroll at mainHwnd coordinates MUST refuse and NEVER escalate upward
  const input = new WindowsBackgroundInput(port, 'family')
  const scroller = new WindowsBackgroundScroller(port, 'family')
  assert.throws(() => input.click(ownedHwnd.toString(), pid, 150, 150, 'left', 1), BackgroundInputRefused)
  assert.throws(() => scroller.scroll(ownedHwnd.toString(), pid, 150, 150, 'down', 1), BackgroundScrollRefused)
  assert.deepEqual(sentClicks, [])
  assert.deepEqual(sentScrolls, [])

  // Clicking/scrolling inside ownedHwnd itself succeeds on ownedChildHwnd, and downward nestedOwnedHwnd also works
  input.click(ownedHwnd.toString(), pid, 900, 180, 'left', 1)
  scroller.scroll(ownedHwnd.toString(), pid, 900, 180, 'down', 1)
  assert.deepEqual(sentClicks, [ownedChildHwnd, ownedChildHwnd])
  assert.deepEqual(sentScrolls, [ownedChildHwnd])
  input.click(ownedHwnd.toString(), pid, 1100, 150, 'left', 1)
  assert.deepEqual(sentClicks.slice(-2), [nestedOwnedHwnd, nestedOwnedHwnd])

  // 3. NativeRuntime with modeless ownedHwnd selected and mainHwnd in foreground:
  //    - capture() stays on ownedHwnd (does NOT hijack upward to mainHwnd)
  //    - dismiss_dialog(windowId: mainWin.id) rejects and NEVER closes mainHwnd
  const png = await makePng(240, 220)
  const capturedIds: bigint[] = []
  const closedHwnds: string[] = []
  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [
        { windowId: mainHwnd, pid, title: 'Main App', appName: 'app.exe', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true },
        { windowId: ownedHwnd, pid, title: 'Modeless Owned', appName: 'app.exe', bounds: { x: 820, y: 100, width: 240, height: 220 }, isOnScreen: true },
      ],
    }),
    getWindowState: async req => {
      capturedIds.push(req.windowId)
      return {
        pid, windowId: req.windowId, screenshotFrameValid: true,
        windowBounds: req.windowId === mainHwnd ? { x: 0, y: 0, width: 800, height: 600 } : { x: 820, y: 100, width: 240, height: 220 },
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }], treeMarkdown: '',
      }
    },
    getDesktopState: async () => { throw new Error('unused') },
    callTool: async () => ({ isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false }),
    shutdown: async () => {},
  }
  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b-5150', image: 'app.exe', imagePath: 'C:\\Apps\\app.exe' }),
    window: id => BigInt(id) === mainHwnd
      ? { x: 0, y: 0, width: 800, height: 600, foreground: mainHwnd.toString() }
      : { x: 820, y: 100, width: 240, height: 220, foreground: mainHwnd.toString() },
    windowShellInfo: id => BigInt(id) === ownedHwnd
      ? { shellDesktop: false, className: 'ModelessPopup', hasOwner: true, enabled: true, ownerHwnd: mainHwnd.toString(), rootHwnd: ownedHwnd.toString(), rootOwnerHwnd: mainHwnd.toString() }
      : { shellDesktop: false, className: 'MainWnd', hasOwner: false, enabled: true, rootHwnd: mainHwnd.toString(), rootOwnerHwnd: mainHwnd.toString() },
    windowFamilyInfo: id => {
      const n = nodes.get(BigInt(id))
      return n ? { alive: true, visible: true, enabled: n.enabled ?? true, pid: n.pid, root: n.root, rootOwner: n.rootOwner ?? 0n, owner: n.owner ?? 0n, enabledPopup: 0n, bounds: n.bounds } : undefined
    },
    isChildWindow: () => false,
    rawTopLevelCount: () => 2,
    acquireLease: () => () => {},
    movePointer() {},
    closeWindow: id => { closedHwnds.push(id) },
    isWindowAliveAndVisible: () => true,
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 200000, childWindowRouting: 'family' },
    identity, () => driver, undefined, true, undefined,
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const listed = await runtime.listWindows()
  const mainWin = listed.find(w => w.title === 'Main App')!
  const ownedWin = listed.find(w => w.title === 'Modeless Owned')!
  const selOwned = await runtime.select(ownedWin.id, false)

  const cap = await runtime.capture('window')
  assert.equal(capturedIds.at(-1), ownedHwnd)
  assert.equal(cap.windowId, ownedWin.id)

  await assert.rejects(
    runtime.windowControl({ action: 'dismiss_dialog', windowId: mainWin.id, operationId: randomUUID(), expectedEpoch: selOwned.epoch }),
    /不属于当前绑定窗口族|附属弹窗/,
  )
  assert.deepEqual(closedHwnds, [])
})

test('Challenger r2b Bug 2 regression: cross-PID GA_ROOT fails closed and partial-mock child owner:0n stays consistent with popup', () => {
  const pid = 1000
  const foreignPid = 2000
  const mainHwnd = 0x100n
  const foreignRoot = 0x200n
  const childInForeignRoot = 0x201n

  const crossRootNodes = new Map<bigint, WindowFamilyWindow>([
    [mainHwnd, { pid, root: mainHwnd, rootOwner: mainHwnd, owner: 0n }],
    [foreignRoot, { pid: foreignPid, root: foreignRoot, rootOwner: mainHwnd, owner: mainHwnd }],
    [childInForeignRoot, { pid, root: foreignRoot, rootOwner: mainHwnd, owner: 0n }],
  ])
  const crossRootPort: WindowFamilyPort = {
    window: hwnd => crossRootNodes.get(hwnd),
    isChild: (parent, child) => parent === foreignRoot && child === childInForeignRoot,
    getAncestor: (hwnd, flags) => {
      const n = crossRootNodes.get(hwnd)
      if (!n) return 0n
      return flags === GA_ROOT ? n.root : flags === GA_ROOTOWNER ? n.rootOwner ?? 0n : 0n
    },
    getOwner: hwnd => crossRootNodes.get(hwnd)?.owner ?? 0n,
  }
  assert.equal(isWindowInFamily(crossRootPort, mainHwnd, pid, childInForeignRoot, 'family'), false)
  assert.equal(isWindowInFamily(crossRootPort, mainHwnd, pid, childInForeignRoot, 'strict'), false)

  // Partial mock: popup omits `owner` (relies on rootOwner: mainHwnd), while child inside popup specifies owner: 0n
  const partialPopup = 0x300n
  const partialChild = 0x301n
  const partialPort: WindowFamilyPort = {
    window: hwnd => {
      if (hwnd === mainHwnd) return { pid, root: mainHwnd, rootOwner: mainHwnd }
      if (hwnd === partialPopup) return { pid, root: partialPopup, rootOwner: mainHwnd }
      if (hwnd === partialChild) return { pid, root: partialPopup, rootOwner: mainHwnd, owner: 0n }
      return undefined
    },
  }
  assert.equal(isWindowInFamily(partialPort, mainHwnd, pid, partialPopup, 'family'), true)
  assert.equal(isWindowInFamily(partialPort, mainHwnd, pid, partialChild, 'family'), true)
  assert.equal(isWindowInFamily(partialPort, partialPopup, pid, mainHwnd, 'family'), false)
})

test('Challenger r2b Bug 3 regression: child-session-bridge windowControl validates operationId, action, windowId, and pid against explicit known window', async () => {
  const mainId = randomUUID()
  const otherId = randomUUID()
  const unlistedId = randomUUID()
  const mainWin = { id: mainId, pid: 400, app: 'app.exe', title: 'Main', x: 0, y: 0, width: 800, height: 600 }
  const baseState: DesktopRuntimeState = {
    backend: 'windows-attended',
    isolated: false,
    status: 'observing',
    epoch: 1,
    window: null,
    foregroundAllowed: false,
    inputMode: 'ask-each-action',
    lastResult: 'ok',
    capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
  }

  let nextReply: (req: { operationId: string; action: 'activate' | 'close' | 'dismiss_dialog'; windowId?: string }) => unknown = () => ({})
  let assertPidBehavior: (pid: number) => void = pid => {
    if (pid !== mainWin.pid) throw new Error('outside session')
  }

  const dispatch = createChildDispatcher(
    { childSessionId: 9, assertSession() {}, assertPid(pid) { assertPidBehavior(pid) } },
    async (method, payload) => {
      if (method === 'windows') return [mainWin]
      if (method === 'windowControl') {
        return nextReply(payload as { operationId: string; action: 'activate' | 'close' | 'dismiss_dialog'; windowId?: string })
      }
      return baseState
    },
  )

  await dispatch({ version: 1, id: randomUUID(), method: 'windows', payload: null }, AbortSignal.timeout(2000))

  // 1. Mismatched operationId
  nextReply = req => ({
    operationId: randomUUID(), action: req.action, outcome: 'closed', windowId: mainId, pid: mainWin.pid, closed: true, message: 'closed', state: baseState,
  })
  await assert.rejects(
    dispatch({ version: 1, id: randomUUID(), method: 'windowControl', payload: { action: 'close', windowId: mainId, operationId: randomUUID(), expectedEpoch: 1 } }, AbortSignal.timeout(2000)),
    /不匹配的窗口控制回执/,
  )

  // 2. Mismatched action
  nextReply = req => ({
    operationId: req.operationId, action: 'activate', outcome: 'closed', windowId: mainId, pid: mainWin.pid, closed: true, message: 'closed', state: baseState,
  })
  await assert.rejects(
    dispatch({ version: 1, id: randomUUID(), method: 'windowControl', payload: { action: 'close', windowId: mainId, operationId: randomUUID(), expectedEpoch: 1 } }, AbortSignal.timeout(2000)),
    /不匹配的窗口控制回执/,
  )

  // 3. Mismatched windowId (even when outcome === 'closed', closed === true)
  nextReply = req => ({
    operationId: req.operationId, action: req.action, outcome: 'closed', windowId: otherId, pid: mainWin.pid, closed: true, message: 'closed', state: baseState,
  })
  await assert.rejects(
    dispatch({ version: 1, id: randomUUID(), method: 'windowControl', payload: { action: 'close', windowId: mainId, operationId: randomUUID(), expectedEpoch: 1 } }, AbortSignal.timeout(2000)),
    /不同的窗口控制目标/,
  )

  // 4. Mismatched pid against explicit known window (even when outcome === 'closed', closed === true and even if assertPid is permissive)
  assertPidBehavior = () => {}
  nextReply = req => ({
    operationId: req.operationId, action: req.action, outcome: 'closed', windowId: mainId, pid: 666, closed: true, message: 'closed', state: baseState,
  })
  await assert.rejects(
    dispatch({ version: 1, id: randomUUID(), method: 'windowControl', payload: { action: 'close', windowId: mainId, operationId: randomUUID(), expectedEpoch: 1 } }, AbortSignal.timeout(2000)),
    /不同的窗口控制进程身份/,
  )

  // 5. Unlisted closed window with foreign-session pid is rejected via assertPid
  assertPidBehavior = pid => {
    if (pid !== mainWin.pid) throw new NativeWindowError('identity-changed', '不在子会话')
  }
  nextReply = req => ({
    operationId: req.operationId, action: req.action, outcome: 'closed', windowId: unlistedId, pid: 666, closed: true, message: 'closed', state: baseState,
  })
  await assert.rejects(
    dispatch({ version: 1, id: randomUUID(), method: 'windowControl', payload: { action: 'close', windowId: unlistedId, operationId: randomUUID(), expectedEpoch: 1 } }, AbortSignal.timeout(2000)),
    /不在子会话/,
  )

  // 6. Legitimate close where process exited post-close (assertPid throws NativeWindowError('exited')) succeeds when explicit id/pid match
  let closedOnce = false
  assertPidBehavior = pid => {
    if (pid !== mainWin.pid) throw new NativeWindowError('identity-changed', '不在子会话')
    if (closedOnce) throw new NativeWindowError('exited', '已退出')
  }
  nextReply = req => {
    closedOnce = true
    return {
      operationId: req.operationId, action: req.action, outcome: 'closed', windowId: mainId, pid: mainWin.pid, closed: true, message: 'closed', state: baseState,
    }
  }
  const okClosed = await dispatch({
    version: 1, id: randomUUID(), method: 'windowControl',
    payload: { action: 'close', windowId: mainId, operationId: randomUUID(), expectedEpoch: 1 },
  }, AbortSignal.timeout(2000)) as { outcome: string; windowId: string; pid: number }
  assert.equal(okClosed.outcome, 'closed')
  assert.equal(okClosed.windowId, mainId)
  assert.equal(okClosed.pid, mainWin.pid)
})

test('Config schema, VirtualDesktopController, and native-worker limitsSchema validate and propagate childWindowRouting', async t => {
  // 1. Config default and explicit 'strict'
  const defaultCfg = Config({} as never)
  assert.equal(defaultCfg.childWindowRouting, 'family')
  const strictCfg = Config({ childWindowRouting: 'strict' } as never)
  assert.equal(strictCfg.childWindowRouting, 'strict')
  assert.throws(() => Config({ childWindowRouting: 'pid' } as never))

  const workerStub = { pid: process.pid, start: async () => {}, request: async () => ({ sequence: 1 }), close: async () => {} } as unknown as DiagnosticWorker
  const nativeStub = { beginHostShutdown() {}, close: async () => {} } as unknown as NativeSession
  const tasksStub = new DesktopTasks(nativeStub, { routes: async () => [], plan: async () => { throw new Error('unused') } })
  const { Context } = await import('@deepseek-ai/cordis')
  const ctx1 = new Context()
  const ctx2 = new Context()
  t.after(async () => {
    await ctx1.fiber.dispose()
    await ctx2.fiber.dispose()
  })
  const ctrlDefault = new VirtualDesktopController(ctx1, workerStub, nativeStub, tasksStub)
  assert.equal(ctrlDefault.childWindowRouting, 'family')
  const ctrlStrict = new VirtualDesktopController(ctx2, workerStub, nativeStub, tasksStub, { childWindowRouting: 'strict' })
  assert.equal(ctrlStrict.childWindowRouting, 'strict')

  // 2. Real native-worker.ts IPC enable rejects invalid childWindowRouting='pid' and accepts 'strict'/'family'
  assert.equal(childWindowRoutingSchema.parse('family'), 'family')
  assert.equal(childWindowRoutingSchema.parse('strict'), 'strict')
  assert.throws(() => childWindowRoutingSchema.parse('pid'))

  const worker = fork(resolve('src/native-worker.ts'), [], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  t.after(() => {
    if (!worker.killed) worker.kill()
  })
  const callWorker = (method: string, payload: unknown) =>
    new Promise<{ ok: boolean; error?: string; value?: unknown }>((resolveReply, rejectReply) => {
      const id = randomUUID()
      const timer = setTimeout(() => rejectReply(new Error(`worker timeout for ${method}`)), 5000)
      const onMsg = (msg: { id?: string; ok: boolean; error?: string; value?: unknown }) => {
        if (msg.id !== id) return
        clearTimeout(timer)
        worker.off('message', onMsg)
        resolveReply(msg)
      }
      worker.on('message', onMsg)
      worker.send({ version: 1, id, method, payload })
    })

  const badEnable = await callWorker('enable', { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 512000, childWindowRouting: 'pid' })
  assert.equal(badEnable.ok, false)

  const okEnable = await callWorker('enable', { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 512000, childWindowRouting: 'strict' })
  if (process.platform === 'win32' && process.arch === 'x64') {
    assert.equal(okEnable.ok, true)
  } else {
    assert.equal(okEnable.ok, false)
    assert.match(okEnable.error, /requires Windows 10\/11 x64/)
    assert.doesNotMatch(badEnable.error, /requires Windows/)
  }
  assert.equal((await callWorker('shutdown', null)).ok, true)
})

// ============================================================================
// Part B: Real dsh-desktop-fixture.exe Win64 Window-Family & Fault-Mode Tests
// ============================================================================

interface FixtureState {
  pid: number
  text: string
  clicks: number
  scrollOffsetY: number
  scrollX: number
  scrollY: number
  commandToken: string
  fixtureMode: string
  mainHwnd: number
  mainEnabled: boolean
  closing: boolean
  closingPhase: string
  resized: boolean
  resizeCount: number
  childPanelHwnd: number
  childPanelButtonHwnd: number
  childPanelButtonX: number
  childPanelButtonY: number
  childPanelInputHwnd: number
  childPanelInputX: number
  childPanelInputY: number
  childPanelClicks: number
  childPanelText: string
  ownedDialogOpen: boolean
  ownedDialogHwnd: number
  ownedDialogButtonHwnd: number
  ownedDialogButtonX: number
  ownedDialogButtonY: number
  ownedDialogInputHwnd: number
  ownedDialogInputX: number
  ownedDialogInputY: number
  ownedDialogCloseHwnd: number
  ownedDialogCloseX: number
  ownedDialogCloseY: number
  ownedDialogClicks: number
  ownedDialogText: string
  secondWindowOpen: boolean
  secondWindowHwnd: number
  secondWindowButtonHwnd: number
  secondWindowButtonX: number
  secondWindowButtonY: number
  secondWindowInputHwnd: number
  secondWindowInputX: number
  secondWindowInputY: number
  secondWindowClicks: number
  secondWindowText: string
}

async function readFixtureState(statePath: string): Promise<FixtureState> {
  const bytes = await readFile(statePath)
  return JSON.parse(bytes.toString('utf8')) as FixtureState
}

async function waitForFixtureState(
  statePath: string,
  predicate: (state: FixtureState) => boolean,
  description: string,
  timeoutMs = 8000,
): Promise<FixtureState> {
  const deadline = Date.now() + timeoutMs
  let lastState: FixtureState | undefined
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const state = await readFixtureState(statePath)
      lastState = state
      if (predicate(state)) return state
    } catch (error) {
      lastError = error
    }
    await new Promise(r => setTimeout(r, 40))
  }
  throw new Error(`Timed out waiting for ${description}; lastState=${JSON.stringify(lastState)} lastError=${String(lastError)}`)
}

async function sendFixtureCmd(dir: string, pid: number, action: string): Promise<string> {
  const token = randomUUID()
  await writeFile(join(dir, 'fixture-command.json'), JSON.stringify({ pid, token, action }), 'utf8')
  return token
}

async function launchFixture(
  t: TestContext,
  mode?: string,
): Promise<{ dir: string; statePath: string; child: ChildProcess }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-wf-fixture-'))
  const exePath = join(dir, 'dsh-desktop-fixture.exe')
  const statePath = join(dir, 'fixture-state.json')
  await copyFile(fixtureExeSource, exePath)
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (mode === undefined) delete env.DSH_VD_FIXTURE_MODE
  else env.DSH_VD_FIXTURE_MODE = mode

  const child = spawn(exePath, [], { cwd: dir, env, stdio: 'ignore' })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null) child.kill()
    await closed
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  return { dir, statePath, child }
}

test('real fixture multi-window: Win32 WindowsIdentity, WindowsBackgroundInput (family vs strict), WindowsBackgroundScroller & NativeRuntime across all 4 window types', { skip: !isWinX64 }, async t => {
  const { dir, statePath } = await launchFixture(t, 'multi-window')
  const initial = await waitForFixtureState(
    statePath,
    s => s.mainHwnd > 0 && s.childPanelHwnd > 0 && s.secondWindowOpen && s.secondWindowHwnd > 0,
    'multi-window startup',
  )

  const identity = new WindowsIdentity()
  const mainId = String(initial.mainHwnd)
  const childPanelId = String(initial.childPanelHwnd)
  const secondId = String(initial.secondWindowHwnd)

  // Verify real Win32 classification on main, childPanel, and secondWindow
  assert.equal(identity.isWindowInFamily(mainId, initial.pid, mainId, 'family'), true)
  assert.equal(identity.isWindowInFamily(mainId, initial.pid, childPanelId, 'family'), true)
  assert.equal(identity.isWindowInFamily(mainId, initial.pid, childPanelId, 'strict'), true)
  assert.equal(identity.isWindowInFamily(mainId, initial.pid, secondId, 'family'), false)
  assert.equal(identity.isWindowInFamily(mainId, initial.pid, secondId, 'strict'), false)

  // 1. childPanel click, replaceText, and main scroll BEFORE ownedDialog opens
  const familyInput = new WindowsBackgroundInput(undefined, 'family')
  const strictInput = new WindowsBackgroundInput(undefined, 'strict')
  const familyScroller = new WindowsBackgroundScroller(undefined, 'family')
  const strictScroller = new WindowsBackgroundScroller(undefined, 'strict')

  familyInput.click(mainId, initial.pid, initial.childPanelButtonX, initial.childPanelButtonY, 'left', 1)
  await waitForFixtureState(statePath, s => s.childPanelClicks >= 1, 'childPanelClicks >= 1')

  // Click childPanelInput to give focus to its Edit HWND, then send key & replaceText
  identity.activateWindow(mainId, initial.pid)
  familyInput.click(mainId, initial.pid, initial.childPanelInputX, initial.childPanelInputY, 'left', 1)
  const replacedChild = familyInput.replaceText(mainId, initial.pid, { x: initial.childPanelInputX, y: initial.childPanelInputY }, 'PanelOK')
  assert.equal(replacedChild, true, 'replaceText on childPanelInput must succeed')
  await waitForFixtureState(statePath, s => s.childPanelText === 'PanelOK', 'childPanelText updated')

  // Scroll on main scroll area
  familyScroller.scroll(mainId, initial.pid, initial.scrollX, initial.scrollY, 'down', 2)
  await waitForFixtureState(statePath, s => s.scrollOffsetY > 0, 'scrollOffsetY > 0')

  // Unowned secondWindow MUST be refused from mainId in both family and strict modes
  assert.throws(
    () => familyInput.click(mainId, initial.pid, initial.secondWindowButtonX, initial.secondWindowButtonY, 'left', 1),
    BackgroundInputRefused,
  )
  assert.throws(
    () => strictInput.click(mainId, initial.pid, initial.secondWindowButtonX, initial.secondWindowButtonY, 'left', 1),
    BackgroundInputRefused,
  )
  assert.throws(
    () => familyScroller.scroll(mainId, initial.pid, initial.secondWindowButtonX, initial.secondWindowButtonY, 'down', 1),
    BackgroundScrollRefused,
  )

  // 2. Open ownedDialog so all 4 window types are open simultaneously
  const token = await sendFixtureCmd(dir, initial.pid, 'open-owned-dialog')
  const allOpen = await waitForFixtureState(
    statePath,
    s => s.commandToken === token && s.ownedDialogOpen && s.ownedDialogHwnd > 0 && !s.mainEnabled,
    'all 4 windows open',
  )
  const ownedId = String(allOpen.ownedDialogHwnd)

  // Win32 family classification on ownedDialog: family=true, strict=false; secondWindow remains false
  assert.equal(identity.isWindowInFamily(mainId, allOpen.pid, ownedId, 'family'), true)
  assert.equal(identity.isWindowInFamily(mainId, allOpen.pid, ownedId, 'strict'), false)
  assert.equal(identity.isWindowInFamily(mainId, allOpen.pid, secondId, 'family'), false)

  // strict mode MUST reject ownedDialog click and disabled main click
  assert.throws(
    () => strictInput.click(mainId, allOpen.pid, allOpen.ownedDialogButtonX, allOpen.ownedDialogButtonY, 'left', 1),
    err => err instanceof BackgroundInputRefused && /模态弹窗禁用/.test(err.message),
  )
  assert.throws(
    () => strictScroller.scroll(mainId, allOpen.pid, allOpen.ownedDialogButtonX, allOpen.ownedDialogButtonY, 'down', 1),
    BackgroundScrollRefused,
  )

  // family mode routes click to ownedDialogButton without second select_window!
  familyInput.click(mainId, allOpen.pid, allOpen.ownedDialogButtonX, allOpen.ownedDialogButtonY, 'left', 1)
  await waitForFixtureState(statePath, s => s.ownedDialogClicks >= 1, 'ownedDialogClicks >= 1')

  // family mode replaceText + key on ownedDialogInput (focus ownedDialogInput via activate/click)
  identity.activateWindow(ownedId, allOpen.pid)
  familyInput.click(mainId, allOpen.pid, allOpen.ownedDialogInputX, allOpen.ownedDialogInputY, 'left', 1)
  const replacedDialog = familyInput.replaceText(mainId, allOpen.pid, { x: allOpen.ownedDialogInputX, y: allOpen.ownedDialogInputY }, 'DialogOK')
  assert.equal(replacedDialog, true, 'replaceText on ownedDialogInput must succeed')
  await waitForFixtureState(statePath, s => s.ownedDialogText === 'DialogOK', 'ownedDialogText updated')
  familyInput.key(mainId, allOpen.pid, 'a', ['ctrl'])

  // Clicking disabled mainHwnd itself in family mode still refuses with 模态弹窗禁用
  assert.throws(
    () => familyInput.click(mainId, allOpen.pid, allOpen.childPanelButtonX, allOpen.childPanelButtonY, 'left', 1),
    err => err instanceof BackgroundInputRefused && /模态弹窗禁用/.test(err.message) && err.message.includes(ownedId),
  )

  // Verify secondWindow clicks remained 0 throughout all mainId operations
  const midState = await readFixtureState(statePath)
  assert.equal(midState.secondWindowClicks, 0)

  // Reverse/upward ownership direction on live fixture:
  // When ownedDialog is bound, mainHwnd MUST classify as independent-toplevel (false),
  // and NativeRuntime.windowControl({ action: 'dismiss_dialog', windowId: mainWin.id }) MUST reject and keep mainHwnd alive.
  assert.equal(identity.isWindowInFamily(ownedId, allOpen.pid, mainId, 'family'), false)
  assert.equal(identity.resolveWindowFamily(mainId, ownedId)?.kind, 'independent-toplevel')
  {
    const pngOwned = await makePng(240, 220)
    const ownedDriver: DriverPort = {
      listWindows: async () => ({
        windows: [
          { windowId: BigInt(mainId), pid: allOpen.pid, title: 'DSH Desktop Test Fixture', appName: 'dsh-desktop-fixture.exe', bounds: { x: 250, y: 100, width: 900, height: 680 }, isOnScreen: true },
          { windowId: BigInt(ownedId), pid: allOpen.pid, title: 'Owned Dialog', appName: 'dsh-desktop-fixture.exe', bounds: { x: 5, y: 100, width: 240, height: 220 }, isOnScreen: true },
        ],
      }),
      getWindowState: async req => ({
        pid: req.pid, windowId: req.windowId, screenshotFrameValid: true,
        windowBounds: { x: 5, y: 100, width: 240, height: 220 },
        images: [{ mimeType: 'image/png', dataBase64: pngOwned.toString('base64') }],
        treeMarkdown: '',
      }),
      getDesktopState: async () => ({ isError: false, text: '', rawJson: '{}', images: [], degraded: false }),
      callTool: async () => ({ isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false }),
      shutdown: async () => {},
    }
    const ownedRuntime = new NativeRuntime(
      { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 200000, childWindowRouting: 'family' },
      identity,
      () => ownedDriver,
      familyScroller,
      true,
      familyInput,
      async () => ({ complete: true, passwordRegions: [] }),
    )
    try {
      await ownedRuntime.enable()
      const openListed = await ownedRuntime.listWindows()
      const mainWithOwned = openListed.find(w => w.title === 'DSH Desktop Test Fixture')!
      const ownedListed = openListed.find(w => w.title === 'Owned Dialog')!
      const selOwned = await ownedRuntime.select(ownedListed.id, false)
      await assert.rejects(
        ownedRuntime.windowControl({ action: 'dismiss_dialog', windowId: mainWithOwned.id, operationId: randomUUID(), expectedEpoch: selOwned.epoch }),
        /不属于当前绑定窗口族|附属弹窗/,
      )
      assert.equal(identity.isWindowAliveAndVisible(mainId, allOpen.pid), true)
    } finally {
      await ownedRuntime.pause(true)
    }
  }

  // 3. Explicit switch to secondWindow (select(secondId)) works, and dismiss_dialog on main without ownedDialog never closes secondWindow
  const closeToken = await sendFixtureCmd(dir, allOpen.pid, 'close-owned-dialog')
  const afterCloseDlg = await waitForFixtureState(
    statePath,
    s => s.commandToken === closeToken && !s.ownedDialogOpen && s.mainEnabled,
    'ownedDialog closed',
  )
  assert.equal(afterCloseDlg.secondWindowOpen, true)

  // Verify NativeRuntime.windowControl({ action: 'dismiss_dialog' }) against live Win32 WindowsIdentity
  const png = await makePng(900, 680)
  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [
        { windowId: BigInt(mainId), pid: afterCloseDlg.pid, title: 'DSH Desktop Test Fixture', appName: 'dsh-desktop-fixture.exe', bounds: { x: 250, y: 100, width: 900, height: 680 }, isOnScreen: true },
        { windowId: BigInt(secondId), pid: afterCloseDlg.pid, title: 'DSH Second Window Fixture', appName: 'dsh-desktop-fixture.exe', bounds: { x: 5, y: 340, width: 240, height: 220 }, isOnScreen: true },
      ],
    }),
    getWindowState: async req => ({
      pid: req.pid, windowId: req.windowId, screenshotFrameValid: true,
      windowBounds: { x: 250, y: 100, width: 900, height: 680 },
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      treeMarkdown: '',
    }),
    getDesktopState: async () => ({ isError: false, text: '', rawJson: '{}', images: [], degraded: false }),
    callTool: async () => ({ isError: false, text: 'ok', rawJson: '{}', images: [], degraded: false }),
    shutdown: async () => {},
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 1280, imageBytes: 200000, childWindowRouting: 'family' },
    identity,
    () => driver,
    familyScroller,
    true,
    familyInput,
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => runtime.pause(true))
  await runtime.enable()
  const listed = await runtime.listWindows()
  const mainListed = listed.find(w => w.title === 'DSH Desktop Test Fixture')!
  const sel = await runtime.select(mainListed.id, false)

  const dismissNoDlg = await runtime.windowControl({ action: 'dismiss_dialog', operationId: randomUUID(), expectedEpoch: sel.epoch })
  assert.equal(dismissNoDlg.outcome, 'no-dialog')
  assert.equal(dismissNoDlg.closed, false)

  // Now explicitly bind/target secondWindow directly via WindowsBackgroundInput(secondId, ...)
  familyInput.click(secondId, afterCloseDlg.pid, afterCloseDlg.secondWindowButtonX, afterCloseDlg.secondWindowButtonY, 'left', 1)
  const finalState = await waitForFixtureState(statePath, s => s.secondWindowClicks >= 1, 'secondWindowClicks >= 1 after explicit switch')
  assert.equal(finalState.secondWindowOpen, true)
})

test('real fixture fault modes: modal-blocking, resize, and closing fail closed cleanly', { skip: !isWinX64 }, async t => {
  // 1. modal-blocking: family routes to ownedDialog; strict rejects
  {
    const { statePath } = await launchFixture(t, 'modal-blocking')
    const state = await waitForFixtureState(statePath, s => s.ownedDialogOpen && !s.mainEnabled, 'modal-blocking ready')
    const mainId = String(state.mainHwnd)
    const familyInput = new WindowsBackgroundInput(undefined, 'family')
    const strictInput = new WindowsBackgroundInput(undefined, 'strict')

    assert.throws(
      () => strictInput.click(mainId, state.pid, state.ownedDialogButtonX, state.ownedDialogButtonY, 'left', 1),
      err => err instanceof BackgroundInputRefused && /模态弹窗禁用/.test(err.message),
    )
    familyInput.click(mainId, state.pid, state.ownedDialogButtonX, state.ownedDialogButtonY, 'left', 1)
    await waitForFixtureState(statePath, s => s.ownedDialogClicks >= 1, 'modal-blocking ownedDialogClicks >= 1')
  }

  // 2. resize fault: resizeCount advances and window-family stays true for mainId without crashing
  {
    const { statePath } = await launchFixture(t, 'resize')
    const state = await waitForFixtureState(statePath, s => s.resized && s.resizeCount >= 2, 'resize fault active')
    const identity = new WindowsIdentity()
    assert.equal(identity.isWindowInFamily(String(state.mainHwnd), state.pid, String(state.mainHwnd), 'family'), true)
  }

  // 3. closing fault: mainEnabled === false & no owned popup -> both family and strict refuse input cleanly
  {
    const { statePath } = await launchFixture(t, 'closing')
    const state = await waitForFixtureState(statePath, s => s.closing && s.closingPhase === 'closing' && !s.mainEnabled, 'closing fault active')
    const mainId = String(state.mainHwnd)
    for (const mode of ['family', 'strict'] as const) {
      const input = new WindowsBackgroundInput(undefined, mode)
      assert.throws(
        () => input.click(mainId, state.pid, state.childPanelButtonX, state.childPanelButtonY, 'left', 1),
        err => err instanceof BackgroundInputRefused && /模态弹窗禁用/.test(err.message),
      )
      const scroller = new WindowsBackgroundScroller(undefined, mode)
      assert.throws(
        () => scroller.scroll(mainId, state.pid, state.scrollX, state.scrollY, 'down', 1),
        BackgroundScrollRefused,
      )
    }
  }
})
