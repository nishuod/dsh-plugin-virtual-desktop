import assert from 'node:assert/strict'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId, type SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { mountToolHost } from '../../scripts/tool-host.mjs'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type { BackgroundInputPort } from '../../src/background-input.ts'
import { WindowsBackgroundInput } from '../../src/background-input.ts'
import type { BackgroundScrollPort } from '../../src/background-scroll.ts'
import { WindowsBackgroundScroller } from '../../src/background-scroll.ts'
import type { ClipboardPort } from '../../src/child-clipboard.ts'
import { createChildDispatcher } from '../../src/child-session-bridge.ts'
import { VirtualDesktopController } from '../../src/controller.ts'
import { DesktopTasks } from '../../src/desktop-tasks.ts'
import { Config as HostConfig, name as pluginName } from '../../src/index.ts'
import type {
  ClipboardOp,
  ClipboardResult,
  DesktopBackend,
  DesktopFrame,
  DesktopReceipt,
  DesktopRuntimeState,
  DesktopWindow,
  RestoreWindowResult,
  WindowControlAction,
  WindowControlResult,
} from '../../src/native-contract.ts'
import { NativeWindowError } from '../../src/native-contract.ts'
import { NativeRuntime, type CaptureOptions, type DriverPort, type IdentityPort } from '../../src/native-runtime.ts'
import type { NativeSession } from '../../src/native-session.ts'
import { registerNativeTools } from '../../src/native-tools.ts'
import type { PrivacyOptions, PrivacyScan, PrivacyTarget, RedactionMode } from '../../src/privacy.ts'
import { SessionHistory, type ChildSessionHistory } from '../../src/session-history.ts'
import type { ValueCheck } from '../../src/task-contract.ts'
import type { TaskPlanner } from '../../src/task-model.ts'
import type { VisualOptions } from '../../src/visual-targets.ts'
import type { DiagnosticWorker } from '../../src/worker-client.ts'
import { closedPreview } from '../../src/preview-status.ts'
import { lostChildSessionFor, describeDesktopConnection, desktopGuidance, pipProfile } from '../../src/desktop-guidance.ts'
import { platformSupport } from '../../src/platform.ts'
import { pluginBuild } from '../../src/build-identity.ts'
import { redactDiagnostics } from '../../src/redaction.ts'
import { resolveChildStartPermission, sessionApprovalPolicy } from '../../src/child-start-permission.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { hasInteractiveWindowsDesktop } from '../../scripts/windows-desktop-tests.mjs'

const execFileAsync = promisify(execFile)

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const FIXTURE_EXE_SOURCE = join(REPO_ROOT, 'tests', 'fixtures', 'dsh-desktop-fixture.exe')
export const FIXTURE_MANIFEST_SOURCE = join(REPO_ROOT, 'tests', 'fixtures', 'fixture.manifest')
export const IS_WIN_X64 = hasInteractiveWindowsDesktop

export type ChildWindowRouting = 'family' | 'strict'

export type E2EPluginConfig = Partial<HostConfig> & {
  childWindowRouting?: ChildWindowRouting
  redactionMode?: RedactionMode
  includeDeprecatedTools?: boolean
  allowLaunchArgs?: boolean
  launchAllowedRoots?: string[]
  privacy?: PrivacyOptions
  visualCandidates?: VisualOptions
  experimentalTasks?: boolean
  frameAgeMs?: number
  screenshotMaxDimension?: number
  screenshotMaxBytes?: number
}

export function assertUtf8NoBom(buf: Buffer, label: string): string {
  assert.ok(buf.length > 0, `${label}: expected non-empty buffer`)
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  assert.equal(hasBom, false, `${label}: must NOT contain UTF-8 BOM (EF BB BF)`)
  return new TextDecoder('utf-8', { fatal: true }).decode(buf)
}

export async function readJsonNoBom<T = unknown>(filePath: string): Promise<T> {
  const buf = await readFile(filePath)
  const text = assertUtf8NoBom(buf, filePath)
  return JSON.parse(text) as T
}

// The published rc.7 release has no rc.6 rollback. Local release archives
// with history still require every retained tarball and checksum.
export async function hasRc6Archive(): Promise<boolean> {
  const releases = join(REPO_ROOT, 'artifacts', 'releases')
  if (existsSync(join(releases, '1.0.0-rc.6'))) return true
  const rc7 = join(releases, '1.0.0-rc.7')
  const manifest = await readJsonNoBom<Record<string, unknown>>(join(rc7, 'release.json'))
  assert.equal(manifest.version, '1.0.0-rc.7')
  assert.equal(manifest.rollbackPackage, null)
  assert.equal(manifest.rollbackStatus, 'first-registry-release-no-previous-package')
  return false
}

export async function importWindowFamilyModule(): Promise<Record<string, any>> {
  const wfUrl = new URL('../../src/window-family.ts', import.meta.url).href
  try {
    return await import(wfUrl)
  } catch (err) {
    assert.fail(`src/window-family.ts is required by C-2 (M2) but failed to load: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function percentile(values: readonly number[], p: number): number {
  assert.ok(values.length > 0, 'percentile requires at least one sample')
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

export async function runNpmScript(args: string[], timeoutMs = 60_000): Promise<{ stdout: string; stderr: string }> {
  const npmCli = process.env.npm_execpath
  if (npmCli) {
    return await execFileAsync(process.execPath, [npmCli, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
    })
  }
  const cmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  return await execFileAsync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    shell: process.platform === 'win32',
  })
}

export async function runNodeScript(scriptPath: string, args: string[] = [], timeoutMs = 60_000): Promise<{ stdout: string; stderr: string }> {
  return await execFileAsync(process.execPath, [scriptPath, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  })
}

// ============================================================================
// Component 1: In-Memory Cordis + ChildBridge + NativeRuntime Host
// ============================================================================

export interface SimWindowNode {
  hwnd: bigint
  pid: number
  thread: number
  root: bigint
  rootOwner: bigint
  owner: bigint
  parent: bigint
  bounds: [number, number, number, number]
  clientInset?: [number, number, number, number]
  title: string
  app: string
  imagePath: string
  className: string
  visible: boolean
  enabled: boolean
  minimized: boolean
  hasOwner: boolean
  isToolWindow?: boolean
  zOrder: number
  standardEdit?: boolean
  passwordRegions: Array<{ x: number; y: number; width: number; height: number }>
  targets: PrivacyTarget[]
  clicks: number
  text: string
  scrollOffsetY: number
}

export interface E2EHostOptions {
  config?: E2EPluginConfig
  backend?: DesktopBackend
  approvalDecision?: 'allowed-once' | 'rejected' | 'cancelled'
  approvalPolicy?: 'ask' | 'never'
  sandboxMode?: 'danger-full-access' | 'workspace-write'
  permissionPreset?: 'danger-full-access' | 'workspace-write'
  inputModalities?: string[]
  omitApproval?: boolean
  omitAttachments?: boolean
  clipboardInitial?: string
  visualCard?: boolean
  shadowedVisual?: boolean
  unstableTarget?: boolean
  sdkAliases?: boolean
  deepChildDepth?: number
  customLogMessage?: string
  includeSystemMessageOnAction?: string
  onSdkCall?: (tool: string, args: Record<string, unknown>) => Promise<any> | any
}

export class WindowFamilySim {
  readonly childSessionId = 9
  readonly parentSessionId = 1
  readonly pid = 4200
  readonly mainHwnd = 0x1001n
  readonly ownedPopupHwnd = 0x1002n
  readonly unownedToplevelHwnd = 0x1003n
  readonly childPanelHwnd = 0x1004n
  readonly ownedPopup2Hwnd = 0x1005n

  readonly windows = new Map<bigint, SimWindowNode>()
  readonly focusedHwnd = new Map<number, bigint>()
  readonly processInfo = new Map<number, { birth: string; image: string; imagePath: string; sessionId: number }>()
  readonly extraWindows: SimWindowNode[] = []

  ownedPopupOpen = false
  ownedPopup2Open = false
  unownedToplevelOpen = false
  scannerIncomplete = false
  scannerIncludesOwnedSubtree = false
  visualCard = false
  visualCardVariant = false
  shadowedVisual = false
  unstableTarget = false
  sdkAliases = false
  deepChildDepth = 0
  resizeOnNextCapture = false
  resizeBeforeFinish = false
  postDispatchUnknown = false
  clipboardText = ''
  clipboardReadCalls = 0
  clipboardWriteCalls = 0
  leaseCount = 0
  leaseReleaseCount = 0
  sdkCalls: Array<{ tool: string; args: Record<string, unknown> }> = []
  bgSendCalls: Array<{ hwnd: bigint; message: number; wParam: bigint; lParam: bigint }> = []
  bgReplaceCalls: Array<{ hwnd: bigint; text: string }> = []
  bgWheelCalls: Array<{ hwnd: bigint; wParam: bigint; lParam: bigint }> = []
  bgHWheelCalls: Array<{ hwnd: bigint; wParam: bigint; lParam: bigint }> = []
  activateCalls: Array<{ hwnd: string; pid: number }> = []
  closeCalls: Array<{ hwnd: string; pid: number }> = []
  movePointerCalls: Array<{ x: number; y: number }> = []
  customMessage?: string
  onSdkCall?: (tool: string, args: Record<string, unknown>) => Promise<any> | any
  private pendingRestorePolls = 0

  constructor(opts: E2EHostOptions = {}) {
    this.clipboardText = opts.clipboardInitial ?? ''
    this.visualCard = opts.visualCard === true
    this.shadowedVisual = opts.shadowedVisual === true
    this.unstableTarget = opts.unstableTarget === true
    this.sdkAliases = opts.sdkAliases === true
    this.deepChildDepth = opts.deepChildDepth ?? 0
    this.customMessage = opts.customLogMessage
    this.onSdkCall = opts.onSdkCall

    this.processInfo.set(this.pid, {
      birth: 'b-4200',
      image: 'dsh-desktop-fixture.exe',
      imagePath: 'C:\\Users\\Alice\\Apps\\dsh-desktop-fixture.exe',
      sessionId: this.childSessionId,
    })
    this.processInfo.set(process.pid, {
      birth: 'b-worker',
      image: 'node.exe',
      imagePath: process.execPath,
      sessionId: this.childSessionId,
    })

    // (1) Main Form (250, 100, 900x680)
    this.windows.set(this.mainHwnd, {
      hwnd: this.mainHwnd,
      pid: this.pid,
      thread: 101,
      root: this.mainHwnd,
      rootOwner: this.mainHwnd,
      owner: 0n,
      parent: 0n,
      bounds: [250, 100, 1150, 780],
      clientInset: [8, 32, 8, 8],
      title: 'DSH Desktop Test Fixture',
      app: 'dsh-desktop-fixture.exe',
      imagePath: 'C:\\Users\\Alice\\Apps\\dsh-desktop-fixture.exe',
      className: 'WindowsForms10.Window.8.app.0',
      visible: true,
      enabled: true,
      minimized: false,
      hasOwner: false,
      zOrder: 2,
      standardEdit: false,
      passwordRegions: [],
      targets: [
        { name: '增加计数', controlType: 'Button', enabled: true, bounds: { x: 900, y: 192, width: 180, height: 70 } },
        { name: '测试文本输入框', controlType: 'Edit', enabled: true, bounds: { x: 274, y: 192, width: 600, height: 90 } },
        { name: '滚动测试区域', controlType: 'Pane', enabled: true, bounds: { x: 274, y: 490, width: 800, height: 230 } },
      ],
      clicks: 0,
      text: '',
      scrollOffsetY: 0,
    })

    // (4) Child Control Window (Panel with its own HWND inside Main Form)
    this.windows.set(this.childPanelHwnd, {
      hwnd: this.childPanelHwnd,
      pid: this.pid,
      thread: 101,
      root: this.mainHwnd,
      rootOwner: this.mainHwnd,
      owner: 0n,
      parent: this.mainHwnd,
      bounds: [810, 355, 1080, 470],
      clientInset: [0, 0, 0, 0],
      title: 'fixtureChildPanel',
      app: 'dsh-desktop-fixture.exe',
      imagePath: 'C:\\Users\\Alice\\Apps\\dsh-desktop-fixture.exe',
      className: 'WindowsForms10.STATIC.app.0',
      visible: true,
      enabled: true,
      minimized: false,
      hasOwner: false,
      zOrder: 2,
      standardEdit: true,
      passwordRegions: [],
      targets: [],
      clicks: 0,
      text: '',
      scrollOffsetY: 0,
    })

    // (2) Owned Dialog (ShowDialog + Owner = mainHwnd) positioned inside main's screen bounds by default
    this.windows.set(this.ownedPopupHwnd, {
      hwnd: this.ownedPopupHwnd,
      pid: this.pid,
      thread: 101,
      root: this.ownedPopupHwnd,
      rootOwner: this.mainHwnd,
      owner: this.mainHwnd,
      parent: 0n,
      bounds: [300, 170, 580, 410],
      clientInset: [8, 30, 8, 8],
      title: 'DSH Owned Dialog Fixture',
      app: 'dsh-desktop-fixture.exe',
      imagePath: 'C:\\Users\\Alice\\Apps\\dsh-desktop-fixture.exe',
      className: '#32770',
      visible: false,
      enabled: true,
      minimized: false,
      hasOwner: true,
      zOrder: 1,
      standardEdit: true,
      passwordRegions: [],
      targets: [
        { name: '弹窗计数', controlType: 'Button', enabled: true, bounds: { x: 320, y: 220, width: 196, height: 32 } },
      ],
      clicks: 0,
      text: '',
      scrollOffsetY: 0,
    })

    // Optional nested owned dialog (owner = ownedPopupHwnd, GA_ROOTOWNER = mainHwnd)
    this.windows.set(this.ownedPopup2Hwnd, {
      hwnd: this.ownedPopup2Hwnd,
      pid: this.pid,
      thread: 101,
      root: this.ownedPopup2Hwnd,
      rootOwner: this.mainHwnd,
      owner: this.ownedPopupHwnd,
      parent: 0n,
      bounds: [340, 210, 540, 370],
      clientInset: [8, 30, 8, 8],
      title: 'DSH Nested Owned Dialog',
      app: 'dsh-desktop-fixture.exe',
      imagePath: 'C:\\Users\\Alice\\Apps\\dsh-desktop-fixture.exe',
      className: '#32770',
      visible: false,
      enabled: true,
      minimized: false,
      hasOwner: true,
      zOrder: 0,
      standardEdit: true,
      passwordRegions: [],
      targets: [],
      clicks: 0,
      text: '',
      scrollOffsetY: 0,
    })

    // (3) Unowned Second Top-Level Form (same PID, Owner = null, separate STA thread 102)
    this.windows.set(this.unownedToplevelHwnd, {
      hwnd: this.unownedToplevelHwnd,
      pid: this.pid,
      thread: 102,
      root: this.unownedToplevelHwnd,
      rootOwner: this.unownedToplevelHwnd,
      owner: 0n,
      parent: 0n,
      bounds: [5, 340, 245, 560],
      clientInset: [8, 32, 8, 8],
      title: 'DSH Second Window Fixture',
      app: 'dsh-desktop-fixture.exe',
      imagePath: 'C:\\Users\\Alice\\Apps\\dsh-desktop-fixture.exe',
      className: 'WindowsForms10.Window.8.app.0',
      visible: false,
      enabled: true,
      minimized: false,
      hasOwner: false,
      zOrder: 3,
      standardEdit: true,
      passwordRegions: [],
      targets: [
        { name: '第二窗口计数', controlType: 'Button', enabled: true, bounds: { x: 25, y: 390, width: 180, height: 32 } },
      ],
      clicks: 0,
      text: '',
      scrollOffsetY: 0,
    })

    this.focusedHwnd.set(101, this.childPanelHwnd)
    this.focusedHwnd.set(102, this.unownedToplevelHwnd)
  }

  openOwnedDialog(opts: { modal?: boolean; password?: boolean; title?: string; overlapMain?: boolean } = {}) {
    this.ownedPopupOpen = true
    const popup = this.windows.get(this.ownedPopupHwnd)!
    popup.visible = true
    popup.enabled = true
    if (opts.title !== undefined) popup.title = opts.title
    popup.passwordRegions = opts.password ? [{ x: 320, y: 290, width: 120, height: 24 }] : []
    if (opts.overlapMain === false) {
      popup.bounds = [5, 100, 245, 320]
      popup.targets = [{ name: '弹窗计数', controlType: 'Button', enabled: true, bounds: { x: 20, y: 150, width: 190, height: 32 } }]
    } else {
      popup.bounds = [300, 170, 580, 410]
      popup.targets = [{ name: '弹窗计数', controlType: 'Button', enabled: true, bounds: { x: 320, y: 220, width: 196, height: 32 } }]
    }
    const main = this.windows.get(this.mainHwnd)!
    main.enabled = opts.modal ? false : true
    this.focusedHwnd.set(101, this.ownedPopupHwnd)
  }

  openNestedOwnedDialog() {
    this.openOwnedDialog({ modal: false })
    this.ownedPopup2Open = true
    const popup2 = this.windows.get(this.ownedPopup2Hwnd)!
    popup2.visible = true
    popup2.enabled = true
    this.focusedHwnd.set(101, this.ownedPopup2Hwnd)
  }

  closeOwnedDialog() {
    this.ownedPopupOpen = false
    this.ownedPopup2Open = false
    const popup = this.windows.get(this.ownedPopupHwnd)!
    const popup2 = this.windows.get(this.ownedPopup2Hwnd)!
    popup.visible = false
    popup2.visible = false
    this.windows.get(this.mainHwnd)!.enabled = true
    this.focusedHwnd.set(101, this.childPanelHwnd)
  }

  openUnownedToplevel(opts: { overlapMain?: boolean } = {}) {
    this.unownedToplevelOpen = true
    const win = this.windows.get(this.unownedToplevelHwnd)!
    win.visible = true
    win.enabled = true
    if (opts.overlapMain) {
      win.zOrder = 1
      win.bounds = [600, 170, 880, 410]
      win.targets = [{ name: '第二窗口计数', controlType: 'Button', enabled: true, bounds: { x: 620, y: 220, width: 180, height: 32 } }]
    } else {
      win.zOrder = 3
      win.bounds = [5, 340, 245, 560]
      win.targets = [{ name: '第二窗口计数', controlType: 'Button', enabled: true, bounds: { x: 25, y: 390, width: 180, height: 32 } }]
    }
  }

  closeUnownedToplevel() {
    this.unownedToplevelOpen = false
    this.windows.get(this.unownedToplevelHwnd)!.visible = false
  }

  setMainMinimized(minimized: boolean, restoreDelayPolls = 0) {
    const main = this.windows.get(this.mainHwnd)!
    main.minimized = minimized
    this.pendingRestorePolls = restoreDelayPolls
  }

  getNode(hwnd: bigint): SimWindowNode | undefined {
    return this.windows.get(hwnd) ?? this.extraWindows.find(w => w.hwnd === hwnd)
  }

  getMain() {
    return this.windows.get(this.mainHwnd)!
  }

  getOwnedPopup() {
    return this.windows.get(this.ownedPopupHwnd)!
  }

  getUnownedToplevel() {
    return this.windows.get(this.unownedToplevelHwnd)!
  }

  getChildPanel() {
    return this.windows.get(this.childPanelHwnd)!
  }

  isChildOf(parent: bigint, child: bigint): boolean {
    let cur = this.getNode(child)
    let depth = 0
    while (cur && depth < 64) {
      if (cur.parent === parent) return true
      if (cur.parent === 0n) return false
      cur = this.getNode(cur.parent)
      depth++
    }
    return false
  }

  getAncestor(hwnd: bigint, flags: number): bigint {
    const node = this.getNode(hwnd)
    if (!node) return 0n
    if (flags === 2) return node.root // GA_ROOT
    if (flags === 3) return node.rootOwner // GA_ROOTOWNER
    return node.parent || hwnd
  }

  getWindowRel(hwnd: bigint, cmd: number): bigint {
    const node = this.getNode(hwnd)
    if (!node) return 0n
    if (cmd === 4) return node.owner // GW_OWNER
    if (cmd === 6) {
      // GW_ENABLEDPOPUP
      if (hwnd === this.mainHwnd && !node.enabled && this.ownedPopupOpen) {
        return this.ownedPopupHwnd
      }
      return 0n
    }
    return 0n
  }

  addDeepChildChain(depth: number): bigint {
    this.deepChildDepth = depth
    let parent = this.mainHwnd
    let last = parent
    for (let i = 1; i <= depth; i++) {
      const h = BigInt(0x3000 + i)
      this.windows.set(h, {
        hwnd: h,
        pid: this.pid,
        thread: 101,
        root: this.mainHwnd,
        rootOwner: this.mainHwnd,
        owner: 0n,
        parent,
        bounds: [270, 500, 400, 620],
        clientInset: [0, 0, 0, 0],
        title: `deep-child-${i}`,
        app: 'dsh-desktop-fixture.exe',
        imagePath: 'C:\\Users\\Alice\\Apps\\dsh-desktop-fixture.exe',
        className: 'Panel',
        visible: true,
        enabled: true,
        minimized: false,
        hasOwner: false,
        zOrder: 2,
        passwordRegions: [],
        targets: [],
        clicks: 0,
        text: '',
        scrollOffsetY: 0,
      })
      parent = h
      last = h
    }
    return last
  }

  async renderWindowPng(node: SimWindowNode): Promise<Buffer> {
    const width = Math.max(32, node.bounds[2] - node.bounds[0])
    const height = Math.max(32, node.bounds[3] - node.bounds[1])
    const overlays: sharp.OverlayOptions[] = []
    if (this.visualCard && node.hwnd === this.mainHwnd) {
      overlays.push({
        input: {
          create: {
            width: 160,
            height: 80,
            channels: 4,
            background: this.visualCardVariant ? '#2e7d32ff' : '#2d58a8ff',
          },
        },
        left: 60,
        top: 240,
      })
    }
    let img = sharp({
      create: { width, height, channels: 3, background: '#f0f2ff' },
    })
    if (overlays.length > 0) {
      img = img.composite(overlays)
    }
    return await img.png().toBuffer()
  }

  createIdentityPort(): IdentityPort {
    const sim = this
    return {
      assertInteractive() {},
      process(pid: number) {
        const info = sim.processInfo.get(pid)
        if (!info) throw new NativeWindowError('exited', `目标进程 pid=${pid} 已退出或不可查询`)
        return { birth: info.birth, image: info.image, imagePath: info.imagePath }
      },
      window(hwndStr: string, pid: number) {
        const hwnd = BigInt(hwndStr)
        const node = sim.getNode(hwnd)
        if (!node || !node.visible || node.pid !== pid) {
          throw new NativeWindowError('exited', '目标窗口已退出')
        }
        if (node.minimized) {
          throw new NativeWindowError('minimized', '目标窗口已最小化')
        }
        const fgHwnd = sim.focusedHwnd.get(node.thread)
        const fgRoot = fgHwnd ? (sim.getNode(fgHwnd)?.root ?? fgHwnd) : hwnd
        return {
          x: node.bounds[0],
          y: node.bounds[1],
          width: node.bounds[2] - node.bounds[0],
          height: node.bounds[3] - node.bounds[1],
          foreground: fgRoot.toString(),
        }
      },
      windowShellInfo(hwndStr: string, pid: number) {
        const hwnd = BigInt(hwndStr)
        const node = sim.getNode(hwnd)
        if (!node || node.pid !== pid || !node.visible) {
          throw new NativeWindowError('exited', '目标窗口已关闭')
        }
        const popup = sim.getWindowRel(hwnd, 6)
        return {
          shellDesktop: false,
          className: node.className,
          hasOwner: node.hasOwner,
          isToolWindow: node.isToolWindow ?? false,
          enabled: node.enabled,
          ...(node.root > 0n ? { rootHwnd: node.root.toString() } : {}),
          ...(node.rootOwner > 0n ? { rootOwnerHwnd: node.rootOwner.toString() } : {}),
          ...(node.owner > 0n ? { ownerHwnd: node.owner.toString() } : {}),
          ...(popup !== 0n && popup !== hwnd ? { enabledPopupHwnd: popup.toString() } : {}),
        }
      },
      windowFamilyInfo(id: string) {
        if (!/^[1-9]\d{0,19}$/.test(id)) return undefined
        const hwnd = BigInt(id)
        if (hwnd <= 0n || hwnd > 0xffffffffffffffffn) return undefined
        const node = sim.getNode(hwnd)
        if (!node || !sim.processInfo.has(node.pid)) return undefined
        const bounds: readonly [number, number, number, number] = [
          node.bounds[0],
          node.bounds[1],
          node.bounds[2],
          node.bounds[3],
        ]
        const boundsOk = bounds[0] < bounds[2] && bounds[1] < bounds[3]
        return {
          alive: true,
          visible: node.visible && !node.minimized && boundsOk,
          enabled: node.enabled,
          pid: node.pid,
          root: node.root,
          rootOwner: node.rootOwner,
          owner: node.owner,
          enabledPopup: sim.getWindowRel(hwnd, 6),
          bounds,
        }
      },
      isChildWindow(parentId: string, childId: string) {
        if (!/^[1-9]\d{0,19}$/.test(parentId) || !/^[1-9]\d{0,19}$/.test(childId)) return false
        const parent = BigInt(parentId)
        const child = BigInt(childId)
        return parent > 0n && parent <= 0xffffffffffffffffn &&
          child > 0n && child <= 0xffffffffffffffffn &&
          sim.isChildOf(parent, child)
      },
      rawTopLevelCount() {
        return sim.visibleTopLevelNodes().length
      },
      enumVisibleTopLevel() {
        return sim.visibleTopLevelNodes().map(n => ({
          windowId: n.hwnd,
          pid: n.pid,
          title: n.title,
          bounds: { x: n.bounds[0], y: n.bounds[1], width: n.bounds[2] - n.bounds[0], height: n.bounds[3] - n.bounds[1] },
          zOrder: n.zOrder,
          hasOwner: n.hasOwner,
          isToolWindow: n.isToolWindow ?? false,
          enabled: n.enabled,
        }))
      },
      clientBounds(hwndStr: string, pid: number) {
        const node = sim.getNode(BigInt(hwndStr))
        if (!node || node.pid !== pid) throw new NativeWindowError('exited', '窗口不存在')
        const [l, t, r, b] = node.bounds
        const [il, it, ir, ib] = node.clientInset ?? [8, 32, 8, 8]
        return { x: l + il, y: t + it, width: Math.max(16, r - l - il - ir), height: Math.max(16, b - t - it - ib) }
      },
      activateWindow(hwndStr: string, pid: number) {
        sim.activateCalls.push({ hwnd: hwndStr, pid })
        const node = sim.getNode(BigInt(hwndStr))
        if (!node || node.pid !== pid) throw new NativeWindowError('exited', '无法激活已退出窗口')
        sim.focusedHwnd.set(node.thread, node.hwnd)
      },
      closeWindow(hwndStr: string, pid: number) {
        sim.closeCalls.push({ hwnd: hwndStr, pid })
        const hwnd = BigInt(hwndStr)
        const node = sim.getNode(hwnd)
        if (!node || node.pid !== pid) return
        if (hwnd === sim.ownedPopupHwnd) {
          sim.closeOwnedDialog()
        } else if (hwnd === sim.unownedToplevelHwnd) {
          sim.closeUnownedToplevel()
        } else {
          node.visible = false
        }
      },
      isWindowAliveAndVisible(hwndStr: string, pid: number) {
        const node = sim.getNode(BigInt(hwndStr))
        return Boolean(node && node.visible && node.pid === pid)
      },
      restoreWindow(hwndStr: string, pid: number) {
        const node = sim.getNode(BigInt(hwndStr))
        if (!node || node.pid !== pid) throw new NativeWindowError('exited', '窗口已退出')
        if (sim.pendingRestorePolls <= 0) {
          node.minimized = false
        }
      },
      restoredWindow(hwndStr: string, pid: number) {
        const node = sim.getNode(BigInt(hwndStr))
        if (!node || node.pid !== pid) throw new NativeWindowError('exited', '窗口已退出')
        if (sim.pendingRestorePolls > 0) {
          sim.pendingRestorePolls--
          if (sim.pendingRestorePolls === 0) node.minimized = false
          throw new NativeWindowError('minimized', '窗口仍在恢复中')
        }
        const bounds = { x: node.bounds[0], y: node.bounds[1], width: node.bounds[2] - node.bounds[0], height: node.bounds[3] - node.bounds[1] }
        const fgHwnd = sim.focusedHwnd.get(node.thread)
        const fgRoot = fgHwnd ? (sim.getNode(fgHwnd)?.root ?? fgHwnd) : BigInt(hwndStr)
        const rect = { ...bounds, foreground: fgRoot.toString() }
        return { rect, bounds }
      },
      responsive(hwndStr: string) {
        const node = sim.getNode(BigInt(hwndStr))
        return Boolean(node && node.visible)
      },
      acquireLease() {
        sim.leaseCount++
        return () => { sim.leaseReleaseCount++ }
      },
      movePointer(x: number, y: number) {
        sim.movePointerCalls.push({ x, y })
      },
    }
  }

  visibleTopLevelNodes(): SimWindowNode[] {
    const out: SimWindowNode[] = []
    for (const node of this.windows.values()) {
      if (node.parent === 0n && node.visible && node.root === node.hwnd) {
        out.push(node)
      }
    }
    for (const extra of this.extraWindows) {
      if (extra.visible) out.push(extra)
    }
    return out
  }

  createDriverPort(): DriverPort {
    const sim = this
    return {
      async listWindows() {
        return {
          windows: sim.visibleTopLevelNodes().map(n => ({
            windowId: n.hwnd,
            pid: n.pid,
            title: n.title,
            appName: n.app,
            bounds: { x: n.bounds[0], y: n.bounds[1], width: n.bounds[2] - n.bounds[0], height: n.bounds[3] - n.bounds[1] },
            isOnScreen: n.visible,
            minimized: n.minimized,
          })),
        }
      },
      async getWindowState(req) {
        const node = sim.getNode(req.windowId)
        if (!node) throw new NativeWindowError('exited', 'window not found')
        if (sim.resizeOnNextCapture) {
          sim.resizeOnNextCapture = false
          node.bounds = [node.bounds[0], node.bounds[1], node.bounds[2] + 60, node.bounds[3] + 40]
        }
        const png = await sim.renderWindowPng(node)
        const bounds = { x: node.bounds[0], y: node.bounds[1], width: node.bounds[2] - node.bounds[0], height: node.bounds[3] - node.bounds[1] }
        const treeLines: string[] = []
        const elements: any[] = []
        if (req.includeAccessibilityTree) {
          for (let i = 0; i < node.targets.length; i++) {
            const tgt = node.targets[i]
            const idTag = sim.sdkAliases && i === 0 ? '[id=66646] ' : ''
            treeLines.push(`${idTag}${tgt.controlType} "${tgt.name}"`)
            elements.push({
              elementIndex: BigInt(66646 + i),
              ...(sim.sdkAliases && i === 0 ? { elementToken: '66646' } : {}),
              role: tgt.controlType,
              depth: 1,
              label: tgt.name,
              frame: { x: tgt.bounds.x - node.bounds[0], y: tgt.bounds.y - node.bounds[1], w: tgt.bounds.width, h: tgt.bounds.height },
            })
          }
          if (sim.scannerIncludesOwnedSubtree && sim.ownedPopupOpen) {
            const popup = sim.getOwnedPopup()
            for (let j = 0; j < popup.targets.length; j++) {
              const pt = popup.targets[j]
              treeLines.push(`${pt.controlType} "${pt.name}"`)
              elements.push({
                elementIndex: BigInt(66700 + j),
                role: pt.controlType,
                depth: 1,
                label: pt.name,
                frame: { x: pt.bounds.x - node.bounds[0], y: pt.bounds.y - node.bounds[1], w: pt.bounds.width, h: pt.bounds.height },
              })
            }
          }
        }
        return {
          pid: node.pid,
          windowId: node.hwnd,
          screenshotFrameValid: true,
          windowBounds: bounds,
          images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
          treeMarkdown: treeLines.join('\n'),
          truncated: false,
          elementsComplete: true,
          degraded: false,
          elements,
        }
      },
      async getDesktopState() {
        const png = await sharp({ create: { width: 1280, height: 800, channels: 3, background: '#dde4f2' } }).png().toBuffer()
        return {
          isError: false,
          text: 'ok',
          degraded: false,
          rawJson: '{}',
          images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
        }
      },
      async callTool(tool, json) {
        const args = JSON.parse(json) as Record<string, unknown>
        sim.sdkCalls.push({ tool, args })
        if (sim.onSdkCall) {
          return await sim.onSdkCall(tool, args)
        }
        if (sim.postDispatchUnknown) {
          return { isError: true, errorCode: 'POST_DISPATCH_TIMEOUT', text: 'post-dispatch uncertain timeout', rawJson: '{}', images: [], degraded: false }
        }
        const hwnd = BigInt(String(args.window_id ?? sim.mainHwnd))
        const node = sim.windows.get(hwnd)
        if (node && tool === 'click') {
          node.clicks++
          if (sim.visualCard) sim.visualCardVariant = !sim.visualCardVariant
        }
        if (node && tool === 'type_text' && typeof args.text === 'string') {
          node.text += args.text
        }
        return {
          isError: false,
          text: sim.customMessage ?? 'ok',
          rawJson: '{}',
          images: [],
          degraded: false,
        }
      },
      async shutdown() {},
    }
  }

  createBackgroundInputPort(): BackgroundInputPort & Record<string, unknown> {
    const sim = this
    const port: BackgroundInputPort & Record<string, unknown> = {
      withPerMonitorV2<T>(op: () => T) { return op() },
      sessionOf(pid: number) {
        return sim.processInfo.get(pid)?.sessionId
      },
      window(hwnd: bigint) {
        const node = sim.windows.get(hwnd)
        if (!node || !node.visible) return undefined
        return {
          pid: node.pid,
          thread: node.thread,
          root: node.root,
          rootOwner: node.rootOwner,
          owner: node.owner,
          bounds: node.bounds,
          enabled: node.enabled,
        }
      },
      isChild(parent: bigint, child: bigint) {
        return sim.isChildOf(parent, child)
      },
      enabledPopup(hwnd: bigint) {
        return sim.getWindowRel(hwnd, 6)
      },
      getAncestor(hwnd: bigint, flags: number) {
        return sim.getAncestor(hwnd, flags)
      },
      getWindow(hwnd: bigint, cmd: number) {
        return sim.getWindowRel(hwnd, cmd)
      },
      focus(thread: number) {
        return sim.focusedHwnd.get(thread) ?? 0n
      },
      standardEdit(hwnd: bigint) {
        return sim.windows.get(hwnd)?.standardEdit === true
      },
      replaceSelection(hwnd: bigint, text: string) {
        sim.bgReplaceCalls.push({ hwnd, text })
        if (sim.postDispatchUnknown) return 'unknown'
        const node = sim.windows.get(hwnd)
        if (node) node.text = text
        return 'delivered'
      },
      clientPoint(hwnd: bigint, point: { x: number; y: number }) {
        const node = sim.windows.get(hwnd)
        if (!node) return undefined
        const [l, t, r, b] = node.bounds
        const [il, it, ir, ib] = node.clientInset ?? [0, 0, 0, 0]
        const cl = l + il
        const ct = t + it
        const cw = Math.max(1, r - l - il - ir)
        const ch = Math.max(1, b - t - it - ib)
        return { x: point.x - cl, y: point.y - ct, width: cw, height: ch }
      },
      childAt(hwnd: bigint, clientPt: { x: number; y: number }) {
        const parentNode = sim.windows.get(hwnd)
        if (!parentNode) return 0n
        const [pl, pt] = parentNode.bounds
        const [il, it] = parentNode.clientInset ?? [0, 0, 0, 0]
        const sx = pl + il + clientPt.x
        const sy = pt + it + clientPt.y

        // Deep chain test
        if (sim.deepChildDepth > 32 && hwnd === sim.mainHwnd) {
          return BigInt(0x3001)
        }
        if (sim.deepChildDepth > 32 && hwnd >= 0x3001n && hwnd < BigInt(0x3000 + sim.deepChildDepth)) {
          return hwnd + 1n
        }

        // Check direct children of `hwnd`
        for (const candidate of sim.windows.values()) {
          if (candidate.parent === hwnd && candidate.visible && candidate.enabled) {
            const [cl, ct, cr, cb] = candidate.bounds
            if (sx >= cl && sx < cr && sy >= ct && sy < cb) {
              return candidate.hwnd
            }
          }
        }
        return hwnd
      },
      hitTest() { return 1 },
      scanCode() { return 0x1c },
      withControlState<T>(_thread: number, op: () => T) { return op() },
      withModifierState<T>(_thread: number, _mods: { control?: boolean; shift?: boolean }, op: () => T) { return op() },
      send(hwnd: bigint, message: number, wParam: bigint, lParam: bigint) {
        sim.bgSendCalls.push({ hwnd, message, wParam, lParam })
        if (sim.postDispatchUnknown) return 'unknown'
        const node = sim.windows.get(hwnd)
        if (node && (message === 0x201 || message === 0x204)) {
          node.clicks++
        }
        return 'delivered'
      },
    }
    return port
  }

  createBackgroundScrollPort(): BackgroundScrollPort & Record<string, unknown> {
    const sim = this
    const inputPort = this.createBackgroundInputPort()
    return {
      withPerMonitorV2: inputPort.withPerMonitorV2,
      sessionOf: inputPort.sessionOf,
      window: inputPort.window,
      isChild: inputPort.isChild,
      getAncestor: inputPort.getAncestor,
      getWindow: inputPort.getWindow,
      clientPoint: inputPort.clientPoint,
      childAt: inputPort.childAt,
      sendWheel(hwnd: bigint, wParam: bigint, lParam: bigint) {
        sim.bgWheelCalls.push({ hwnd, wParam, lParam })
        if (sim.postDispatchUnknown) return 'unknown'
        const node = sim.windows.get(hwnd)
        if (node) node.scrollOffsetY += 120
        return 'delivered'
      },
      sendHWheel(hwnd: bigint, wParam: bigint, lParam: bigint) {
        sim.bgHWheelCalls.push({ hwnd, wParam, lParam })
        if (sim.postDispatchUnknown) return 'unknown'
        return 'delivered'
      },
    }
  }

  createPrivacyScanner() {
    const sim = this
    return async (hwndStr: string, pid: number, options?: { targetStability?: boolean }): Promise<PrivacyScan> => {
      if (sim.scannerIncomplete) {
        return { complete: false, passwordRegions: [], reason: 'privacy-scan-unavailable' }
      }
      if (sim.resizeBeforeFinish) {
        sim.resizeBeforeFinish = false
        const main = sim.getMain()
        main.bounds = [main.bounds[0], main.bounds[1], main.bounds[2] + 50, main.bounds[3] + 50]
      }
      const hwnd = BigInt(hwndStr)
      const node = sim.windows.get(hwnd) ?? sim.extraWindows.find(w => w.hwnd === hwnd)
      if (!node || node.pid !== pid) {
        return { complete: false, passwordRegions: [], reason: 'privacy-scan-unavailable' }
      }
      const targets: PrivacyTarget[] = node.targets.map((t, i) => {
        const base: PrivacyTarget = {
          ...t,
          bounds: { ...t.bounds },
          ...(options?.targetStability ? {
            secondBounds: (sim.unstableTarget && i === 0)
              ? { ...t.bounds, x: t.bounds.x + 5 }
              : { ...t.bounds },
          } : {}),
        }
        return base
      })
      if (sim.shadowedVisual && hwnd === sim.mainHwnd) {
        targets.push({
          name: '卡片覆盖按钮',
          controlType: 'Button',
          enabled: true,
          bounds: { x: 310, y: 340, width: 160, height: 80 },
          ...(options?.targetStability ? { secondBounds: { x: 310, y: 340, width: 160, height: 80 } } : {}),
        })
      }
      const ownedPopupTargets = (hwnd === sim.mainHwnd && sim.scannerIncludesOwnedSubtree && sim.ownedPopupOpen)
        ? sim.getOwnedPopup().targets.length
        : 0
      if (hwnd === sim.mainHwnd && sim.scannerIncludesOwnedSubtree && sim.ownedPopupOpen) {
        const popup = sim.getOwnedPopup()
        for (const pt of popup.targets) {
          targets.push({
            ...pt,
            bounds: { ...pt.bounds },
            ...(options?.targetStability ? { secondBounds: { ...pt.bounds } } : {}),
            sourceWindow: popup.title,
            sourceHwnd: sim.ownedPopupHwnd.toString(),
            uncaptured: true,
          } as PrivacyTarget)
        }
      }
      return {
        complete: true,
        passwordRegions: [...node.passwordRegions],
        targets,
        windowTitle: node.title,
        ownedPopupTargets,
      }
    }
  }

  createClipboardPort(): ClipboardPort {
    const sim = this
    return {
      async readText() {
        sim.clipboardReadCalls++
        return { hasText: sim.clipboardText.length > 0, text: sim.clipboardText }
      },
      async writeText(text: string) {
        sim.clipboardWriteCalls++
        sim.clipboardText = text
      },
    }
  }
}

export interface E2EToolResult {
  isError: boolean
  parsed: any
  text: string
  structuredContent: any
  imageAttachments: Array<{ attachmentId: string; mediaType: string; width: number; height: number; bytes: number }>
}

export interface E2EHost {
  ctx: Context
  controller: VirtualDesktopController
  runtime: NativeRuntime
  sim: WindowFamilySim
  requests: ApprovalRequest[]
  attachmentsSaved: Map<string, Buffer>
  exportPaths: string[]
  callTool(name: string, args?: Record<string, unknown>, opts?: { signal?: AbortSignal; omitAgent?: boolean }): Promise<E2EToolResult>
  getTools(): ReturnType<Context['tools']['schemas']>
  openAndSelectMain(): Promise<{ state: DesktopRuntimeState; windows: DesktopWindow[]; main: DesktopWindow }>
  captureWindow(opts?: { mode?: 'image' | 'uia' | 'changed'; source?: 'window' | 'desktop'; crop?: { x: number; y: number; width: number; height: number }; includeTree?: boolean; maxTreeChars?: number; includeTargets?: boolean }): Promise<any>
  disconnectTransport(reason?: string): void
}

export async function createE2EHost(t: TestContext, options: E2EHostOptions = {}): Promise<E2EHost> {
  const ctx = new Context()
  const historyDir = await mkdtemp(join(tmpdir(), 'dsh-vd-e2e-history-'))
  const exportPaths: string[] = []
  t.after(async () => {
    await rm(historyDir, { recursive: true, force: true }).catch(() => {})
    for (const p of exportPaths) {
      await rm(p, { force: true }).catch(() => {})
    }
  })

  await mountToolHost(ctx)

  const sim = new WindowFamilySim(options)
  const requests: ApprovalRequest[] = []
  const attachmentsSaved = new Map<string, Buffer>()
  const cfg = options.config ?? {}
  const backend: DesktopBackend = options.backend ?? 'windows-child-session'
  const isChildBackend = backend === 'windows-child-session'
  let transportDisconnected = false
  let currentConnectionId: string | undefined
  let currentStatus: DesktopRuntimeState['status'] = 'disabled'
  const history = new SessionHistory(historyDir)

  const agent = {
    session: { requestHeader: () => undefined },
    options: { provider: 'qa', model: 'vision' },
  } as unknown as NonNullable<ToolExecution['agent']>

  if (!options.omitApproval) {
    ctx.provide('approval', {
      config: { get policy() { return options.approvalPolicy ?? 'ask' } },
      overrideOf: () => undefined,
      async request(request: ApprovalRequest) {
        requests.push(request)
        return options.approvalDecision ?? 'allowed-once'
      },
    } as unknown as Context['approval'])
  }

  const sandboxMode = options.sandboxMode ?? 'danger-full-access'
  const preset = options.permissionPreset ?? 'danger-full-access'
  ctx.provide('sandboxPolicy', {
    resolve: () => ({ mode: sandboxMode }),
  } as unknown as Context['sandboxPolicy'])
  ctx.provide('permissionPresets', {
    current: () => preset,
  } as unknown as Context['permissionPresets'])
  ctx.provide('llm', {
    resolveModelInfo: async () => ({ inputModalities: options.inputModalities ?? ['image'] }),
  } as unknown as Context['llm'])

  if (!options.omitAttachments) {
    ctx.provide('attachments', {
      saveImage: async (input: SaveImageAttachment) => {
        const buf = Buffer.from(input.data)
        const sha = createHash('sha256').update(buf).digest('hex')
        attachmentsSaved.set(sha, buf)
        const meta = await sharp(buf).metadata().catch(() => ({ width: 2, height: 2 }))
        return {
          attachmentId: AttachmentId(sha),
          mediaType: input.mediaType,
          width: meta.width ?? 2,
          height: meta.height ?? 2,
          bytes: buf.length,
        }
      },
    } as unknown as Context['attachments'])
  }

  const routing: ChildWindowRouting = cfg.childWindowRouting ?? 'family'
  const bgInput = new WindowsBackgroundInput(sim.createBackgroundInputPort(), routing)
  const bgScroller = new WindowsBackgroundScroller(sim.createBackgroundScrollPort(), routing)

  const runtimeLimits: Record<string, unknown> = {
    frameAgeMs: cfg.frameAgeMs ?? 60_000,
    maxDimension: cfg.screenshotMaxDimension ?? 1280,
    imageBytes: cfg.screenshotMaxBytes ?? 512_000,
    privacy: cfg.privacy,
    visualCandidates: cfg.visualCandidates ?? { enabled: true, maxCandidates: 8, budgetMs: 120, minRegionHeightPx: 32, maxRegionAspectRatio: 8 },
    redactionMode: cfg.redactionMode ?? 'mask',
    ...(cfg.childWindowRouting !== undefined ? { childWindowRouting: cfg.childWindowRouting } : {}),
  }

  const runtime = new NativeRuntime(
    runtimeLimits as any,
    sim.createIdentityPort(),
    () => sim.createDriverPort(),
    bgScroller,
    isChildBackend,
    bgInput,
    sim.createPrivacyScanner(),
    sim.createClipboardPort(),
  )

  const dispatch = createChildDispatcher(
    {
      childSessionId: sim.childSessionId,
      assertSession() {
        if (transportDisconnected) throw new Error('Child session disconnected')
      },
      assertPid(pid: number) {
        const info = sim.processInfo.get(pid)
        if (!info) throw new NativeWindowError('exited', `目标进程 pid=${pid} 已退出`)
        if (info.sessionId !== sim.childSessionId) throw new NativeWindowError('identity-changed', '进程不在子会话中')
      },
    },
    async (method, payload) => {
      switch (method) {
        case 'status':
          return runtime.statusSnapshot()
        case 'enable':
          return await runtime.enable()
        case 'windows':
          return await runtime.listWindows()
        case 'select': {
          const p = payload as { windowId: string; foreground: boolean; expectedEpoch?: number }
          return await runtime.select(p.windowId, p.foreground, p.expectedEpoch)
        }
        case 'capture': {
          const p = payload as {
            source: 'window' | 'desktop'
            crop?: { x: number; y: number; width: number; height: number }
            check?: ValueCheck
            verifyVisual?: boolean
            includeTree?: boolean
            maxTreeChars?: number
            includeTargets?: boolean
          }
          return await runtime.capture(p.source, p.crop, p.check, p.verifyVisual, {
            includeTree: p.includeTree,
            maxTreeChars: p.maxTreeChars,
            includeTargets: p.includeTargets,
          })
        }
        case 'execute':
          return await runtime.execute(payload)
        case 'windowControl':
          return await runtime.windowControl(payload)
        case 'clipboard':
          return await runtime.clipboard(payload)
        case 'restore': {
          const p = payload as { windowId: string; pid: number; expectedEpoch: number }
          return await runtime.restore(p.windowId, p.pid, p.expectedEpoch)
        }
        case 'pause':
          return await runtime.pause(false)
        case 'resume':
          return await runtime.resume()
        case 'stop':
          return await runtime.pause(true)
        case 'shutdown':
          return await runtime.pause(true)
        default:
          throw new Error(`Unsupported bridge method: ${method}`)
      }
    },
  )

  const decorateState = (s: DesktopRuntimeState): DesktopRuntimeState => {
    currentStatus = s.status
    if (!isChildBackend) {
      return {
        ...s,
        backend: 'windows-attended',
        isolated: false,
        capabilities: { ...s.capabilities, clipboard: false },
      }
    }
    if (transportDisconnected || ['disabled', 'stopped', 'failed'].includes(s.status)) {
      const { connectionId: _c, parentSessionId: _p, childSessionId: _ch, windowDiscovery: _wd, ...rest } = s as any
      return {
        ...rest,
        backend: 'windows-child-session',
        isolated: false,
        status: transportDisconnected ? 'failed' : s.status,
        window: transportDisconnected ? null : s.window,
        foregroundAllowed: false,
        inputMode: 'ask-each-action',
        lastResult: transportDisconnected ? '画中画子会话连接已断开' : s.lastResult,
        capabilities: { windowCapture: true, desktopCapture: true, regionCapture: true, clipboard: false, autonomousTask: false },
      }
    }
    return {
      ...s,
      backend: 'windows-child-session',
      isolated: true,
      ...(currentConnectionId ? { connectionId: currentConnectionId } : {}),
      parentSessionId: sim.parentSessionId,
      childSessionId: sim.childSessionId,
      capabilities: { ...s.capabilities, desktopCapture: true, clipboard: true },
    }
  }

  let reqCounter = 0
  const callBridge = async (method: any, payload: unknown, signal: AbortSignal) => {
    if (transportDisconnected) {
      throw Object.assign(new Error('画中画控制通道已断开'), { nextTool: 'desktop_open_child_session', retryable: true, retryAfterMs: 500 })
    }
    if (!isChildBackend) {
      // Non-isolated windows-attended route goes directly to runtime without child bridge
      switch (method) {
        case 'enable': return decorateState(await runtime.enable())
        case 'status': return decorateState(runtime.statusSnapshot())
        case 'windows': return await runtime.listWindows()
        case 'select': {
          const p = payload as { windowId: string; foreground: boolean; expectedEpoch?: number }
          return decorateState(await runtime.select(p.windowId, p.foreground, p.expectedEpoch))
        }
        case 'capture': {
          const p = payload as { source: 'window' | 'desktop'; crop?: any; check?: ValueCheck; verifyVisual?: boolean; includeTree?: boolean; maxTreeChars?: number; includeTargets?: boolean }
          return await runtime.capture(p.source, p.crop, p.check, p.verifyVisual, { includeTree: p.includeTree, maxTreeChars: p.maxTreeChars, includeTargets: p.includeTargets })
        }
        case 'execute': return await runtime.execute(payload)
        case 'restore': {
          const p = payload as { windowId: string; pid: number; expectedEpoch: number }
          return await runtime.restore(p.windowId, p.pid, p.expectedEpoch)
        }
        case 'pause': return decorateState(await runtime.pause(false))
        case 'resume': return decorateState(await runtime.resume())
        case 'stop': return decorateState(await runtime.pause(true))
        default: throw new Error(`Attended mode does not support ${method}`)
      }
    }
    return await dispatch({ version: 1, id: randomUUID(), method, payload } as any, signal)
  }

  const nativeAdapter = {
    async status(signal: AbortSignal): Promise<DesktopRuntimeState> {
      signal.throwIfAborted()
      if (transportDisconnected) {
        return decorateState(runtime.statusSnapshot())
      }
      return decorateState(runtime.statusSnapshot())
    },
    async enable(signal: AbortSignal, targetBackend: DesktopBackend = backend): Promise<DesktopRuntimeState> {
      signal.throwIfAborted()
      if (targetBackend !== backend) {
        throw new Error(`E2E host configured for backend=${backend}`)
      }
      transportDisconnected = false
      currentConnectionId = randomUUID()
      const state = decorateState((await callBridge('enable', runtimeLimits, signal)) as DesktopRuntimeState)
      if (isChildBackend && currentConnectionId) {
        await history.connected(currentConnectionId, sim.childSessionId)
      }
      return state
    },
    async windows(signal: AbortSignal): Promise<DesktopWindow[]> {
      return (await callBridge('windows', null, signal)) as DesktopWindow[]
    },
    async launch() {
      throw new Error('launch not wired in WindowFamilySim')
    },
    async select(windowId: string, foreground: boolean, signal: AbortSignal, expectedEpoch?: number): Promise<DesktopRuntimeState> {
      const state = (await callBridge('select', { windowId, foreground: isChildBackend ? false : foreground, ...(expectedEpoch !== undefined ? { expectedEpoch } : {}) }, signal)) as DesktopRuntimeState
      return decorateState(state)
    },
    async restore(windowId: string, pid: number, connectionId: string, expectedEpoch: number, signal: AbortSignal): Promise<RestoreWindowResult> {
      const state = runtime.snapshot()
      if (state.connectionId && state.connectionId !== connectionId) throw new Error('connectionId mismatch')
      const res = (await callBridge('restore', { windowId, pid, expectedEpoch }, signal)) as any
      if (res.state === 'restoring') return res
      const { state: st, verified, nextTool, ...rest } = res
      return { ...decorateState(rest), status: 'enabled', state: st, verified, nextTool } as RestoreWindowResult
    },
    async windowControl(action: WindowControlAction, windowId: string | undefined, operationId: string, connectionId: string, expectedEpoch: number, signal: AbortSignal): Promise<WindowControlResult> {
      if (currentConnectionId !== connectionId) throw Object.assign(new Error('connection mismatch'), { reason: 'identity-changed' })
      const res = (await callBridge('windowControl', { action, ...(windowId ? { windowId } : {}), operationId, expectedEpoch }, signal)) as WindowControlResult
      return { ...res, state: decorateState(res.state) as any }
    },
    async clipboard(op: ClipboardOp, text: string | undefined, operationId: string, connectionId: string, expectedEpoch: number, signal: AbortSignal): Promise<ClipboardResult> {
      if (currentConnectionId !== connectionId) throw Object.assign(new Error('connection mismatch'), { reason: 'identity-changed' })
      const payload = op === 'write' ? { op, text: text ?? '', operationId, expectedEpoch } : { op, operationId, expectedEpoch }
      return (await callBridge('clipboard', payload, signal)) as ClipboardResult
    },
    async capture(source: 'window' | 'desktop', crop: unknown, signal: AbortSignal, check?: ValueCheck, verifyVisual = false, captureOptions?: CaptureOptions): Promise<DesktopFrame> {
      return (await callBridge('capture', {
        source,
        ...(crop !== undefined ? { crop } : {}),
        ...(check !== undefined ? { check } : {}),
        ...(verifyVisual ? { verifyVisual: true } : {}),
        ...(captureOptions?.includeTree !== undefined ? { includeTree: captureOptions.includeTree } : {}),
        ...(captureOptions?.maxTreeChars !== undefined ? { maxTreeChars: captureOptions.maxTreeChars } : {}),
        ...(captureOptions?.includeTargets !== undefined ? { includeTargets: captureOptions.includeTargets } : {}),
      }, signal)) as DesktopFrame
    },
    async execute(operation: unknown, signal: AbortSignal): Promise<DesktopReceipt> {
      return (await callBridge('execute', operation, signal)) as DesktopReceipt
    },
    async control(command: 'pause' | 'resume' | 'stop', signal: AbortSignal): Promise<DesktopRuntimeState> {
      const res = (await callBridge(command, null, signal)) as DesktopRuntimeState
      if (command === 'stop' && isChildBackend) await history.released()
      return decorateState(res)
    },
    trackOwnedChildRelease() {
      const had = currentConnectionId !== undefined && ['observing', 'enabled', 'paused'].includes(currentStatus)
      return () => (had ? [sim.pid] : [])
    },
    async resetChildSession(signal: AbortSignal): Promise<DesktopRuntimeState> {
      if (!isChildBackend && currentConnectionId) throw new Error('reset 仅清理本插件拥有的子会话')
      await runtime.pause(true).catch(() => {})
      if (isChildBackend) await history.released()
      currentConnectionId = undefined
      transportDisconnected = false
      return decorateState(runtime.snapshot())
    },
    previewWindow() { return undefined },
    async childSessionHistory(signal: AbortSignal): Promise<ChildSessionHistory> {
      return await history.status(() => !transportDisconnected && isChildBackend && currentConnectionId !== undefined && ['observing', 'enabled', 'paused'].includes(currentStatus), signal)
    },
    consumePendingPreviewAutoRestore() { return false },
    async recordPreviewPreference() {},
    beginHostShutdown() {},
    async close() {
      await runtime.pause(true).catch(() => {})
    },
  } as unknown as NativeSession

  const worker = {
    pid: process.pid,
    async start() {},
    async request() { reqCounter++; return { sequence: reqCounter } },
    async close() {},
  } as unknown as DiagnosticWorker

  const planner = {
    async routes() { return [] },
    async check() {},
    async step() { throw new Error('planner unused') },
    async journal() { return { append() {}, async close() {} } },
  } as unknown as TaskPlanner
  const tasks = new DesktopTasks(nativeAdapter, planner)

  const controller = new VirtualDesktopController(ctx, worker, nativeAdapter, tasks, {
    experimentalTasks: cfg.experimentalTasks ?? false,
    allowLaunchArgs: cfg.allowLaunchArgs ?? false,
    launchAllowedRoots: cfg.launchAllowedRoots ?? [],
    redactionMode: cfg.redactionMode ?? 'mask',
    includeDeprecatedTools: cfg.includeDeprecatedTools ?? true,
  })
  await controller.initialize(new AbortController().signal)
  registerNativeTools(ctx, controller)

  // Register desktop_get_diagnostics matching src/index.ts
  ctx.tools.register(defineTool({
    name: 'desktop_get_diagnostics',
    description: '读取真实桌面连接、启动权限、画中画预览和下一步指引。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      const desktop = await controller.desktopStatus(exec.signal)
      const childSessionHistory = await controller.childSessionHistory(exec.signal)
      const lost = lostChildSessionFor(desktop, childSessionHistory)
      const { window, windowDiscovery, ...connection } = describeDesktopConnection(desktop)
      const childStartPermission = resolveChildStartPermission(ctx, exec.agent)
      return redactDiagnostics({
        ...(pluginBuild ? { plugin: pluginBuild } : {}),
        platform: { ...platformSupport() },
        diagnosticChannel: { ...controller.snapshot() },
        desktop: {
          ...connection,
          window: window ? { ...window } : null,
          ...(windowDiscovery ? { windowDiscovery: { ...windowDiscovery, filtered: { ...windowDiscovery.filtered } } } : {}),
        },
        pipProfile,
        childStartPermission,
        preview: controller.previewStatus(desktop.connectionId),
        childSessionHistory,
        ...desktopGuidance(desktop, childStartPermission, sessionApprovalPolicy(ctx, exec.agent) === 'never'),
        ...(lost ? { nextTool: lost.nextTool, guidance: lost.hint } : {}),
        completionPolicy: 'external-evaluator-required',
      })
    },
  }))

  t.after(async () => {
    await controller.close().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
  })

  const callTool = async (name: string, args: Record<string, unknown> = {}, opts: { signal?: AbortSignal; omitAgent?: boolean } = {}): Promise<E2EToolResult> => {
    const { results } = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) }],
      ...(opts.omitAgent ? {} : { agent }),
      signal: opts.signal ?? AbortSignal.timeout(15_000),
    })
    const result = results[0].result as any
    const text = result.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n')
    const imageAttachments = result.content
      .filter((b: any) => b.type === 'image' && b.attachment)
      .map((b: any) => b.attachment)
    let parsed: any = result.structuredContent
    if (text) {
      try { parsed = JSON.parse(text) } catch { parsed = text }
    }
    if (name === 'desktop_export_diagnostics' && parsed && typeof parsed.filePath === 'string') {
      exportPaths.push(parsed.filePath)
    }
    return {
      isError: Boolean(result.isError),
      parsed,
      text,
      structuredContent: result.structuredContent,
      imageAttachments,
    }
  }

  return {
    ctx,
    controller,
    runtime,
    sim,
    requests,
    attachmentsSaved,
    exportPaths,
    callTool,
    getTools: () => ctx.tools.getAll().filter(s => s.name.startsWith('desktop_')),
    async openAndSelectMain() {
      const opened = await callTool('desktop_open_child_session', {})
      assert.equal(opened.isError, false, `open_child_session failed: ${opened.text}`)
      const winList = await callTool('desktop_get_windows', {})
      assert.equal(winList.isError, false, `get_windows failed: ${winList.text}`)
      const windows = winList.parsed as DesktopWindow[]
      const main = windows.find(w => w.title === 'DSH Desktop Test Fixture')
      assert.ok(main, 'main fixture window must be listed')
      const selected = await callTool('desktop_select_window', { windowId: main.id })
      assert.equal(selected.isError, false, `select_window failed: ${selected.text}`)
      return { state: selected.parsed as DesktopRuntimeState, windows, main }
    },
    async captureWindow(opts = {}) {
      const res = await callTool('desktop_get_screenshot', opts)
      assert.equal(res.isError, false, `get_screenshot failed: ${res.text}`)
      return res.parsed
    },
    disconnectTransport() {
      transportDisconnected = true
      void history.lost()
    },
  }
}

// ============================================================================
// Component 2: Isolated DesktopFixture Process Launcher + Win32 Inspector
// ============================================================================

export interface FixtureState {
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

export interface InspectedWin32Window {
  hwnd: bigint
  pid: number
  title: string
  className: string
  visible: boolean
  enabled: boolean
  iconic: boolean
  isWindow: boolean
  gaRoot: bigint
  gaRootOwner: bigint
  gwOwner: bigint
  gwEnabledPopup: bigint
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
}

export interface Win32FixtureInspector {
  withPerMonitorV2<T>(fn: () => T): T
  listVisibleTopLevelForPid(pid: number): bigint[]
  listChildWindows(parentHwnd: bigint): bigint[]
  inspectWindow(hwnd: bigint): InspectedWin32Window
  isChild(parentHwnd: bigint, childHwnd: bigint): boolean
  isWindow(hwnd: bigint): boolean
  isEnabled(hwnd: bigint): boolean
  isIconic(hwnd: bigint): boolean
  childFromScreenPoint(parentHwnd: bigint, screenX: number, screenY: number): bigint
  postClose(hwnd: bigint): boolean
  restoreWindow(hwnd: bigint): boolean
  createRealWin32Port(): Record<string, any>
}

let cachedInspector: Win32FixtureInspector | null = null

export async function getWin32Inspector(): Promise<Win32FixtureInspector> {
  if (cachedInspector) return cachedInspector
  assert.equal(IS_WIN_X64, true, 'Win32 inspector requires win32 x64')
  const { default: koffi } = await import('koffi')
  const user = koffi.load('user32.dll')
  const enumProto = koffi.proto('__stdcall', 'int', ['uintptr_t', 'intptr_t'])
  const PointStruct = koffi.struct('E2E_POINT', { x: 'int32_t', y: 'int32_t' })
  const enumWindowsFn = user.func('__stdcall', 'EnumWindows', 'int', [koffi.pointer(enumProto), 'intptr_t'])
  const enumChildWindowsFn = user.func('__stdcall', 'EnumChildWindows', 'int', ['uintptr_t', koffi.pointer(enumProto), 'intptr_t'])
  const getAncestor = user.func('uintptr_t __stdcall GetAncestor(uintptr_t hwnd, uint32_t flags)')
  const getWindow = user.func('uintptr_t __stdcall GetWindow(uintptr_t hwnd, uint32_t cmd)')
  const isChildFn = user.func('int __stdcall IsChild(uintptr_t hWndParent, uintptr_t hWnd)')
  const isWindowFn = user.func('int __stdcall IsWindow(uintptr_t hwnd)')
  const isWindowVisibleFn = user.func('int __stdcall IsWindowVisible(uintptr_t hwnd)')
  const isWindowEnabledFn = user.func('int __stdcall IsWindowEnabled(uintptr_t hwnd)')
  const isIconicFn = user.func('int __stdcall IsIconic(uintptr_t hwnd)')
  const getWindowRectFn = user.func('int __stdcall GetWindowRect(uintptr_t hwnd, _Out_ int32_t* rect)')
  const getPidFn = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t* pid)')
  const getWindowTextWFn = user.func('int __stdcall GetWindowTextW(uintptr_t hwnd, _Out_ uint16_t* text, int maxCount)')
  const getClassNameWFn = user.func('int __stdcall GetClassNameW(uintptr_t hwnd, _Out_ uint16_t* text, int maxCount)')
  const screenToClientFn = user.func('int __stdcall ScreenToClient(uintptr_t hwnd, _Inout_ E2E_POINT* pt)')
  const childWindowFromPointExFn = user.func('uintptr_t __stdcall ChildWindowFromPointEx(uintptr_t hwnd, E2E_POINT pt, uint32_t flags)')
  const postMessageWFn = user.func('int __stdcall PostMessageW(uintptr_t hwnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)')
  const showWindowAsyncFn = user.func('int __stdcall ShowWindowAsync(uintptr_t hwnd, int nCmdShow)')
  const setDpiFn = user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)')

  const readUtf16 = (fn: (hwnd: bigint, buf: Uint16Array, max: number) => number, hwnd: bigint) => {
    const buf = new Uint16Array(256)
    const len = fn(hwnd, buf, buf.length)
    return len > 0 ? Buffer.from(buf.buffer, 0, len * 2).toString('utf16le') : ''
  }

  cachedInspector = {
    withPerMonitorV2<T>(fn: () => T): T {
      const prev = setDpiFn(-4n)
      try { return fn() } finally { if (prev) setDpiFn(prev) }
    },
    listVisibleTopLevelForPid(pid: number): bigint[] {
      const hwnds: bigint[] = []
      enumWindowsFn((rawHwnd: bigint | number) => {
        const hwnd = BigInt(rawHwnd)
        if (!isWindowVisibleFn(hwnd)) return 1
        const pidOut = [0]
        getPidFn(hwnd, pidOut)
        if (pidOut[0] === pid) hwnds.push(hwnd)
        return 1
      }, 0)
      return hwnds
    },
    listChildWindows(parentHwnd: bigint): bigint[] {
      const hwnds: bigint[] = []
      enumChildWindowsFn(parentHwnd, (rawHwnd: bigint | number) => {
        hwnds.push(BigInt(rawHwnd))
        return 1
      }, 0)
      return hwnds
    },
    inspectWindow(hwnd: bigint): InspectedWin32Window {
      const pidOut = [0]
      getPidFn(hwnd, pidOut)
      const rectBuf = [0, 0, 0, 0]
      getWindowRectFn(hwnd, rectBuf)
      return {
        hwnd,
        pid: pidOut[0],
        title: readUtf16(getWindowTextWFn, hwnd),
        className: readUtf16(getClassNameWFn, hwnd),
        visible: isWindowVisibleFn(hwnd) !== 0,
        enabled: isWindowEnabledFn(hwnd) !== 0,
        iconic: isIconicFn(hwnd) !== 0,
        isWindow: isWindowFn(hwnd) !== 0,
        gaRoot: BigInt(getAncestor(hwnd, 2)),
        gaRootOwner: BigInt(getAncestor(hwnd, 3)),
        gwOwner: BigInt(getWindow(hwnd, 4)),
        gwEnabledPopup: BigInt(getWindow(hwnd, 6)),
        rect: {
          left: rectBuf[0],
          top: rectBuf[1],
          right: rectBuf[2],
          bottom: rectBuf[3],
          width: rectBuf[2] - rectBuf[0],
          height: rectBuf[3] - rectBuf[1],
        },
      }
    },
    isChild(parentHwnd: bigint, childHwnd: bigint) {
      return isChildFn(parentHwnd, childHwnd) !== 0
    },
    isWindow(hwnd: bigint) {
      return isWindowFn(hwnd) !== 0
    },
    isEnabled(hwnd: bigint) {
      return isWindowEnabledFn(hwnd) !== 0
    },
    isIconic(hwnd: bigint) {
      return isIconicFn(hwnd) !== 0
    },
    childFromScreenPoint(parentHwnd: bigint, screenX: number, screenY: number): bigint {
      const pt = { x: screenX, y: screenY }
      assert.notEqual(screenToClientFn(parentHwnd, pt), 0, 'ScreenToClient failed')
      return BigInt(childWindowFromPointExFn(parentHwnd, pt, 0x0007))
    },
    postClose(hwnd: bigint) {
      return postMessageWFn(hwnd, 0x0010, 0n, 0n) !== 0
    },
    restoreWindow(hwnd: bigint) {
      return showWindowAsyncFn(hwnd, 9) !== 0
    },
    createRealWin32Port() {
      return {
        window(hwnd: bigint) {
          const pidOut = [0]
          const thread = getPidFn(hwnd, pidOut)
          const rectBuf: [number, number, number, number] = [0, 0, 0, 0]
          if (!thread || !isWindowVisibleFn(hwnd) || isIconicFn(hwnd) || !getWindowRectFn(hwnd, rectBuf)) return undefined
          return {
            pid: pidOut[0],
            thread,
            root: BigInt(getAncestor(hwnd, 2)),
            rootOwner: BigInt(getAncestor(hwnd, 3)),
            owner: BigInt(getWindow(hwnd, 4)),
            bounds: rectBuf,
            enabled: isWindowEnabledFn(hwnd) !== 0,
          }
        },
        getAncestor(hwnd: bigint, flags: number) {
          return BigInt(getAncestor(hwnd, flags))
        },
        getOwner(hwnd: bigint) {
          return BigInt(getWindow(hwnd, 4))
        },
        getWindow(hwnd: bigint, cmd: number) {
          return BigInt(getWindow(hwnd, cmd))
        },
        isChild(parent: bigint, child: bigint) {
          return isChildFn(parent, child) !== 0
        },
      }
    },
  }
  return cachedInspector
}

export interface IsolatedFixtureHandle {
  dir: string
  exePath: string
  statePath: string
  commandPath: string
  child: ChildProcess
  pid: number
  initialState: FixtureState
  readState(): Promise<FixtureState>
  waitForState(predicate: (state: FixtureState) => boolean, description: string, timeoutMs?: number): Promise<FixtureState>
  sendCommand(action: string, opts?: { waitAck?: boolean; timeoutMs?: number }): Promise<string>
  writeRawCommand(raw: string): Promise<void>
  close(): Promise<void>
}

export async function launchIsolatedFixture(
  t: TestContext,
  opts: { mode?: string; dialogPassword?: boolean; timeoutMs?: number } = {},
): Promise<IsolatedFixtureHandle> {
  assert.equal(IS_WIN_X64, true, 'Isolated fixture requires Windows x64')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-vd-e2e-fixture-'))
  const exePath = join(dir, 'dsh-desktop-fixture.exe')
  const manifestPath = join(dir, 'dsh-desktop-fixture.exe.manifest')
  const statePath = join(dir, 'fixture-state.json')
  const commandPath = join(dir, 'fixture-command.json')

  await copyFile(FIXTURE_EXE_SOURCE, exePath)
  await copyFile(FIXTURE_MANIFEST_SOURCE, manifestPath)

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (opts.mode !== undefined) env.DSH_VD_FIXTURE_MODE = opts.mode
  else delete env.DSH_VD_FIXTURE_MODE
  if (opts.dialogPassword) env.DSH_VD_FIXTURE_DIALOG_PASSWORD = '1'
  else delete env.DSH_VD_FIXTURE_DIALOG_PASSWORD

  const child = spawn(exePath, [], {
    cwd: dir,
    env,
    stdio: 'ignore',
    windowsHide: false,
  })
  assert.ok(child.pid && child.pid > 0, 'spawned fixture must have valid PID')
  const pid = child.pid

  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill() } catch {}
      await Promise.race([
        once(child, 'close').catch(() => {}),
        new Promise(r => setTimeout(r, 3000)),
      ])
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }).catch(() => {})
  }
  t.after(close)

  const readState = async (): Promise<FixtureState> => {
    const raw = await readFile(statePath)
    const text = assertUtf8NoBom(raw, statePath)
    return JSON.parse(text) as FixtureState
  }

  const waitForState = async (
    predicate: (state: FixtureState) => boolean,
    description: string,
    timeoutMs = opts.timeoutMs ?? 10_000,
  ): Promise<FixtureState> => {
    const deadline = Date.now() + timeoutMs
    let lastErr: unknown
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        try {
          const finalState = await readState()
          if (predicate(finalState)) return finalState
        } catch {}
        throw new Error(`Fixture exited prematurely (code=${child.exitCode}) while waiting for: ${description}`)
      }
      try {
        const s = await readState()
        if (s.pid === pid && predicate(s)) return s
      } catch (err) {
        lastErr = err
      }
      await new Promise(r => setTimeout(r, 50))
    }
    throw new Error(`Timed out waiting for fixture state (${description}): ${String(lastErr ?? 'predicate stayed false')}`)
  }

  const initialState = await waitForState(
    s => s.pid === pid && s.mainHwnd > 0,
    'initial fixture-state.json',
  )

  return {
    dir,
    exePath,
    statePath,
    commandPath,
    child,
    pid,
    initialState,
    readState,
    waitForState,
    async sendCommand(action: string, cmdOpts = {}) {
      const token = randomUUID()
      const payload = JSON.stringify({ pid, token, action })
      await writeFile(commandPath, payload, 'utf8')
      if (cmdOpts.waitAck !== false) {
        await waitForState(s => s.commandToken === token, `command ack ${action}`, cmdOpts.timeoutMs ?? 8000)
      }
      return token
    },
    async writeRawCommand(raw: string) {
      await writeFile(commandPath, raw, 'utf8')
    },
    close,
  }
}

export async function waitForCondition(predicate: () => boolean | Promise<boolean>, description: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(r => setTimeout(r, 40))
  }
  throw new Error(`Timed out waiting for condition: ${description}`)
}

export function validateAgainstJsonSchema(value: unknown, schema: any, rootSchema?: any, path = '$'): string[] {
  const root = rootSchema ?? schema
  const errors: string[] = []
  if (!schema || typeof schema !== 'object') return errors
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/definitions/')) {
    const defName = schema.$ref.slice('#/definitions/'.length)
    const def = root?.definitions?.[defName]
    if (!def) return [`${path}: missing $ref ${schema.$ref}`]
    return validateAgainstJsonSchema(value, def, root, path)
  }
  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf.map((branch: any) => validateAgainstJsonSchema(value, branch, root, path))
    if (branches.some((b: string[]) => b.length === 0)) return []
    return [`${path}: failed all anyOf branches (${branches[0]?.[0] ?? 'mismatch'})`]
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch: any) => validateAgainstJsonSchema(value, branch, root, path).length === 0)
    if (matches.length === 1) return []
    return [`${path}: expected exactly 1 oneOf match, got ${matches.length}`]
  }
  if ('const' in schema && value !== schema.const) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`)
    return errors
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: expected enum ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`)
    return errors
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const actualType = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    const ok = types.some((tp: string) => {
      if (tp === 'integer') return typeof value === 'number' && Number.isInteger(value)
      return tp === actualType
    })
    if (!ok) {
      errors.push(`${path}: expected type ${types.join('|')}, got ${actualType}`)
      return errors
    }
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${path}: minLength`)
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errors.push(`${path}: maxLength`)
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: pattern mismatch`)
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: < minimum`)
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) errors.push(`${path}: <= exclusiveMinimum`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path}: > maximum`)
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) errors.push(`${path}: >= exclusiveMaximum`)
  }
  if (Array.isArray(value) && schema.items) {
    if (Array.isArray(schema.items)) {
      if (value.length !== schema.items.length) errors.push(`${path}: tuple length`)
    } else {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateAgainstJsonSchema(value[i], schema.items, root, `${path}[${i}]`))
      }
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in obj)) errors.push(`${path}: missing required key ${reqKey}`)
      }
    }
    if (schema.properties) {
      for (const [k, propSchema] of Object.entries(schema.properties)) {
        if (k in obj && obj[k] !== undefined) {
          errors.push(...validateAgainstJsonSchema(obj[k], propSchema, root, `${path}.${k}`))
        }
      }
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(obj)) {
          if (!(k in schema.properties)) errors.push(`${path}: unexpected additionalProperty ${k}`)
        }
      }
    }
  }
  return errors
}

export async function assertHistoricalReportsUntouched(): Promise<string[]> {
  const docsDir = join(REPO_ROOT, 'docs')
  const reports = (await readdir(docsDir)).filter(f => /^TEST_REPORT.*\.md$/i.test(f))
  assert.ok(reports.length >= 25, `expected >= 25 historical test reports, got ${reports.length}`)
  for (const file of reports) {
    const text = await readFile(join(docsDir, file), 'utf8')
    assert.ok(text.trim().length > 100, `historical report ${file} unexpectedly empty`)
    assert.equal(
      /1\.0\.0-rc\.7|childWindowRouting|CHILD-WINDOW-DESIGN/i.test(text),
      false,
      `historical report ${file} unexpectedly mentions rc.7`,
    )
  }
  if (existsSync(join(REPO_ROOT, '.git'))) {
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--', 'docs'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
      })
      const modifiedReports = stdout
        .split(/\r?\n/)
        .filter(line => line.trim().length > 0 && /TEST_REPORT.*\.md$/i.test(line))
      assert.deepEqual(modifiedReports, [], `historical reports modified in git working tree:\n${modifiedReports.join('\n')}`)
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err
    }
  }
  return reports
}

export { HostConfig, pluginName }
