/**
 * End-to-end live verification for 1.0.0-rc.3 (R1/R2/R3/R5/R6).
 *
 * Exercises real Windows Child Sessions, ChildSessionHost.exe, and the controlled
 * DSH Desktop Test Fixture:
 *   - R2: desktop_open_preview (no-session, denied, authorized mount, idempotent repeat)
 *   - R3: preview false -> true -> false receipts, 10 consecutive screenshots while toggling
 *         preview, authorized clicks while preview open & closed, restore, host capture eval
 *   - R5: session-lost restart drill (beforeRestart / afterRestart / afterRecovery receipts)
 *   - R6: previewPreferred memory across restart -> automatic preview restore on reconnect
 *
 * Usage:
 *   node tests/preview-rc3.live.mjs --run-owned-test [evidence/rc3/live-run]
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join, resolve } from 'node:path'
import koffi from 'koffi'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ComputerUseRegistry from '@deepseek-ai/dsh-computer-use'
import * as plugin from '../lib/index.js'
import { evaluatePreviewVisibility } from '../scripts/preview-visibility-eval.mjs'

if (!process.argv.includes('--run-owned-test')) {
  console.error('Pass --run-owned-test to execute the owned Windows Child Session RC3 drill.')
  process.exit(2)
}

const outDir = resolve(process.argv.find(a => !a.startsWith('-') && a !== process.argv[0] && a !== process.argv[1]) ?? 'evidence/rc3/controlled-live-run')
await mkdir(outDir, { recursive: true })

const user = koffi.load('user32.dll')
const kernel = koffi.load('kernel32.dll')
const wts = koffi.load('wtsapi32.dll')
const GetForegroundWindow = user.func('uintptr_t __stdcall GetForegroundWindow()')
const GetWindowThreadProcessId = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t* pid)')
const GetWindowRect = user.func('int __stdcall GetWindowRect(uintptr_t hwnd, _Out_ int32_t* rect)')
const GetClientRect = user.func('int __stdcall GetClientRect(uintptr_t hwnd, _Out_ int32_t* rect)')
const ClientToScreen = user.func('int __stdcall ClientToScreen(uintptr_t hwnd, _Inout_ int32_t* pt)')
const GetDpiForSystem = user.func('uint32_t __stdcall GetDpiForSystem()')
const GetSystemMetrics = user.func('int __stdcall GetSystemMetrics(int nIndex)')
const SetThreadDpiAwarenessContext = user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t ctx)')
const WTSGetChildSessionId = wts.func('int __stdcall WTSGetChildSessionId(_Out_ uint32_t* session)')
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

  const hostDesktopName = currentDesktopName()
  const isRealUserDesktop = hostDesktopName.toLowerCase() === 'default'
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
    hostDesktopName,
    isRealUserDesktop,
    isSandboxedDesktop: !isRealUserDesktop,
  }
}

function inspectWindowClient(hwndStr) {
  const hwnd = BigInt(hwndStr)
  const saved = SetThreadDpiAwarenessContext(-4n)
  try {
    const pid = [0]
    GetWindowThreadProcessId(hwnd, pid)
    const rect = [0, 0, 0, 0]
    const crect = [0, 0, 0, 0]
    const origin = [0, 0]
    if (!GetWindowRect(hwnd, rect) || !GetClientRect(hwnd, crect) || !ClientToScreen(hwnd, origin)) return null
    const winRect = { x: rect[0], y: rect[1], width: rect[2] - rect[0], height: rect[3] - rect[1] }
    const clientRect = { x: origin[0], y: origin[1], width: crect[2] - crect[0], height: crect[3] - crect[1] }
    const clientInset = {
      left: Math.max(0, clientRect.x - winRect.x),
      top: Math.max(0, clientRect.y - winRect.y),
      right: Math.max(0, (winRect.x + winRect.width) - (clientRect.x + clientRect.width)),
      bottom: Math.max(0, (winRect.y + winRect.height) - (clientRect.y + clientRect.height)),
    }
    return { pid: pid[0], rect: winRect, clientRect, clientInset }
  } finally {
    if (saved) SetThreadDpiAwarenessContext(saved)
  }
}

function captureWindowPrintWindow(hwndStr, outputPng) {
  const script = `
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DshRc3Cap {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
}
"@
[DshRc3Cap]::SetThreadDpiAwarenessContext([IntPtr](-4)) | Out-Null
$hwnd = [IntPtr][Int64]'${hwndStr}'
$r = New-Object DshRc3Cap+RECT
if (-not [DshRc3Cap]::GetWindowRect($hwnd, [ref]$r)) { throw "GetWindowRect failed" }
$w = $r.R - $r.L; $h = $r.B - $r.T
$bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
try {
  $hdc = $g.GetHdc()
  try { $ok = [DshRc3Cap]::PrintWindow($hwnd, $hdc, 2) } finally { $g.ReleaseHdc($hdc) }
  if (-not $ok) { throw "PrintWindow failed" }
  $bmp.Save('${outputPng.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
} finally { $g.Dispose(); $bmp.Dispose() }
`
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true })
}

// Compile a fresh controlled DesktopFixture executable from source.
const fixtureRoot = await mkdtemp(join(os.tmpdir(), 'dsh-rc3-fixture-'))
const fixtureExe = join(fixtureRoot, 'DesktopFixture.exe')
const fixtureStateFile = join(fixtureRoot, 'fixture-state.json')
const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
execFileSync(compiler, [
  '/nologo', '/target:winexe', '/platform:x64', `/out:${fixtureExe}`,
  '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
  `/win32manifest:${resolve('tests/fixtures/fixture.manifest')}`,
  resolve('tests/fixtures/DesktopFixture.cs'),
], { stdio: 'inherit', windowsHide: true })

// Isolated LOCALAPPDATA so Host 1 -> Host 2 accurately tests real Harness restart via disk history
const localAppDataSandbox = await mkdtemp(join(os.tmpdir(), 'dsh-rc3-localappdata-'))
const previousLocalAppData = process.env.LOCALAPPDATA
process.env.LOCALAPPDATA = localAppDataSandbox

const envInfo = queryWindowsEnvironment()
const evidence = {
  startedAt: new Date().toISOString(),
  environment: envInfo,
  summary: {
    r2OpenPreviewPassed: false,
    r3PreviewLifecycleAndTenShotsPassed: false,
    r3HostPreviewContentPassed: false,
    r3RealDesktopVerified: false,
    r5SessionLostAndRecoveryPassed: false,
    r6AutoRestorePassed: false,
  },
  steps: {},
  passed: false,
}

async function createHost({ approvalDecision = 'allowed-once', useAskPolicy = false } = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(ComputerUseRegistry)
  const agent = {
    session: { requestHeader: () => undefined },
    options: { provider: 'rc3-qa', model: 'vision' },
  }
  const approvalLog = []
  let currentDecision = approvalDecision
  let currentPolicy = useAskPolicy ? 'ask' : 'never'

  ctx.provide('approval', {
    config: { get policy() { return currentPolicy } },
    overrideOf: () => undefined,
    async request(req) {
      approvalLog.push({ toolName: req.toolName, reason: req.reason })
      return currentDecision
    },
  })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
  ctx.provide('permissionPresets', { current: () => 'danger-full-access' })
  ctx.provide('llm', { resolveModelInfo: async () => ({ inputModalities: ['image'] }) })
  ctx.provide('attachments', {
    saveImage: async input => ({
      attachmentId: AttachmentId(createHash('sha256').update(input.data).digest('hex')),
      mediaType: input.mediaType,
      width: 2,
      height: 2,
      bytes: input.data.length,
    }),
  })
  await ctx.plugin(plugin, {})

  async function callTool(name, args = {}) {
    const id = ToolCallId(randomUUID())
    const { results } = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
      agent,
      signal: AbortSignal.timeout(90000),
    })
    const result = results[0].result
    const text = result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    const parsed = text ? JSON.parse(text) : result.structuredContent
    return { isError: Boolean(result.isError), parsed, result }
  }

  return {
    ctx,
    service: ctx.virtualDesktop,
    approvalLog,
    setApproval(policy, decision) {
      currentPolicy = policy
      currentDecision = decision
    },
    callTool,
  }
}

let host1
let host2

try {
  // === Step 1: R2 no-session check ===
  host1 = await createHost()
  const initDiag = await host1.callTool('desktop_get_diagnostics')
  assert.equal(initDiag.isError, false)
  assert.equal(initDiag.parsed.plugin.version, '1.0.0-rc.3')

  const noSessionPreview = await host1.callTool('desktop_open_preview', { operationId: randomUUID() })
  assert.equal(noSessionPreview.isError, true)
  assert.equal(noSessionPreview.parsed.reason, 'no-session')
  assert.equal(noSessionPreview.parsed.nextTool, 'desktop_open_child_session')
  assert.equal(noSessionPreview.parsed.mounted, false)
  evidence.steps.r2_noSession = noSessionPreview.parsed

  // === Step 2: Open child session & application (preview.mounted = false) ===
  const opened = await host1.callTool('desktop_open_child_session')
  assert.equal(opened.isError, false, JSON.stringify(opened.parsed))
  assert.equal(opened.parsed.preview.mounted, false)
  assert.equal(opened.parsed.preview.nextTool, 'desktop_open_preview')
  assert.deepEqual(opened.parsed.preview.nextToolArgs, {})
  const connectionId1 = opened.parsed.state.connectionId
  const childSessionId1 = opened.parsed.state.childSessionId

  const appOpened1 = await host1.callTool('desktop_open_application', { path: fixtureExe, operationId: randomUUID() })
  assert.equal(appOpened1.isError, false, JSON.stringify(appOpened1.parsed))
  assert.equal(appOpened1.parsed.status, 'ready')
  assert.equal(appOpened1.parsed.preview.mounted, false)
  assert.equal(appOpened1.parsed.nextTool, 'desktop_open_preview')
  assert.deepEqual(appOpened1.parsed.nextToolArgs, {})
  const fixturePid1 = appOpened1.parsed.window.pid

  const diagBefore = await host1.callTool('desktop_get_diagnostics')
  assert.equal(diagBefore.parsed.preview.mounted, false)
  evidence.steps.r3_stage1_false = {
    openChildPreview: opened.parsed.preview,
    openAppReceipt: {
      status: appOpened1.parsed.status,
      connectionId: appOpened1.parsed.connectionId,
      childSessionId: appOpened1.parsed.childSessionId,
      pid: fixturePid1,
      nextTool: appOpened1.parsed.nextTool,
      nextToolArgs: appOpened1.parsed.nextToolArgs,
      preview: appOpened1.parsed.preview,
    },
    diagnosticsPreview: diagBefore.parsed.preview,
  }

  // === Step 3: R2 denied when approval rejected ===
  host1.setApproval('ask', 'rejected')
  const deniedPreview = await host1.callTool('desktop_open_preview', { operationId: randomUUID() })
  assert.equal(deniedPreview.isError, true)
  assert.equal(deniedPreview.parsed.reason, 'denied')
  assert.equal(deniedPreview.parsed.mounted, false)
  assert.equal((await host1.callTool('desktop_get_diagnostics')).parsed.preview.mounted, false)
  evidence.steps.r2_denied = deniedPreview.parsed

  // === Step 4: R2 authorized mount (false -> true) + idempotent repeat ===
  host1.setApproval('ask', 'allowed-once')
  const fgBeforePreview = String(GetForegroundWindow())
  const mountedReceipt = await host1.callTool('desktop_open_preview', { operationId: randomUUID() })
  assert.equal(mountedReceipt.isError, false, JSON.stringify(mountedReceipt.parsed))
  assert.equal(mountedReceipt.parsed.mounted, true)
  assert.equal(mountedReceipt.parsed.already, false)
  assert.ok(mountedReceipt.parsed.hwnd)
  assert.ok(mountedReceipt.parsed.rect.width > 300)
  const fgAfterPreview = String(GetForegroundWindow())
  const inspectedPreview = inspectWindowClient(mountedReceipt.parsed.hwnd)
  assert.ok(inspectedPreview)
  assert.notEqual(fgAfterPreview, mountedReceipt.parsed.hwnd, 'desktop_open_preview must not steal foreground focus')

  const repeatReceipt = await host1.callTool('desktop_open_preview', { operationId: randomUUID() })
  assert.equal(repeatReceipt.isError, false, JSON.stringify(repeatReceipt.parsed))
  assert.equal(repeatReceipt.parsed.mounted, true)
  assert.equal(repeatReceipt.parsed.already, true)
  assert.equal(repeatReceipt.parsed.hwnd, mountedReceipt.parsed.hwnd)

  const diagMounted = await host1.callTool('desktop_get_diagnostics')
  assert.equal(diagMounted.parsed.preview.mounted, true)
  assert.equal(diagMounted.parsed.preview.hwnd, mountedReceipt.parsed.hwnd)
  assert.deepEqual(diagMounted.parsed.preview.rect, mountedReceipt.parsed.rect)

  evidence.summary.r2OpenPreviewPassed = true
  evidence.steps.r3_stage2_true = {
    openPreviewFirst: mountedReceipt.parsed,
    openPreviewRepeat: repeatReceipt.parsed,
    diagnosticsPreview: diagMounted.parsed.preview,
    fgBeforePreview,
    fgAfterPreview,
    previewStoleFocus: fgAfterPreview === mountedReceipt.parsed.hwnd,
  }

  // === Step 5: R3 screenshot consistency + host capture evaluation ===
  host1.setApproval('never', 'allowed-once')
  const shotMounted = await host1.callTool('desktop_get_screenshot', { mode: 'image' })
  assert.equal(shotMounted.isError, false, JSON.stringify(shotMounted.parsed))
  const childMountedImg = join(outDir, 'r3-child-screenshot-mounted.jpg')
  await copyFile(shotMounted.parsed.filePath, childMountedImg)

  const hostPreviewPng = join(outDir, 'r3-host-preview-mounted.png')
  captureWindowPrintWindow(mountedReceipt.parsed.hwnd, hostPreviewPng)
  const fixtureInitial = JSON.parse(await readFile(fixtureStateFile, 'utf8'))
  const hostEval = await evaluatePreviewVisibility({
    hostImage: await readFile(hostPreviewPng),
    childImage: await readFile(childMountedImg),
    hostDesktopName: envInfo.hostDesktopName,
    hostClientInset: inspectedPreview.clientInset,
    childDesktopSize: opened.parsed.state.pipDisplay?.actual ?? { width: 1920, height: 1080 },
    childRegionOnDesktop: {
      x: fixtureInitial.windowX,
      y: fixtureInitial.windowY,
      width: fixtureInitial.windowWidth,
      height: fixtureInitial.windowHeight,
    },
  })
  evidence.summary.r3HostPreviewContentPassed = hostEval.visibleContentPassed
  evidence.summary.r3RealDesktopVerified = hostEval.realDesktopVerified
  evidence.steps.r3_hostCaptureEval = hostEval

  // === Step 6: R3 10 consecutive screenshots while toggling preview + click + restore ===
  const togglePlan = [true, false, false, true, true, false, true, false, true, true]
  const tenShots = []
  for (let i = 0; i < togglePlan.length; i++) {
    const wantVisible = togglePlan[i]
    const toggled = await host1.service.setPreviewVisible(connectionId1, wantVisible, AbortSignal.timeout(5000))
    assert.equal(toggled.mounted, wantVisible, `toggle #${i} expected mounted=${wantVisible}`)
    const shot = await host1.callTool('desktop_get_screenshot', { mode: 'image' })
    assert.equal(shot.isError, false, `screenshot #${i} failed: ${JSON.stringify(shot.parsed)}`)
    assert.match(shot.parsed.screenshotSha256, /^[0-9a-f]{64}$/)
    tenShots.push({
      index: i + 1,
      previewMounted: toggled.mounted,
      frameId: shot.parsed.id,
      epoch: shot.parsed.epoch,
      sha256: shot.parsed.screenshotSha256,
      width: shot.parsed.width,
      height: shot.parsed.height,
    })
  }
  assert.equal(tenShots.length, 10)

  // Click while preview open
  const beforeClicks = JSON.parse(await readFile(fixtureStateFile, 'utf8')).clicks
  const shotBeforeClickOpen = await host1.callTool('desktop_get_screenshot', { mode: 'image' })
  const clickBtnOpen = shotBeforeClickOpen.parsed.accessibility?.suggestedTargets?.find(t => t.name === '增加计数')
  assert.ok(clickBtnOpen, 'missing 增加计数 button target')
  const clickOpen = await host1.callTool('desktop_click_target', {
    operationId: randomUUID(),
    frameId: shotBeforeClickOpen.parsed.id,
    epoch: shotBeforeClickOpen.parsed.epoch,
    target: { id: clickBtnOpen.id },
  })
  assert.equal(clickOpen.isError, false, JSON.stringify(clickOpen.parsed))
  const afterClickOpenCount = JSON.parse(await readFile(fixtureStateFile, 'utf8')).clicks
  assert.equal(afterClickOpenCount, beforeClicks + 1)

  // Minimize & restore target window while preview is open
  const shotBeforeMin = await host1.callTool('desktop_get_screenshot', { mode: 'image' })
  const minBtn = shotBeforeMin.parsed.accessibility?.suggestedTargets?.find(t => /最小化|minimize/i.test(t.name))
  let restoreChecked = false
  if (minBtn) {
    const minRes = await host1.callTool('desktop_click_target', {
      operationId: randomUUID(),
      frameId: shotBeforeMin.parsed.id,
      epoch: shotBeforeMin.parsed.epoch,
      target: { id: minBtn.id },
    })
    assert.equal(minRes.isError, false)
    const statusMin = await host1.callTool('desktop_get_task_status')
    const restored = await host1.callTool('desktop_restore_window', {
      connectionId: statusMin.parsed.connectionId,
      epoch: statusMin.parsed.epoch,
      windowId: statusMin.parsed.window.id,
      pid: statusMin.parsed.window.pid,
    })
    assert.equal(restored.isError, false, JSON.stringify(restored.parsed))
    assert.ok(['restored', 'restoring'].includes(restored.parsed.state))
    restoreChecked = true
  }

  // Close preview (true -> false) and verify click + screenshot still work
  const closedAgain = await host1.service.setPreviewVisible(connectionId1, false, AbortSignal.timeout(5000))
  assert.equal(closedAgain.mounted, false)
  const diagAfterClose = await host1.callTool('desktop_get_diagnostics')
  assert.equal(diagAfterClose.parsed.preview.mounted, false)
  assert.equal(diagAfterClose.parsed.preview.hint, diagBefore.parsed.preview.hint)

  const shotClosed = await host1.callTool('desktop_get_screenshot', { mode: 'image' })
  assert.equal(shotClosed.isError, false, JSON.stringify(shotClosed.parsed))
  const clickBtnClosed = shotClosed.parsed.accessibility?.suggestedTargets?.find(t => t.name === '增加计数')
  const clickClosed = await host1.callTool('desktop_click_target', {
    operationId: randomUUID(),
    frameId: shotClosed.parsed.id,
    epoch: shotClosed.parsed.epoch,
    target: { id: clickBtnClosed.id },
  })
  assert.equal(clickClosed.isError, false, JSON.stringify(clickClosed.parsed))
  const afterClickClosedCount = JSON.parse(await readFile(fixtureStateFile, 'utf8')).clicks
  assert.equal(afterClickClosedCount, beforeClicks + 2)
  const childAfterClicksImg = join(outDir, 'r3-child-screenshot-after-clicks.jpg')
  const shotFinalHost1 = await host1.callTool('desktop_get_screenshot', { mode: 'image' })
  await copyFile(shotFinalHost1.parsed.filePath, childAfterClicksImg)

  evidence.summary.r3PreviewLifecycleAndTenShotsPassed = true
  evidence.steps.r3_stage3_false = {
    diagnosticsPreview: diagAfterClose.parsed.preview,
    tenShotsCount: tenShots.length,
    tenShots,
    clicksBefore: beforeClicks,
    clicksAfterOpenPreview: afterClickOpenCount,
    clicksAfterClosedPreview: afterClickClosedCount,
    restoreCheckedWhilePreviewOpen: restoreChecked,
    childMountedImg,
    childAfterClicksImg,
  }

  // === Step 7: R5 + R6 Restart drill (turn preview ON before restart -> session-lost -> auto-restore) ===
  const mountedBeforeRestart = await host1.service.setPreviewVisible(connectionId1, true, AbortSignal.timeout(5000))
  assert.equal(mountedBeforeRestart.mounted, true)
  const taskBeforeRestart = await host1.callTool('desktop_get_task_status')
  evidence.steps.r5_beforeRestart = {
    connectionId: taskBeforeRestart.parsed.connectionId,
    childSessionId: taskBeforeRestart.parsed.childSessionId,
    windowPid: taskBeforeRestart.parsed.window?.pid ?? null,
    status: taskBeforeRestart.parsed.status,
    preview: taskBeforeRestart.parsed.preview,
    childSessionHistory: taskBeforeRestart.parsed.childSessionHistory,
  }

  // Simulate Harness restart: dispose host1 (calls beginHostShutdown -> session-lost with previewPreferred=true)
  await host1.ctx.fiber.dispose()
  host1 = undefined

  // Boot fresh host2 sharing the exact same historyDir
  host2 = await createHost()
  const taskAfterRestart = await host2.callTool('desktop_get_task_status')
  assert.equal(taskAfterRestart.isError, false)
  assert.equal(taskAfterRestart.parsed.status, 'session-lost')
  assert.equal(taskAfterRestart.parsed.lastConnectionId, connectionId1)
  assert.equal(taskAfterRestart.parsed.lastChildSessionId, childSessionId1)
  assert.match(taskAfterRestart.parsed.lostAt, /^\d{4}-\d\d-\d\dT.+Z$/)
  assert.ok(taskAfterRestart.parsed.hint.length > 0)
  assert.equal(taskAfterRestart.parsed.nextTool, 'desktop_open_child_session')

  const resetAfterRestart = await host2.callTool('desktop_reset_child_session', { operationId: randomUUID() })
  assert.equal(resetAfterRestart.isError, false)
  evidence.steps.r5_afterRestart = {
    taskStatus: {
      status: taskAfterRestart.parsed.status,
      lastConnectionId: taskAfterRestart.parsed.lastConnectionId,
      lastChildSessionId: taskAfterRestart.parsed.lastChildSessionId,
      lostAt: taskAfterRestart.parsed.lostAt,
      hint: taskAfterRestart.parsed.hint,
      nextTool: taskAfterRestart.parsed.nextTool,
      preview: taskAfterRestart.parsed.preview,
      childSessionHistory: taskAfterRestart.parsed.childSessionHistory,
    },
    resetReceipt: {
      state: resetAfterRestart.parsed.state,
      releasedPids: resetAfterRestart.parsed.releasedPids,
    },
  }

  // Recovery path: desktop_open_child_session -> verify R6 auto-restore! -> desktop_open_application -> screenshot
  const reopened = await host2.callTool('desktop_open_child_session')
  assert.equal(reopened.isError, false, JSON.stringify(reopened.parsed))
  const connectionId2 = reopened.parsed.state.connectionId
  const childSessionId2 = reopened.parsed.state.childSessionId
  assert.notEqual(connectionId2, connectionId1, 'recovered connectionId must be new')
  assert.equal(reopened.parsed.preview.mounted, true, `R6 expected preview auto-restored on reconnect: ${JSON.stringify(reopened.parsed)}`)
  assert.equal(reopened.parsed.previewAutoRestored, true)

  const appOpened2 = await host2.callTool('desktop_open_application', { path: fixtureExe, operationId: randomUUID() })
  assert.equal(appOpened2.isError, false, JSON.stringify(appOpened2.parsed))
  assert.equal(appOpened2.parsed.status, 'ready')
  const fixturePid2 = appOpened2.parsed.window.pid
  assert.notEqual(fixturePid2, fixturePid1, 'recovered fixture PID must be new')

  const shotRecovered = await host2.callTool('desktop_get_screenshot', { mode: 'image' })
  assert.equal(shotRecovered.isError, false, JSON.stringify(shotRecovered.parsed))
  const recoveredImg = join(outDir, 'r5-child-screenshot-recovered.jpg')
  await copyFile(shotRecovered.parsed.filePath, recoveredImg)

  evidence.summary.r5SessionLostAndRecoveryPassed = true
  evidence.summary.r6AutoRestorePassed = reopened.parsed.preview.mounted === true && reopened.parsed.previewAutoRestored === true
  evidence.steps.r5_afterRecovery = {
    connectionId: connectionId2,
    childSessionId: childSessionId2,
    windowPid: fixturePid2,
    previousConnectionId: connectionId1,
    previousWindowPid: fixturePid1,
    previewAutoRestored: reopened.parsed.previewAutoRestored,
    preview: reopened.parsed.preview,
    recoveredScreenshotSha256: shotRecovered.parsed.screenshotSha256,
    recoveredImg,
  }

  // Clean explicit stop + reset
  await host2.callTool('desktop_stop_task')
  await host2.callTool('desktop_reset_child_session', { operationId: randomUUID() })

  evidence.passed =
    evidence.summary.r2OpenPreviewPassed &&
    evidence.summary.r3PreviewLifecycleAndTenShotsPassed &&
    evidence.summary.r5SessionLostAndRecoveryPassed &&
    evidence.summary.r6AutoRestorePassed &&
    (!envInfo.isRealUserDesktop || evidence.summary.r3HostPreviewContentPassed)
} catch (error) {
  evidence.error = error instanceof Error ? `${error.message}\n\n${error.stack}` : String(error)
  evidence.passed = false
  process.exitCode = 1
} finally {
  for (const h of [host1, host2]) {
    if (!h) continue
    await h.callTool('desktop_stop_task').catch(() => {})
    await h.ctx.fiber.dispose().catch(() => {})
  }
  evidence.finalChildSessionId = currentChildSessionId()
  evidence.finishedAt = new Date().toISOString()
  await writeFile(join(outDir, 'rc3-live-evidence.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8')
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = previousLocalAppData
  await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {})
  await rm(localAppDataSandbox, { recursive: true, force: true }).catch(() => {})
  console.log(JSON.stringify(evidence, null, 2))
  if (!evidence.passed || evidence.finalChildSessionId !== null) process.exitCode = 1
}
