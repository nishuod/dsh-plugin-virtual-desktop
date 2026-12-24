import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { ActionEffect, DriverError } from '@trycua/cua-driver'
import { ApplicationLifecycle, defaultProcessAlive } from '../src/application-lifecycle.ts'
import {
  BackgroundInputRefused,
  WindowsBackgroundInput,
  isXamlWindowClass,
  type BackgroundInputPort,
} from '../src/background-input.ts'
import type { ClipboardPort } from '../src/child-clipboard.ts'
import type { DesktopFrame, DesktopRuntimeState, DesktopWindow } from '../src/native-contract.ts'
import { NativeRuntime, type DriverPort, type IdentityPort } from '../src/native-runtime.ts'
import { extractDriverErrorInner, formatNativeError } from '../src/redaction.ts'
import { WindowsIdentity } from '../src/windows-identity.ts'
import { hasInteractiveWindowsDesktop } from '../scripts/windows-desktop-tests.mjs'

async function makePng(width = 800, height = 600) {
  return await sharp({ create: { width, height, channels: 3, background: '#223344' } }).png().toBuffer()
}

// ============================================================================
// P0: Modern app child-session text input (UIA ValuePattern, WM_CHAR, zero-side-effect pre-check)
// ============================================================================

test('P0: Chromium Omnibox uses zero-click SDK UIA ValuePattern without passing x/y', async t => {
  const png = await makePng(800, 600)
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  const sdkCalls: Array<{ tool: string; args: Record<string, unknown> }> = []
  let wmCharCalls = 0

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 150000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-edge', image: 'msedge.exe', imagePath: 'C:\\Program Files\\Edge\\msedge.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'Chrome_WidgetWin_1', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: 100n, pid: 500, title: 'Edge', appName: 'msedge.exe', bounds: rect, isOnScreen: true }],
      }),
      getWindowState: async () => ({
        pid: 500, windowId: 100n, snapshotId: 's12345678', screenshotFrameValid: true, windowBounds: rect,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        treeMarkdown: '[id=11] Edit "Address and search bar"',
        elements: [
          {
            elementIndex: 11n, elementToken: 'tok-omnibox', role: 'Edit', depth: 2,
            label: 'Address and search bar', enabled: true, inWebContent: false, actions: ['set_value'],
            frame: { x: 100, y: 40, w: 500, h: 32 },
          },
        ],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async (tool, json) => {
        sdkCalls.push({ tool, args: JSON.parse(json) })
        return { isError: false, text: 'ok', rawJson: '{}', images: [], action: { effect: ActionEffect.Confirmed, route: 0 } }
      },
      shutdown: async () => {},
    }),
    undefined,
    true,
    {
      key() {},
      doubleClick() {},
      replaceText: () => false,
      typeText: () => { wmCharCalls++; return true },
    },
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)
  const frame = await runtime.capture()

  const receipt = await runtime.execute({
    operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch, delivery: 'background',
    action: { type: 'type', x: 250, y: 55, text: 'https://example.com' },
  })
  assert.equal(receipt.outcome, 'delivered')
  assert.equal(receipt.frameReusable, false)
  assert.equal(wmCharCalls, 0)
  assert.equal(sdkCalls.length, 1)
  assert.equal(sdkCalls[0].tool, 'type_text')
  assert.equal(sdkCalls[0].args.element_token, 'tok-omnibox')
  assert.equal(sdkCalls[0].args.text, 'https://example.com')
  assert.equal(sdkCalls[0].args.x, undefined, 'UIA ValuePattern route must NOT pass x/y pixel coordinates')
  assert.equal(sdkCalls[0].args.y, undefined)
})

test('P0: Chromium web input and includeTree=false route through verified WM_CHAR; unfocused Chromium refuses pre-dispatch with frameReusable=true and zero SDK calls', async t => {
  const png = await makePng(800, 600)
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  const sdkCalls: Array<{ tool: string; args: Record<string, unknown> }> = []
  const sentChars: Array<{ hwnd: bigint; msg: number; code: bigint }> = []
  let focusedHwnd = 100n

  const bgPort: BackgroundInputPort = {
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: h => h === 100n
      ? { pid: 500, thread: 10, root: 100n, rootOwner: 100n, owner: 0n, enabled: true, bounds: [0, 0, 800, 600] }
      : undefined,
    focus: () => focusedHwnd,
    windowClass: () => 'Chrome_WidgetWin_1',
    standardEdit: () => false,
    replaceSelection: () => { throw new Error('must not call EM_REPLACESEL on Chromium') },
    charScanCode: code => (code === 0x61 ? 30 : 0),
    clientPoint: (_h, p) => ({ x: p.x, y: p.y, width: 800, height: 600 }),
    childAt: h => h,
    hitTest: () => 1,
    scanCode: () => 30,
    withControlState: (_t, op) => op(),
    send: (hwnd, msg, wParam) => { sentChars.push({ hwnd, msg, code: wParam }); return 'delivered' },
  }
  const bg = new WindowsBackgroundInput(bgPort, 'family')

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 150000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-chr', image: 'chrome.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'Chrome_WidgetWin_1', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: 100n, pid: 500, title: 'Chrome', appName: 'chrome.exe', bounds: rect, isOnScreen: true }],
      }),
      getWindowState: async req => ({
        pid: 500, windowId: 100n, snapshotId: 's87654321', screenshotFrameValid: true, windowBounds: rect,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        treeMarkdown: req.includeAccessibilityTree ? '[id=22] Edit "Search"' : '',
        elements: req.includeAccessibilityTree
          ? [{ elementIndex: 22n, elementToken: 'tok-web', role: 'Edit', depth: 4, label: 'Search', enabled: true, inWebContent: true, frame: { x: 200, y: 200, w: 300, h: 40 } }]
          : [],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async (tool, json) => {
        sdkCalls.push({ tool, args: JSON.parse(json) })
        return { isError: true, errorCode: 'unsupported_pattern', text: 'element does not support ValuePattern', rawJson: '{}', images: [] }
      },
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

  // 1. Focused web input -> delivers Unicode + CRLF normalized WM_CHAR directly without calling SDK
  const f1 = await runtime.capture()
  const r1 = await runtime.execute({
    operationId: randomUUID(), frameId: f1.id, epoch: f1.epoch, delivery: 'background',
    action: { type: 'type', x: 250, y: 220, text: 'a中\r\nb' },
  })
  assert.equal(r1.outcome, 'delivered')
  assert.equal(r1.delivery?.kind, 'WM_KEY_MESSAGES')
  assert.equal(sdkCalls.length, 0)
  assert.deepEqual(sentChars.map(c => [c.msg, Number(c.code)]), [
    [0x0102, 0x61], [0x0102, 0x4e2d], [0x0102, 0x0d], [0x0102, 0x62],
  ])

  // 2. Unfocused Chromium with includeTree=false -> zero-side-effect pre-dispatch refusal (frameReusable=true, 0 SDK calls)
  focusedHwnd = 0n
  sentChars.length = 0
  const f2 = await runtime.capture('window', undefined, undefined, false, { includeTree: false })
  const r2 = await runtime.execute({
    operationId: randomUUID(), frameId: f2.id, epoch: f2.epoch, delivery: 'background',
    action: { type: 'type', x: 250, y: 220, text: 'https://test.local' },
  })
  assert.equal(r2.outcome, 'refused')
  assert.equal(r2.frameReusable, true)
  assert.equal(r2.retryable, true)
  assert.match(r2.message, /desktop_clipboard|activate/)
  assert.equal(sdkCalls.length, 0, 'must NOT call SDK type_text(x,y) on unfocused Chromium')
  assert.equal(sentChars.length, 0)

  // 3. Same frame f2 is still reusable after gaining focus!
  focusedHwnd = 100n
  const r2Retry = await runtime.execute({
    operationId: randomUUID(), frameId: f2.id, epoch: f2.epoch, delivery: 'background',
    action: { type: 'type', x: 250, y: 220, text: 'ok' },
  })
  assert.equal(r2Retry.outcome, 'delivered')
  assert.equal(r2Retry.frameReusable, false)
  assert.equal(sentChars.length, 2)

  // 4. Disallowed control characters are refused pre-dispatch with 0 messages sent
  const f3 = await runtime.capture()
  sentChars.length = 0
  const rCtrl = await runtime.execute({
    operationId: randomUUID(), frameId: f3.id, epoch: f3.epoch, delivery: 'background',
    action: { type: 'type', x: 250, y: 220, text: 'abc\x1bdef' },
  })
  assert.equal(rCtrl.outcome, 'refused')
  assert.equal(rCtrl.frameReusable, true)
  assert.equal(sentChars.length, 0)
})

test('P0: XAML/WinUI3 never sends WM_CHAR; succeeds via element_index+snapshot_id and refuses pre-dispatch when unmatched', async t => {
  const png = await makePng(800, 600)
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  const sdkCalls: Array<{ tool: string; args: Record<string, unknown> }> = []
  let wmCharSent = 0

  assert.equal(isXamlWindowClass('WinUIDesktopWin32WindowClass'), true)
  assert.equal(isXamlWindowClass('ApplicationFrameWindow'), true)
  assert.equal(isXamlWindowClass('Chrome_WidgetWin_1'), false)

  const bg = new WindowsBackgroundInput({
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: () => ({ pid: 600, thread: 10, root: 100n, rootOwner: 100n, owner: 0n, enabled: true, bounds: [0, 0, 800, 600] }),
    focus: () => 100n,
    windowClass: () => 'WinUIDesktopWin32WindowClass',
    standardEdit: () => false,
    clientPoint: (_h, p) => ({ x: p.x, y: p.y, width: 800, height: 600 }),
    childAt: h => h,
    hitTest: () => 1,
    scanCode: () => 30,
    withControlState: (_t, op) => op(),
    send: () => { wmCharSent++; return 'delivered' },
  }, 'family')

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 150000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-np', image: 'notepad.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'WinUIDesktopWin32WindowClass', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: 100n, pid: 600, title: 'Notepad', appName: 'notepad.exe', bounds: rect, isOnScreen: true }],
      }),
      getWindowState: async req => ({
        pid: 600, windowId: 100n, snapshotId: 's0000abcd', screenshotFrameValid: true, windowBounds: rect,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        treeMarkdown: req.includeAccessibilityTree ? '[id=0] Document "Text editor"' : '',
        elements: req.includeAccessibilityTree
          ? [{ elementIndex: 0n, role: 'Document', depth: 2, label: 'Text editor', enabled: true, inWebContent: false, frame: { x: 0, y: 48, w: 800, h: 520 } }]
          : [],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async (tool, json) => {
        sdkCalls.push({ tool, args: JSON.parse(json) })
        return { isError: false, text: 'ok', rawJson: '{}', images: [], action: { effect: ActionEffect.Confirmed, route: 0 } }
      },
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

  // 1. With includeTree=false (no UIA element) -> refused pre-dispatch, 0 WM_CHAR, 0 SDK calls, frameReusable=true
  const fOmit = await runtime.capture('window', undefined, undefined, false, { includeTree: false })
  const rRefused = await runtime.execute({
    operationId: randomUUID(), frameId: fOmit.id, epoch: fOmit.epoch, delivery: 'background',
    action: { type: 'type', x: 100, y: 200, text: 'hello' },
  })
  assert.equal(rRefused.outcome, 'refused')
  assert.equal(rRefused.frameReusable, true)
  assert.equal(wmCharSent, 0)
  assert.equal(sdkCalls.length, 0)
  assert.match(rRefused.message, /XAML\/WinUI3/)

  // 2. With includeTree=true -> matches elementIndex=0n + snapshotId -> calls SDK type_text WITHOUT x/y
  const fFull = await runtime.capture()
  const rOk = await runtime.execute({
    operationId: randomUUID(), frameId: fFull.id, epoch: fFull.epoch, delivery: 'background',
    action: { type: 'type', x: 100, y: 200, text: 'Win11 Notepad' },
  })
  assert.equal(rOk.outcome, 'delivered')
  assert.equal(wmCharSent, 0)
  assert.equal(sdkCalls.length, 1)
  assert.equal(sdkCalls[0].args.element_index, 0)
  assert.equal(sdkCalls[0].args.snapshot_id, 's0000abcd')
  assert.equal(sdkCalls[0].args.x, undefined)
})

test('P0 VD-01 guard: if SDK type_text(x,y) is called on a classic app and returns background_unavailable, outcome stays unknown and frameReusable=false', async t => {
  const png = await makePng(800, 600)
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  let sdkCalls = 0
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 150000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-leg', image: 'legacy.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'CustomLegacyClass', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: 100n, pid: 700, title: 'Legacy', appName: 'legacy.exe', bounds: rect, isOnScreen: true }],
      }),
      getWindowState: async () => ({
        pid: 700, windowId: 100n, screenshotFrameValid: true, windowBounds: rect,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => {
        sdkCalls++
        return { isError: true, errorCode: 'background_unavailable', text: 'background unavailable', rawJson: '{}', images: [] }
      },
      shutdown: async () => {},
    }),
    undefined,
    true,
    { key() {}, doubleClick() {}, replaceText: () => false },
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)
  const frame = await runtime.capture()
  const res = await runtime.execute({
    operationId: randomUUID(), frameId: frame.id, epoch: frame.epoch, delivery: 'background',
    action: { type: 'type', x: 100, y: 100, text: 'abc' },
  })
  assert.equal(sdkCalls, 1)
  assert.equal(res.outcome, 'unknown')
  assert.equal(res.frameReusable, false)
  assert.equal(res.retryable, false)
  assert.match(res.message, /background_unavailable/)
})

// ============================================================================
// P1: scanChildDesktopPrivacy Win11 shell whitelist, DWMWA_CLOAKED, diagnostics, T5-G4 preservation
// ============================================================================

test('P1: empty Win11 child desktop with ShellHost.exe, TabProxyWindow, NotifyIconOverflowWindow, and cloaked UWP passes desktop capture and clipboard read', async t => {
  const png = await makePng(800, 600)
  const scannedHwnds: string[] = []
  let clipReadCount = 0

  const windows = [
    { windowId: 10n, pid: 101, title: '', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, zOrder: 4, hasOwner: false, isToolWindow: false, enabled: true },
    { windowId: 11n, pid: 102, title: 'Quick Settings', bounds: { x: 1500, y: 600, width: 360, height: 420 }, zOrder: 3, hasOwner: false, isToolWindow: false, enabled: true },
    { windowId: 12n, pid: 103, title: '', bounds: { x: 0, y: 0, width: 800, height: 600 }, zOrder: 2, hasOwner: false, isToolWindow: true, enabled: true },
    { windowId: 13n, pid: 104, title: 'Settings', bounds: { x: 100, y: 100, width: 900, height: 600 }, zOrder: 1, hasOwner: false, isToolWindow: false, enabled: true },
    { windowId: 14n, pid: 101, title: '', bounds: { x: 1700, y: 900, width: 200, height: 120 }, zOrder: 0, hasOwner: false, isToolWindow: true, enabled: true },
  ]
  const procs: Record<number, { birth: string; image: string }> = {
    101: { birth: 'b1', image: 'explorer.exe' },
    102: { birth: 'b2', image: 'shellhost.exe' },
    103: { birth: 'b3', image: 'msedge.exe' },
    104: { birth: 'b4', image: 'applicationframehost.exe' },
  }
  const shells: Record<string, { shellDesktop: boolean; className: string; cloaked?: boolean }> = {
    '10': { shellDesktop: true, className: 'Progman' },
    '11': { shellDesktop: false, className: 'Windows.UI.Core.CoreWindow' },
    '12': { shellDesktop: false, className: 'Windows.Internal.Shell.TabProxyWindow' },
    '13': { shellDesktop: false, className: 'ApplicationFrameWindow', cloaked: true },
    '14': { shellDesktop: false, className: 'NotifyIconOverflowWindow' },
  }
  const clipboard: ClipboardPort = {
    async readText() { clipReadCount++; return { hasText: true, text: 'clean-clip' } },
    async writeText() {},
  }
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 150000 },
    {
      assertInteractive() {},
      process: pid => procs[pid],
      window: () => ({ x: 0, y: 0, width: 800, height: 600, foreground: '0' }),
      windowShellInfo: id => shells[id],
      enumVisibleTopLevel: () => windows,
      rawTopLevelCount: () => windows.length,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: 13n, pid: 104, title: 'Settings', appName: 'ApplicationFrameHost', bounds: { x: 100, y: 100, width: 900, height: 600 }, isOnScreen: true }],
      }),
      getWindowState: async () => { throw new Error('unused') },
      getDesktopState: async () => ({ isError: false, text: '', rawJson: '{}', images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }] }),
      callTool: async () => { throw new Error('unused') },
      shutdown: async () => {},
    }),
    undefined,
    true,
    undefined,
    async hwnd => { scannedHwnds.push(hwnd); return { complete: false, passwordRegions: [], reason: 'privacy-scan-unavailable', diagnostic: 'Empty privacy tree' } },
    clipboard,
  )
  t.after(() => runtime.pause(true))

  const state = await runtime.enable()
  const listed = await runtime.listWindows()
  assert.equal(listed.length, 0)
  const desktopFrame = await runtime.capture('desktop')
  assert.equal(desktopFrame.privacy?.status, 'clear')
  assert.deepEqual(scannedHwnds, [])

  const clip = await runtime.clipboard({ op: 'read', operationId: randomUUID(), expectedEpoch: state.epoch })
  assert.equal(clip.outcome, 'ok')
  assert.equal(clip.text, 'clean-clip')
  assert.equal(clipReadCount, 1)
})

test('P1: privacy scan failure records redacted window diagnostic on desktop capture and clipboard read without leaking usernames or private titles', async t => {
  const png = await makePng(800, 600)
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 150000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b1', image: 'mystery.exe', imagePath: 'C:\\Users\\AliceSecret\\mystery.exe' }),
      window: () => ({ x: 0, y: 0, width: 420, height: 300, foreground: '200' }),
      windowShellInfo: () => ({ shellDesktop: false, className: 'MysterySurfaceWnd', hasOwner: false, enabled: true }),
      enumVisibleTopLevel: () => [
        { windowId: 200n, pid: 888, title: 'SuperSecretTitle C:\\Users\\AliceSecret\\vault', bounds: { x: 10, y: 10, width: 420, height: 300 }, zOrder: 0, hasOwner: false, isToolWindow: false, enabled: true },
      ],
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({ windows: [] }),
      getWindowState: async () => { throw new Error('unused') },
      getDesktopState: async () => ({ isError: false, text: '', rawJson: '{}', images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }] }),
      callTool: async () => { throw new Error('unused') },
      shutdown: async () => {},
    }),
    undefined,
    true,
    undefined,
    async () => ({
      complete: false,
      passwordRegions: [],
      reason: 'privacy-scan-unavailable',
      diagnostic: 'Empty privacy tree at C:\\Users\\AliceSecret\\app token=topsecret',
    }),
    { readText: async () => { throw new Error('must not touch clipboard') }, writeText: async () => {} },
  )
  t.after(() => runtime.pause(true))

  const state = await runtime.enable()
  const frame = await runtime.capture('desktop')
  assert.equal(frame.privacy?.status, 'blocked')
  assert.equal(frame.privacy?.reason, 'privacy-scan-unavailable')
  assert.match(frame.notice ?? '', /hwnd=200.*pid=888.*app=mystery\.exe.*class=MysterySurfaceWnd.*Empty privacy tree/)
  assert.equal((frame.notice ?? '').includes('AliceSecret'), false)
  assert.equal((frame.notice ?? '').includes('topsecret'), false)
  assert.equal((frame.notice ?? '').includes('SuperSecretTitle'), false)

  const clip = await runtime.clipboard({ op: 'read', operationId: randomUUID(), expectedEpoch: state.epoch })
  assert.equal(clip.outcome, 'refused')
  assert.equal(clip.reason, 'privacy-scan-unavailable')
  assert.match(clip.message, /hwnd=200.*pid=888.*class=MysterySurfaceWnd/)
  assert.equal(clip.message.includes('AliceSecret'), false)
  assert.equal(clip.message.includes('topsecret'), false)
})

// ============================================================================
// P1: ApplicationLifecycle early-exit detection vs launcher handoff
// ============================================================================

test('P1: ApplicationLifecycle detects launched process early exit without waiting full 20s timeout and honors clearConflict', async () => {
  const connectionId = randomUUID()
  const state: DesktopRuntimeState = {
    backend: 'windows-child-session', isolated: true, connectionId, parentSessionId: 1, childSessionId: 7,
    status: 'observing', epoch: 1, window: null, foregroundAllowed: false, inputMode: 'ask-each-action',
    lastResult: 'ready', capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
  }
  let launches = 0
  const native = {
    status: async () => structuredClone(state),
    enable: async () => structuredClone(state),
    windows: async (): Promise<DesktopWindow[]> => [],
    launch: async (path: string, operationId: string) => {
      launches++
      return { path, operationId, pid: 43210, outcome: 'started' as const, message: 'created' }
    },
    select: async () => { throw new Error('unused') },
    capture: async () => { throw new Error('unused') },
    control: async () => structuredClone(state),
  }
  const lifecycle = new ApplicationLifecycle(
    native,
    async () => ({ path: 'C:\\Program Files\\Chrome\\chrome.exe', adapter: 'generic' }),
    20000,
    () => false,
    40,
  )
  const started = Date.now()
  const res = await lifecycle.open({ path: 'C:\\Program Files\\Chrome\\chrome.exe', operationId: randomUUID() }, async () => {}, AbortSignal.timeout(5000))
  const elapsed = Date.now() - started

  assert.equal(res.status, 'timed_out')
  assert.equal(res.pid, 43210)
  assert.equal(res.reused, false)
  assert.ok(elapsed < 3000, `expected early exit well below 20s waitMs, took ${elapsed}ms`)
  assert.match(res.message, /提前退出/)
  assert.equal(launches, 1)

  // Subsequent call without clearConflict must NOT blindly relaunch
  const blocked = await lifecycle.open({ path: 'C:\\Program Files\\Chrome\\chrome.exe', operationId: randomUUID() }, async () => {}, AbortSignal.timeout(5000))
  assert.equal(blocked.status, 'timed_out')
  assert.equal(launches, 1)

  // Explicit clearConflict=true allows retry
  const retried = await lifecycle.open({ path: 'C:\\Program Files\\Chrome\\chrome.exe', operationId: randomUUID(), clearConflict: true }, async () => {}, AbortSignal.timeout(5000))
  assert.equal(retried.status, 'timed_out')
  assert.equal(launches, 2)

  // Sanity check defaultProcessAlive for current process and invalid PID
  assert.equal(defaultProcessAlive(process.pid), true)
  assert.equal(defaultProcessAlive(0), undefined)
})

test('P1: ApplicationLifecycle tolerates launcher handoff where stub PID exits before child PID window appears within grace period', async () => {
  const connectionId = randomUUID()
  let state: DesktopRuntimeState = {
    backend: 'windows-child-session', isolated: true, connectionId, parentSessionId: 1, childSessionId: 7,
    status: 'observing', epoch: 1, window: null, foregroundAllowed: false, inputMode: 'ask-each-action',
    lastResult: 'ready', capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
  }
  const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: 'white' } })
    .composite([{ input: Buffer.from('<svg width="40" height="40"><rect width="20" height="40" fill="black"/></svg>') }])
    .jpeg().toBuffer()
  const childWin: DesktopWindow = {
    id: randomUUID(), pid: 9900, app: 'chrome.exe', imagePath: 'C:\\Program Files\\Chrome\\chrome.exe',
    windowClass: 'Chrome_WidgetWin_1', responsive: true, title: 'New Tab - Chrome', x: 0, y: 0, width: 1200, height: 800,
  }
  let windowPolls = 0
  const native = {
    status: async () => structuredClone(state),
    enable: async () => structuredClone(state),
    windows: async () => {
      windowPolls++
      // Poll 1 is discover; poll 2 sees no window while stub PID 43210 already exited; poll 3+ sees child PID 9900 window!
      return windowPolls >= 3 ? [structuredClone(childWin)] : []
    },
    launch: async (path: string, operationId: string) => ({ path, operationId, pid: 43210, outcome: 'started' as const, message: 'created' }),
    select: async (id: string) => {
      assert.equal(id, childWin.id)
      state = { ...state, status: 'enabled', epoch: state.epoch + 1, window: childWin }
      return structuredClone(state)
    },
    capture: async (): Promise<DesktopFrame> => ({
      id: randomUUID(), windowId: childWin.id, epoch: state.epoch, capturedAt: Date.now(), width: 40, height: 40,
      mimeType: 'image/jpeg', data: bytes.toString('base64'), source: 'window', tree: 'Edit "Address"; Button "Back"',
      visualContent: true, accessibility: { status: 'available', scope: 'window', treeTruncated: false, guidance: 'ok' },
    }),
    control: async () => structuredClone(state),
  }
  const lifecycle = new ApplicationLifecycle(
    native,
    async () => ({ path: childWin.imagePath!, adapter: 'generic' }),
    10000,
    () => false,
    1200,
  )
  const res = await lifecycle.open({ path: childWin.imagePath!, operationId: randomUUID() }, async () => {}, AbortSignal.timeout(5000))
  assert.equal(res.status, 'ready')
  assert.equal(res.pid, 9900)
  assert.equal(res.window?.id, childWin.id)
})

// ============================================================================
// P2: F11 trailing WM_KEYUP geometry-change exemption & DriverError.*.inner formatting
// ============================================================================

test('P2: F11 fullscreen geometry change on WM_KEYDOWN still delivers trailing WM_KEYUP without throwing unknown; foreign identity mutation still throws', () => {
  const root = 0x100n
  const pid = 555
  let bounds: [number, number, number, number] = [100, 100, 1300, 900]
  let currentPid = pid
  let currentSession = 2
  const sent: Array<[bigint, number, bigint]> = []

  const port: BackgroundInputPort = {
    withPerMonitorV2: op => op(),
    sessionOf: () => currentSession,
    window: hwnd => hwnd === root
      ? { pid: currentPid, thread: 10, root, rootOwner: root, owner: 0n, enabled: true, bounds }
      : undefined,
    focus: () => root,
    clientPoint: (_h, p) => ({ x: p.x - bounds[0], y: p.y - bounds[1], width: bounds[2] - bounds[0], height: bounds[3] - bounds[1] }),
    childAt: h => h,
    hitTest: () => 1,
    scanCode: () => 0x57,
    withControlState: (_t, op) => op(),
    withModifierState: (_t, _m, op) => op(),
    send(hwnd, msg, wParam) {
      sent.push([hwnd, msg, wParam])
      // Simulate F11 entering fullscreen synchronously on WM_KEYDOWN!
      if (msg === 0x100 && wParam === 0x7an) {
        bounds = [0, 0, 1920, 1080]
      }
      // Simulate Ctrl+Shift+A resizing window synchronously on main keydown!
      if (msg === 0x100 && wParam === 0x41n) {
        bounds = [50, 50, 1600, 1000]
      }
      return 'delivered'
    },
  }
  const input = new WindowsBackgroundInput(port, 'family')

  // 1. F11 toggles fullscreen on WM_KEYDOWN -> WM_KEYUP is STILL sent and does NOT throw!
  input.key(root.toString(), pid, 'f11', [])
  assert.deepEqual(sent, [
    [root, 0x100, 0x7an],
    [root, 0x101, 0x7an],
  ])

  // 2. Modifier combo (Ctrl+Shift+A) changing bounds on main keydown releases A, Shift, AND Ctrl cleanly!
  sent.length = 0
  input.key(root.toString(), pid, 'a', ['ctrl', 'shift'])
  assert.deepEqual(sent.map(([, msg, vk]) => [msg, Number(vk)]), [
    [0x100, 0x11], [0x100, 0x10], [0x100, 0x41],
    [0x101, 0x41], [0x101, 0x10], [0x101, 0x11],
  ])

  // 3. Identity hijack (PID change mid-key) MUST still throw and skip WM_KEYUP!
  sent.length = 0
  const origSend = port.send
  port.send = (hwnd, msg, wParam, lParam, timeout) => {
    const r = origSend(hwnd, msg, wParam, lParam, timeout)
    if (msg === 0x100) currentPid = 9999
    return r
  }
  assert.throws(() => input.key(root.toString(), pid, 'enter', []), /身份变化/)
  assert.equal(sent.length, 1, 'must NOT deliver WM_KEYUP after PID changed')

  // 4. Session change mid-key MUST still throw and skip WM_KEYUP!
  currentPid = pid
  sent.length = 0
  port.send = (hwnd, msg, wParam, lParam, timeout) => {
    const r = origSend(hwnd, msg, wParam, lParam, timeout)
    if (msg === 0x100) currentSession = 99
    return r
  }
  assert.throws(() => input.key(root.toString(), pid, 'enter', []), /子会话变化/)
  assert.equal(sent.length, 1)
})

test('P2: formatNativeError expands real @trycua/cua-driver DriverError.*.inner fields with redaction and preserves details in NativeRuntime', async t => {
  const toolErr = new DriverError.Tool({
    tool: 'type_text',
    message: 'Background blocked for C:\\Users\\Alice\\chrome.exe token=secret123',
    errorCode: 'background_unavailable',
  })
  assert.equal(toolErr.message, 'DriverError.Tool')
  const extracted = extractDriverErrorInner(toolErr)
  assert.deepEqual(extracted, {
    tag: 'Tool',
    tool: 'type_text',
    errorCode: 'background_unavailable',
    message: 'Background blocked for C:\\Users\\Alice\\chrome.exe token=secret123',
  })
  const formatted = formatNativeError(toolErr, '执行器失败', 'mask')
  assert.match(formatted, /DriverError\.Tool/)
  assert.match(formatted, /tool=type_text/)
  assert.match(formatted, /errorCode=background_unavailable/)
  assert.match(formatted, /C:\\Users\\\[redacted\]\\chrome\.exe/)
  assert.match(formatted, /token=\[redacted\]/)
  assert.equal(formatted.includes('Alice'), false)
  assert.equal(formatted.includes('secret123'), false)

  const workerErr = new DriverError.Worker({ reason: 'worker crashed at C:\\Users\\Bob\\bin' })
  const formattedWorker = formatNativeError(workerErr, '执行器失败', 'mask')
  assert.match(formattedWorker, /DriverError\.Worker/)
  assert.match(formattedWorker, /worker crashed at C:\\Users\\\[redacted\]\\bin/)

  const invalidArgsErr = new DriverError.InvalidArguments({ tool: 'set_value', reason: 'snapshot_id required' })
  assert.match(formatNativeError(invalidArgsErr, '执行器失败', 'mask'), /tool=set_value; snapshot_id required/)

  // Verify NativeRuntime surfaces expanded DriverError.Tool in BOTH action error AND post-action screenshot error!
  const png = await makePng(800, 600)
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  let getStateCount = 0
  let throwOnClick = false
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 150000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b1', image: 'app.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'AppWnd', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: 100n, pid: 100, title: 'App', appName: 'app.exe', bounds: rect, isOnScreen: true }],
      }),
      getWindowState: async () => {
        getStateCount++
        if (getStateCount === 2) {
          throw new DriverError.Tool({ tool: 'get_window_state', message: 'DWM frame unavailable', errorCode: 'capture_failed' })
        }
        return {
          pid: 100, windowId: 100n, screenshotFrameValid: true, windowBounds: rect,
          images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        }
      },
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async () => {
        if (throwOnClick) {
          throw new DriverError.Tool({ tool: 'click', message: 'Target rejected C:\\Users\\Alice\\a', errorCode: 'uipi_blocked' })
        }
        return { isError: false, text: 'ok', rawJson: '{}', images: [] }
      },
      shutdown: async () => {},
    }),
    undefined,
    true,
    undefined,
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)

  // Post-action screenshot throws DriverError.Tool -> message includes expanded inner details
  const f1 = await runtime.capture()
  const r1 = await runtime.execute({
    operationId: randomUUID(), frameId: f1.id, epoch: f1.epoch, delivery: 'background',
    action: { type: 'click', x: 50, y: 50, button: 'left', count: 1 },
  })
  assert.equal(r1.outcome, 'delivered')
  assert.match(r1.message, /tool=get_window_state/)
  assert.match(r1.message, /errorCode=capture_failed/)
  assert.match(r1.message, /DWM frame unavailable/)

  // Action dispatch throws DriverError.Tool -> unknown receipt includes expanded inner details (redacted)
  const f2 = await runtime.capture()
  throwOnClick = true
  const r2 = await runtime.execute({
    operationId: randomUUID(), frameId: f2.id, epoch: f2.epoch, delivery: 'background',
    action: { type: 'click', x: 50, y: 50, button: 'left', count: 1 },
  })
  assert.equal(r2.outcome, 'unknown')
  assert.match(r2.message, /tool=click/)
  assert.match(r2.message, /errorCode=uipi_blocked/)
  assert.match(r2.message, /C:\\Users\\\[redacted\]\\a/)
  assert.equal(r2.message.includes('Alice'), false)
})

test('P0 edge cases: Chromium Omnibox set_value fallback, post-mutation stale readback VD-01 guard, Slider exclusion, DriverError pre-mutation fallback, and NUL rejection', async t => {
  const png = await makePng(800, 600)
  const rect = { x: 0, y: 0, width: 800, height: 600, foreground: '100' }
  const sdkCalls: Array<{ tool: string; args: Record<string, unknown> }> = []
  let mode: 'set-value-ok' | 'stale-readback' | 'throw-unsupported' = 'set-value-ok'
  let wmCharCalls = 0

  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 800, imageBytes: 150000 },
    {
      assertInteractive() {},
      process: () => ({ birth: 'b-edge', image: 'msedge.exe' }),
      window: () => rect,
      windowShellInfo: () => ({ shellDesktop: false, className: 'Chrome_WidgetWin_1', hasOwner: false, enabled: true }),
      rawTopLevelCount: () => 1,
      acquireLease: () => () => {},
      movePointer() {},
    },
    () => ({
      listWindows: async () => ({
        windows: [{ windowId: 100n, pid: 500, title: 'Edge', appName: 'msedge.exe', bounds: rect, isOnScreen: true }],
      }),
      getWindowState: async () => ({
        pid: 500, windowId: 100n, snapshotId: 's11223344', screenshotFrameValid: true, windowBounds: rect,
        images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        treeMarkdown: '[id=11] Edit "Address"\n[id=12] Slider "Volume"',
        elements: [
          {
            elementIndex: 11n, elementToken: 'tok-omni', role: 'Edit', depth: 2,
            label: 'Address', enabled: true, inWebContent: false, actions: ['set_value'],
            frame: { x: 100, y: 40, w: 500, h: 32 },
          },
          {
            elementIndex: 12n, elementToken: 'tok-slider', role: 'Slider', depth: 2,
            label: 'Volume', enabled: true, inWebContent: false, actions: ['set_value'],
            frame: { x: 100, y: 300, w: 200, h: 32 },
          },
        ],
      }),
      getDesktopState: async () => { throw new Error('unused') },
      callTool: async (tool, json) => {
        const args = JSON.parse(json)
        sdkCalls.push({ tool, args })
        if (mode === 'set-value-ok') {
          if (tool === 'type_text') {
            return { isError: true, errorCode: 'background_unavailable', text: 'Background delivery is not available for Chrome_WidgetWin_1', rawJson: '{}', images: [] }
          }
          assert.equal(tool, 'set_value')
          return { isError: false, text: 'Set AXValue ok', rawJson: '{}', images: [], action: { effect: ActionEffect.Confirmed, route: 0 } }
        }
        if (mode === 'stale-readback') {
          return {
            isError: true,
            text: 'SetValue succeeded but read-back is stale',
            rawJson: '{}',
            images: [],
            action: { effect: ActionEffect.Unverifiable, route: 0 },
          }
        }
        throw new DriverError.Tool({ tool, message: 'element does not implement ValuePattern', errorCode: 'unsupported_pattern' })
      },
      shutdown: async () => {},
    }),
    undefined,
    true,
    {
      key() {},
      doubleClick() {},
      typeText: () => { wmCharCalls++; return mode === 'throw-unsupported' },
    },
    async () => ({ complete: true, passwordRegions: [] }),
  )
  t.after(() => runtime.pause(true))

  await runtime.enable()
  const [win] = await runtime.listWindows()
  await runtime.select(win.id, false)

  // 1. type_text(element_token) returns background_unavailable -> falls back to set_value(element_token, value) with NO delivery_mode and NO x/y!
  const f1 = await runtime.capture()
  const r1 = await runtime.execute({
    operationId: randomUUID(), frameId: f1.id, epoch: f1.epoch, delivery: 'background',
    action: { type: 'type', x: 250, y: 55, text: 'https://edge.test' },
  })
  assert.equal(r1.outcome, 'delivered')
  assert.equal(sdkCalls.length, 2)
  assert.equal(sdkCalls[0].tool, 'type_text')
  assert.equal(sdkCalls[0].args.x, undefined)
  assert.equal(sdkCalls[1].tool, 'set_value')
  assert.equal(sdkCalls[1].args.element_token, 'tok-omni')
  assert.equal(sdkCalls[1].args.value, 'https://edge.test')
  assert.equal(sdkCalls[1].args.delivery_mode, undefined)
  assert.equal(sdkCalls[1].args.x, undefined)

  // 2. NUL byte in text is refused pre-dispatch with frameReusable=true even when replaceText is absent
  sdkCalls.length = 0
  const f2 = await runtime.capture()
  const rNul = await runtime.execute({
    operationId: randomUUID(), frameId: f2.id, epoch: f2.epoch, delivery: 'background',
    action: { type: 'type', x: 250, y: 55, text: 'abc\0def' },
  })
  assert.equal(rNul.outcome, 'refused')
  assert.equal(rNul.frameReusable, true)
  assert.equal(sdkCalls.length, 0)

  // 3. Slider with actions:['set_value'] is NOT matched as text input -> refused pre-dispatch with 0 SDK calls
  const rSlider = await runtime.execute({
    operationId: randomUUID(), frameId: f2.id, epoch: f2.epoch, delivery: 'background',
    action: { type: 'type', x: 150, y: 315, text: '50' },
  })
  assert.equal(rSlider.outcome, 'refused')
  assert.equal(rSlider.frameReusable, true)
  assert.equal(sdkCalls.length, 0)

  // 4. Post-mutation stale readback (ActionEffect.Unverifiable + text containing "stale") MUST stay outcome='unknown', frameReusable=false!
  mode = 'stale-readback'
  const rStale = await runtime.execute({
    operationId: randomUUID(), frameId: f2.id, epoch: f2.epoch, delivery: 'background',
    action: { type: 'type', x: 250, y: 55, text: 'mutated' },
  })
  assert.equal(rStale.outcome, 'unknown')
  assert.equal(rStale.frameReusable, false)

  // 5. DriverError.Tool(unsupported_pattern) on UIA falls through cleanly to WM_CHAR
  mode = 'throw-unsupported'
  sdkCalls.length = 0
  wmCharCalls = 0
  const f3 = await runtime.capture()
  const rFallback = await runtime.execute({
    operationId: randomUUID(), frameId: f3.id, epoch: f3.epoch, delivery: 'background',
    action: { type: 'type', x: 250, y: 55, text: 'typed' },
  })
  assert.equal(rFallback.outcome, 'delivered')
  assert.equal(sdkCalls.length, 1)
  assert.equal(wmCharCalls, 1)
})

test('P0 edge cases: WindowsBackgroundInput.typeText distinguishes char-0 access-denied refusal vs mid-stream unknown error', () => {
  const root = 0x200n
  const pid = 777
  let failAt = 0
  let failResult: 'access-denied' | 'unknown' = 'access-denied'
  let focusedHwnd = root
  let sendCount = 0

  const port: BackgroundInputPort = {
    withPerMonitorV2: op => op(),
    sessionOf: () => 2,
    window: () => ({ pid, thread: 12, root, rootOwner: root, owner: 0n, enabled: true, bounds: [0, 0, 600, 400] }),
    focus: () => focusedHwnd,
    windowClass: () => 'Chrome_WidgetWin_1',
    clientPoint: (_h, p) => ({ x: p.x, y: p.y, width: 600, height: 400 }),
    childAt: h => h,
    hitTest: () => 1,
    scanCode: () => 0,
    withControlState: (_t, op) => op(),
    send() {
      const idx = sendCount++
      if (idx === failAt) return failResult
      return 'delivered'
    },
  }
  const input = new WindowsBackgroundInput(port, 'family')

  // Char 0 access-denied -> BackgroundInputRefused (zero side effects)
  failAt = 0; failResult = 'access-denied'; sendCount = 0
  assert.throws(() => input.typeText(root.toString(), pid, { x: 100, y: 100 }, 'ab'), BackgroundInputRefused)

  // Char 1 unknown after char 0 delivered -> Error (NOT BackgroundInputRefused -> frameReusable=false)
  failAt = 1; failResult = 'unknown'; sendCount = 0
  assert.throws(
    () => input.typeText(root.toString(), pid, { x: 100, y: 100 }, 'ab'),
    err => err instanceof Error && !(err instanceof BackgroundInputRefused),
  )

  // Focus lost after char 0 -> Error (NOT BackgroundInputRefused)
  failAt = -1; sendCount = 0; focusedHwnd = root
  port.send = () => { sendCount++; focusedHwnd = 0n; return 'delivered' }
  assert.throws(
    () => input.typeText(root.toString(), pid, { x: 100, y: 100 }, 'ab'),
    err => err instanceof Error && !(err instanceof BackgroundInputRefused) && /焦点已变化/.test(err.message),
  )
})

test('P1 edge case: ApplicationLifecycle does NOT prematurely report early exit when process stays alive (e.g., EPERM)', async () => {
  const connectionId = randomUUID()
  const state: DesktopRuntimeState = {
    backend: 'windows-child-session', isolated: true, connectionId, parentSessionId: 1, childSessionId: 7,
    status: 'observing', epoch: 1, window: null, foregroundAllowed: false, inputMode: 'ask-each-action',
    lastResult: 'ready', capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: true, autonomousTask: false },
  }
  const native = {
    status: async () => structuredClone(state),
    enable: async () => structuredClone(state),
    windows: async (): Promise<DesktopWindow[]> => [],
    launch: async (path: string, operationId: string) => ({ path, operationId, pid: 54321, outcome: 'started' as const, message: 'created' }),
    select: async () => { throw new Error('unused') },
    capture: async () => { throw new Error('unused') },
    control: async () => structuredClone(state),
  }
  const lifecycle = new ApplicationLifecycle(
    native,
    async () => ({ path: 'C:\\Program Files\\Slow\\slow.exe', adapter: 'generic' }),
    450,
    () => true,
    30,
  )
  const started = Date.now()
  const res = await lifecycle.open({ path: 'C:\\Program Files\\Slow\\slow.exe', operationId: randomUUID() }, async () => {}, AbortSignal.timeout(5000))
  const elapsed = Date.now() - started

  assert.equal(res.status, 'timed_out')
  assert.ok(elapsed >= 350, `expected normal waitMs timeout, got ${elapsed}ms`)
  assert.equal(/提前退出/.test(res.message), false, 'alive process must not be diagnosed as early-exited')
})

test('Live Win32 FFI: WindowsIdentity DWMWA_CLOAKED and WindowsBackgroundInput.typeText WM_CHAR work on real fixture window', { skip: !hasInteractiveWindowsDesktop }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rc8-fixture-'))
  const exePath = join(dir, 'dsh-desktop-fixture.exe')
  const statePath = join(dir, 'fixture-state.json')
  await copyFile(resolve('tests/fixtures/dsh-desktop-fixture.exe'), exePath)
  const env: NodeJS.ProcessEnv = { ...process.env, DSH_VD_FIXTURE_MODE: 'multi-window' }
  const child = spawn(exePath, [], { cwd: dir, env, stdio: 'ignore' })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null) child.kill()
    await closed
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })

  const waitState = async <T extends { pid: number; mainHwnd: number; secondWindowOpen: boolean; childPanelInputX: number; childPanelInputY: number; childPanelText: string }>(
    pred: (s: T) => boolean,
  ): Promise<T> => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      try {
        const s = JSON.parse(await readFile(statePath, 'utf8')) as T
        if (pred(s)) return s
      } catch {}
      await new Promise(r => setTimeout(r, 40))
    }
    throw new Error('fixture state timeout')
  }

  const state = await waitState(s => s.mainHwnd > 0 && s.secondWindowOpen && s.childPanelInputX > 0)
  const mainId = String(state.mainHwnd)
  const identity = new WindowsIdentity()
  const shellInfo = identity.windowShellInfo(mainId, state.pid)
  assert.equal(Boolean(shellInfo.cloaked), false)
  const visible = identity.enumVisibleTopLevel()
  assert.ok(visible.some(w => w.windowId === BigInt(mainId)), 'visible fixture window must not be filtered by DWMWA_CLOAKED')

  const input = new WindowsBackgroundInput(undefined, 'family')
  // Activate main window so GetGUIThreadInfo has focus (matching tests/window-family.test.ts), then click childPanel edit and send Unicode WM_CHAR
  identity.activateWindow(mainId, state.pid)
  input.click(mainId, state.pid, state.childPanelInputX, state.childPanelInputY, 'left', 1)
  const sent = input.typeText(mainId, state.pid, { x: state.childPanelInputX, y: state.childPanelInputY }, 'Hi中文!')
  assert.equal(sent, true)
  const after = await waitState(s => s.childPanelText.includes('Hi中文!'))
  assert.ok(after.childPanelText.includes('Hi中文!'))
})
