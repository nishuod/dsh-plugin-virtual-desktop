import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import koffi from 'koffi'
import { hasInteractiveWindowsDesktop } from '../scripts/windows-desktop-tests.mjs'

const isWinX64 = hasInteractiveWindowsDesktop
const fixtureExeSource = resolve('tests/fixtures/dsh-desktop-fixture.exe')

interface FixtureState {
  pid: number
  text: string
  clicks: number
  doubles: number
  rights: number
  wheels: number
  drags: number
  windowX: number
  windowY: number
  textX: number
  textY: number
  buttonX: number
  buttonY: number
  targetX: number
  targetY: number
  scrollX: number
  scrollY: number
  scrollOffsetY: number
  scrollFirstRowY: number
  scrollViewX: number
  scrollViewY: number
  scrollViewWidth: number
  scrollViewHeight: number
  windowWidth: number
  windowHeight: number
  enters: number
  escapes: number
  ctrlKeys: number
  minimizeX: number
  minimizeY: number
  minimized: boolean
  commandToken: string
  fixtureMode: string
  mainHwnd: number
  mainEnabled: boolean
  closing: boolean
  closingPhase: string
  closed: boolean
  resized: boolean
  resizeCount: number
  childPanelHwnd: number
  childPanelX: number
  childPanelY: number
  childPanelWidth: number
  childPanelHeight: number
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
  ownedDialogX: number
  ownedDialogY: number
  ownedDialogWidth: number
  ownedDialogHeight: number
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
  ownedDialogHasPassword: boolean
  secondWindowOpen: boolean
  secondWindowHwnd: number
  secondWindowX: number
  secondWindowY: number
  secondWindowWidth: number
  secondWindowHeight: number
  secondWindowButtonHwnd: number
  secondWindowButtonX: number
  secondWindowButtonY: number
  secondWindowInputHwnd: number
  secondWindowInputX: number
  secondWindowInputY: number
  secondWindowClicks: number
  secondWindowText: string
}

const GA_ROOT = 2
const GA_ROOTOWNER = 3
const GW_OWNER = 4
const GW_ENABLEDPOPUP = 6
const CWP_SKIP_ALL = 7
const WM_NULL = 0x0000
const WM_CLOSE = 0x0010
const SMTO_ABORTIFHUNG_BLOCK = 0x0003

function createWin32Api() {
  const user = koffi.load('user32.dll')
  const enumProto = koffi.proto('__stdcall', 'int', ['uintptr_t', 'intptr_t'])
  const PointStruct = koffi.struct('POINT', { x: 'int32_t', y: 'int32_t' })
  const enumWindowsFn = user.func('__stdcall', 'EnumWindows', 'int', [koffi.pointer(enumProto), 'intptr_t'])
  const getAncestor = user.func('uintptr_t __stdcall GetAncestor(uintptr_t hwnd, uint32_t flags)')
  const getWindow = user.func('uintptr_t __stdcall GetWindow(uintptr_t hwnd, uint32_t cmd)')
  const isChild = user.func('int __stdcall IsChild(uintptr_t hWndParent, uintptr_t hWnd)')
  const isWindow = user.func('int __stdcall IsWindow(uintptr_t hwnd)')
  const isWindowVisible = user.func('int __stdcall IsWindowVisible(uintptr_t hwnd)')
  const isWindowEnabled = user.func('int __stdcall IsWindowEnabled(uintptr_t hwnd)')
  const getWindowRect = user.func('int __stdcall GetWindowRect(uintptr_t hwnd, _Out_ int32_t* rect)')
  const getPid = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t* pid)')
  const getWindowTextW = user.func('int __stdcall GetWindowTextW(uintptr_t hwnd, _Out_ uint16_t* text, int maxCount)')
  const screenToClient = user.func('int __stdcall ScreenToClient(uintptr_t hwnd, _Inout_ POINT* pt)')
  const childWindowFromPointEx = user.func('uintptr_t __stdcall ChildWindowFromPointEx(uintptr_t hwnd, POINT pt, uint32_t flags)')
  const postMessageW = user.func('int __stdcall PostMessageW(uintptr_t hwnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)')
  const sendMessageTimeoutW = user.func('intptr_t __stdcall SendMessageTimeoutW(uintptr_t hwnd, uint32_t msg, uintptr_t wParam, intptr_t lParam, uint32_t flags, uint32_t timeout, _Out_ uintptr_t* result)')
  const setThreadDpiAwarenessContext = user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)')

  function withPerMonitorV2<T>(fn: () => T): T {
    const prev = setThreadDpiAwarenessContext(-4n)
    try {
      return fn()
    } finally {
      if (prev) setThreadDpiAwarenessContext(prev)
    }
  }

  function listVisibleTopLevelForPid(pid: number): bigint[] {
    const hwnds: bigint[] = []
    enumWindowsFn((rawHwnd: bigint | number) => {
      const hwnd = BigInt(rawHwnd)
      if (!isWindowVisible(hwnd)) return 1
      const pidOut = [0]
      getPid(hwnd, pidOut)
      if (pidOut[0] === pid) {
        hwnds.push(hwnd)
      }
      return 1
    }, 0)
    return hwnds
  }

  function rectOf(hwnd: bigint): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    const buf = [0, 0, 0, 0]
    assert.ok(getWindowRect(hwnd, buf) !== 0, `GetWindowRect failed for hwnd=${hwnd}`)
    const [left, top, right, bottom] = buf
    return { left, top, right, bottom, width: right - left, height: bottom - top }
  }

  function pidOf(hwnd: bigint): number {
    const pidOut = [0]
    getPid(hwnd, pidOut)
    return pidOut[0]
  }

  function titleOf(hwnd: bigint): string {
    const buf = new Uint16Array(256)
    const len = getWindowTextW(hwnd, buf, buf.length)
    if (len <= 0) return ''
    return Buffer.from(buf.buffer, 0, len * 2).toString('utf16le')
  }

  function childAtScreenPoint(parentHwnd: bigint, screenX: number, screenY: number): bigint {
    const pt = { x: screenX, y: screenY }
    assert.ok(screenToClient(parentHwnd, pt) !== 0, `ScreenToClient failed for hwnd=${parentHwnd}`)
    return BigInt(childWindowFromPointEx(parentHwnd, pt, CWP_SKIP_ALL))
  }

  return {
    PointStruct,
    withPerMonitorV2,
    listVisibleTopLevelForPid,
    rectOf,
    pidOf,
    titleOf,
    childAtScreenPoint,
    ancestor: (hwnd: bigint, flags: number) => BigInt(getAncestor(hwnd, flags)),
    windowRel: (hwnd: bigint, cmd: number) => BigInt(getWindow(hwnd, cmd)),
    isChild: (parent: bigint, child: bigint) => isChild(parent, child) !== 0,
    isWindow: (hwnd: bigint) => isWindow(hwnd) !== 0,
    isVisible: (hwnd: bigint) => isWindowVisible(hwnd) !== 0,
    isEnabled: (hwnd: bigint) => isWindowEnabled(hwnd) !== 0,
    postClose: (hwnd: bigint) => postMessageW(hwnd, WM_CLOSE, 0n, 0n) !== 0,
    pingResponsive: (hwnd: bigint, timeoutMs = 1000) => {
      const out = [0n]
      return sendMessageTimeoutW(hwnd, WM_NULL, 0n, 0n, SMTO_ABORTIFHUNG_BLOCK, timeoutMs, out) !== 0n
    },
  }
}

const win32 = isWinX64 ? createWin32Api() : null

function assertNoUtf8Bom(bytes: Buffer): void {
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  assert.equal(hasBom, false, 'fixture-state.json must not contain a UTF-8 BOM')
}

async function readStateNoBom(statePath: string): Promise<FixtureState> {
  const bytes = await readFile(statePath)
  assertNoUtf8Bom(bytes)
  return JSON.parse(bytes.toString('utf8')) as FixtureState
}

async function waitForState(
  statePath: string,
  predicate: (state: FixtureState) => boolean,
  description: string,
  timeoutMs = 8000,
): Promise<FixtureState> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  let lastState: FixtureState | undefined
  while (Date.now() < deadline) {
    try {
      const state = await readStateNoBom(statePath)
      lastState = state
      if (predicate(state)) return state
    } catch (err) {
      lastError = err
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 40))
  }
  throw new Error(`Timed out waiting for fixture state (${description}). lastState=${JSON.stringify(lastState)} lastError=${String(lastError)}`)
}

async function waitForCondition(
  predicate: () => boolean,
  description: string,
  timeoutMs = 6000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolveDelay => setTimeout(resolveDelay, 40))
  }
  throw new Error(`Timed out waiting for condition: ${description}`)
}

async function sendFixtureCommand(dir: string, pid: number, action: string): Promise<string> {
  const token = randomUUID()
  const cmdPath = join(dir, 'fixture-command.json')
  await writeFile(cmdPath, JSON.stringify({ pid, token, action }), 'utf8')
  return token
}

async function launchIsolatedFixture(
  t: TestContext,
  mode?: string,
): Promise<{ dir: string; statePath: string; child: ChildProcess }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fixture-cw-'))
  const exePath = join(dir, 'dsh-desktop-fixture.exe')
  const statePath = join(dir, 'fixture-state.json')
  await copyFile(fixtureExeSource, exePath)

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (mode === undefined) {
    delete env.DSH_VD_FIXTURE_MODE
  } else {
    env.DSH_VD_FIXTURE_MODE = mode
  }

  const child = spawn(exePath, [], {
    cwd: dir,
    env,
    stdio: 'ignore',
  })
  const closed = once(child, 'close')

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill()
    }
    await closed
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })

  return { dir, statePath, child }
}

function rectsOverlap(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

test('normal mode preserves legacy fields, UTF-8 without BOM, childPanel HWND, and show-password stability', { skip: !isWinX64 }, async (t) => {
  assert.ok(win32)
  const { dir, statePath, child } = await launchIsolatedFixture(t)
  const state = await waitForState(statePath, s => s.mainHwnd > 0 && s.childPanelHwnd > 0, 'initial normal state')

  assert.equal(state.pid, child.pid)
  assert.equal(state.fixtureMode, 'normal')
  assert.equal(state.mainEnabled, true)
  assert.equal(state.closing, false)
  assert.equal(state.closingPhase, 'none')
  assert.equal(state.closed, false)
  assert.equal(state.resized, false)
  assert.equal(state.resizeCount, 0)
  assert.equal(state.ownedDialogOpen, false)
  assert.equal(state.secondWindowOpen, false)

  // Legacy fields present with expected initial geometry
  assert.equal(state.windowX, 250)
  assert.equal(state.windowY, 100)
  assert.equal(state.windowWidth, 900)
  assert.equal(state.windowHeight, 680)
  assert.equal(state.minimized, false)
  assert.equal(typeof state.textX, 'number')
  assert.equal(typeof state.buttonX, 'number')
  assert.equal(typeof state.targetX, 'number')
  assert.equal(typeof state.scrollViewWidth, 'number')
  assert.equal(typeof state.minimizeX, 'number')

  const mainHwnd = BigInt(state.mainHwnd)
  const childPanelHwnd = BigInt(state.childPanelHwnd)
  const childBtnHwnd = BigInt(state.childPanelButtonHwnd)

  win32.withPerMonitorV2(() => {
    const topWindows = win32.listVisibleTopLevelForPid(state.pid)
    assert.deepEqual(topWindows, [mainHwnd], 'normal mode must expose exactly one top-level HWND')

    assert.equal(win32.ancestor(mainHwnd, GA_ROOT), mainHwnd)
    assert.equal(win32.ancestor(mainHwnd, GA_ROOTOWNER), mainHwnd)
    assert.equal(win32.windowRel(mainHwnd, GW_OWNER), 0n)
    assert.equal(win32.isEnabled(mainHwnd), true)
    assert.deepEqual(win32.rectOf(mainHwnd), {
      left: 250,
      top: 100,
      right: 1150,
      bottom: 780,
      width: 900,
      height: 680,
    })

    // Window Type (4): Child Control Window (Panel) inside Main Form
    assert.notEqual(childPanelHwnd, 0n)
    assert.notEqual(childPanelHwnd, mainHwnd)
    assert.equal(win32.pidOf(childPanelHwnd), state.pid)
    assert.equal(win32.isChild(mainHwnd, childPanelHwnd), true)
    assert.equal(win32.ancestor(childPanelHwnd, GA_ROOT), mainHwnd)
    assert.equal(win32.ancestor(childPanelHwnd, GA_ROOTOWNER), mainHwnd)
    assert.equal(win32.windowRel(childPanelHwnd, GW_OWNER), 0n)
    assert.equal(state.childPanelWidth, 270)
    assert.equal(state.childPanelHeight, 115)

    assert.notEqual(childBtnHwnd, 0n)
    assert.equal(win32.isChild(childPanelHwnd, childBtnHwnd), true)
    assert.equal(win32.childAtScreenPoint(mainHwnd, state.childPanelX + 5, state.childPanelY + 5), childPanelHwnd)
    assert.equal(win32.childAtScreenPoint(childPanelHwnd, state.childPanelButtonX, state.childPanelButtonY), childBtnHwnd)
  })

  // Regression check for Controls[2] / Controls[Count-1] indexing fix after show-password
  const token = await sendFixtureCommand(dir, state.pid, 'show-password')
  const afterPwd = await waitForState(statePath, s => s.commandToken === token, 'show-password applied')
  assert.equal(afterPwd.buttonX, state.buttonX)
  assert.equal(afterPwd.buttonY, state.buttonY)
  assert.equal(afterPwd.minimizeX, state.minimizeX)
  assert.equal(afterPwd.minimizeY, state.minimizeY)
})

test('unrecognized DSH_VD_FIXTURE_MODE such as fixture-adapter falls back cleanly to normal mode', { skip: !isWinX64 }, async (t) => {
  assert.ok(win32)
  const { statePath } = await launchIsolatedFixture(t, 'fixture-adapter')
  const state = await waitForState(statePath, s => s.mainHwnd > 0, 'fixture-adapter mode state')

  assert.equal(state.fixtureMode, 'normal')
  assert.equal(state.ownedDialogOpen, false)
  assert.equal(state.secondWindowOpen, false)
  assert.equal(state.closing, false)
  assert.equal(state.resized, false)

  win32.withPerMonitorV2(() => {
    const topWindows = win32.listVisibleTopLevelForPid(state.pid)
    assert.deepEqual(topWindows, [BigInt(state.mainHwnd)])
  })
})

test('all 4 window types simultaneously satisfy Win32 family/ownership/isolation invariants and non-overlapping fixed geometry', { skip: !isWinX64 }, async (t) => {
  assert.ok(win32)
  const { dir, statePath } = await launchIsolatedFixture(t, 'multi-window')
  const multiState = await waitForState(
    statePath,
    s => s.fixtureMode === 'multi-window' && s.secondWindowOpen && s.secondWindowHwnd > 0,
    'multi-window secondWindowOpen',
  )

  const mainHwnd = BigInt(multiState.mainHwnd)
  const secondHwnd = BigInt(multiState.secondWindowHwnd)
  const childPanelHwnd = BigInt(multiState.childPanelHwnd)

  // Open owned dialog while second window is already open -> all 4 window types alive at once
  const openDialogToken = await sendFixtureCommand(dir, multiState.pid, 'open-owned-dialog')
  const allState = await waitForState(
    statePath,
    s => s.commandToken === openDialogToken && s.ownedDialogOpen && s.ownedDialogHwnd > 0 && !s.mainEnabled,
    'all 4 window types open',
  )
  const ownedHwnd = BigInt(allState.ownedDialogHwnd)

  // All 4 HWNDs are distinct and non-zero
  const distinct = new Set([mainHwnd, ownedHwnd, secondHwnd, childPanelHwnd])
  assert.equal(distinct.size, 4, 'all 4 window types must have distinct HWNDs')
  for (const h of distinct) assert.notEqual(h, 0n)

  win32.withPerMonitorV2(() => {
    const topWindows = win32.listVisibleTopLevelForPid(allState.pid)
    assert.equal(topWindows.includes(mainHwnd), true)
    assert.equal(topWindows.includes(ownedHwnd), true)
    assert.equal(topWindows.includes(secondHwnd), true)
    assert.equal(topWindows.includes(childPanelHwnd), false, 'childPanel is a child window, not top-level')

    const mainRect = win32.rectOf(mainHwnd)
    const ownedRect = win32.rectOf(ownedHwnd)
    const secondRect = win32.rectOf(secondHwnd)

    assert.deepEqual(mainRect, { left: 250, top: 100, right: 1150, bottom: 780, width: 900, height: 680 })
    assert.deepEqual(ownedRect, { left: 5, top: 100, right: 245, bottom: 320, width: 240, height: 220 })
    assert.deepEqual(secondRect, { left: 5, top: 340, right: 245, bottom: 560, width: 240, height: 220 })
    assert.equal(rectsOverlap(mainRect, ownedRect), false)
    assert.equal(rectsOverlap(mainRect, secondRect), false)
    assert.equal(rectsOverlap(ownedRect, secondRect), false)

    // (2) Owned Dialog invariants
    assert.equal(win32.pidOf(ownedHwnd), allState.pid)
    assert.equal(win32.isVisible(ownedHwnd), true)
    assert.equal(win32.isChild(mainHwnd, ownedHwnd), false)
    assert.equal(win32.windowRel(ownedHwnd, GW_OWNER), mainHwnd)
    assert.equal(win32.ancestor(ownedHwnd, GA_ROOT), ownedHwnd)
    assert.equal(win32.ancestor(ownedHwnd, GA_ROOTOWNER), mainHwnd)
    assert.equal(win32.windowRel(mainHwnd, GW_ENABLEDPOPUP), ownedHwnd)
    assert.equal(win32.isEnabled(mainHwnd), false)
    assert.equal(win32.isEnabled(ownedHwnd), true)

    // (3) Unowned Second Top-Level Window invariants (independent STA thread -> stays enabled!)
    assert.equal(win32.pidOf(secondHwnd), allState.pid)
    assert.equal(win32.isVisible(secondHwnd), true)
    assert.equal(win32.isChild(mainHwnd, secondHwnd), false)
    assert.equal(win32.windowRel(secondHwnd, GW_OWNER), 0n)
    assert.equal(win32.ancestor(secondHwnd, GA_ROOT), secondHwnd)
    assert.equal(win32.ancestor(secondHwnd, GA_ROOTOWNER), secondHwnd)
    assert.equal(win32.isEnabled(secondHwnd), true, 'unowned second top-level window on separate STA thread stays enabled during modal dialog')
  })

  // Activate password control inside owned dialog
  const pwdToken = await sendFixtureCommand(dir, allState.pid, 'show-dialog-password')
  const pwdState = await waitForState(
    statePath,
    s => s.commandToken === pwdToken && s.ownedDialogHasPassword,
    'owned dialog password added',
  )
  assert.equal(pwdState.ownedDialogHasPassword, true)

  // Dismiss owned dialog via WM_CLOSE and confirm main window is re-enabled
  assert.equal(win32.postClose(ownedHwnd), true)
  await waitForState(statePath, s => !s.ownedDialogOpen && s.mainEnabled, 'owned dialog closed')
  await waitForCondition(() => win32.isEnabled(mainHwnd) && !win32.isWindow(ownedHwnd), 'main enabled after owned dialog close')

  // Close second window via fixture-command.json
  const closeSecToken = await sendFixtureCommand(dir, allState.pid, 'close-second-window')
  await waitForState(statePath, s => s.commandToken === closeSecToken && !s.secondWindowOpen, 'second window closed')
  await waitForCondition(() => !win32.isWindow(secondHwnd), 'secondHwnd destroyed')
})

test('DSH_VD_FIXTURE_MODE=modal-blocking opens owned modal dialog and disables main window until dismissed', { skip: !isWinX64 }, async (t) => {
  assert.ok(win32)
  const { dir, statePath } = await launchIsolatedFixture(t, 'modal-blocking')
  const state = await waitForState(
    statePath,
    s => s.fixtureMode === 'modal-blocking' && s.ownedDialogOpen && s.ownedDialogHwnd > 0 && !s.mainEnabled,
    'modal-blocking startup',
  )

  const mainHwnd = BigInt(state.mainHwnd)
  const ownedHwnd = BigInt(state.ownedDialogHwnd)

  win32.withPerMonitorV2(() => {
    assert.equal(win32.isEnabled(mainHwnd), false)
    assert.equal(win32.isEnabled(ownedHwnd), true)
    assert.equal(win32.windowRel(mainHwnd, GW_ENABLEDPOPUP), ownedHwnd)
    assert.equal(win32.windowRel(ownedHwnd, GW_OWNER), mainHwnd)
    assert.equal(win32.ancestor(ownedHwnd, GA_ROOT), ownedHwnd)
    assert.equal(win32.ancestor(ownedHwnd, GA_ROOTOWNER), mainHwnd)
    assert.equal(win32.titleOf(ownedHwnd), 'DSH Owned Dialog Fixture')
  })

  const closeToken = await sendFixtureCommand(dir, state.pid, 'close-owned-dialog')
  const afterClose = await waitForState(
    statePath,
    s => s.commandToken === closeToken && !s.ownedDialogOpen && s.mainEnabled,
    'modal-blocking dismissed',
  )
  assert.equal(afterClose.mainEnabled, true)
  await waitForCondition(() => win32.isEnabled(mainHwnd) && !win32.isWindow(ownedHwnd), 'main re-enabled after close-owned-dialog')
})

test('DSH_VD_FIXTURE_MODE=resize deterministically shifts bounds between 960x700 and 1000x720', { skip: !isWinX64 }, async (t) => {
  assert.ok(win32)
  const { statePath } = await launchIsolatedFixture(t, 'resize')
  const observedSizes = new Set<string>()
  const deadline = Date.now() + 8000
  let latest: FixtureState | undefined

  while (Date.now() < deadline && observedSizes.size < 2) {
    try {
      const s = await readStateNoBom(statePath)
      latest = s
      if (s.resized && s.resizeCount >= 1) {
        observedSizes.add(`${s.windowWidth}x${s.windowHeight}`)
      }
    } catch {
      // Wait for initial write
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 50))
  }

  assert.ok(latest, 'resize fixture state must be written')
  assert.equal(latest.fixtureMode, 'resize')
  assert.equal(latest.resized, true)
  assert.ok(latest.resizeCount >= 2, `expected resizeCount >= 2, got ${latest.resizeCount}`)
  assert.equal(observedSizes.has('960x700'), true, `expected 960x700 in ${[...observedSizes].join(', ')}`)
  assert.equal(observedSizes.has('1000x720'), true, `expected 1000x720 in ${[...observedSizes].join(', ')}`)

  win32.withPerMonitorV2(() => {
    const rect = win32.rectOf(BigInt(latest.mainHwnd))
    assert.equal(rect.left, 250)
    assert.equal(rect.top, 100)
    assert.ok((rect.width === 960 && rect.height === 700) || (rect.width === 1000 && rect.height === 720))
  })
})

test('DSH_VD_FIXTURE_MODE=closing enters responsive closing state and exits cleanly on WM_CLOSE', { skip: !isWinX64 }, async (t) => {
  assert.ok(win32)
  const { statePath, child } = await launchIsolatedFixture(t, 'closing')
  const state = await waitForState(
    statePath,
    s => s.fixtureMode === 'closing' && s.closing && s.closingPhase === 'closing' && !s.mainEnabled,
    'closing startup transition',
  )

  const mainHwnd = BigInt(state.mainHwnd)
  assert.equal(state.closed, false)

  win32.withPerMonitorV2(() => {
    assert.equal(win32.isWindow(mainHwnd), true)
    assert.equal(win32.isEnabled(mainHwnd), false)
    assert.match(win32.titleOf(mainHwnd), /\[Closing\]/)
    assert.equal(win32.pingResponsive(mainHwnd, 1000), true, 'closing mode must keep message loop responsive')
  })

  const closedPromise = once(child, 'close')
  assert.equal(win32.postClose(mainHwnd), true)
  const [exitCode] = await closedPromise as [number | null, NodeJS.Signals | null]
  assert.equal(exitCode, 0)
  assert.equal(win32.isWindow(mainHwnd), false)

  const finalState = await readStateNoBom(statePath)
  assert.equal(finalState.closing, true)
  assert.equal(finalState.closingPhase, 'closed')
  assert.equal(finalState.closed, true)
})

test('open-all-windows command opens all 4 windows with valid control coordinates and close-now exits cleanly', { skip: !isWinX64 }, async (t) => {
  assert.ok(win32)
  const { dir, statePath, child } = await launchIsolatedFixture(t)
  const initial = await waitForState(statePath, s => s.mainHwnd > 0, 'normal initial state')

  const openAllToken = await sendFixtureCommand(dir, initial.pid, 'open-all-windows')
  const all = await waitForState(
    statePath,
    s => s.commandToken === openAllToken && s.ownedDialogOpen && s.secondWindowOpen && s.childPanelHwnd > 0,
    'open-all-windows active',
  )

  // Verify each window's interactive button screen point lies strictly inside its own window rect
  assert.ok(all.buttonX > all.windowX && all.buttonX < all.windowX + all.windowWidth)
  assert.ok(all.buttonY > all.windowY && all.buttonY < all.windowY + all.windowHeight)
  assert.ok(all.childPanelButtonX > all.childPanelX && all.childPanelButtonX < all.childPanelX + all.childPanelWidth)
  assert.ok(all.childPanelButtonY > all.childPanelY && all.childPanelButtonY < all.childPanelY + all.childPanelHeight)
  assert.ok(all.ownedDialogButtonX > all.ownedDialogX && all.ownedDialogButtonX < all.ownedDialogX + all.ownedDialogWidth)
  assert.ok(all.ownedDialogButtonY > all.ownedDialogY && all.ownedDialogButtonY < all.ownedDialogY + all.ownedDialogHeight)
  assert.ok(all.secondWindowButtonX > all.secondWindowX && all.secondWindowButtonX < all.secondWindowX + all.secondWindowWidth)
  assert.ok(all.secondWindowButtonY > all.secondWindowY && all.secondWindowButtonY < all.secondWindowY + all.secondWindowHeight)

  const closedPromise = once(child, 'close')
  await sendFixtureCommand(dir, initial.pid, 'close-now')
  const [exitCode] = await closedPromise as [number | null, NodeJS.Signals | null]
  assert.equal(exitCode, 0)

  win32.withPerMonitorV2(() => {
    assert.equal(win32.isWindow(BigInt(all.mainHwnd)), false)
    assert.equal(win32.isWindow(BigInt(all.ownedDialogHwnd)), false)
    assert.equal(win32.isWindow(BigInt(all.secondWindowHwnd)), false)
  })
})

