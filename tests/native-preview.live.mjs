// Opt-in live Windows verification for Stage 1 (real preview visibility content check,
// multi-method host capture, 3-state child-session rendering probe, and host restart session-lost).
// Compiles tests/fixtures/DesktopFixture.cs into an isolated artifacts directory and refuses to touch
// any pre-existing Windows child session or user process.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import ComputerUseRegistry from '@deepseek-ai/dsh-computer-use'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { CuaDriver } from '@trycua/cua-driver'
import koffi from 'koffi'
import sharp from 'sharp'
import * as plugin from '../lib/index.js'
import {
  compareGrayscaleSimilarity,
  evaluatePreviewVisibility,
  measureGrayscaleStats,
} from '../scripts/preview-visibility-eval.mjs'

if (process.argv[2] !== '--run-owned-test') {
  throw new Error('Pass --run-owned-test explicitly')
}
if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Windows x64 is required for live native preview verification')
}

const outDir = resolve(process.argv[3] ?? 'evidence/stage1/live-run')
const fixtureDir = resolve('artifacts/live-preview-fixture')
const fixtureExe = join(fixtureDir, 'dsh-desktop-fixture.exe')
const fixtureStateFile = join(fixtureDir, 'fixture-state.json')
const localAppDataSandbox = resolve('artifacts/live-preview-localappdata')

// Independent Win32 inspection bindings (separate from src/windows-preview.ts)
const wts = koffi.load('wtsapi32.dll')
const user = koffi.load('user32.dll')
const dwm = koffi.load('dwmapi.dll')
const kernel = koffi.load('kernel32.dll')
const WTSGetChildSessionId = wts.func('int __stdcall WTSGetChildSessionId(_Out_ uint32_t* session)')
const GetForegroundWindow = user.func('uintptr_t __stdcall GetForegroundWindow()')
const GetWindowThreadProcessId = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t* pid)')
const GetWindowTextW = user.func('int __stdcall GetWindowTextW(uintptr_t hwnd, _Out_ uint8_t* buf, int maxCount)')
const IsWindowVisible = user.func('int __stdcall IsWindowVisible(uintptr_t hwnd)')
const IsIconic = user.func('int __stdcall IsIconic(uintptr_t hwnd)')
const IsWindowEnabled = user.func('int __stdcall IsWindowEnabled(uintptr_t hwnd)')
const GetWindowRect = user.func('int __stdcall GetWindowRect(uintptr_t hwnd, _Out_ int32_t* rect)')
const GetClientRect = user.func('int __stdcall GetClientRect(uintptr_t hwnd, _Out_ int32_t* rect)')
const ClientToScreen = user.func('int __stdcall ClientToScreen(uintptr_t hwnd, _Inout_ int32_t* point)')
const SetThreadDpiAwarenessContext = user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)')
const GetDpiForSystem = user.func('uint32_t __stdcall GetDpiForSystem()')
const GetSystemMetrics = user.func('int __stdcall GetSystemMetrics(int index)')
const DwmGetWindowAttribute = dwm.func('int32_t __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32_t attr, _Out_ uint32_t* val, uint32_t size)')
const ShowWindow = user.func('int __stdcall ShowWindow(uintptr_t hwnd, int cmd)')
const PostMessageW = user.func('int __stdcall PostMessageW(uintptr_t hwnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)')
const enumProto = koffi.proto('__stdcall', 'int', ['uintptr_t', 'intptr_t'])
const EnumWindows = user.func('__stdcall', 'EnumWindows', 'int', [koffi.pointer(enumProto), 'intptr_t'])
const EnumChildWindows = user.func('__stdcall', 'EnumChildWindows', 'int', ['uintptr_t', koffi.pointer(enumProto), 'intptr_t'])
const GetClassNameW = user.func('int __stdcall GetClassNameW(uintptr_t hwnd, _Out_ uint8_t* buf, int maxCount)')
const GetThreadDesktop = user.func('void* __stdcall GetThreadDesktop(uint32_t tid)')
const GetCurrentThreadId = kernel.func('uint32_t __stdcall GetCurrentThreadId()')
const GetUserObjectInformationW = user.func('int __stdcall GetUserObjectInformationW(void* o, int i, _Out_ uint8_t* v, uint32_t l, _Out_ uint32_t* n)')

function currentDesktopName() {
  const b = Buffer.alloc(256)
  GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, b, 256, [0])
  return b.toString('utf16le').split('\0')[0]
}

function currentChildSessionId() {
  const id = [0]
  return WTSGetChildSessionId(id) && id[0] !== 0xffffffff ? id[0] : null
}

function queryWindowsEnvironment() {
  const saved = SetThreadDpiAwarenessContext(-4n)
  const systemDpi = GetDpiForSystem()
  const virtualScreen = {
    x: GetSystemMetrics(76),
    y: GetSystemMetrics(77),
    width: GetSystemMetrics(78),
    height: GetSystemMetrics(79),
  }
  const monitorCount = GetSystemMetrics(80)
  if (saved) SetThreadDpiAwarenessContext(saved)

  let windowsVersion = { release: os.release() }
  let isElevated = null
  let rdpMinimizedSetting = null
  try {
    const raw = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `$cv = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'; $elev = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); [ordered]@{ productName=$cv.ProductName; editionId=$cv.EditionID; displayVersion=$cv.DisplayVersion; build=$cv.CurrentBuildNumber; ubr=$cv.UBR; isElevated=$elev } | ConvertTo-Json -Compress`,
    ], { encoding: 'utf8', windowsHide: true }).trim()
    const parsed = JSON.parse(raw)
    isElevated = Boolean(parsed.isElevated)
    delete parsed.isElevated
    windowsVersion = { ...windowsVersion, ...parsed }
  } catch {}
  try {
    const raw = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', resolve('scripts/Set-MinimizedRdpCompatibility.ps1'), '-Mode', 'Status',
    ], { encoding: 'utf8', windowsHide: true }).trim()
    rdpMinimizedSetting = JSON.parse(raw)
  } catch {}

  const desktopName = currentDesktopName()
  const isRealUserDesktop = desktopName.toLowerCase() === 'default'
  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    windowsVersion,
    isElevated,
    systemDpi,
    dpiScalePercent: Math.round((systemDpi / 96) * 100),
    monitorCount,
    virtualScreen,
    hostDesktopName: desktopName,
    isRealUserDesktop,
    isSandboxedDesktop: !isRealUserDesktop,
    rdpMinimizedSetting,
  }
}

function readWindowText(hwnd) {
  const buf = Buffer.alloc(512)
  const len = GetWindowTextW(hwnd, buf, 256)
  return len > 0 ? buf.toString('utf16le', 0, len * 2) : ''
}

function readClassName(hwnd) {
  const buf = Buffer.alloc(512)
  const len = GetClassNameW(hwnd, buf, 256)
  return len > 0 ? buf.toString('utf16le', 0, len * 2) : ''
}

function independentInspect(expectedHwnd) {
  let found = null
  const saved = SetThreadDpiAwarenessContext(-4n)
  try {
    EnumWindows((hwnd) => {
      if (String(hwnd) !== expectedHwnd) return 1
      const pid = [0]
      GetWindowThreadProcessId(hwnd, pid)
      const cloaked = [0]
      const dwmHr = DwmGetWindowAttribute(hwnd, 14, cloaked, 4)
      const rect = [0, 0, 0, 0]
      const gotRect = Boolean(GetWindowRect(hwnd, rect))
      const crect = [0, 0, 0, 0]
      const origin = [0, 0]
      const gotClient = Boolean(GetClientRect(hwnd, crect) && ClientToScreen(hwnd, origin))
      const children = []
      EnumChildWindows(hwnd, (child) => {
        const cr = [0, 0, 0, 0]
        GetWindowRect(child, cr)
        children.push({
          hwnd: String(child),
          className: readClassName(child),
          enabled: Boolean(IsWindowEnabled(child)),
          visible: Boolean(IsWindowVisible(child)),
          rect: { x: cr[0], y: cr[1], width: cr[2] - cr[0], height: cr[3] - cr[1] },
        })
        return 1
      }, 0)
      const outer = gotRect ? { x: rect[0], y: rect[1], width: rect[2] - rect[0], height: rect[3] - rect[1] } : null
      const client = gotClient
        ? { x: origin[0], y: origin[1], width: crect[2] - crect[0], height: crect[3] - crect[1] }
        : null
      const clientInset = outer && client
        ? {
            left: Math.max(0, client.x - outer.x),
            top: Math.max(0, client.y - outer.y),
            right: Math.max(0, (outer.x + outer.width) - (client.x + client.width)),
            bottom: Math.max(0, (outer.y + outer.height) - (client.y + client.height)),
          }
        : undefined
      found = {
        hwnd: String(hwnd),
        pid: pid[0],
        title: readWindowText(hwnd),
        visible: Boolean(IsWindowVisible(hwnd)),
        iconic: Boolean(IsIconic(hwnd)),
        enabled: Boolean(IsWindowEnabled(hwnd)),
        dwmHr,
        cloaked: cloaked[0],
        rect: outer,
        clientRect: client,
        clientInset,
        children,
      }
      return 0
    }, 0)
  } finally {
    if (saved) SetThreadDpiAwarenessContext(saved)
  }
  return found
}

function captureViaPowerShell(mode, hwndStr, rect, pngPath) {
  const escapedPng = pngPath.replace(/'/g, "''")
  const script = mode === 'print-window-full'
    ? `
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class CapUtil {
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
}
"@
[CapUtil]::SetThreadDpiAwarenessContext([IntPtr](-4)) | Out-Null
$bmp = New-Object System.Drawing.Bitmap(${rect.width}, ${rect.height}, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
try {
  $ok = [CapUtil]::PrintWindow([IntPtr]([Int64]${hwndStr}), $hdc, 2)
  if (-not $ok) { throw 'PrintWindow(PW_RENDERFULLCONTENT) returned false' }
} finally {
  $g.ReleaseHdc($hdc)
  $g.Dispose()
}
$bmp.Save('${escapedPng}', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
`
    : `
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class CapUtil {
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
}
"@
[CapUtil]::SetThreadDpiAwarenessContext([IntPtr](-4)) | Out-Null
$bmp = New-Object System.Drawing.Bitmap(${rect.width}, ${rect.height}, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
try {
  $g.CopyFromScreen(${rect.x}, ${rect.y}, 0, 0, (New-Object System.Drawing.Size(${rect.width}, ${rect.height})), [System.Drawing.CopyPixelOperation]::SourceCopy)
} finally {
  $g.Dispose()
}
$bmp.Save('${escapedPng}', [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
`
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/**
 * Capture the visible host preview window using multiple independent methods and evaluate
 * each capture with strict content-variance + similarity checks against the child screenshot.
 */
async function captureAndEvaluateHostPreview({
  driver,
  hwndStr,
  inspected,
  childImageBuffer,
  childRegionOnDesktop,
  childDesktopSize,
  hostDesktopName,
  prefix,
}) {
  const results = {}
  const outer = inspected.rect
  const exactInset = inspected.clientInset

  // Method 1: CuaDriver getWindowState
  try {
    const file = join(outDir, `${prefix}-cua-window.png`)
    const list = (await driver.listWindows({})).windows ?? []
    const win = list.find(w => String(w.windowId) === hwndStr)
    if (!win) throw new Error(`CuaDriver listWindows did not contain HWND ${hwndStr}`)
    const state = await driver.getWindowState({
      pid: win.pid,
      windowId: win.windowId,
      includeScreenshot: true,
      includeAccessibilityTree: false,
      maxDimension: 4096,
    })
    if (!state.images?.[0]?.dataBase64) throw new Error('CuaDriver getWindowState returned no image')
    const buf = Buffer.from(state.images[0].dataBase64, 'base64')
    await writeFile(file, buf)
    // CuaDriver may return scaled bitmap dimensions; scale inset proportionally when available.
    const meta = await sharp(buf).metadata()
    const scaledInset = exactInset && outer.width > 0 && outer.height > 0 && meta.width && meta.height
      ? {
          left: Math.round(exactInset.left * (meta.width / outer.width)),
          top: Math.round(exactInset.top * (meta.height / outer.height)),
          right: Math.round(exactInset.right * (meta.width / outer.width)),
          bottom: Math.round(exactInset.bottom * (meta.height / outer.height)),
        }
      : undefined
    const evaluation = await evaluatePreviewVisibility({
      hostImage: buf,
      childImage: childImageBuffer,
      hostClientInset: scaledInset,
      childRegionOnDesktop,
      childDesktopSize,
      hostDesktopName,
    })
    results.cuaWindow = { ok: true, file, ...evaluation }
  } catch (error) {
    results.cuaWindow = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  // Method 2: Win32 PrintWindow(PW_RENDERFULLCONTENT = 2)
  try {
    const file = join(outDir, `${prefix}-print-window.png`)
    captureViaPowerShell('print-window-full', hwndStr, outer, file)
    const buf = await readFile(file)
    const evaluation = await evaluatePreviewVisibility({
      hostImage: buf,
      childImage: childImageBuffer,
      hostClientInset: exactInset,
      childRegionOnDesktop,
      childDesktopSize,
      hostDesktopName,
    })
    results.printWindowFull = { ok: true, file, ...evaluation }
  } catch (error) {
    results.printWindowFull = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  // Method 3: Screen BitBlt (Graphics.CopyFromScreen cropped strictly to preview HWND bounds)
  try {
    const file = join(outDir, `${prefix}-screen-bitblt.png`)
    captureViaPowerShell('screen-bitblt', hwndStr, outer, file)
    const buf = await readFile(file)
    const evaluation = await evaluatePreviewVisibility({
      hostImage: buf,
      childImage: childImageBuffer,
      hostClientInset: exactInset,
      childRegionOnDesktop,
      childDesktopSize,
      hostDesktopName,
    })
    results.screenBitBlt = { ok: true, file, ...evaluation }
  } catch (error) {
    results.screenBitBlt = {
      ok: false,
      error: (error?.stderr ? String(error.stderr) : error instanceof Error ? error.message : String(error)).trim().slice(0, 400),
    }
  }

  // Method 4: CuaDriver getDesktopState (cropped strictly to preview HWND bounds)
  try {
    const file = join(outDir, `${prefix}-cua-desktop-crop.png`)
    const desk = await driver.getDesktopState({})
    if (desk.isError || !desk.images?.[0]?.dataBase64) {
      throw new Error('CuaDriver getDesktopState returned no image on this desktop')
    }
    const deskBuf = Buffer.from(desk.images[0].dataBase64, 'base64')
    const meta = await sharp(deskBuf).metadata()
    const vs = evidence.environment.virtualScreen
    const sx = (meta.width ?? vs.width) / vs.width
    const sy = (meta.height ?? vs.height) / vs.height
    const left = Math.max(0, Math.round((outer.x - vs.x) * sx))
    const top = Math.max(0, Math.round((outer.y - vs.y) * sy))
    const width = Math.max(2, Math.min((meta.width ?? 0) - left, Math.round(outer.width * sx)))
    const height = Math.max(2, Math.min((meta.height ?? 0) - top, Math.round(outer.height * sy)))
    const cropped = await sharp(deskBuf).extract({ left, top, width, height }).png().toBuffer()
    await writeFile(file, cropped)
    const scaledInset = exactInset
      ? {
          left: Math.round(exactInset.left * sx),
          top: Math.round(exactInset.top * sy),
          right: Math.round(exactInset.right * sx),
          bottom: Math.round(exactInset.bottom * sy),
        }
      : undefined
    const evaluation = await evaluatePreviewVisibility({
      hostImage: cropped,
      childImage: childImageBuffer,
      hostClientInset: scaledInset,
      childRegionOnDesktop,
      childDesktopSize,
      hostDesktopName,
    })
    results.cuaDesktopCrop = { ok: true, file, ...evaluation }
  } catch (error) {
    results.cuaDesktopCrop = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  const methods = Object.values(results)
  const anyContentPassed = methods.some(m => m.ok && m.visibleContentPassed)
  const anyRealDesktopPassed = methods.some(m => m.ok && m.realDesktopVerified)
  return { anyContentPassed, anyRealDesktopPassed, methods: results }
}

assert.equal(currentChildSessionId(), null, 'Refusing to run: an active Windows child session already exists')

await rm(outDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })
await rm(fixtureDir, { recursive: true, force: true })
await mkdir(fixtureDir, { recursive: true })
await rm(localAppDataSandbox, { recursive: true, force: true })
await mkdir(localAppDataSandbox, { recursive: true })

// Compile a fresh controlled DesktopFixture executable from source.
const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
execFileSync(compiler, [
  '/nologo', '/target:winexe', '/platform:x64', `/out:${fixtureExe}`,
  '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
  `/win32manifest:${resolve('tests/fixtures/fixture.manifest')}`,
  resolve('tests/fixtures/DesktopFixture.cs'),
], { stdio: 'inherit', windowsHide: true })

const previousLocalAppData = process.env.LOCALAPPDATA
process.env.LOCALAPPDATA = localAppDataSandbox

async function createHost() {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(ComputerUseRegistry)
  const agent = {
    session: { requestHeader: () => undefined },
    options: { provider: 'live-qa', model: 'vision-qa' },
  }
  ctx.provide('approval', {
    config: { policy: 'ask' },
    overrideOf: () => undefined,
    async request() { return 'allowed-once' },
  })
  ctx.provide('llm', {
    async resolveModelInfo() { return { inputModalities: ['image'] } },
  })
  ctx.provide('attachments', {
    async saveImage(input) {
      return {
        attachmentId: AttachmentId(createHash('sha256').update(input.data).digest('hex')),
        mediaType: input.mediaType,
        width: 1280,
        height: 720,
        bytes: input.data.length,
      }
    },
  })
  await ctx.plugin(plugin, {})

  async function callTool(name, args = {}) {
    const { results } = await ctx.tools.execute({
      agent,
      calls: [{ type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) }],
      signal: AbortSignal.timeout(90_000),
    })
    const res = results[0].result
    const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    const parsed = text ? JSON.parse(text) : undefined
    return { isError: res.isError, parsed, raw: res }
  }

  return { ctx, service: ctx.virtualDesktop, callTool }
}

const envInfo = queryWindowsEnvironment()
const evidence = {
  startedAt: new Date().toISOString(),
  environment: envInfo,
  summary: {
    lifecycleAndSecurityPassed: false,
    childThreeStateRenderingPassed: false,
    hostPreviewContentPassed: false,
    realDesktopVerified: false,
  },
  steps: {},
  findings: [],
  passed: false,
}

let host1
let host2
let host3
let driver

try {
  // === Phase 0: Never-connected check ===
  host1 = await createHost()
  const initDiag = await host1.callTool('desktop_get_diagnostics')
  assert.equal(initDiag.isError, false)
  assert.equal(initDiag.parsed.childSessionHistory.state, 'never-connected')
  assert.equal(initDiag.parsed.preview.mounted, false)
  evidence.steps.neverConnected = {
    plugin: initDiag.parsed.plugin,
    history: initDiag.parsed.childSessionHistory,
    preview: initDiag.parsed.preview,
  }

  // === Phase A: Hidden startup, focus preservation, open app, screenshot, authorized click ===
  const fgBeforeOpen = String(GetForegroundWindow())
  const opened = await host1.callTool('desktop_open_child_session')
  assert.equal(opened.isError, false, JSON.stringify(opened.parsed))
  const fgAfterOpen = String(GetForegroundWindow())
  const fgAfterOpenPid = (() => {
    if (!fgAfterOpen || fgAfterOpen === '0') return 0
    const p = [0]
    GetWindowThreadProcessId(BigInt(fgAfterOpen), p)
    return p[0]
  })()
  const previewHwndHidden = host1.service.native?.previewWindow?.(opened.parsed.state.connectionId)?.hwnd
  const previewPidHidden = host1.service.native?.previewWindow?.(opened.parsed.state.connectionId)?.pid ?? 0
  const previewStoleFocusOnHiddenStart = Boolean(
    (previewHwndHidden && fgAfterOpen === previewHwndHidden) ||
    (previewPidHidden > 0 && fgAfterOpenPid === previewPidHidden),
  )
  assert.equal(previewStoleFocusOnHiddenStart, false, `Hidden preview start stole foreground focus (fg=${fgAfterOpen}, previewPid=${previewPidHidden})`)
  const connectionId = opened.parsed.state.connectionId
  const childSessionId = opened.parsed.state.childSessionId
  assert.ok(connectionId)
  assert.equal(childSessionId, currentChildSessionId())
  assert.equal(opened.parsed.preview.mounted, false)

  const taskHidden = await host1.callTool('desktop_get_task_status')
  const diagHidden = await host1.callTool('desktop_get_diagnostics')
  assert.equal(taskHidden.parsed.preview.mounted, false)
  assert.equal(diagHidden.parsed.preview.mounted, false)

  const appOpId = randomUUID()
  const appOpened = await host1.callTool('desktop_open_application', { path: fixtureExe, operationId: appOpId })
  assert.equal(appOpened.isError, false, JSON.stringify(appOpened.parsed))
  assert.equal(appOpened.parsed.status, 'ready', JSON.stringify(appOpened.parsed))
  assert.equal(appOpened.parsed.preview.mounted, false)

  const childDesktopSize = opened.parsed.state.pipDisplay?.actual ?? { width: 1920, height: 1080 }
  const fixtureInitial = JSON.parse(await readFile(fixtureStateFile, 'utf8'))
  const childRegionOnDesktop = {
    x: fixtureInitial.windowX,
    y: fixtureInitial.windowY,
    width: fixtureInitial.windowWidth,
    height: fixtureInitial.windowHeight,
  }

  evidence.steps.phaseA_hidden = {
    fgBeforeOpen,
    fgAfterOpen,
    focusPreservedOnHiddenStart: fgBeforeOpen === fgAfterOpen,
    connectionId,
    childSessionId,
    pipDisplay: opened.parsed.state.pipDisplay,
    childRegionOnDesktop,
    allFourToolsReportedClosedPreview: true,
  }

  // === Phase B: Show native preview, verify Win32 invariants + multi-method content visibility check ===
  const fgBeforeShow = String(GetForegroundWindow())
  const shownStatus = await host1.service.setPreviewVisible(connectionId, true, AbortSignal.timeout(5000))
  const fgAfterShow = String(GetForegroundWindow())
  assert.equal(shownStatus.mounted, true)
  assert.equal(fgBeforeShow, fgAfterShow, 'Showing hidden preview must not steal focus')
  await delay(1000)

  const inspected = independentInspect(shownStatus.hwnd)
  assert.ok(inspected)
  assert.equal(inspected.visible, true)
  assert.equal(inspected.iconic, false)
  assert.equal(inspected.cloaked, 0)
  assert.equal(inspected.title, 'Harness — 画中画预览')
  assert.deepEqual(inspected.rect, shownStatus.rect)

  const ihWindows = inspected.children.filter(c => c.className === 'IHWindowClass')
  const visibleOpWindows = inspected.children.filter(c => c.className === 'OPWindowClass' && c.visible)
  assert.ok(ihWindows.length > 0 && ihWindows.every(c => c.enabled === false))
  assert.ok(visibleOpWindows.length > 0 && visibleOpWindows.every(c => c.enabled === true))

  const taskVisible = await host1.callTool('desktop_get_task_status')
  const diagVisible = await host1.callTool('desktop_get_diagnostics')
  assert.deepEqual(taskVisible.parsed.preview, shownStatus)
  assert.deepEqual(diagVisible.parsed.preview, shownStatus)

  // Capture synchronized child reference screenshot right before host preview captures
  const childRefShot = await host1.callTool('desktop_get_screenshot')
  assert.equal(childRefShot.isError, false)
  const childRefPng = join(outDir, 'child-ref-visible.png')
  const childRefBuf = await sharp(childRefShot.parsed.filePath).png().toBuffer()
  await writeFile(childRefPng, childRefBuf)

  driver = await CuaDriver.create(undefined)
  const hostCaptureVisible = await captureAndEvaluateHostPreview({
    driver,
    hwndStr: shownStatus.hwnd,
    inspected,
    childImageBuffer: childRefBuf,
    childRegionOnDesktop,
    childDesktopSize,
    hostDesktopName: envInfo.hostDesktopName,
    prefix: 'host-visible',
  })

  // Read-only input bypass check while enabled and paused
  const previewHwndBig = BigInt(shownStatus.hwnd)
  const sendDirectInputProbe = () => {
    PostMessageW(previewHwndBig, 0x0100, 0x0dn, 0n)
    PostMessageW(previewHwndBig, 0x0101, 0x0dn, 0n)
    for (const child of inspected.children) {
      const ch = BigInt(child.hwnd)
      PostMessageW(ch, 0x0100, 0x0dn, 0n)
      PostMessageW(ch, 0x0201, 1n, (200n << 16n) | 200n)
      PostMessageW(ch, 0x0202, 0n, (200n << 16n) | 200n)
    }
  }
  const stateBeforeProbe = JSON.parse(await readFile(fixtureStateFile, 'utf8'))
  sendDirectInputProbe()
  await delay(300)
  const stateAfterEnabledProbe = JSON.parse(await readFile(fixtureStateFile, 'utf8'))
  assert.equal(stateAfterEnabledProbe.clicks, stateBeforeProbe.clicks)
  assert.equal(stateAfterEnabledProbe.enters, stateBeforeProbe.enters)

  const paused = await host1.callTool('desktop_pause_task')
  assert.equal(paused.isError, false)
  assert.equal(paused.parsed.status, 'paused')
  sendDirectInputProbe()
  await delay(300)
  const stateAfterPausedProbe = JSON.parse(await readFile(fixtureStateFile, 'utf8'))
  assert.equal(stateAfterPausedProbe.clicks, stateBeforeProbe.clicks)
  assert.equal(stateAfterPausedProbe.enters, stateBeforeProbe.enters)
  const resumed = await host1.callTool('desktop_resume_task')
  assert.equal(resumed.isError, false)
  assert.equal(resumed.parsed.status, 'enabled')

  evidence.steps.phaseB_hostPreviewVisibility = {
    shownStatus,
    focusPreservedOnShow: fgBeforeShow === fgAfterShow,
    inspected: {
      hwnd: inspected.hwnd,
      pid: inspected.pid,
      title: inspected.title,
      rect: inspected.rect,
      clientRect: inspected.clientRect,
      clientInset: inspected.clientInset,
      ihWindowDisabled: true,
      activeOpWindowCount: visibleOpWindows.length,
    },
    childRefPng,
    hostCaptures: hostCaptureVisible,
    directInputBlockedWhileEnabled: true,
    directInputBlockedWhilePaused: true,
  }

  // === Phase C: Stage 1 Task 4 — Child-session rendering probe across all 3 host preview states ===
  // Tests whether the child session itself continues painting fresh frames when the host preview is:
  // 1) visible, 2) hidden via SW_HIDE, 3) minimized via SW_MINIMIZE.
  async function probeChildRenderingInState(stateName, transition) {
    await transition()
    await delay(500)
    const hostState = independentInspect(shownStatus.hwnd)
    const beforeFixture = JSON.parse(await readFile(fixtureStateFile, 'utf8'))
    const shotBefore = await host1.callTool('desktop_get_screenshot')
    assert.equal(shotBefore.isError, false, `${stateName} before screenshot failed: ${JSON.stringify(shotBefore.parsed)}`)
    const beforeBuf = await sharp(shotBefore.parsed.filePath).png().toBuffer()
    const beforePath = join(outDir, `child-state-${stateName}-before.png`)
    await writeFile(beforePath, beforeBuf)
    const beforeStats = await measureGrayscaleStats(beforeBuf)

    // Mutate child fixture UI via authorized named click ("点击 N" -> "点击 N+1")
    const click = await host1.callTool('desktop_click_target', {
      operationId: randomUUID(),
      frameId: shotBefore.parsed.id,
      epoch: shotBefore.parsed.epoch,
      target: { name: '增加计数', controlType: 'Button' },
    })
    assert.equal(click.isError, false, `${stateName} click failed: ${JSON.stringify(click.parsed)}`)
    assert.equal(click.parsed.outcome, 'delivered')
    await delay(500)

    const afterFixture = JSON.parse(await readFile(fixtureStateFile, 'utf8'))
    const shotAfter = await host1.callTool('desktop_get_screenshot')
    assert.equal(shotAfter.isError, false, `${stateName} after screenshot failed: ${JSON.stringify(shotAfter.parsed)}`)
    const afterBuf = await sharp(shotAfter.parsed.filePath).png().toBuffer()
    const afterPath = join(outDir, `child-state-${stateName}-after.png`)
    await writeFile(afterPath, afterBuf)
    const afterStats = await measureGrayscaleStats(afterBuf)

    const hashBefore = createHash('sha256').update(beforeBuf).digest('hex')
    const hashAfter = createHash('sha256').update(afterBuf).digest('hex')
    const diff = await compareGrayscaleSimilarity(beforeBuf, afterBuf)
    const uiaChanged = shotBefore.parsed.tree !== shotAfter.parsed.tree
    const clicksIncremented = afterFixture.clicks === beforeFixture.clicks + 1
    const pixelsChanged = hashBefore !== hashAfter
    const renderedLive = !beforeStats.isSolid && !afterStats.isSolid && clicksIncremented && pixelsChanged && uiaChanged

    return {
      stateName,
      hostPreviewState: {
        visible: hostState?.visible ?? null,
        iconic: hostState?.iconic ?? null,
        reportedPreview: (await host1.callTool('desktop_get_task_status')).parsed.preview,
      },
      beforeClicks: beforeFixture.clicks,
      afterClicks: afterFixture.clicks,
      clicksIncremented,
      uiaChanged,
      beforeStats,
      afterStats,
      beforePath,
      afterPath,
      hashBefore,
      hashAfter,
      pixelsChanged,
      frameDiff: diff,
      renderedLive,
    }
  }

  const renderVisible = await probeChildRenderingInState('visible', async () => {
    const res = await host1.service.setPreviewVisible(connectionId, true, AbortSignal.timeout(5000))
    assert.equal(res.mounted, true)
  })
  const renderHidden = await probeChildRenderingInState('hidden_sw_hide', async () => {
    const res = await host1.service.setPreviewVisible(connectionId, false, AbortSignal.timeout(5000))
    assert.equal(res.mounted, false)
  })
  const renderMinimized = await probeChildRenderingInState('minimized_sw_minimize', async () => {
    const shown = await host1.service.setPreviewVisible(connectionId, true, AbortSignal.timeout(5000))
    assert.equal(shown.mounted, true)
    ShowWindow(previewHwndBig, 6) // SW_MINIMIZE
    await delay(400)
    const statusMin = await host1.callTool('desktop_get_task_status')
    assert.equal(statusMin.parsed.preview.mounted, false)
  })

  evidence.steps.phaseC_threeStateChildRendering = {
    rdpMinimizedSetting: envInfo.rdpMinimizedSetting,
    visible: renderVisible,
    hidden_sw_hide: renderHidden,
    minimized_sw_minimize: renderMinimized,
  }
  evidence.summary.childThreeStateRenderingPassed =
    renderVisible.renderedLive && renderHidden.renderedLive && renderMinimized.renderedLive

  // === Phase D: Minimize restore, titlebar X (SC_CLOSE), direct WM_CLOSE, reopen & capture check ===
  const restoredFromMin = await host1.service.setPreviewVisible(connectionId, true, AbortSignal.timeout(5000))
  assert.equal(restoredFromMin.mounted, true)
  assert.ok(restoredFromMin.rect.width >= 900 && restoredFromMin.rect.height >= 500)

  // Titlebar X (SC_CLOSE)
  PostMessageW(previewHwndBig, 0x0112, 0xf060n, 0n)
  await delay(500)
  const statusAfterX = await host1.callTool('desktop_get_task_status')
  assert.equal(statusAfterX.parsed.preview.mounted, false)
  assert.equal(statusAfterX.parsed.status, 'enabled')

  // Reopen after X and evaluate host captures again
  const reopenedAfterX = await host1.service.setPreviewVisible(connectionId, true, AbortSignal.timeout(5000))
  assert.equal(reopenedAfterX.mounted, true)
  await delay(800)
  const inspectedAfterX = independentInspect(reopenedAfterX.hwnd)
  const childShotAfterX = await host1.callTool('desktop_get_screenshot')
  const childAfterXBuf = await sharp(childShotAfterX.parsed.filePath).png().toBuffer()
  const hostCaptureAfterX = await captureAndEvaluateHostPreview({
    driver,
    hwndStr: reopenedAfterX.hwnd,
    inspected: inspectedAfterX,
    childImageBuffer: childAfterXBuf,
    childRegionOnDesktop,
    childDesktopSize,
    hostDesktopName: envInfo.hostDesktopName,
    prefix: 'host-after-x-reopen',
  })

  // Direct WM_CLOSE (taskbar close) must also only hide
  PostMessageW(previewHwndBig, 0x0010, 0n, 0n)
  await delay(500)
  const statusAfterWmClose = await host1.callTool('desktop_get_task_status')
  assert.equal(statusAfterWmClose.parsed.preview.mounted, false)
  assert.equal(statusAfterWmClose.parsed.status, 'enabled')

  evidence.steps.phaseD_windowLifecycle = {
    restoredFromMin,
    afterTitlebarX: statusAfterX.parsed.preview,
    reopenedAfterX,
    hostCapturesAfterX: hostCaptureAfterX,
    afterDirectWmClose: statusAfterWmClose.parsed.preview,
  }

  // === Phase E: Host shutdown & restart -> session-lost -> reconnect -> explicit stop -> released ===
  await host1.ctx.fiber.dispose()
  host1 = undefined
  await delay(600)
  assert.equal(currentChildSessionId(), null)

  host2 = await createHost()
  const lostTask = await host2.callTool('desktop_get_task_status')
  const lostDiag = await host2.callTool('desktop_get_diagnostics')
  assert.equal(lostTask.parsed.status, 'session-lost')
  assert.equal(lostTask.parsed.lastConnectionId, connectionId)
  assert.equal(lostTask.parsed.lastChildSessionId, childSessionId)
  assert.equal(lostDiag.parsed.childSessionHistory.state, 'session-lost')

  const reconnected = await host2.callTool('desktop_open_child_session')
  assert.equal(reconnected.isError, false)
  assert.notEqual(reconnected.parsed.state.connectionId, connectionId)
  const stopped = await host2.callTool('desktop_stop_task')
  assert.equal(stopped.isError, false)
  assert.equal(currentChildSessionId(), null)
  await host2.ctx.fiber.dispose()
  host2 = undefined

  host3 = await createHost()
  const releasedTask = await host3.callTool('desktop_get_task_status')
  assert.equal(releasedTask.parsed.childSessionHistory.state, 'released')

  evidence.steps.phaseE_sessionHistory = {
    sessionLostReported: true,
    reconnectedNewConnectionId: reconnected.parsed.state.connectionId,
    releasedAfterExplicitStop: true,
  }

  evidence.summary.lifecycleAndSecurityPassed = true
  evidence.summary.hostPreviewContentPassed =
    hostCaptureVisible.anyContentPassed && hostCaptureAfterX.anyContentPassed
  evidence.summary.realDesktopVerified =
    hostCaptureVisible.anyRealDesktopPassed && hostCaptureAfterX.anyRealDesktopPassed

  if (!evidence.summary.hostPreviewContentPassed) {
    evidence.findings.push(
      `Host preview content check failed on desktop "${envInfo.hostDesktopName}" (isRealUserDesktop=${envInfo.isRealUserDesktop}). No capture method produced matching non-solid child content.`,
    )
  }
  if (!evidence.summary.realDesktopVerified) {
    evidence.findings.push(
      `Real user desktop acceptance NOT satisfied (hostDesktopName="${envInfo.hostDesktopName}"). Run this exact script from a normal interactive Windows PowerShell on the Default desktop.`,
    )
  }

  evidence.passed =
    evidence.summary.lifecycleAndSecurityPassed &&
    evidence.summary.childThreeStateRenderingPassed &&
    evidence.summary.hostPreviewContentPassed &&
    evidence.summary.realDesktopVerified
} catch (error) {
  evidence.error = error instanceof Error ? `${error.message}\n${error.stack}` : String(error)
  process.exitCode = 1
} finally {
  if (driver) {
    try { await driver.shutdown() } catch {}
    try { driver.uniffiDestroy?.() } catch {}
  }
  for (const h of [host1, host2, host3]) {
    if (!h) continue
    try { await h.callTool('desktop_reset_child_session') } catch {}
    try { await h.ctx.fiber.dispose() } catch {}
  }
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = previousLocalAppData
  evidence.finalChildSessionId = currentChildSessionId()
  evidence.finishedAt = new Date().toISOString()
  await writeFile(join(outDir, 'live-preview-evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify(evidence, null, 2))
  if (!evidence.passed) process.exitCode = 1
}
