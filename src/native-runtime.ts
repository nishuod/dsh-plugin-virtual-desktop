import { randomUUID, createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import sharp from 'sharp'
import { projectTargetBounds, suggestedTargets } from './accessibility-targets.ts'
import {extractVisualTargets,visualDifference,screenshotSha256,imagePixelHash,type VisualOptions} from './visual-targets.ts'
import { maskScreenshot, scanPasswordRegions, redactText, titleIsPrivate, type CaptionButton, type PrivacyOptions, type PrivacyScanner, type PrivacyScan, type PrivacyTarget, type RedactionMode } from './privacy.ts'
import { extractDriverErrorInner, formatNativeError } from './redaction.ts'
import { CuaDriver, ActionEffect, type WindowInfo, type CuaDriverLike } from '@trycua/cua-driver'
import { WindowsIdentity } from './windows-identity.ts'
import { BackgroundScrollRefused, type WindowsBackgroundScroller } from './background-scroll.ts'
import { BackgroundInputRefused, isXamlWindowClass, type WindowsBackgroundInput } from './background-input.ts'
import { imagePoint, cropSchema, operationSchema, NativeWindowError, windowFailure, windowControlRequestSchema, clipboardRequestSchema, MAX_CLIPBOARD_BYTES, type DesktopFrame, type DesktopRuntimeState, type DesktopWindow, type DesktopReceipt, type DesktopOperation, type WindowDiscovery, type NativeRestoreResult, type WindowControlResult, type ClipboardResult } from './native-contract.ts'
import type { ClipboardPort } from './child-clipboard.ts'
import type { ValueCheck } from './task-contract.ts'
import { sameWindowsPath, vmwareProcessIdentitySchema, type VmwareCommandScope, type VmwareProcessIdentity } from './vmware-command.ts'
import { collectEnabledPopupChain, isWindowInFamily, resolveWindowFamily, validHwnd, type ChildWindowRouting, type WindowFamilyPort } from './window-family.ts'

export interface CaptureOptions {
  includeTree?: boolean
  maxTreeChars?: number
  includeTargets?: boolean
}

interface SdkTextElement {
  id: string
  elementIndex?: bigint
  elementToken?: string
  role: string
  label: string
  enabled: boolean
  inWebContent: boolean
  actions: readonly string[]
  depth: number
  frame: { x: number; y: number; width: number; height: number }
}

interface KnownWindow { public: DesktopWindow; raw: WindowInfo; birth: string; boundRect?: {x:number;y:number;width:number;height:number} }
interface FrameRecord { public: DesktopFrame; boundHwnd: bigint; targetHwnd: bigint; targetPid: number; rect: {x:number;y:number;width:number;height:number}; screen: {x:number;y:number;width:number;height:number}; source: {x:number;y:number;width:number;height:number}; rawWidth:number;rawHeight:number;foreground: string; used: boolean; visualRawHash?:string; captionTargets?:ReadonlyMap<string,CaptionButton>; targetAliases?:ReadonlyMap<string,string>; sdkElementLabels?:ReadonlyMap<string,string>; sdkSnapshotId?:string; sdkTextElements?:readonly SdkTextElement[] }
interface Limits { frameAgeMs: number; maxDimension: number; imageBytes: number; privacy?:PrivacyOptions; visualCandidates?:VisualOptions; redactionMode?: RedactionMode; childWindowRouting?: ChildWindowRouting }
type ActionCoordinates = Pick<DesktopReceipt, 'coordinates' | 'sourceScale' | 'sourcePoint' | 'effectivePoint' | 'effectivePointSpace' | 'hitTest' | 'delivery' | 'nextTool' | 'evidence' | 'visualVerification'>
type BackgroundInput = Pick<WindowsBackgroundInput, 'key' | 'doubleClick'> & Partial<Pick<WindowsBackgroundInput, 'click' | 'drag' | 'tryMinimizeCaption' | 'replaceText' | 'typeText' | 'captionButtons'>>
type CaptionBounds = ReturnType<WindowsBackgroundInput['captionButtons']>
export type IdentityPort = Pick<WindowsIdentity,'assertInteractive'|'process'|'window'|'windowShellInfo'|'rawTopLevelCount'|'acquireLease'|'movePointer'> & Partial<Pick<WindowsIdentity,'rawWindowDiscovery'|'responsive'|'restoreWindow'|'restoredWindow'|'clientBounds'|'enumVisibleTopLevel'|'activateWindow'|'closeWindow'|'isWindowAliveAndVisible'|'windowFamilyInfo'|'isChildWindow'>>
export type DriverPort = Pick<CuaDriverLike,'listWindows'|'getWindowState'|'getDesktopState'|'callTool'|'shutdown'> & {uniffiDestroy?:()=>void}
const deniedApps = /^(?:childsessionhost|deepseek harness|codex|chatgpt|credentialuibroker|logonui|lockapp|consent|keepass(?:xc)?|1password|bitwarden|cmd|powershell|pwsh|windowsterminal|conhost)\.exe$/i
const childShellApps = /^(?:startmenuexperiencehost|shellexperiencehost|shellhost|searchhost|searchapp|searchui|textinputhost)\.exe$/i
const explorerShellClasses = new Set([
  'progman', 'workerw', 'shell_traywnd', 'shell_secondarytraywnd',
  'notifyiconoverflowwindow', 'toplevelwindowforoverflowxamlisland',
  'tasklistthumbnailwnd', 'foregroundstaging', 'dummydwmlistenerwindow',
  'shell_inputswitchtoplevelwindow', 'shell_inputswitchdismissoverlay',
])
const childShellClasses = new Set(['windows.internal.shell.tabproxywindow'])
const xamlModernApps = /^(?:notepad|calculatorapp|calc|applicationframehost|photos|systemsettings)\.exe$/i
const chromiumModernClasses = /^(?:Chrome_WidgetWin_|Chrome_RenderWidgetHostHWND)/i
const otherBackgroundBlockedClasses = /^(?:gdkWindowToplevel|SALFRAME)$/i
const preMutationUiaErrorCodes = new Set([
  'stale_snapshot', 'stale_token', 'element_not_found', 'unsupported_pattern',
  'read_only', 'value_pattern_is_read_only', 'invalid_arguments',
  'background_unavailable', 'element_index_required', 'snapshot_id_required',
])
const preMutationUiaMessagePattern = /does not (?:support|implement) ValuePattern|value_pattern_is_read_only|not in (?:the UIA )?cache|not a UIA element|stale[_ ]?(?:snapshot|token|element)|requires (?:window_id|snapshot_id|element_index)|snapshot_id_required|element_index_required/i
const safeKey = /^(?:[a-z0-9]|return|enter|tab|escape|up|down|left|right|space|delete|backspace|home|end|pageup|pagedown|f[1-9]|f1[0-2])$/i
class InputRefused extends Error {}
const containsPoint=(bounds:{x:number;y:number;width:number;height:number},x:number,y:number)=>
  x>=bounds.x&&x<bounds.x+bounds.width&&y>=bounds.y&&y<bounds.y+bounds.height

/** Native automation inside the worker's Windows session. The Host verifies session isolation separately. */
export class NativeRuntime {
  private driver: DriverPort | undefined
  private windows = new Map<string, KnownWindow>()
  private selected: KnownWindow | undefined
  private frame: FrameRecord | undefined
  private releaseLease: (() => void) | undefined
  private busy: Promise<unknown> | undefined
  private abort: AbortController | undefined
  private draining: Promise<DesktopRuntimeState> | undefined
  private stopRequested = false
  private reading: Promise<unknown> | undefined
  private receipts = new Map<string, {hash:string; result: DesktopReceipt}>()
  private windowControlReceipts = new Map<string, {hash:string; result: WindowControlResult}>()
  private clipboardReceipts = new Map<string, {hash:string; result: ClipboardResult}>()
  private state: DesktopRuntimeState = {backend:'windows-attended', isolated:false, status:'disabled', epoch:0, window:null, foregroundAllowed:false, inputMode:'ask-each-action', lastResult:'尚未授权读取当前桌面', capabilities:{windowCapture:true, desktopCapture:true, regionCapture:true, clipboard:false, autonomousTask:false}}
  constructor(private readonly limits: Limits, private readonly identity: IdentityPort = new WindowsIdentity(), private readonly factory: ()=>DriverPort = ()=>CuaDriver.create(undefined), private readonly backgroundScroller?: Pick<WindowsBackgroundScroller, 'scroll'>, private readonly childSession = false, private readonly backgroundInput?: BackgroundInput, private readonly privacyScanner: PrivacyScanner = scanPasswordRegions, private readonly clipboardPort?: ClipboardPort) {
    if (childSession) {
      this.state.lastResult = '尚未授权读取画中画子会话'
      this.state.capabilities.clipboard = true
    }
  }
  private get redactionMode(): RedactionMode {
    return this.limits.redactionMode ?? 'mask'
  }
  private get childWindowRouting(): ChildWindowRouting {
    return this.limits.childWindowRouting ?? 'family'
  }
  snapshot(): DesktopRuntimeState { return structuredClone(this.state) }
  /** VD-10: Auto-clear dead selected window when its process has exited (never affects live minimized windows). */
  statusSnapshot(): DesktopRuntimeState {
    this.reconcileDeadSelection()
    return structuredClone(this.state)
  }
  private reconcileDeadSelection(): boolean {
    if (!this.selected || this.busy || this.reading || !['enabled', 'observing'].includes(this.state.status)) return false
    try {
      const proc = this.identity.process(this.selected.public.pid)
      if (proc.birth !== this.selected.birth) return false
      this.identity.windowShellInfo(this.selected.raw.windowId.toString(), this.selected.public.pid)
      return false
    } catch (error) {
      if (error instanceof NativeWindowError && error.reason === 'exited') {
        this.clearSelection('已绑定的目标窗口已退出，已自动回收失效绑定；请重新发现或启动窗口')
        return true
      }
      if (error instanceof Error && /不可查询|已退出/.test(error.message)) {
        this.clearSelection('已绑定的目标进程已退出，已自动回收失效绑定；请重新发现或启动窗口')
        return true
      }
      return false
    }
  }
  private clearSelection(reason: string): void {
    this.selected = undefined
    this.frame = undefined
    this.state.window = null
    this.state.foregroundAllowed = false
    this.releaseLease?.()
    this.releaseLease = undefined
    if (this.state.status === 'enabled') {
      this.state.status = 'observing'
      this.state.epoch++
    }
    this.state.lastResult = reason
  }
  private async connect(): Promise<DriverPort> {
    this.identity.assertInteractive()
    if (!this.driver) this.driver = this.factory()
    return this.driver
  }
  async enable(): Promise<DesktopRuntimeState> {
    if (!['disabled','stopped','failed'].includes(this.state.status)) return this.snapshot()
    const epoch=this.state.epoch
    await this.connect();if(epoch!==this.state.epoch)throw new Error('开启期间许可已撤销')
    this.state.status='observing'; this.state.epoch++
    this.state.lastResult = this.childSession
      ? '画中画子会话观察已开启；请选择并授权一个应用窗口'
      : '本机观察已开启；输入仍须选择窗口并逐次批准'
    return this.snapshot()
  }
  private assertRead(): void {
    if (!['observing','enabled'].includes(this.state.status)) {
      throw new Error(this.childSession
        ? '请先启用画中画观察；暂停或终止后须重新继续'
        : '请先在面板启用本机观察；暂停或终止后须重新继续')
    }
    this.identity.assertInteractive()
  }
  private isChildShellWindow(id: bigint, pid: number, image: string, prefetchedShell?: ReturnType<IdentityPort['windowShellInfo']>): string | undefined {
    if (!this.childSession) return undefined
    if (childShellApps.test(image)) return `shell-process:${image.toLowerCase()}`
    const shell = prefetchedShell ?? this.identity.windowShellInfo(id.toString(), pid)
    if (shell.cloaked === true) return `dwm-cloaked:${shell.className}`
    if (shell.shellDesktop) return 'shell-desktop:GetShellWindow'
    const lowerClass = shell.className.toLowerCase()
    if (childShellClasses.has(lowerClass)) return `shell-class:${shell.className}`
    if (image.toLowerCase() === 'explorer.exe' && explorerShellClasses.has(lowerClass)) return `explorer-class:${shell.className}`
    return undefined
  }
  async listWindows(): Promise<DesktopWindow[]> {
    this.assertRead()
    const epoch = this.state.epoch
    const result = await (await this.connect()).listWindows({onScreenOnly:true})
    if (this.childSession) {
      if (epoch !== this.state.epoch) throw new Error('窗口发现期间许可已改变')
      this.assertRead()
    }
    const rawTopLevel = this.identity.enumVisibleTopLevel?.() ?? []
    const zOrderByHwnd = new Map<string, number>()
    for (const item of rawTopLevel) zOrderByHwnd.set(item.windowId.toString(), item.zOrder)
    const seenHwnds = new Set(result.windows.map(w => w.windowId.toString()))
    // VD-02/VD-03: Supplement visible owned modal/popup windows that CuaDriver may omit.
    const supplemented: WindowInfo[] = [...result.windows]
    if (this.childSession && rawTopLevel.length) {
      for (const item of rawTopLevel) {
        if (seenHwnds.has(item.windowId.toString())) continue
        if (!item.hasOwner && !item.title.trim()) continue
        supplemented.push({
          windowId: item.windowId, pid: item.pid, title: item.title, appName: '',
          bounds: item.bounds, isOnScreen: true, minimized: false,
        })
        seenHwnds.add(item.windowId.toString())
      }
    }
    const candidates = supplemented.slice(0,150)
    const filtered: WindowDiscovery['filtered'] = {
      missingPid: 0, minimized: 0, invalidBounds: 0, blockedProcess: 0,
      systemSurface: 0, unverifiedProcess: 0, unverifiedWindow: 0, limit: supplemented.length - candidates.length,
    }
    const next = new Map<string, KnownWindow>()
    const systemSurfaces: NonNullable<WindowDiscovery['systemSurfaces']> = []
    const processCache = new Map<number, ReturnType<IdentityPort['process']> | null>()
    for (const raw of candidates) {
      if (!raw.pid) { filtered.missingPid++; continue }
      if (raw.minimized) { filtered.minimized++; continue }
      if (raw.bounds.width <= 1 || raw.bounds.height <= 1) { filtered.invalidBounds++; continue }
      let process = processCache.get(raw.pid)
      if (process === undefined) {
        try {
          process = this.identity.process(raw.pid)
          processCache.set(raw.pid, process)
        } catch {
          processCache.set(raw.pid, null)
          filtered.unverifiedProcess++
          continue
        }
      } else if (process === null) {
        filtered.unverifiedProcess++
        continue
      }
      if (deniedApps.test(process.image)) { filtered.blockedProcess++; continue }
      try {
        if (this.childSession && childShellApps.test(process.image)) {
          const reason = `shell-process:${process.image.toLowerCase()}`
          filtered.systemSurface++
          systemSurfaces.push({pid:raw.pid,image:process.image.slice(0,256),title:raw.title.slice(0,512),reason})
          continue
        }
        const shellInfo = this.identity.windowShellInfo(raw.windowId.toString(), raw.pid)
        const reason = this.isChildShellWindow(raw.windowId, raw.pid, process.image, shellInfo)
        if (reason) {
          filtered.systemSurface++
          systemSurfaces.push({pid:raw.pid,image:process.image.slice(0,256),title:raw.title.slice(0,512),reason})
          continue
        }
        const prior = (this.selected &&
          this.selected.raw.windowId === raw.windowId &&
          this.selected.raw.pid === raw.pid &&
          this.selected.birth === process.birth
          ? this.selected
          : undefined) ?? [...this.windows.values()].find(w => w.raw.windowId === raw.windowId && w.raw.pid === raw.pid && w.birth === process.birth)
        const id = prior?.public.id ?? randomUUID()
        const zOrder = zOrderByHwnd.get(raw.windowId.toString())
        const details = {
          ...(process.imagePath ? { imagePath:process.imagePath, windowClass:shellInfo.className, responsive:this.identity.responsive?.(raw.windowId.toString()) ?? false } : {}),
          ...(shellInfo.hasOwner !== undefined ? { hasOwner: shellInfo.hasOwner } : {}),
          ...(shellInfo.isToolWindow !== undefined ? { isToolWindow: shellInfo.isToolWindow } : {}),
          ...(shellInfo.enabled !== undefined ? { enabled: shellInfo.enabled } : {}),
          ...(zOrder !== undefined ? { zOrder } : {}),
        }
        const appName = (raw.appName || process.image).slice(0, 256)
        const pub = {...details,id, title:raw.title.slice(0,512), app:appName, pid:raw.pid, ...raw.bounds}
        next.set(id, {public:pub, raw, birth:process.birth})
      } catch { filtered.unverifiedWindow++ }
    }
    this.windows = next
    // VD-10: Auto-heal stale bound window when its process/HWND has exited.
    this.reconcileDeadSelection()
    if (this.childSession) {
      const rawDiscovery = this.identity.rawWindowDiscovery?.(result.windows.map(window=>String(window.windowId)))
      this.state.windowDiscovery = {
        sampledAt: Date.now(), rawTopLevel: rawDiscovery?.rawTopLevel ?? this.identity.rawTopLevelCount(),
        ...(rawDiscovery ? {sdkSelection:rawDiscovery.sdkSelection} : {}),
        sdkCandidates: result.windows.length, workerEligible: next.size, filtered, systemSurfaces,
      }
    }
    return [...next.values()].map(w => w.public)
  }
  async select(id: string, foreground: boolean, expectedEpoch?: number): Promise<DesktopRuntimeState> {
    this.assertRead()
    if (expectedEpoch !== undefined && this.state.epoch !== expectedEpoch) {
      throw new Error('窗口授权已变化，请重新发现并批准')
    }
    if (this.busy || this.reading) throw new Error('执行中不能更换窗口')
    const window = this.windows.get(id)
    if (!window) throw new Error('窗口不在当前发现列表中，请刷新')
    const rect = this.validateWindow(window)
    window.boundRect = rect
    // VD-03: Inside the isolated child session, bring the newly selected window to front
    // so same-PID top-level window switches move thread focus cleanly without affecting host desktop.
    if (this.childSession) {
      try { this.identity.activateWindow?.(window.raw.windowId.toString(), window.public.pid) } catch {}
    }
    this.releaseLease ??= this.identity.acquireLease()
    this.selected=window; this.frame=undefined; this.state.epoch++; this.state.window=window.public
    this.state.foregroundAllowed=foreground; this.state.status='enabled'
    this.state.lastResult = this.childSession
      ? '已授权画中画应用窗口；输入遵循 Host 当前会话权限'
      : '已选择本机窗口；每次模型输入仍须单独批准'
    return this.snapshot()
  }
  /** VD-02/VD-03: Controlled child-session window activate / close / dismiss_dialog. */
  async windowControl(raw: unknown): Promise<WindowControlResult> {
    const input = windowControlRequestSchema.parse(raw)
    if (!this.childSession) throw new Error('窗口激活与关闭原语仅限已核实的画中画子会话使用')
    this.assertRead()
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const previous = this.windowControlReceipts.get(input.operationId)
    if (previous) {
      if (previous.hash !== hash) throw new Error('operationId 已用于不同的窗口控制操作')
      return structuredClone(previous.result)
    }
    if (this.busy || this.reading) throw new Error('执行器尚未排空，不能执行窗口控制')
    if (this.state.epoch !== input.expectedEpoch) {
      throw new Error('窗口控制许可代次已变化，请重新读取状态')
    }
    const remember = (result: WindowControlResult): WindowControlResult => {
      this.windowControlReceipts.set(input.operationId, { hash, result: structuredClone(result) })
      if (this.windowControlReceipts.size > 128) this.windowControlReceipts.delete(this.windowControlReceipts.keys().next().value!)
      return result
    }
    const run = (async (): Promise<WindowControlResult> => {
      // Refresh window list so newly popped owned dialogs are visible.
      if (!input.windowId || !this.windows.has(input.windowId)) {
        await this.listWindows()
      }
      let target: KnownWindow | undefined
      if (input.windowId) {
        target = this.windows.get(input.windowId)
        if (!target) throw new NativeWindowError('exited', '指定窗口不在当前子会话窗口列表中，请先调用 desktop_get_windows')
        if (input.action === 'dismiss_dialog') {
          if (this.selected) {
            if (target.public.id === this.selected.public.id || target.raw.windowId === this.selected.raw.windowId) {
              throw new Error('不能使用 dismiss_dialog 关闭当前已绑定的主窗口；如需关闭主窗口请使用 action="close"')
            }
            const familyPort = this.createFamilyPort()
            const node = familyPort ? resolveWindowFamily(familyPort, target.raw.windowId, this.selected.raw.windowId) : undefined
            if (
              !familyPort ||
              !isWindowInFamily(familyPort, this.selected.raw.windowId, this.selected.public.pid, target.raw.windowId, 'family') ||
              node?.kind !== 'owned-popup' ||
              (target.public.hasOwner !== true && target.public.windowClass !== '#32770')
            ) {
              throw new Error('目标窗口不属于当前绑定窗口族的附属弹窗；如需关闭独立顶层窗口请使用 action="close"')
            }
          } else if (target.public.hasOwner !== true && target.public.windowClass !== '#32770') {
            throw new Error('目标窗口不是可关闭的附属弹窗或对话框；如需关闭独立顶层窗口请使用 action="close"')
          }
        }
      } else if (input.action === 'dismiss_dialog') {
        const known = [...this.windows.values()]
        if (this.selected) {
          const boundHwnd = this.selected.raw.windowId
          const boundPid = this.selected.public.pid
          const familyPort = this.createFamilyPort()
          let blockingHwnd: string | undefined
          if (familyPort) {
            const popupChain = collectEnabledPopupChain(familyPort, boundHwnd)
            const activePopup = popupChain.findLast(p => familyPort.window(p)?.enabled !== false) ?? popupChain[0]
            if (activePopup && validHwnd(activePopup)) {
              blockingHwnd = activePopup.toString()
            }
          }
          if (!blockingHwnd) {
            try {
              blockingHwnd = this.identity.windowShellInfo(boundHwnd.toString(), boundPid).enabledPopupHwnd
            } catch {}
          }
          const familyKnown = familyPort
            ? known.filter(w => w.public.id !== this.selected!.public.id &&
              isWindowInFamily(familyPort, boundHwnd, boundPid, w.raw.windowId, 'family') &&
              resolveWindowFamily(familyPort, w.raw.windowId, boundHwnd)?.kind === 'owned-popup' &&
              (w.public.hasOwner === true || w.public.windowClass === '#32770'))
            : []
          target = (blockingHwnd ? familyKnown.find(w => w.raw.windowId.toString() === blockingHwnd) : undefined)
            ?? familyKnown.find(w => familyPort?.window(w.raw.windowId)?.enabled !== false)
            ?? familyKnown[0]
        } else {
          const dialogs = known.filter(w => w.public.hasOwner === true || w.public.windowClass === '#32770')
          const familyPort = this.createFamilyPort()
          target = dialogs.findLast(w => (familyPort?.window(w.raw.windowId)?.enabled ?? w.public.enabled) !== false)
            ?? dialogs[0]
        }
        if (!target) {
          return remember({
            operationId: input.operationId, action: input.action, outcome: 'no-dialog', closed: false,
            message: '当前子会话未检测到可关闭的附属弹窗或对话框。',
            state: this.snapshot(), nextTool: 'desktop_get_screenshot',
          })
        }
      } else {
        target = this.selected
        if (!target) throw new Error('请指定 windowId 或先绑定目标窗口')
      }
      const proc = this.validateIdentity(target)
      if (deniedApps.test(proc.image)) throw new Error('禁止对受保护或命令行进程执行窗口控制')
      const hwnd = target.raw.windowId.toString()
      const pid = target.public.pid
      if (input.action === 'activate') {
        if (!this.identity.activateWindow) throw new Error('当前执行器不支持窗口激活')
        this.identity.activateWindow(hwnd, pid)
        this.frame = undefined
        this.state.lastResult = `已激活子会话窗口：${target.public.title || target.public.app}`
        return remember({
          operationId: input.operationId, action: input.action, outcome: 'activated',
          windowId: target.public.id, pid, title: target.public.title,
          message: `已在子会话激活窗口「${target.public.title || target.public.app}」(PID ${pid})；请重新截图或绑定后继续。`,
          state: this.snapshot(),
          nextTool: this.selected?.public.id === target.public.id ? 'desktop_get_screenshot' : 'desktop_select_window',
        })
      }
      if (!this.identity.closeWindow) throw new Error('当前执行器不支持关闭窗口')
      this.identity.closeWindow(hwnd, pid)
      this.frame = undefined
      let closed = false
      const deadline = performance.now() + 500
      while (performance.now() < deadline) {
        if (this.identity.isWindowAliveAndVisible) {
          if (!this.identity.isWindowAliveAndVisible(hwnd, pid)) { closed = true; break }
        } else {
          try { this.identity.window(hwnd, pid) } catch { closed = true; break }
        }
        await delay(50)
      }
      if (closed && this.selected?.public.id === target.public.id) {
        this.clearSelection(`已关闭窗口「${target.public.title || target.public.app}」，已自动解除旧绑定`)
      } else {
        this.state.lastResult = closed
          ? `已关闭子会话窗口：${target.public.title || target.public.app}`
          : `已向子会话窗口发送关闭请求（WM_CLOSE）：${target.public.title || target.public.app}`
      }
      return remember({
        operationId: input.operationId, action: input.action, outcome: closed ? 'closed' : 'close-requested',
        windowId: target.public.id, pid, title: target.public.title, closed,
        message: closed
          ? `已关闭窗口「${target.public.title || target.public.app}」(PID ${pid})；请重新截图核验画面。`
          : `已向窗口「${target.public.title || target.public.app}」(PID ${pid}) 发送 WM_CLOSE，窗口可能正在询问确认或延迟关闭；请截图核验。`,
        state: this.snapshot(),
        nextTool: this.selected ? 'desktop_get_screenshot' : 'desktop_get_windows',
      })
    })()
    this.reading = run
    try { return await run } finally { if (this.reading === run) this.reading = undefined }
  }
  /** REQ-1: Child-session-only plain-text clipboard read (privacy-gated) and write (<= 2 MiB). */
  async clipboard(raw: unknown): Promise<ClipboardResult> {
    const input = clipboardRequestSchema.parse(raw)
    if (!this.childSession) throw new Error('剪贴板原语仅限已核实的画中画子会话使用')
    this.assertRead()
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const previous = this.clipboardReceipts.get(input.operationId)
    if (previous) {
      if (previous.hash !== hash) throw new Error('operationId 已用于不同的剪贴板操作')
      return structuredClone(previous.result)
    }
    if (this.busy || this.reading) throw new Error('执行器尚未排空，不能访问剪贴板')
    if (this.state.epoch !== input.expectedEpoch) {
      throw new Error('剪贴板访问许可代次已变化，请重新读取状态')
    }
    if (!this.clipboardPort) throw new Error('当前执行器不支持子会话剪贴板通道')
    const remember = (result: ClipboardResult): ClipboardResult => {
      this.clipboardReceipts.set(input.operationId, { hash, result: structuredClone(result) })
      if (this.clipboardReceipts.size > 128) this.clipboardReceipts.delete(this.clipboardReceipts.keys().next().value!)
      return result
    }
    const run = (async (): Promise<ClipboardResult> => {
      if (input.op === 'write') {
        const byteLength = Buffer.byteLength(input.text, 'utf8')
        if (byteLength > MAX_CLIPBOARD_BYTES) {
          return remember({
            operationId: input.operationId, op: 'write', outcome: 'refused', byteLength,
            reason: 'clipboard-too-large', message: '剪贴板写入内容超过 2 MiB 纯文本上限；未写入剪贴板',
          })
        }
        await this.clipboardPort!.writeText(input.text)
        this.state.lastResult = `已写入画中画子会话剪贴板（${byteLength} 字节纯文本）`
        return remember({
          operationId: input.operationId, op: 'write', outcome: 'ok', byteLength,
          message: '已写入画中画子会话纯文本剪贴板；可向目标控件发送 Ctrl+V 粘贴',
        })
      }
      // op === 'read': MUST pass full child-session privacy scan BEFORE touching clipboard.
      const driver = await this.connect()
      const desktopPrivacy = await this.scanChildDesktopPrivacy(driver)
      let scan = desktopPrivacy.scan
      let combinedTitle = desktopPrivacy.title
      let diagnostic = desktopPrivacy.diagnostic ?? scan.diagnostic
      // Also scan the entire bound window family explicitly in case any family window was omitted by listWindows.
      if (scan.complete && this.selected) {
        const selectedScan = await this.scanBoundFamilyPrivacy(
          this.selected,
          this.selected.raw.windowId,
          this.selected.public.pid,
          undefined,
          desktopPrivacy.scannedHwnds,
        )
        if (!selectedScan.complete) {
          diagnostic ??= selectedScan.diagnostic
          scan = { complete: false, passwordRegions: [...scan.passwordRegions, ...selectedScan.passwordRegions], reason: selectedScan.reason ?? 'privacy-scan-unavailable', ...(diagnostic ? { diagnostic } : {}) }
        } else {
          scan = { ...scan, passwordRegions: [...scan.passwordRegions, ...selectedScan.passwordRegions] }
          combinedTitle = [combinedTitle, selectedScan.windowTitle, this.selected.public.title].filter(Boolean).join('\n')
        }
      }
      if (this.state.epoch !== input.expectedEpoch || !['observing', 'enabled'].includes(this.state.status)) {
        throw new Error('隐私扫描期间子会话状态或授权已变化，未读取剪贴板')
      }
      const titleBlocked = titleIsPrivate(combinedTitle, this.limits.privacy)
      if (!scan.complete || scan.passwordRegions.length > 0 || titleBlocked) {
        const reason = titleBlocked
          ? 'private-window-title'
          : scan.passwordRegions.length > 0
            ? 'password-field-visible'
            : (scan.reason ?? 'privacy-scan-unavailable')
        const diagSuffix = !titleBlocked && diagnostic ? `（${redactText(diagnostic, 'mask')}）` : ''
        this.state.lastResult = `剪贴板读取已因隐私规则拒绝（${reason}）${diagSuffix}`.slice(0, 1000)
        return remember({
          operationId: input.operationId, op: 'read', outcome: 'refused', reason,
          message: `命中隐私保护规则（${reason}），已拒绝读取子会话剪贴板且未读取任何内容${diagSuffix}`.slice(0, 1000),
        })
      }
      try {
        const content = await this.clipboardPort!.readText()
        const byteLength = Buffer.byteLength(content.text, 'utf8')
        this.state.lastResult = content.hasText
          ? `已读取画中画子会话剪贴板（${byteLength} 字节纯文本）`
          : '画中画子会话剪贴板当前为空或不含纯文本'
        return remember({
          operationId: input.operationId, op: 'read', outcome: 'ok',
          text: content.text, hasText: content.hasText, byteLength,
          message: content.hasText ? '已读取画中画子会话纯文本剪贴板' : '画中画子会话剪贴板当前为空或不含纯文本',
        })
      } catch (error) {
        const reason = (error as { reason?: string })?.reason
        if (reason === 'clipboard-too-large') {
          return remember({
            operationId: input.operationId, op: 'read', outcome: 'refused', reason,
            message: error instanceof Error ? error.message : '子会话剪贴板文本超过 2 MiB 上限，已拒绝读取',
          })
        }
        throw error
      }
    })()
    this.reading = run
    try { return await run } finally { if (this.reading === run) this.reading = undefined }
  }
  private validateWindow(window: KnownWindow) {
    this.validateIdentity(window)
    return this.identity.window(window.raw.windowId.toString(), window.public.pid)
  }
  private validateIdentity(window: KnownWindow): ReturnType<IdentityPort['process']> {
    this.identity.assertInteractive()
    let process: ReturnType<IdentityPort['process']>
    try { process = this.identity.process(window.public.pid) }
    catch { throw new NativeWindowError('exited', '目标进程已退出或不可查询，请重新发现窗口') }
    if (process.birth !== window.birth) throw new NativeWindowError('identity-changed', '进程已更换，旧窗口许可失效')
    if (this.isChildShellWindow(window.raw.windowId, window.public.pid, process.image)) {
      throw new NativeWindowError('identity-changed', '画中画仅支持普通应用窗口；请重新选择目标窗口')
    }
    return process
  }
  private validateTargetIdentity(hwnd: bigint, pid: number, expectedBirth: string): ReturnType<IdentityPort['process']> {
    this.identity.assertInteractive()
    let proc: ReturnType<IdentityPort['process']>
    try { proc = this.identity.process(pid) }
    catch { throw new NativeWindowError('exited', '目标进程已退出或不可查询，请重新发现窗口') }
    if (proc.birth !== expectedBirth) throw new NativeWindowError('identity-changed', '进程已更换，旧窗口许可失效')
    if (deniedApps.test(proc.image) || this.isChildShellWindow(hwnd, pid, proc.image)) {
      throw new NativeWindowError('identity-changed', '画中画仅支持普通应用窗口；请重新选择目标窗口')
    }
    return proc
  }
  private createFamilyPort(): WindowFamilyPort | undefined {
    if (this.identity.windowFamilyInfo) {
      return {
        window: (hwnd: bigint) => {
          const info = this.identity.windowFamilyInfo?.(hwnd.toString())
          if (!info || !info.alive || !info.visible) return undefined
          return {
            pid: info.pid,
            root: info.root,
            rootOwner: info.rootOwner,
            owner: info.owner,
            enabled: info.enabled,
            bounds: info.bounds,
            enabledPopup: info.enabledPopup,
          }
        },
        isChild: (parent: bigint, child: bigint) =>
          this.identity.isChildWindow?.(parent.toString(), child.toString()) ?? false,
        enabledPopup: (hwnd: bigint) =>
          this.identity.windowFamilyInfo?.(hwnd.toString())?.enabledPopup ?? 0n,
      }
    }
    if (!this.selected && this.windows.size === 0) return undefined
    const selected = this.selected
    let selectedBlockingPopup = 0n
    if (selected) {
      try {
        const rawPopup = this.identity.windowShellInfo(selected.raw.windowId.toString(), selected.public.pid).enabledPopupHwnd
        if (rawPopup && /^[1-9]\d{0,19}$/.test(rawPopup)) selectedBlockingPopup = BigInt(rawPopup)
      } catch {}
    }
    const findKnown = (hwnd: bigint) => {
      if (selected && selected.raw.windowId === hwnd) return selected
      for (const w of this.windows.values()) {
        if (w.raw.windowId === hwnd) return w
      }
      return undefined
    }
    return {
      window: (hwnd: bigint) => {
        const known = findKnown(hwnd)
        if (!known) return undefined
        let shell: ReturnType<IdentityPort['windowShellInfo']>
        try { shell = this.identity.windowShellInfo(hwnd.toString(), known.public.pid) } catch { return undefined }
        const ownerHwnd = shell.ownerHwnd && /^[1-9]\d{0,19}$/.test(shell.ownerHwnd)
          ? BigInt(shell.ownerHwnd)
          : (selected && hwnd === selectedBlockingPopup && shell.hasOwner === true ? selected.raw.windowId : 0n)
        const rootHwnd = shell.rootHwnd && /^[1-9]\d{0,19}$/.test(shell.rootHwnd) ? BigInt(shell.rootHwnd) : hwnd
        const rootOwnerHwnd = shell.rootOwnerHwnd && /^[1-9]\d{0,19}$/.test(shell.rootOwnerHwnd) ? BigInt(shell.rootOwnerHwnd) : rootHwnd
        const enabledPopupHwnd = shell.enabledPopupHwnd && /^[1-9]\d{0,19}$/.test(shell.enabledPopupHwnd) ? BigInt(shell.enabledPopupHwnd) : 0n
        return {
          pid: known.public.pid,
          root: rootHwnd,
          rootOwner: rootOwnerHwnd,
          owner: ownerHwnd,
          enabled: shell.enabled ?? known.public.enabled,
          bounds: [known.public.x, known.public.y, known.public.x + known.public.width, known.public.y + known.public.height] as const,
          enabledPopup: enabledPopupHwnd,
        }
      },
      enabledPopup: (hwnd: bigint) => {
        const known = findKnown(hwnd)
        if (!known) return 0n
        try {
          const rawPopup = this.identity.windowShellInfo(hwnd.toString(), known.public.pid).enabledPopupHwnd
          return rawPopup && /^[1-9]\d{0,19}$/.test(rawPopup) ? BigInt(rawPopup) : 0n
        } catch { return 0n }
      },
    }
  }
  private resolveTargetHwnd(bound: KnownWindow): bigint {
    this.validateIdentity(bound)
    if (!this.childSession || this.childWindowRouting !== 'family') return bound.raw.windowId
    const familyPort = this.createFamilyPort()
    if (!familyPort) return bound.raw.windowId
    const boundInfo = familyPort.window(bound.raw.windowId)
    if (!boundInfo) return bound.raw.windowId

    const tryCandidate = (cand: bigint): bigint | undefined => {
      if (!validHwnd(cand) || cand === bound.raw.windowId) return undefined
      try {
        const candInfo = familyPort.window(cand)
        if (!candInfo || candInfo.enabled === false) return undefined
        if (!isWindowInFamily(familyPort, bound.raw.windowId, bound.public.pid, cand, 'family', candInfo)) return undefined
        this.validateTargetIdentity(cand, candInfo.pid, bound.birth)
        this.identity.window(cand.toString(), candInfo.pid)
        return cand
      } catch {
        return undefined
      }
    }

    // Step A: Modal owned popup blocking bound window via GW_ENABLEDPOPUP (including transitive M->P1->P2 chains).
    for (const popup of collectEnabledPopupChain(familyPort, bound.raw.windowId, boundInfo)) {
      const modalMatch = tryCandidate(popup)
      if (modalMatch !== undefined) return modalMatch
    }

    // Step B: Active/foreground family popup or top-most z-order family popup when bound is disabled.
    try {
      const obs = this.identity.window(bound.raw.windowId.toString(), bound.public.pid)
      if (obs.foreground && /^[1-9]\d{0,19}$/.test(obs.foreground)) {
        const fgMatch = tryCandidate(BigInt(obs.foreground))
        if (fgMatch !== undefined) return fgMatch
      }
    } catch {}

    if (boundInfo.enabled === false) {
      const topLevels = [...(this.identity.enumVisibleTopLevel?.() ?? [])]
        .filter(item => item.pid === bound.public.pid && item.windowId !== bound.raw.windowId && item.enabled)
        .sort((a, b) => a.zOrder - b.zOrder)
      for (const item of topLevels) {
        const zMatch = tryCandidate(item.windowId)
        if (zMatch !== undefined) return zMatch
      }
    }

    return bound.raw.windowId
  }
  /** Recheck the selected HWND and process without demanding a visible window or a frame. */
  appCommandScope(scope: VmwareCommandScope): VmwareProcessIdentity {
    const window = this.selected
    if (!this.childSession || this.state.status !== 'enabled' || !window || !this.releaseLease ||
      this.state.epoch !== scope.expectedEpoch || window.public.id !== scope.windowId || window.public.pid !== scope.pid) {
      throw new NativeWindowError('identity-changed', 'VMware 应用命令的窗口许可已变化')
    }
    if (this.busy || this.reading) throw new Error('执行器尚未排空，不能执行 VMware 应用命令')
    const process = this.validateIdentity(window)
    if (process.image !== 'vmware.exe' || !sameWindowsPath(process.imagePath, scope.vmwarePath)) {
      throw new NativeWindowError('identity-changed', '已授权窗口与 VMware 安装位置不匹配')
    }
    const identity = vmwareProcessIdentitySchema.parse({
      vmwareHwnd: window.raw.windowId.toString(), vmwareBirth: process.birth,
    })
    if (scope.invalidateFrame) this.frame = undefined
    return identity
  }
  private rebindGeometry(window: KnownWindow, rect: {x:number;y:number;width:number;height:number}, captureBounds = rect, verifiedRestore = false): boolean {
    const changed = !!window.boundRect && !sameRect(window.boundRect, rect)
    window.boundRect = { ...rect }
    if (changed || verifiedRestore) {
      window.public = { ...window.public, x: captureBounds.x, y: captureBounds.y, width: captureBounds.width, height: captureBounds.height }
      this.state.window = window.public
      this.frame = undefined
      this.state.lastResult = '目标窗口已移动或缩放，已自动重绑；旧截图不可用于输入，请使用新截图'
    }
    return changed
  }
  async restore(windowId: string, pid: number, expectedEpoch: number): Promise<NativeRestoreResult> {
    this.assertRead()
    if (this.busy || this.reading) throw new Error('执行器尚未排空，不能恢复窗口')
    const window = this.selected
    if (this.state.status !== 'enabled' || !window || !this.releaseLease || window.public.id !== windowId || window.public.pid !== pid || this.state.epoch !== expectedEpoch) {
      throw new Error('恢复窗口的授权身份或代次已变化，请重新读取状态并批准')
    }
    this.validateIdentity(window)
    if (!this.identity.restoreWindow || !this.identity.restoredWindow) throw new Error('执行器不支持可核验的窗口恢复')
    this.frame = undefined
    const run = (async (): Promise<NativeRestoreResult> => {
      this.identity.restoreWindow!(window.raw.windowId.toString(), pid)
      const deadline = performance.now() + 1500
      while (true) {
        if (this.state.epoch !== expectedEpoch || this.state.status !== 'enabled' || this.selected !== window) throw new Error('恢复期间窗口授权已撤销')
        this.validateIdentity(window)
        if (performance.now() >= deadline) break
        try {
          const { rect, bounds } = this.identity.restoredWindow!(window.raw.windowId.toString(), pid)
          this.validateIdentity(window)
          if (performance.now() >= deadline) break
          this.rebindGeometry(window, rect, bounds, true)
          this.state.lastResult = '目标窗口已恢复并重新绑定；请调用 desktop_get_screenshot 获取新帧'
          return {
            ...this.snapshot(), backend:'windows-attended', isolated:false, status:'enabled',
            window:structuredClone(window.public), state:'restored', verified:true, nextTool:'desktop_get_screenshot',
          }
        } catch (error) {
          if (!(error instanceof NativeWindowError) || !['minimized', 'hidden', 'resized'].includes(error.reason)) throw error
          const remaining = deadline - performance.now()
          if (remaining > 0) await delay(Math.min(50,remaining))
        }
      }
      this.state.lastResult = '窗口仍在恢复，尚未核实可用几何；请稍后重新截图'
      return { state:'restoring', retryAfterMs:200, nextTool:'desktop_get_screenshot', windowId, pid, epoch:expectedEpoch }
    })()
    this.reading = run
    try { return await run } finally { if (this.reading === run) this.reading = undefined }
  }
  async capture(source: 'window'|'desktop'='window', crop?: z.infer<typeof cropSchema>, check?: ValueCheck, verifyVisual = false, captureOptions?: CaptureOptions): Promise<DesktopFrame> {
    this.assertRead()
    if (this.busy || this.reading) throw new Error('执行器尚未排空，不能并发截图')
    const run=this.captureInternal(source,crop,check,verifyVisual,captureOptions);this.reading=run
    try {return await run} finally {if(this.reading===run)this.reading=undefined}
  }
  private collectFamilyHwnds(boundHwnd: bigint, boundPid: number, targetHwnd: bigint): { hwnds: bigint[]; titleByHwnd: Map<string, string> } {
    const hwnds: bigint[] = []
    const seen = new Set<bigint>()
    const titleByHwnd = new Map<string, string>()
    const add = (hwnd: bigint) => {
      if (!validHwnd(hwnd) || seen.has(hwnd)) return
      seen.add(hwnd)
      hwnds.push(hwnd)
    }
    add(targetHwnd)
    add(boundHwnd)
    const familyPort = this.createFamilyPort()
    if (familyPort && validHwnd(boundHwnd) && boundPid > 0) {
      const boundInfo = familyPort.window(boundHwnd)
      for (const blockingPopup of collectEnabledPopupChain(familyPort, boundHwnd, boundInfo)) {
        if (!seen.has(blockingPopup) && isWindowInFamily(familyPort, boundHwnd, boundPid, blockingPopup, 'family')) {
          add(blockingPopup)
        }
      }
      for (const item of this.identity.enumVisibleTopLevel?.() ?? []) {
        titleByHwnd.set(item.windowId.toString(), item.title)
        if (item.pid !== boundPid || seen.has(item.windowId)) continue
        if (isWindowInFamily(familyPort, boundHwnd, boundPid, item.windowId, 'family')) {
          add(item.windowId)
        }
      }
      for (const w of this.windows.values()) {
        if (!titleByHwnd.has(w.raw.windowId.toString())) titleByHwnd.set(w.raw.windowId.toString(), w.public.title)
        if (w.public.pid !== boundPid || seen.has(w.raw.windowId)) continue
        if (isWindowInFamily(familyPort, boundHwnd, boundPid, w.raw.windowId, 'family')) {
          add(w.raw.windowId)
        }
      }
    } else {
      for (const w of this.windows.values()) {
        titleByHwnd.set(w.raw.windowId.toString(), w.public.title)
      }
    }
    return { hwnds, titleByHwnd }
  }
  private formatPrivacyWindowDiag(hwnd: string, pid: number, app?: string, className?: string, bounds?: { width: number; height: number }, detail?: string): string {
    const parts = [`hwnd=${hwnd}`, `pid=${pid}`]
    if (app) parts.push(`app=${app.slice(0, 64)}`)
    if (className) parts.push(`class=${className.slice(0, 96)}`)
    if (bounds) parts.push(`size=${Math.round(bounds.width)}x${Math.round(bounds.height)}`)
    if (detail) parts.push(`detail=${detail.slice(0, 160)}`)
    return redactText(parts.join(' '), 'mask').slice(0, 320)
  }
  private async scanBoundFamilyPrivacy(
    window: KnownWindow | undefined,
    targetHwnd: bigint,
    targetPid: number,
    options?: { targetStability?: boolean },
    skipHwnds?: ReadonlySet<string>,
  ): Promise<PrivacyScan> {
    const targetStr = targetHwnd.toString()
    const rawPrimary = skipHwnds?.has(targetStr)
      ? { complete: true, passwordRegions: [] }
      : await this.privacyScanner(targetStr, targetPid, options)
    const decorateIncomplete = (scan: PrivacyScan, hwndStr: string, pid: number): PrivacyScan => {
      if (scan.complete) return scan
      let className: string | undefined
      try { className = this.identity.windowShellInfo(hwndStr, pid).className } catch {}
      return {
        ...scan,
        diagnostic: this.formatPrivacyWindowDiag(hwndStr, pid, window?.public.app, className, undefined, scan.diagnostic ?? scan.reason),
      }
    }
    const primary = decorateIncomplete(rawPrimary, targetStr, targetPid)
    if (!window) return primary
    const { hwnds, titleByHwnd } = this.collectFamilyHwnds(window.raw.windowId, window.public.pid, targetHwnd)
    const extraHwnds = hwnds.filter(h => h !== targetHwnd && !skipHwnds?.has(h.toString()))
    if (extraHwnds.length === 0) return primary

    let complete = primary.complete
    let reason = primary.reason
    let diagnostic = primary.diagnostic
    const passwordRegions = [...primary.passwordRegions]
    const extraUncaptured: PrivacyTarget[] = [...(primary.uncapturedTargets ?? [])]
    const titles: string[] = []
    if (primary.windowTitle) {
      titles.push(primary.windowTitle)
    } else {
      const knownTitle = titleByHwnd.get(targetStr)
      if (knownTitle) titles.push(knownTitle)
    }
    for (const hwnd of extraHwnds) {
      const hwndStr = hwnd.toString()
      const extra = decorateIncomplete(await this.privacyScanner(hwndStr, window.public.pid), hwndStr, window.public.pid)
      if (!extra.complete) {
        complete = false
        reason ??= extra.reason ?? 'privacy-scan-unavailable'
        diagnostic ??= extra.diagnostic
      }
      passwordRegions.push(...extra.passwordRegions)
      for (const t of extra.targets ?? []) {
        extraUncaptured.push({ ...t, uncaptured: true, sourceHwnd: hwndStr })
      }
      for (const t of extra.uncapturedTargets ?? []) {
        extraUncaptured.push({ ...t, uncaptured: true, sourceHwnd: t.sourceHwnd ?? hwndStr })
      }
      const extraTitle = extra.windowTitle || titleByHwnd.get(hwndStr)
      if (extraTitle) titles.push(extraTitle)
    }
    const mergedUncaptured = dedupePrivacyTargets(extraUncaptured)
    const ownedPopupTargets = Math.max(primary.ownedPopupTargets ?? 0, mergedUncaptured.length)
    return {
      ...primary,
      complete,
      ...(reason ? { reason } : {}),
      ...(diagnostic ? { diagnostic } : {}),
      passwordRegions,
      ...(mergedUncaptured.length > 0 ? { uncapturedTargets: mergedUncaptured } : {}),
      ...(ownedPopupTargets > 0 ? { ownedPopupTargets } : {}),
      ...(titles.length > 0 ? { windowTitle: titles.join('\n') } : {}),
    }
  }
  private async scanChildDesktopPrivacy(driver: DriverPort): Promise<{ scan: PrivacyScan; title: string; summaryTree: string; bounds: { x: number; y: number; width: number; height: number }; scannedHwnds: Set<string>; diagnostic?: string }> {
    const listed = await driver.listWindows({ onScreenOnly: true })
    const candidates: WindowInfo[] = [...listed.windows]
    const seenHwnds = new Set(candidates.map(w => w.windowId.toString()))
    if (this.childSession) {
      for (const item of this.identity.enumVisibleTopLevel?.() ?? []) {
        const hwndStr = item.windowId.toString()
        if (seenHwnds.has(hwndStr)) continue
        candidates.push({
          windowId: item.windowId, pid: item.pid, title: item.title, appName: '',
          bounds: item.bounds, isOnScreen: true, minimized: false,
        })
        seenHwnds.add(hwndStr)
      }
    }
    const visibleApps: { hwnd: string; pid: number; title: string; app: string; image: string; className: string; bounds: { x: number; y: number; width: number; height: number } }[] = []
    const allTitles: string[] = []
    const scannedHwnds = new Set<string>()
    let maxRight = 0, maxBottom = 0
    for (const raw of candidates.slice(0, 150)) {
      if (!raw.pid || raw.minimized || raw.bounds.width <= 1 || raw.bounds.height <= 1) continue
      maxRight = Math.max(maxRight, raw.bounds.x + raw.bounds.width)
      maxBottom = Math.max(maxBottom, raw.bounds.y + raw.bounds.height)
      const hwndStr = raw.windowId.toString()
      let proc: ReturnType<IdentityPort['process']>
      try { proc = this.identity.process(raw.pid) }
      catch (error) {
        // Cannot verify a visible process on child desktop -> fail closed.
        const diagnostic = this.formatPrivacyWindowDiag(hwndStr, raw.pid, raw.appName || undefined, undefined, raw.bounds, formatNativeError(error, 'process-unverified', 'mask'))
        return { scan: { complete: false, passwordRegions: [], reason: 'unverified-desktop-process', diagnostic }, title: '', summaryTree: '', bounds: { x: 0, y: 0, width: 1, height: 1 }, scannedHwnds, diagnostic }
      }
      if (deniedApps.test(proc.image)) {
        const diagnostic = this.formatPrivacyWindowDiag(hwndStr, raw.pid, proc.image, undefined, raw.bounds, 'denied-app-visible')
        return { scan: { complete: false, passwordRegions: [], reason: 'denied-app-visible', diagnostic }, title: raw.title, summaryTree: '', bounds: { x: 0, y: 0, width: 1, height: 1 }, scannedHwnds, diagnostic }
      }
      if (this.childSession && childShellApps.test(proc.image)) continue
      let shellInfo: ReturnType<IdentityPort['windowShellInfo']>
      try {
        shellInfo = this.identity.windowShellInfo(hwndStr, raw.pid)
        if (this.isChildShellWindow(raw.windowId, raw.pid, proc.image, shellInfo)) continue
      } catch (error) {
        const diagnostic = this.formatPrivacyWindowDiag(hwndStr, raw.pid, proc.image, undefined, raw.bounds, formatNativeError(error, 'window-unverified', 'mask'))
        return { scan: { complete: false, passwordRegions: [], reason: 'unverified-desktop-window', diagnostic }, title: '', summaryTree: '', bounds: { x: 0, y: 0, width: 1, height: 1 }, scannedHwnds, diagnostic }
      }
      allTitles.push(raw.title)
      visibleApps.push({ hwnd: hwndStr, pid: raw.pid, title: raw.title, app: raw.appName || proc.image, image: proc.image, className: shellInfo.className, bounds: raw.bounds })
    }
    if (visibleApps.length > 16) {
      const diagnostic = redactText(`visibleApps=${visibleApps.length} limit=16`, 'mask')
      return { scan: { complete: false, passwordRegions: [], reason: 'too-many-windows-for-privacy-scan', diagnostic }, title: allTitles.join('\n'), summaryTree: '', bounds: { x: 0, y: 0, width: 1, height: 1 }, scannedHwnds, diagnostic }
    }
    const passwordRegions: PrivacyScan['passwordRegions'] = []
    for (const app of visibleApps) {
      const scan = await this.privacyScanner(app.hwnd, app.pid)
      scannedHwnds.add(app.hwnd)
      if (!scan.complete) {
        const diagnostic = this.formatPrivacyWindowDiag(app.hwnd, app.pid, app.image, app.className, app.bounds, scan.diagnostic ?? scan.reason ?? 'privacy-scan-unavailable')
        return { scan: { complete: false, passwordRegions, reason: scan.reason ?? 'privacy-scan-unavailable', diagnostic }, title: allTitles.join('\n'), summaryTree: '', bounds: { x: 0, y: 0, width: 1, height: 1 }, scannedHwnds, diagnostic }
      }
      if (scan.windowTitle) allTitles.push(scan.windowTitle)
      passwordRegions.push(...scan.passwordRegions)
    }
    const summaryLines = visibleApps.map(a => `- [${a.app}] pid=${a.pid} "${a.title}" (${a.bounds.x},${a.bounds.y} ${a.bounds.width}x${a.bounds.height})`)
    const summaryTree = summaryLines.length
      ? `Child-session visible windows (${summaryLines.length}):\n${summaryLines.join('\n')}`
      : 'Child-session visible windows (0)'
    return {
      scan: { complete: true, passwordRegions, windowTitle: allTitles.join('\n') },
      title: allTitles.join('\n'),
      summaryTree,
      bounds: { x: 0, y: 0, width: Math.max(1920, maxRight), height: Math.max(1080, maxBottom) },
      scannedHwnds,
    }
  }
  private async captureInternal(source: 'window'|'desktop', crop?: z.infer<typeof cropSchema>, check?: ValueCheck, verifyVisual = false, captureOptions?: CaptureOptions): Promise<DesktopFrame> {
    const driver = await this.connect()
    const window = this.selected
    if (source==='window' && !window) throw new Error('请先选择目标窗口')
    const epoch = this.state.epoch
    const targetHwnd = source === 'window' && window ? this.resolveTargetHwnd(window) : 0n
    const targetHwndStr = targetHwnd.toString()
    const targetPid = window?.public.pid ?? 0
    const validateCaptureTarget = () => {
      this.validateIdentity(window!)
      return this.identity.window(targetHwndStr, targetPid)
    }
    const rect = source === 'window' && window ? validateCaptureTarget() : {x:0,y:0,width:0,height:0,foreground:''}
    const includeTree = captureOptions?.includeTree !== false
    const maxTreeChars = Math.max(0, Math.min(12000, captureOptions?.maxTreeChars ?? 12000))
    const includeTargets = captureOptions?.includeTargets !== false
    let rebound = false
    let bytes: Buffer; let tree='';let screen=rect
    let valueCheck: DesktopFrame['valueCheck']
    let accessibility: DesktopFrame['accessibility']
    let privacyScan:PrivacyScan={complete:false,passwordRegions:[],reason:'privacy-scan-unavailable'}
    let verifiedChildDesktop = false
    let desktopTitle = ''
    let sdkElements: Array<{ id: string; label: string; role: string; frame?: { x: number; y: number; width: number; height: number } }> = []
    let sdkSnapshotId: string | undefined
    let sdkTextElements: SdkTextElement[] = []
    if (source==='window' && window) {
      const beforeScan=await this.scanBoundFamilyPrivacy(window,targetHwnd,targetPid)
      const captured = await driver.getWindowState({pid:targetPid, windowId:targetHwnd, includeScreenshot:true, includeAccessibilityTree:includeTree || Boolean(check), maxElements:400, maxDepth:15, maxDimension:4096})
      if (captured.windowId !== targetHwnd || captured.pid !== targetPid) throw new NativeWindowError('identity-changed', '执行器返回了不同身份的窗口截图')
      if (captured.screenshotFrameValid === false || !captured.images[0]) {
        validateCaptureTarget()
        throw new Error('执行器未返回有效窗口截图；请重新截图')
      }
      bytes=Buffer.from(captured.images[0].dataBase64,'base64')
      sdkSnapshotId = typeof captured.snapshotId === 'string' && captured.snapshotId.trim() ? captured.snapshotId.trim() : undefined
      const sdkTree = captured.treeMarkdown ?? ''
      let filteredElements = captured.elements
      let filteredSdkTree = sdkTree
      sdkElements = extractSdkElementRefs(filteredElements, filteredSdkTree)
      sdkTextElements = extractSdkTextElements(filteredElements)
      if (!includeTree) {
        // REQ-4: When includeTree=false, explicitly mark accessibility.status='omitted' instead of 'limited'.
        tree = ''
        accessibility = {
          status: 'omitted',
          scope: 'window',
          treeTruncated: false,
          guidance: '本次截图按 includeTree=false 省略了 UIA 树；如需控件树请传 includeTree=true。',
        }
      } else {
        tree = filteredSdkTree.slice(0, maxTreeChars)
        const treeTruncated = captured.truncated === true || tree.length < filteredSdkTree.length
        const unnamedButtons = filteredElements?.filter(element =>
          element.role.toLowerCase() === 'button' && !element.label?.trim(),
        ).length
        const limited = treeTruncated || captured.degraded === true || captured.elementsComplete === false || (unnamedButtons ?? 0) > 0
        accessibility = {
          status: !filteredSdkTree.trim() ? 'unavailable' : limited ? 'limited' : 'available',
          scope: 'window', treeTruncated,
          ...(unnamedButtons === undefined ? {} : { unnamedButtons }),
          guidance: 'UIA 只覆盖应用公开的控件。缺少控件或名称时，用当前截图核对目标，无法从图像确认时停止输入。',
        }
      }
      if (check) {
        // Only a unique control in a complete, non-degraded tree is evidence.
        // Keep its actual value in the worker and return the comparison alone.
        const matches = captured.elements?.filter(element => element.label === check.label)
        const value = captured.elementsComplete && !captured.degraded && !captured.truncated
          && matches?.length === 1 ? matches[0].value : undefined
        valueCheck = value === undefined ? 'unavailable' : value === check.expected ? 'match' : 'mismatch'
      }
      // SDK capture bounds exclude invisible resize borders; GetWindowRect is only our change guard.
      if(captured.windowBounds)screen={...captured.windowBounds,foreground:rect.foreground}
      const now = validateCaptureTarget()
      if (!sameRect(now,rect)) {
        if (targetHwnd === window.raw.windowId) this.rebindGeometry(window, now)
        throw new NativeWindowError('resized', '截图期间窗口移动或缩放，已自动重绑，请重新截图')
      }
      const afterScan=await this.scanBoundFamilyPrivacy(window,targetHwnd,targetPid,{targetStability:true})
      const capturedTargets = (afterScan.targets ?? []).filter(t => !isUncapturedTarget(t, targetHwndStr))
      const uncapturedControls = dedupePrivacyTargets([
        ...(beforeScan.uncapturedTargets ?? []),
        ...(beforeScan.targets ?? []).filter(t => isUncapturedTarget(t, targetHwndStr)),
        ...(afterScan.uncapturedTargets ?? []),
        ...(afterScan.targets ?? []).filter(t => isUncapturedTarget(t, targetHwndStr)),
      ])
      const ownedPopupTargets = Math.max(beforeScan.ownedPopupTargets ?? 0, afterScan.ownedPopupTargets ?? 0, uncapturedControls.length)
      privacyScan={
        ...afterScan,
        targets: capturedTargets,
        uncapturedTargets: uncapturedControls,
        windowTitle:[beforeScan.windowTitle,afterScan.windowTitle].filter(Boolean).join('\n'),
        complete:beforeScan.complete&&afterScan.complete,
        ...(beforeScan.diagnostic || afterScan.diagnostic ? { diagnostic: beforeScan.diagnostic ?? afterScan.diagnostic } : {}),
        passwordRegions:[...beforeScan.passwordRegions,...afterScan.passwordRegions],
        ownedPopupTargets,
      }
      if (uncapturedControls.length > 0) {
        const filtered = filterUncapturedControls(filteredElements, filteredSdkTree, uncapturedControls, capturedTargets, screen)
        filteredElements = filtered.elements
        filteredSdkTree = filtered.tree
        sdkElements = extractSdkElementRefs(filteredElements, filteredSdkTree)
        sdkTextElements = extractSdkTextElements(filteredElements)
        if (includeTree && accessibility) {
          tree = filteredSdkTree.slice(0, maxTreeChars)
          const treeTruncated = captured.truncated === true || tree.length < filteredSdkTree.length
          const unnamedButtons = filteredElements?.filter(element =>
            element.role.toLowerCase() === 'button' && !element.label?.trim(),
          ).length
          const limited = treeTruncated || captured.degraded === true || captured.elementsComplete === false || (unnamedButtons ?? 0) > 0
          accessibility = {
            ...accessibility,
            status: !filteredSdkTree.trim() ? 'unavailable' : limited ? 'limited' : 'available',
            treeTruncated,
            ...(unnamedButtons === undefined ? {} : { unnamedButtons }),
          }
        }
      }
      if ((privacyScan.ownedPopupTargets ?? 0) > 0 && accessibility) {
        accessibility.guidance = `${accessibility.guidance} 检测到 ${privacyScan.ownedPopupTargets} 个附属弹窗控件未绘制在当前窗口图像中；请用 source='desktop' 观察弹窗，或调用 desktop_get_windows / desktop_window_control 处理弹窗。`.slice(0, 512)
      }
      // Revalidate after the privacy helper too; scans may yield for seconds.
      if(!sameRect(validateCaptureTarget(),rect)) throw new NativeWindowError('resized','窗口在隐私扫描期间移动，请重新截图')
      rebound = targetHwnd === window.raw.windowId ? this.rebindGeometry(window, rect, screen) : false
    } else {
      const captured = await driver.getDesktopState({})
      if (captured.isError || !captured.images[0]) throw new Error('执行器无法捕获桌面')
      bytes=Buffer.from(captured.images[0].dataBase64,'base64')
      if (this.childSession) {
        // VD-02: Child-session desktop capture is admitted only after scanning every visible window in the child session.
        const desktopPrivacy = await this.scanChildDesktopPrivacy(driver)
        privacyScan = desktopPrivacy.scan
        desktopTitle = desktopPrivacy.title
        screen = { ...desktopPrivacy.bounds, foreground: '' }
        tree = includeTree ? desktopPrivacy.summaryTree.slice(0, maxTreeChars) : ''
        verifiedChildDesktop = true
      }
    }
    if (epoch !== this.state.epoch) throw new Error('截图期间许可已改变')
    const targetTitle = targetHwnd && window && targetHwnd !== window.raw.windowId
      ? ([...this.windows.values()].find(w => w.raw.windowId === targetHwnd)?.public.title ?? window.public.title)
      : (window?.public.title ?? '')
    const masked=await maskScreenshot(bytes,screen,privacyScan,privacyScan.windowTitle||desktopTitle||targetTitle,this.limits.privacy,source==='desktop','unverified',verifiedChildDesktop)
    bytes=masked.bytes
    if(masked.suppressTree){
      tree=''
      if(check)valueCheck='unavailable'
      if(accessibility)accessibility={...accessibility,status:'unavailable',guidance:'UIA 文本已随隐私区域隐藏。请勿猜测被遮蔽的内容。'}
    } else tree=redactText(tree, this.redactionMode)
    const meta = await sharp(bytes).metadata()
    if (!meta.width || !meta.height || meta.width * meta.height > 50_000_000) throw new Error('截图尺寸异常')
    const region = crop ? cropSchema.parse(crop) : {x:0,y:0,width:meta.width,height:meta.height}
    if (region.x + region.width > meta.width || region.y + region.height > meta.height || !Number.isInteger(region.x) || !Number.isInteger(region.y)) throw new Error('截图区域超出边界')
    let edge=this.limits.maxDimension; let encoded: {data:Buffer;info:{width:number;height:number}} | undefined
    for (let attempt=0; attempt<5; attempt++) {
      encoded = await sharp(bytes).extract({left:region.x,top:region.y,width:region.width,height:region.height})
        .resize({width:edge,height:edge,fit:'inside',withoutEnlargement:true}).jpeg({quality:75-attempt*8}).toBuffer({resolveWithObject:true})
      if (encoded.data.length <= this.limits.imageBytes) break
      edge=Math.max(320, Math.floor(edge*.75))
    }
    if (!encoded || encoded.data.length > this.limits.imageBytes) throw new Error('截图超过传输限制')
    // Keep libvips in the native worker. Loading it in the Electron host would
    // conflict with the host's different sharp build on Windows.
    let visualContent: boolean | undefined
    if (verifyVisual) {
      const { channels } = await sharp(encoded.data).stats()
      visualContent = channels.some(channel => channel.stdev > 5)
    }
    if(epoch!==this.state.epoch || !['observing','enabled'].includes(this.state.status))throw new Error('截图期间许可已改变')
    const privacyNotice = masked.privacy.status === 'blocked' && !masked.privacy.titleMatched && privacyScan.diagnostic
      ? redactText(`隐私扫描阻断（${masked.privacy.reason ?? 'privacy-scan-unavailable'}）：${privacyScan.diagnostic}`, 'mask').slice(0, 1000)
      : undefined
    const frame: DesktopFrame = {id:randomUUID(),windowId:source==='window'?(window?.public.id ?? null):null,epoch,capturedAt:Date.now(),width:encoded.info.width,height:encoded.info.height,mimeType:'image/jpeg',data:encoded.data.toString('base64'),source,tree,scale:{rawWidth:region.width,rawHeight:region.height,width:encoded.info.width,height:encoded.info.height},...(rebound ? {notice:'目标窗口已移动或缩放，已自动重绑；请使用本次新截图坐标'} : privacyNotice ? {notice:privacyNotice} : {}),...(valueCheck ? { valueCheck } : {})}
    frame.privacy=masked.privacy
    let captionTargets:ReadonlyMap<string,CaptionButton>|undefined
    let targetAliases:ReadonlyMap<string,string>|undefined
    let sdkElementLabels:ReadonlyMap<string,string>|undefined
    if(accessibility&&!masked.suppressTree&&privacyScan.targets?.length){
      const firstCaption=this.readCaptionBounds(privacyScan.targets,window,targetHwnd)
      let captionSamples=firstCaption?{first:firstCaption,second:{} as CaptionBounds}:undefined
      if(firstCaption&&Object.keys(firstCaption).length){
        await delay(30)
        if(epoch!==this.state.epoch || !['observing','enabled'].includes(this.state.status))throw new Error('截图期间许可已改变')
        if(window&&!sameRect(validateCaptureTarget(),rect))throw new NativeWindowError('resized','窗口在候选位置复核期间移动，请重新截图')
        const secondTargets=privacyScan.targets.flatMap(target=>target.secondBounds===null?[]:[{...target,bounds:target.secondBounds??target.bounds}])
        captionSamples={first:firstCaption,second:this.readCaptionBounds(secondTargets,window,targetHwnd)??{}}
      }
      const projected=this.projectTargets(privacyScan.targets,window,screen,{width:meta.width,height:meta.height},region,encoded.info,captionSamples,targetHwnd)
      accessibility.suggestedTargets=projected.targets
      captionTargets=projected.captionTargets
      const aliasInfo = buildTargetAliases(sdkElements, projected.targets, screen, { width: meta.width, height: meta.height }, region, encoded.info, this.redactionMode)
      targetAliases = aliasInfo.aliases
      sdkElementLabels = aliasInfo.labels
    }
    let visualRawHash:string|undefined
    if(accessibility&&includeTargets&&!masked.suppressTree&&masked.privacy.status==='clear'&&window&&this.identity.clientBounds&&screen.width>2&&screen.height>2){
      const visualStarted=performance.now()
      let stage='client-unavailable'
      try{
        const client=this.identity.clientBounds(targetHwndStr,targetPid)
        const clientImage={x:((client.x-screen.x-1)*meta.width/(screen.width-2)-region.x)*frame.width/region.width,
          y:((client.y-screen.y-1)*meta.height/(screen.height-2)-region.y)*frame.height/region.height,
          width:client.width*meta.width/(screen.width-2)*frame.width/region.width,height:client.height*meta.height/(screen.height-2)*frame.height/region.height}
        const clientLeft=Math.max(0,Math.ceil(clientImage.x)),clientTop=Math.max(0,Math.ceil(clientImage.y))
        const clientRight=Math.min(frame.width,Math.floor(clientImage.x+clientImage.width)),clientBottom=Math.min(frame.height,Math.floor(clientImage.y+clientImage.height))
        const clientArea=clientRight>clientLeft&&clientBottom>clientTop
          ? {x:clientLeft,y:clientTop,width:clientRight-clientLeft,height:clientBottom-clientTop}
          : undefined
        stage='analysis-unavailable'
        let visual=await extractVisualTargets(encoded.data,clientImage,accessibility.suggestedTargets,this.limits.visualCandidates)
        if(visual.targets.length){
          const rawHash=await imagePixelHash(bytes)
          const elapsedMs=performance.now()-visualStarted
          if(elapsedMs>(this.limits.visualCandidates?.budgetMs??120)){
            visual={targets:[],elapsedMs,truncated:true,reason:'budget-exceeded'}
          }else{
            visualRawHash=rawHash
            visual.elapsedMs=elapsedMs
          }
        }
        accessibility.visualCandidates={elapsedMs:visual.elapsedMs,truncated:visual.truncated,
          ...(clientArea?{clientArea}:{}),...(visual.reason?{reason:visual.reason}:{})}
        if(visual.targets.length)accessibility.suggestedTargets=[...(accessibility.suggestedTargets??[]),...visual.targets]
      }catch{
        const elapsedMs=performance.now()-visualStarted
        const expired=elapsedMs>(this.limits.visualCandidates?.budgetMs??120)
        accessibility.visualCandidates={elapsedMs,truncated:expired,reason:expired?'budget-exceeded':stage}
      }
      if(epoch!==this.state.epoch||(window&&(!sameRect(validateCaptureTarget(),rect)||(targetHwnd!==window.raw.windowId&&this.resolveTargetHwnd(window)!==targetHwnd))))throw new NativeWindowError('resized','视觉候选提取期间授权或窗口状态改变，请重新观察')
    }
    if (accessibility) {
      frame.accessibility = includeTargets ? accessibility : { ...accessibility, suggestedTargets: undefined, visualCandidates: undefined }
    }
    if (visualContent !== undefined) frame.visualContent = visualContent
    // Keep full accessibility targets on the internal frame record so subsequent desktop_click_target still works.
    const internalPublic: DesktopFrame = accessibility ? { ...frame, accessibility } : frame
    this.frame = {public:internalPublic,boundHwnd:window?.raw.windowId??0n,targetHwnd,targetPid,rect,screen,foreground:rect.foreground,used:false,source:{...region},rawWidth:meta.width,rawHeight:meta.height,visualRawHash,captionTargets,targetAliases,sdkElementLabels,...(masked.suppressTree ? {} : {sdkSnapshotId,sdkTextElements})}
    this.state.lastResult=masked.privacy.status==='blocked'
      ? (privacyNotice ?? `截图因隐私保护阻断（${masked.privacy.reason ?? 'privacy-scan-unavailable'}）`)
      : rebound ? '目标窗口已移动或缩放，已自动重绑并取得新截图' : '已取得新的真实观察；截图并不代表任务完成'
    return frame
  }
  private readCaptionBounds(targets:PrivacyTarget[],window:KnownWindow|undefined,targetHwnd?:bigint):CaptionBounds|undefined {
    if(window&&this.backgroundInput?.captionButtons&&targets.some(target=>target.captionButton)){
      const hwndStr = (targetHwnd && validHwnd(targetHwnd) ? targetHwnd : window.raw.windowId).toString()
      return this.backgroundInput.captionButtons(hwndStr,window.public.pid,targets)
    }
  }
  private projectTargets(
    targets:PrivacyTarget[],window:KnownWindow|undefined,screen:FrameRecord['screen'],
    raw:{width:number;height:number},region:FrameRecord['source'],image:{width:number;height:number},
    captionSamples?:{first:CaptionBounds;second:CaptionBounds},
    targetHwnd?:bigint,
  ){
    const targetHwndStr = (targetHwnd && validHwnd(targetHwnd) ? targetHwnd : window?.raw.windowId)?.toString()
    const capturedTargets = targets.filter(target => !isUncapturedTarget(target, targetHwndStr))
    const verifiedBounds=captionSamples?.first??this.readCaptionBounds(capturedTargets,window,targetHwnd)
    const adjusted=capturedTargets.map(target=>{
      const bounds=target.captionButton&&verifiedBounds?verifiedBounds[target.captionButton]:target.bounds
      return {...target,name:redactText(target.name, this.redactionMode),enabled:target.enabled&&!!bounds,bounds:bounds??target.bounds}
    }).filter(target=>target.enabled).slice(0,64)
    const projected=suggestedTargets(adjusted,screen,raw,region,image)
    const captionTargets=new Map<string,CaptionButton>()
    if(verifiedBounds){
      for(const [index,target] of adjusted.entries()){
        if(target.captionButton)captionTargets.set(`uia-${index}`,target.captionButton)
      }
    }
    for(const target of projected){
      const source=adjusted[Number(target.id.slice(4))]
      const secondBounds=source.captionButton&&verifiedBounds
        ?captionSamples?captionSamples.second[source.captionButton]??null:undefined
        :source.secondBounds
      if(secondBounds===undefined)continue
      const first=target.bbox
      const second=secondBounds?projectTargetBounds(secondBounds,screen,raw,region,image)??null:null
      const deltaPx=second?Math.max(
        Math.abs(first.x-second.x),Math.abs(first.y-second.y),
        Math.abs(first.width-second.width),Math.abs(first.height-second.height),
        Math.abs(first.x+first.width-second.x-second.width),
        Math.abs(first.y+first.height-second.y-second.height),
      ):null
      target.stable=deltaPx!==null&&deltaPx<=4
      if(!target.stable)target.bboxEvidence={first,second,deltaPx}
    }
    return {targets:projected,captionTargets}
  }
  async execute(raw: unknown): Promise<DesktopReceipt> {
    const operation = operationSchema.parse(raw)
    const hash = createHash('sha256').update(JSON.stringify(operation)).digest('hex')
    const previous = this.receipts.get(operation.operationId)
    if (previous) { if (previous.hash!==hash) throw new Error('operationId 已用于不同动作'); return previous.result }
    if (this.busy || this.reading) throw new Error('执行器正忙；不会排队或重放输入')
    const frame=this.frame; const window=this.selected
    if (this.state.status!=='enabled' || !window || !frame || !this.releaseLease) throw new Error('输入许可未开启')
    if (operation.epoch !== this.state.epoch || frame.public.id !== operation.frameId || frame.public.epoch !== operation.epoch || frame.used || frame.public.source!=='window' || Date.now()-frame.public.capturedAt > this.limits.frameAgeMs) throw new Error('截图已过期、被替换或已用于输入，请重新观察')
    if(frame.public.privacy?.status==='blocked') throw new Error('隐私扫描未完成，当前帧不允许输入')
    this.validateIdentity(window)
    const familyPort = this.createFamilyPort()
    if (familyPort && !isWindowInFamily(familyPort, frame.boundHwnd, window.public.pid, frame.targetHwnd, this.childWindowRouting)) {
      throw new NativeWindowError('identity-changed', '目标窗口已脱离当前绑定窗口族，请重新观察')
    }
    if (this.resolveTargetHwnd(window) !== frame.targetHwnd) {
      throw new Error('窗口族活动目标已改变，请重新观察')
    }
    const current = this.identity.window(frame.targetHwnd.toString(), frame.targetPid)
    if (!sameRect(current,frame.rect) || current.foreground!==frame.foreground) throw new Error('窗口位置或焦点已改变，请重新观察')
    if (operation.delivery==='foreground' && !this.state.foregroundAllowed) throw new Error('未允许本机前台操作')
    frame.used=true
    const dispatchGuard = { dispatched: false }
    const abort=this.abort=new AbortController()
    const diagnostics: ActionCoordinates = {
      coordinates: 'screenshot-pixels',
      sourceScale: frame.public.scale,
      evidence:[{channel:'coordinates',result:'explicit point in authorized single-use frame'}],
    }
    const run: Promise<DesktopReceipt> = this.perform(operation,window,frame,abort.signal,diagnostics,dispatchGuard).then(async message => {
      const receipt: DesktopReceipt = {operationId:operation.operationId,outcome:'delivered',message,after:null,frameReusable:false,...diagnostics}
      if (this.state.status==='enabled' && operation.epoch===this.state.epoch) {
        try {
          try {
            receipt.after = await this.captureInternal('window')
          } catch (firstError) {
            // VD-20: A delivered action (e.g. double-click opening a table) can trigger a transient resize/title shift.
            if (windowFailure(firstError)?.reason === 'resized' && this.state.status === 'enabled' && operation.epoch === this.state.epoch) {
              await delay(150)
              receipt.after = await this.captureInternal('window')
            } else {
              throw firstError
            }
          }
          if(receipt.visualVerification && receipt.after){
            const difference=await visualDifference(frame.public.data,receipt.after.data)
            Object.assign(receipt.visualVerification,{...difference,elapsedMs:receipt.visualVerification.elapsedMs+difference.elapsedMs})
          }
          if(receipt.evidence && receipt.after)receipt.evidence.push({channel:'verification',result:`uiaChanged=${frame.public.tree!==receipt.after.tree}; screenshotChanged=${frame.public.data!==receipt.after.data}`})
        } catch (error) {
          // A successful dispatch can change the target's availability before the next capture.
          const failure = windowFailure(error)
          if (failure) receipt.postAction = failure
          const detail = formatNativeError(error, '截图失败', this.redactionMode)
          receipt.message = `${message}；动作后无法截图：${detail}`.slice(0,1000)
        }
      }
      return receipt
    },error => {
      // VD-01 & REQ-3: A pre-dispatch InputRefused sends zero OS/SDK input, so release frame.used
      // and explicitly mark frameReusable=true, retryable=true; dispatched/unknown consumes the frame.
      const refused = error instanceof InputRefused
      const frameReusable = refused && !dispatchGuard.dispatched && this.frame === frame
      if (frameReusable) {
        frame.used = false
      }
      return {
        operationId:operation.operationId,
        outcome:refused ? 'refused' : 'unknown',
        message:formatNativeError(error, '动作结果未知', this.redactionMode).slice(0,1000),
        after:null,
        frameReusable,
        retryable: frameReusable,
        ...diagnostics,
      }
    })
    this.busy=run
    try {
      const result=await run
      result.message=redactText(result.message, this.redactionMode)
      // Receipts retain no screenshot bytes; retries retrieve outcome but cannot cause another input.
      this.receipts.set(operation.operationId,{hash,result:{...result,after:null}})
      if (this.receipts.size>256) this.receipts.delete(this.receipts.keys().next().value!)
      this.state.lastResult=result.message
      return result
    } finally { this.busy=undefined; this.abort=undefined }
  }
  private async perform(operation: DesktopOperation, window: KnownWindow, frame: FrameRecord, signal: AbortSignal, diagnostics: ActionCoordinates, dispatchGuard: { dispatched: boolean }): Promise<string> {
    const targetHwnd = frame.targetHwnd
    const targetId = targetHwnd.toString()
    const targetPid = frame.targetPid
    const targetTitle = targetHwnd !== frame.boundHwnd
      ? ([...this.windows.values()].find(w => w.raw.windowId === targetHwnd)?.public.title ?? window.public.title)
      : window.public.title
    const validateTarget = () => {
      this.validateIdentity(window)
      return this.identity.window(targetId, targetPid)
    }
    let action=operation.action
    let expectsMinimize=false
    let coordinateClick=action.type==='click'&&!action.target
    if(action.type==='click'&&action.target){
      const rawSelector=action.target
      // VD-07: Accept SDK tree element id aliases (e.g. "66646" / "id=66646" / "[id=66646]") mapped to uia-N.
      const normalizedId = normalizeTargetId(rawSelector.id)
      const aliasedId = normalizedId ? frame.targetAliases?.get(normalizedId) : undefined
      const selector = aliasedId ? { ...rawSelector, id: aliasedId } : rawSelector
      const targets = frame.public.accessibility?.suggestedTargets ?? []
      const matchesBase = (target: (typeof targets)[number]) =>
        (target.basis !== 'visual' || selector.id === target.id) &&
        (!selector.id || target.id === selector.id) &&
        (!selector.controlType || target.controlType.toLowerCase() === selector.controlType.toLowerCase())
      let matches = targets.filter(target => matchesBase(target) && (!selector.name || target.name === selector.name))
      if (matches.length === 0 && selector.name && this.redactionMode === 'none') {
        const expectedName = selector.name.trim()
        matches = targets.filter(target =>
          matchesBase(target) &&
          (target.name.trim() === expectedName || redactText(target.name, 'mask').trim() === expectedName),
        )
      }
      diagnostics.evidence=[{channel:'uia',result:matches.length===1?(aliasedId?`unique target via alias ${rawSelector.id}->${aliasedId}`:'unique target'):matches.length?'ambiguous target':'target not found'}]
      if(matches.length>1)throw new InputRefused('UIA 目标不唯一；未发送输入')
      if(matches.length===1){
        const target=matches[0]
        let bounds=target.bbox
        if(target.basis==='visual'&&target.shadowedBy)throw new InputRefused('视觉候选已由 UIA 目标覆盖；请使用对应 UIA id')
        const scan=await this.scanBoundFamilyPrivacy(window,targetHwnd,targetPid)
        signal.throwIfAborted()
        const now=validateTarget()
        if(!scan.complete||scan.passwordRegions.length||titleIsPrivate(scan.windowTitle||targetTitle,this.limits.privacy)||this.state.epoch!==operation.epoch||this.state.status!=='enabled'||
          !sameRect(now,frame.rect)||now.foreground!==frame.foreground)throw new InputRefused('UIA 核验期间目标、隐私状态或授权改变；未发送输入')
        if(target.basis==='visual'){
          if(target.stable!==true)throw new InputRefused('视觉候选未通过稳定性校验；未发送输入')
          if(!frame.visualRawHash||selector.id!==target.id)throw new InputRefused('视觉候选只接受当前帧精确 id；未发送输入')
          const driver=await this.connect()
          const current=await driver.getWindowState({pid:targetPid,windowId:targetHwnd,includeScreenshot:true,includeAccessibilityTree:false,maxDimension:4096})
          if(current.pid!==targetPid||current.windowId!==targetHwnd||current.screenshotFrameValid===false||!current.images?.[0])throw new InputRefused('视觉候选复核未取得同一窗口图像；未发送输入')
          const currentHash=await imagePixelHash(Buffer.from(current.images[0].dataBase64,'base64'))
          if(currentHash!==frame.visualRawHash)throw new InputRefused('视觉候选对应画面已改变；未发送输入')
          const latestPrivacy=await this.scanBoundFamilyPrivacy(window,targetHwnd,targetPid)
          signal.throwIfAborted()
          const verifiedNow=validateTarget()
          if(!latestPrivacy.complete||latestPrivacy.passwordRegions.length||titleIsPrivate(latestPrivacy.windowTitle||targetTitle,this.limits.privacy)||
            this.state.epoch!==operation.epoch||this.state.status!=='enabled'||!sameRect(verifiedNow,frame.rect)||verifiedNow.foreground!==frame.foreground){
            throw new InputRefused('视觉候选复核期间隐私状态、窗口或授权已改变；未发送输入')
          }
          diagnostics.evidence=[{channel:'visual',result:'explicit current-frame id; pixels revalidated; region is not a semantic button assertion',targetId:target.id}]
          diagnostics.visualVerification={targetId:target.id,beforeScreenshotSha256:screenshotSha256(frame.public.data),elapsedMs:frame.public.accessibility?.visualCandidates?.elapsedMs??0}
        }else{
          const fresh=this.projectTargets(scan.targets??[],window,frame.screen,{width:frame.rawWidth,height:frame.rawHeight},frame.source,frame.public,undefined,targetHwnd)
          const caption=frame.captionTargets?.get(target.id)
          // A standard Minimize button can use freshly calibrated bounds: the
          // actual HTMINBUTTON still has to match the owned HWND before dispatch.
          const recalibrateMinimize=target.stable===false&&caption==='minimize'
          const verified=fresh.targets.filter(candidate=>candidate.name===target.name&&candidate.controlType===target.controlType&&
            fresh.captionTargets.get(candidate.id)===caption&&(recalibrateMinimize||sameRect(candidate.bbox,target.bbox)))
          if(verified.length!==1)throw new InputRefused('UIA 目标已变化，请重新截图；未发送输入')
          if(caption&&caption!=='minimize')throw new InputRefused('子会话暂不支持按名称投递此标题栏按钮；未发送输入')
          expectsMinimize=caption==='minimize'
          if(recalibrateMinimize)bounds=verified[0].bbox
          if(target.bboxEvidence)diagnostics.evidence[0].bboxEvidence=target.bboxEvidence
        }
        action={...action,x:bounds.x+bounds.width/2,y:bounds.y+bounds.height/2};diagnostics.evidence[0].targetId=target.id
      }
      else if(normalizedId?.toLowerCase().startsWith('visual-'))throw new InputRefused('视觉候选 id 不属于当前帧；未发送输入')
      else if(!rawSelector.allowCoordinateFallback){
        const suggestion = suggestSimilarTargets(rawSelector, targets, frame.sdkElementLabels)
        throw new InputRefused(suggestion ? `UIA 目标缺失；未批准坐标回退。did you mean: ${suggestion}` : 'UIA 目标缺失；未批准坐标回退')
      }
      else{
        coordinateClick=true
        diagnostics.evidence.push({channel:'coordinates',result:'explicit screenshot coordinate fallback'})
      }
    }
    if(coordinateClick&&action.type==='click'){
      const {x,y}=action
      const unstable=frame.public.accessibility?.suggestedTargets?.find(target=>target.basis==='uia-bounds'&&target.stable===false&&
        (containsPoint(target.bbox,x,y)||!!target.bboxEvidence?.second&&containsPoint(target.bboxEvidence.second,x,y)))
      if(unstable?.basis==='uia-bounds'){
        // The tool response must not recommend the same rejected fallback call.
        diagnostics.nextTool=action.target?'desktop_get_screenshot':'desktop_click_target'
        diagnostics.evidence?.push({channel:'uia',result:'unstable UIA bounds; blocked coordinate click',targetId:unstable.id,bboxEvidence:unstable.bboxEvidence})
        throw new InputRefused('UIA 候选坐标不稳定，未发送输入。请重新截图并调用 desktop_click_target 按名称或 id 点击')
      }
    }
    if(action.type==='click'&&!expectsMinimize){
      expectsMinimize=frame.public.accessibility?.suggestedTargets?.some(({id,bbox})=>
        frame.captionTargets?.get(id)==='minimize'&&action.x>=bbox.x&&action.x<bbox.x+bbox.width&&action.y>=bbox.y&&action.y<bbox.y+bbox.height)??false
    }
    let point: {x:number;y:number}
    try {point=imagePoint(action.x,action.y,frame.public,frame.source)} catch {throw new InputRefused('坐标超出已批准的截图；未发送输入')}
    diagnostics.sourcePoint=point
    if(this.childSession&&operation.delivery==='background'&&action.type==='type'){
      signal.throwIfAborted()
      if(!action.text||action.text.length>2000||action.text.includes('\0')){
        throw new InputRefused('输入文本超出限制或包含非法空字符；未发送输入')
      }
      const now=validateTarget()
      if(!sameRect(now,frame.rect)||now.foreground!==frame.foreground)throw new InputRefused('文本输入前窗口状态改变；未发送输入')
      if(frame.screen.width<=2||frame.screen.height<=2||frame.rawWidth<=0||frame.rawHeight<=0){
        throw new InputRefused('窗口尺寸过小，无法映射物理屏幕坐标；未发送输入')
      }
      const screenPoint={
        x:frame.screen.x+1+Math.floor(point.x*(frame.screen.width-2)/frame.rawWidth),
        y:frame.screen.y+1+Math.floor(point.y*(frame.screen.height-2)/frame.rawHeight),
      }
      // Route 1: Focused standard Win32/WinForms EDIT via EM_REPLACESEL (preserves selection).
      if(this.backgroundInput?.replaceText){
        try{
          diagnostics.effectivePoint=screenPoint;diagnostics.effectivePointSpace='physical-screen-pixels'
          diagnostics.delivery={kind:'EM_REPLACESEL',command:null}
          const sent=this.backgroundInput.replaceText(targetId,targetPid,screenPoint,action.text)
          if(sent){dispatchGuard.dispatched=true;return '已向授权焦点编辑控件替换所选文本；请核验新观察'}
          delete diagnostics.effectivePoint;delete diagnostics.effectivePointSpace;delete diagnostics.delivery
        }catch(error){if(error instanceof BackgroundInputRefused)throw new InputRefused(error.message);dispatchGuard.dispatched=true;throw error}
      }
      const targetProc=this.validateIdentity(window)
      const targetShell=this.identity.windowShellInfo(targetId,targetPid)
      const isXamlHost=isXamlModernTarget(targetShell.className,targetProc.image)
      const isBlockedModern=isBackgroundTypeBlockedTarget(targetShell.className,targetProc.image)
      const matchedSdkEdit=findSdkEditableElement(frame,screenPoint)
      let uiaRefusalReason:string|undefined
      const trySdkUiaValueType=async(matched:SdkTextElement):Promise<string|undefined>=>{
        const targetHandle=matched.elementToken
          ? {element_token:matched.elementToken}
          : {element_index:'__ELEMENT_INDEX__',snapshot_id:frame.sdkSnapshotId}
        const formatUiaJson=(argsObj:Record<string,unknown>):string=>{
          let raw=JSON.stringify(argsObj).replace('"__WINDOW_ID__"',targetId)
          if(!matched.elementToken&&matched.elementIndex!==undefined){
            raw=raw.replace('"__ELEMENT_INDEX__"',matched.elementIndex.toString())
          }
          return raw
        }
        const uiaJson=formatUiaJson({
          pid:targetPid,
          window_id:'__WINDOW_ID__',
          delivery_mode:'background',
          ...targetHandle,
          text:action.text,
        })
        const driver=await this.connect()
        signal.throwIfAborted()
        let trySetValueFallback=false
        try{
          const uiaResult=await driver.callTool('type_text',uiaJson,{signal})
          if(uiaResult.action?.effect===ActionEffect.Refused||isPreMutationUiaResult(uiaResult)){
            uiaRefusalReason=formatToolResultError(uiaResult)
            trySetValueFallback=uiaResult.errorCode?.trim().toLowerCase()==='background_unavailable'
            if(!trySetValueFallback)return undefined
          }else{
            dispatchGuard.dispatched=true
            if(uiaResult.isError||uiaResult.action?.effect===ActionEffect.Partial||uiaResult.action?.effect===ActionEffect.SuspectedNoop){
              throw new Error(`输入效果未确认：${formatToolResultError(uiaResult)}`)
            }
            diagnostics.effectivePoint=point
            diagnostics.effectivePointSpace='sdk-image-pixels'
            diagnostics.delivery={kind:'sdk',command:null}
            diagnostics.evidence?.push({channel:'uia',result:'sdk type_text via UIA ValuePattern (no pixel click)',targetId:matched.id})
            return '已通过 UIA 控件值通道写入文本；请核验新观察'
          }
        }catch(error){
          if(dispatchGuard.dispatched)throw error
          if(isPreMutationUiaError(error)){
            uiaRefusalReason=formatNativeError(error,'uia-value-unavailable',this.redactionMode)
            trySetValueFallback=extractDriverErrorInner(error)?.errorCode?.trim().toLowerCase()==='background_unavailable'
            if(!trySetValueFallback)return undefined
          }else{
            dispatchGuard.dispatched=true
            throw error
          }
        }
        if(!trySetValueFallback)return undefined
        // If SDK type_text rejected delivery_mode:"background" on a Chromium window before trying UIA ValuePattern,
        // call SDK set_value directly (which takes no delivery_mode and no x/y pixel coordinates).
        signal.throwIfAborted()
        const latestBeforeSet=validateTarget()
        if(!sameRect(latestBeforeSet,frame.rect)||latestBeforeSet.foreground!==frame.foreground){
          throw new InputRefused('文本输入前窗口状态改变；未发送输入')
        }
        const setValueJson=formatUiaJson({
          pid:targetPid,
          window_id:'__WINDOW_ID__',
          ...targetHandle,
          value:action.text,
        })
        try{
          const setResult=await driver.callTool('set_value',setValueJson,{signal})
          if(setResult.action?.effect===ActionEffect.Refused||isPreMutationUiaResult(setResult)){
            uiaRefusalReason=formatToolResultError(setResult)
            return undefined
          }
          dispatchGuard.dispatched=true
          if(setResult.isError||setResult.action?.effect===ActionEffect.Partial||setResult.action?.effect===ActionEffect.SuspectedNoop){
            throw new Error(`输入效果未确认：${formatToolResultError(setResult)}`)
          }
          diagnostics.effectivePoint=point
          diagnostics.effectivePointSpace='sdk-image-pixels'
          diagnostics.delivery={kind:'sdk',command:null}
          diagnostics.evidence?.push({channel:'uia',result:'sdk set_value via UIA ValuePattern (no pixel click)',targetId:matched.id})
          return '已通过 UIA 控件值通道写入文本；请核验新观察'
        }catch(error){
          if(dispatchGuard.dispatched)throw error
          if(isPreMutationUiaError(error)){
            uiaRefusalReason=formatNativeError(error,'uia-value-unavailable',this.redactionMode)
            return undefined
          }
          dispatchGuard.dispatched=true
          throw error
        }
      }
      // Route 2: SDK UIA ValuePattern (no x,y pixel click) for XAML/WinUI3 and non-web UIA inputs (e.g. Omnibox).
      let triedUiaValue=false
      if(matchedSdkEdit&&(isXamlHost||!matchedSdkEdit.inWebContent||!this.backgroundInput?.typeText)){
        triedUiaValue=true
        const uiaDone=await trySdkUiaValueType(matchedSdkEdit)
        if(uiaDone)return uiaDone
      }
      // Route 3: Direct Win32 WM_CHAR to verified focused HWND for non-XAML modern apps (Chromium/Edge/Electron/Qt/WPF).
      if(!isXamlHost&&this.backgroundInput?.typeText){
        signal.throwIfAborted()
        const latest=validateTarget()
        if(!sameRect(latest,frame.rect)||latest.foreground!==frame.foreground)throw new InputRefused('文本输入前窗口状态改变；未发送输入')
        try{
          diagnostics.effectivePoint=screenPoint;diagnostics.effectivePointSpace='physical-screen-pixels'
          diagnostics.delivery={kind:'WM_KEY_MESSAGES',command:null}
          const sent=this.backgroundInput.typeText(targetId,targetPid,screenPoint,action.text)
          if(sent){
            dispatchGuard.dispatched=true
            diagnostics.evidence?.push({channel:'coordinates',result:'WM_CHAR to verified focused HWND'})
            return '已向授权焦点控件投递后台文本输入（WM_CHAR）；请核验新观察'
          }
          delete diagnostics.effectivePoint;delete diagnostics.effectivePointSpace;delete diagnostics.delivery
        }catch(error){if(error instanceof BackgroundInputRefused)throw new InputRefused(error.message);dispatchGuard.dispatched=true;throw error}
      }
      // Route 2b: If matched element was web content and WM_CHAR could not run (e.g. unfocused), try zero-click UIA ValuePattern.
      if(!triedUiaValue&&matchedSdkEdit){
        signal.throwIfAborted()
        const latest=validateTarget()
        if(!sameRect(latest,frame.rect)||latest.foreground!==frame.foreground)throw new InputRefused('文本输入前窗口状态改变；未发送输入')
        const uiaDone=await trySdkUiaValueType(matchedSdkEdit)
        if(uiaDone)return uiaDone
      }
      // Route 4: Zero-side-effect pre-check before falling through to SDK type_text(x, y),
      // which would pixel-click (x, y) and then fail with background_unavailable on Chromium/XAML/GTK/VCL.
      if(isBlockedModern){
        const reasonDetail=uiaRefusalReason?`（UIA 原因：${uiaRefusalReason.slice(0,180)}）`:''
        const guidance=isXamlHost
          ? `目标窗口（${targetShell.className}）为 XAML/WinUI3 应用，未命中可写入的 UIA ValuePattern 控件${reasonDetail}；未发送输入。请使用 includeTree=true 重新截图并确保坐标落在输入框内，或使用 desktop_clipboard(op="write") 写入纯文本后发送 Ctrl+V 粘贴。`
          : `目标窗口（${targetShell.className}）不支持 SDK 后台坐标打字，且当前未命中可用 UIA ValuePattern 或授权焦点 WM_CHAR 通道${reasonDetail}；未发送输入。请先点击输入框或调用 desktop_window_control(action="activate") 建立焦点，或使用 desktop_clipboard(op="write") 写入纯文本后发送 Ctrl+V 粘贴。`
        throw new InputRefused(guidance)
      }
    }
    if (this.childSession && operation.delivery === 'background' && action.type === 'click' &&
      action.button === 'left' && action.count === 1 && this.backgroundInput?.tryMinimizeCaption &&
      frame.screen.width > 2 && frame.screen.height > 2 && frame.rawWidth > 0 && frame.rawHeight > 0) {
      signal.throwIfAborted()
      const now = validateTarget()
      if (!sameRect(now, frame.rect) || now.foreground !== frame.foreground) {
        throw new InputRefused('后台点击前窗口状态已改变，请重新观察')
      }
      // SDK Windows bitmaps crop one pixel inside the DWM bounds. The SDK image
      // may itself be resized, so project from its image dimensions to those bounds.
      const screenPoint = {
        x: frame.screen.x + 1 + Math.floor(point.x * (frame.screen.width - 2) / frame.rawWidth),
        y: frame.screen.y + 1 + Math.floor(point.y * (frame.screen.height - 2) / frame.rawHeight),
      }
      try {
        const minimized = this.backgroundInput.tryMinimizeCaption(targetId, targetPid, screenPoint,
          () => {
            dispatchGuard.dispatched = true
            diagnostics.effectivePoint = screenPoint
            diagnostics.effectivePointSpace='physical-screen-pixels'
            diagnostics.delivery={kind:'WM_SYSCOMMAND',command:'SC_MINIMIZE'}
          },hit=>{diagnostics.hitTest=hit})
        if (minimized) return '已向目标窗口投递标题栏最小化操作'
        if(expectsMinimize)throw new InputRefused('标题栏坐标未命中原生最小化按钮；未发送输入')
      } catch (error) {
        if (error instanceof BackgroundInputRefused) throw new InputRefused(error.message)
        dispatchGuard.dispatched = true
        throw error
      }
    }
    if(expectsMinimize)throw new InputRefused('子会话后台最小化通道不可用；未发送输入')
    const routeOwnedPopupLeftClick = targetHwnd !== frame.boundHwnd &&
      action.type === 'click' && action.button === 'left' && action.count === 1 &&
      operation.delivery === 'background' && Boolean(this.backgroundInput?.click)
    if (this.childSession && (action.type === 'key' || action.type === 'clear' || action.type === 'drag' ||
      (action.type === 'click' && (action.count === 2 || action.button === 'right' || action.button === 'middle')) ||
      routeOwnedPopupLeftClick)) {
      if (operation.delivery !== 'background' || !this.backgroundInput) throw new InputRefused('子会话后台按键、点击或拖拽通道不可用；未发送输入')
      signal.throwIfAborted()
      const now = validateTarget()
      if (!sameRect(now, frame.rect) || now.foreground !== frame.foreground) throw new InputRefused('后台输入前窗口状态已改变，请重新观察')
      try {
        if (action.type === 'key') {
          diagnostics.delivery={kind:'WM_KEY_MESSAGES',command:null}
          this.backgroundInput.key(targetId, targetPid, action.key, action.modifiers)
          dispatchGuard.dispatched = true
        } else if (action.type === 'clear') {
          diagnostics.delivery={kind:'WM_KEY_MESSAGES',command:null}
          this.backgroundInput.key(targetId, targetPid, 'a', ['ctrl'])
          dispatchGuard.dispatched = true
          this.backgroundInput.key(targetId, targetPid, 'backspace', [])
        } else if (action.type === 'drag') {
          if (!this.backgroundInput.drag) throw new InputRefused('当前子会话后台通道不支持拖拽；未发送输入')
          let to: { x: number; y: number }
          try { to = imagePoint(action.toX, action.toY, frame.public, frame.source) } catch { throw new InputRefused('拖拽终点超出截图；未发送输入') }
          const fromScreen = { x: Math.round(frame.screen.x + point.x * frame.screen.width / frame.rawWidth), y: Math.round(frame.screen.y + point.y * frame.screen.height / frame.rawHeight) }
          const toScreen = { x: Math.round(frame.screen.x + to.x * frame.screen.width / frame.rawWidth), y: Math.round(frame.screen.y + to.y * frame.screen.height / frame.rawHeight) }
          diagnostics.effectivePoint = fromScreen; diagnostics.effectivePointSpace = 'physical-screen-pixels'
          diagnostics.delivery = { kind: 'WM_MOUSE_MESSAGES', command: null }
          this.backgroundInput.drag(targetId, targetPid, fromScreen.x, fromScreen.y, toScreen.x, toScreen.y)
          dispatchGuard.dispatched = true
        } else if (action.type === 'click') {
          const screenPoint={x:Math.round(frame.screen.x + point.x * frame.screen.width / frame.rawWidth),y:Math.round(frame.screen.y + point.y * frame.screen.height / frame.rawHeight)}
          diagnostics.effectivePoint = screenPoint;diagnostics.effectivePointSpace='physical-screen-pixels'
          diagnostics.delivery={kind:'WM_MOUSE_MESSAGES',command:null}
          if (action.button === 'left' && action.count === 2) {
            this.backgroundInput.doubleClick(targetId, targetPid, screenPoint.x, screenPoint.y)
          } else if (this.backgroundInput.click) {
            this.backgroundInput.click(targetId, targetPid, screenPoint.x, screenPoint.y, action.button, action.count as 1 | 2)
          } else {
            throw new InputRefused('当前子会话后台通道不支持该鼠标按键；未发送输入')
          }
          dispatchGuard.dispatched = true
        }
      } catch (error) {
        if (error instanceof BackgroundInputRefused && !dispatchGuard.dispatched) throw new InputRefused(error.message)
        dispatchGuard.dispatched = true
        throw error
      }
      return '后台输入消息已交付；请检查新截图中的控件状态，消息交付不代表任务完成'
    }
    // Only the child-session worker supplies this route. It addresses one owned HWND,
    // without SendInput, cursor movement, foreground activation, or a fallback retry.
    if (action.type === 'scroll' && operation.delivery === 'background' && this.backgroundScroller) {
      signal.throwIfAborted()
      const now = validateTarget()
      if (!sameRect(now, frame.rect) || now.foreground !== frame.foreground) throw new InputRefused('滚动前窗口状态已改变，请重新观察')
      try {
        const screenPoint={x:Math.round(frame.screen.x + point.x * frame.screen.width / frame.rawWidth),y:Math.round(frame.screen.y + point.y * frame.screen.height / frame.rawHeight)}
        diagnostics.effectivePoint = screenPoint;diagnostics.effectivePointSpace='physical-screen-pixels'
        diagnostics.delivery={kind:(action.direction==='left'||action.direction==='right')?'WM_MOUSEHWHEEL':'WM_MOUSEWHEEL',command:null}
        this.backgroundScroller.scroll(targetId, targetPid,screenPoint.x,screenPoint.y,action.direction,action.amount)
        dispatchGuard.dispatched = true
      } catch (error) {
        if (error instanceof BackgroundScrollRefused) throw new InputRefused(error.message)
        dispatchGuard.dispatched = true
        throw error
      }
      return '后台滚动消息已交付；请检查新截图中的实际位置，消息交付不代表滚动或任务已完成'
    }
    const common={pid:targetPid,window_id:'__WINDOW_ID__',delivery_mode:operation.delivery,x:point.x,y:point.y}
    let tool: string; let args: Record<string,unknown>
    switch(action.type) {
      case 'click': tool='click'; args={...common,button:action.button,count:action.count}; break
      case 'type': tool='type_text'; args={...common,text:action.text,delay_ms:0}; break
      case 'key':
        if (!safeKey.test(action.key) || (action.modifiers.includes('alt') && /^(?:tab|f4)$/i.test(action.key)) || (action.modifiers.length>0 && /^(?:escape)$/i.test(action.key))) throw new InputRefused('此按键组合不在本机试用范围内；未发送输入')
        tool='press_key'; args={...common,key:action.key,modifiers:action.modifiers}; break
      case 'clear': tool='hotkey'; args={...common,keys:['ctrl','a']}; break
      case 'scroll': tool='scroll'; args={...common,direction:action.direction,amount:action.amount}; break
      case 'drag': case 'hold': {
        let to=point
        try {if(action.type==='drag')to=imagePoint(action.toX,action.toY,frame.public,frame.source)} catch {throw new InputRefused('拖拽终点超出截图；未发送输入')}
        tool='drag'; args={...common,from_x:point.x,from_y:point.y,to_x:to.x,to_y:to.y,duration_ms:action.durationMs,steps:20}; delete args.x;delete args.y;break
      }
      case 'move': {
        if (operation.delivery!=='foreground' || frame.foreground!==targetId) throw new InputRefused('真实鼠标移动要求目标已在前台并已批准前台操作；未发送输入')
        const screenPoint={x:frame.screen.x+point.x*frame.screen.width/frame.rawWidth,y:frame.screen.y+point.y*frame.screen.height/frame.rawHeight}
        diagnostics.effectivePoint = screenPoint;diagnostics.effectivePointSpace='physical-screen-pixels'
        diagnostics.delivery={kind:'pointer',command:null}
        dispatchGuard.dispatched = true
        this.identity.movePointer(screenPoint.x,screenPoint.y); return '鼠标已移动；请检查新的观察'
      }
    }
    const driver=await this.connect()
    const json=JSON.stringify(args).replace('"__WINDOW_ID__"',targetId)
    signal.throwIfAborted()
    diagnostics.effectivePoint = point
    diagnostics.effectivePointSpace='sdk-image-pixels'
    diagnostics.delivery={kind:'sdk',command:null}
    const result=await driver.callTool(tool,json,{signal})
    if (result.action?.effect===ActionEffect.Refused) throw new InputRefused(`执行器拒绝：${formatToolResultError(result)}`)
    dispatchGuard.dispatched = true
    if (result.isError || result.action?.effect===ActionEffect.Partial || result.action?.effect===ActionEffect.SuspectedNoop) {
      const extra = result.errorCode === 'background_unavailable' && action.type === 'type' && this.childSession
        ? '；可使用 desktop_clipboard(op="write") 配合 Ctrl+V 粘贴'
        : ''
      throw new Error(`输入效果未确认：${formatToolResultError(result)}${extra}`)
    }
    if (action.type==='clear') {
      signal.throwIfAborted()
      const now=validateTarget()
      if(!sameRect(now,frame.rect))throw new Error('清空期间窗口移动，剩余步骤已停止')
      const {x:_x,y:_y,...target}=common
      const erased=await driver.callTool('press_key',JSON.stringify({...target,key:'backspace'}).replace('"__WINDOW_ID__"',targetId),{signal})
      if (erased.isError) throw new Error('清空结果未知，请重新观察')
    }
    return '输入已交付；这不代表任务完成，请查看动作后的新截图'
  }
  async pause(stop=false): Promise<DesktopRuntimeState> {
    if(stop)this.stopRequested=true
    if(this.draining){if(stop)this.state.status='stopping';return await this.draining}
    if(this.state.status==='stopped' || (!stop && this.state.status==='paused')){this.stopRequested=false;return this.snapshot()}
    this.state.epoch++; this.state.status=this.stopRequested?'stopping':'pausing'; this.frame=undefined; this.abort?.abort()
    this.draining=(async()=>{
      await this.busy?.catch(()=>{});await this.reading?.catch(()=>{})
      const driver=this.driver;this.driver=undefined
      try {
        if(driver){await driver.shutdown();driver.uniffiDestroy?.()}
      } catch(error) {this.state.status='failed';throw error}
      finally {this.releaseLease?.();this.releaseLease=undefined}
      const terminate=this.stopRequested
      this.state.status=terminate?'stopped':'paused'
      if(terminate){this.selected=undefined;this.state.window=null;this.state.foregroundAllowed=false;delete this.state.windowDiscovery}
      const connection = this.childSession ? '画中画执行器' : '本机连接'
      this.state.lastResult=terminate?`${connection}已终止；旧帧和许可失效`:'输入已排空并关闭驱动；继续后须获取新截图'
      return this.snapshot()
    })()
    try{return await this.draining}finally{this.draining=undefined;this.stopRequested=false}
  }
  async resume(): Promise<DesktopRuntimeState> {
    if (this.state.status!=='paused') throw new Error('只有暂停的连接可继续；终止后须重新授权')
    const epoch=this.state.epoch
    if (this.selected) { this.validateWindow(this.selected); this.releaseLease=this.identity.acquireLease() }
    await this.connect();if(epoch!==this.state.epoch)throw new Error('继续期间许可已撤销')
    this.state.epoch++;this.state.status=this.selected?'enabled':'observing';this.frame=undefined
    return this.snapshot()
  }
}
function sameRect(a:{x:number;y:number;width:number;height:number},b:{x:number;y:number;width:number;height:number}) { return a.x===b.x && a.y===b.y && a.width===b.width && a.height===b.height }

function isXamlModernTarget(className: string | undefined, image: string | undefined): boolean {
  return isXamlWindowClass(className) || Boolean(image && xamlModernApps.test(image))
}

function isBackgroundTypeBlockedTarget(className: string | undefined, image: string | undefined): boolean {
  return isXamlModernTarget(className, image) ||
    Boolean(className && (chromiumModernClasses.test(className) || otherBackgroundBlockedClasses.test(className)))
}

function formatToolResultError(result: { errorCode?: string; text?: string }): string {
  const code = result.errorCode?.trim()
  const text = result.text?.trim().slice(0, 300)
  if (code && text && text !== code && !text.startsWith(`${code}:`)) return `${code}: ${text}`
  return code || text || 'unknown-error'
}

function isPreMutationUiaResult(result: { isError?: boolean; errorCode?: string; text?: string; action?: { effect?: ActionEffect } }): boolean {
  if (!result.isError) return false
  if (result.action?.effect !== undefined && result.action.effect !== ActionEffect.Refused) return false
  const code = result.errorCode?.trim().toLowerCase()
  if (code && preMutationUiaErrorCodes.has(code)) return true
  return Boolean(result.text && preMutationUiaMessagePattern.test(result.text))
}

function isPreMutationUiaError(error: unknown): boolean {
  const inner = extractDriverErrorInner(error)
  if (inner?.errorCode && preMutationUiaErrorCodes.has(inner.errorCode.toLowerCase())) return true
  const raw = [inner?.message, inner?.reason, error instanceof Error ? error.message : ''].filter(Boolean).join(' ')
  return Boolean(raw && preMutationUiaMessagePattern.test(raw))
}

const editableSdkRoles = new Set([
  'edit', 'textfield', 'text_field', 'searchbox', 'search_box',
  'combobox', 'combo_box', 'spinbutton', 'spin_button',
])
const nonTextValueRoles = new Set([
  'slider', 'progressbar', 'progress_bar', 'scrollbar', 'scroll_bar', 'thumb',
  'checkbox', 'check_box', 'radio', 'radiobutton', 'radio_button',
  'button', 'menuitem', 'menu_item', 'tab', 'tabitem', 'tab_item',
])

function extractSdkTextElements(
  elements: Array<{
    elementIndex?: bigint
    elementToken?: string
    role: string
    depth?: number
    label?: string
    enabled?: boolean
    inWebContent?: boolean
    actions?: readonly string[]
    frame?: { x: number; y: number; w?: number; h?: number; width?: number; height?: number }
  }> | undefined,
): SdkTextElement[] {
  const out: SdkTextElement[] = []
  for (const element of elements ?? []) {
    if (element.enabled === false) continue
    const rawFrame = element.frame
    const width = rawFrame ? (rawFrame.w ?? rawFrame.width ?? 0) : 0
    const height = rawFrame ? (rawFrame.h ?? rawFrame.height ?? 0) : 0
    if (!rawFrame || width <= 0 || height <= 0) continue
    const role = element.role.trim().toLowerCase()
    const actions = (element.actions ?? []).map(a => a.trim().toLowerCase())
    const supportsValue = (actions.includes('set_value') || actions.includes('value')) && !nonTextValueRoles.has(role)
    const inWebContent = element.inWebContent === true
    const isEditable = supportsValue || editableSdkRoles.has(role) || (role === 'document' && !inWebContent)
    if (!isEditable) continue
    const id = element.elementToken ?? (element.elementIndex !== undefined ? String(element.elementIndex) : '')
    if (!id) continue
    out.push({
      id,
      ...(element.elementIndex !== undefined ? { elementIndex: element.elementIndex } : {}),
      ...(element.elementToken ? { elementToken: element.elementToken } : {}),
      role,
      label: (element.label ?? '').trim(),
      enabled: true,
      inWebContent,
      actions,
      depth: element.depth ?? 0,
      frame: { x: rawFrame.x, y: rawFrame.y, width, height },
    })
  }
  return out
}

function findSdkEditableElement(frame: FrameRecord, screenPoint: { x: number; y: number }): SdkTextElement | undefined {
  const localX = screenPoint.x - frame.screen.x
  const localY = screenPoint.y - frame.screen.y
  const candidates = (frame.sdkTextElements ?? []).filter(elem => {
    const hasHandle = Boolean(elem.elementToken) || (elem.elementIndex !== undefined && Boolean(frame.sdkSnapshotId))
    if (!hasHandle) return false
    return localX >= elem.frame.x && localX < elem.frame.x + elem.frame.width &&
      localY >= elem.frame.y && localY < elem.frame.y + elem.frame.height
  })
  if (!candidates.length) return undefined
  candidates.sort((a, b) => {
    const aVal = Number(a.actions.includes('set_value') || a.actions.includes('value'))
    const bVal = Number(b.actions.includes('set_value') || b.actions.includes('value'))
    if (bVal !== aVal) return bVal - aVal
    const aDoc = Number(a.role === 'document')
    const bDoc = Number(b.role === 'document')
    if (aDoc !== bDoc) return aDoc - bDoc
    const areaDiff = (a.frame.width * a.frame.height) - (b.frame.width * b.frame.height)
    if (areaDiff !== 0) return areaDiff
    return b.depth - a.depth
  })
  return candidates[0]
}

function normalizeTargetId(id?: string): string | undefined {
  if (!id) return undefined
  const trimmed = id.trim()
  const bracketMatch = /^\[?\s*id\s*=\s*([^\]]+)\s*\]?$/i.exec(trimmed)
  return bracketMatch ? bracketMatch[1].trim() : trimmed
}

function extractSdkElementRefs(
  elements: Array<{ elementIndex?: bigint; elementToken?: string; role: string; label?: string; frame?: { x: number; y: number; w?: number; h?: number; width?: number; height?: number } }> | undefined,
  sdkTree: string,
): Array<{ id: string; label: string; role: string; frame?: { x: number; y: number; width: number; height: number } }> {
  const refs: Array<{ id: string; label: string; role: string; frame?: { x: number; y: number; width: number; height: number } }> = []
  const seen = new Set<string>()
  for (const element of elements ?? []) {
    const ids = [element.elementToken, element.elementIndex !== undefined ? String(element.elementIndex) : undefined].filter((v): v is string => Boolean(v))
    const rawFrame = element.frame
    const normFrame = rawFrame && ((rawFrame.w ?? rawFrame.width ?? 0) > 0) && ((rawFrame.h ?? rawFrame.height ?? 0) > 0)
      ? { x: rawFrame.x, y: rawFrame.y, width: rawFrame.w ?? rawFrame.width ?? 0, height: rawFrame.h ?? rawFrame.height ?? 0 }
      : undefined
    for (const id of ids) {
      if (seen.has(id)) continue
      seen.add(id)
      refs.push({ id, label: (element.label ?? '').trim(), role: element.role.toLowerCase(), frame: normFrame })
    }
  }
  // Parse "[id=66646]" annotations from treeMarkdown when elements lacks elementToken.
  const linePattern = /\[id=([A-Za-z0-9_-]+)\][^\r\n]*?(?:"([^"\r\n]{1,120})")?/g
  let match: RegExpExecArray | null
  while ((match = linePattern.exec(sdkTree)) !== null) {
    const id = match[1]
    if (seen.has(id)) continue
    seen.add(id)
    refs.push({ id, label: (match[2] ?? '').trim(), role: '' })
  }
  return refs
}

function buildTargetAliases(
  sdkElements: Array<{ id: string; label: string; role: string; frame?: { x: number; y: number; width: number; height: number } }>,
  uiaTargets: NonNullable<NonNullable<DesktopFrame['accessibility']>['suggestedTargets']>,
  screen: { x: number; y: number; width: number; height: number },
  raw: { width: number; height: number },
  region: { x: number; y: number; width: number; height: number },
  image: { width: number; height: number },
  redactionMode: RedactionMode = 'mask',
): { aliases: Map<string, string>; labels: Map<string, string> } {
  const aliases = new Map<string, string>()
  const labels = new Map<string, string>()
  const uiaOnly = uiaTargets.filter(t => t.basis === 'uia-bounds')
  for (const elem of sdkElements) {
    const redactedLabel = elem.label ? redactText(elem.label, redactionMode).trim() : ''
    if (redactedLabel) labels.set(elem.id, redactedLabel)
    // Prefer unique bbox overlap when SDK provides element frame; otherwise unique exact label match.
    let matched: typeof uiaOnly = []
    if (elem.frame && elem.frame.width > 0 && elem.frame.height > 0) {
      const screenFrame = {
        x: screen.x + elem.frame.x,
        y: screen.y + elem.frame.y,
        width: elem.frame.width,
        height: elem.frame.height,
      }
      const projected = projectTargetBounds(screenFrame, screen, raw, region, image)
      if (projected) {
        const cx = projected.x + projected.width / 2
        const cy = projected.y + projected.height / 2
        matched = uiaOnly.filter(t => containsPoint(t.bbox, cx, cy) && (!redactedLabel || t.name.trim() === redactedLabel))
      }
    }
    if (matched.length !== 1 && redactedLabel) {
      const byLabel = uiaOnly.filter(t => t.name.trim() === redactedLabel && (!elem.role || t.controlType.toLowerCase() === elem.role || elem.role.includes(t.controlType.toLowerCase())))
      if (byLabel.length === 1) matched = byLabel
    }
    if (matched.length === 1) {
      aliases.set(elem.id, matched[0].id)
      aliases.set(`id=${elem.id}`, matched[0].id)
      aliases.set(`[id=${elem.id}]`, matched[0].id)
    }
  }
  return { aliases, labels }
}

function suggestSimilarTargets(
  selector: { id?: string; name?: string; controlType?: string },
  targets: NonNullable<NonNullable<DesktopFrame['accessibility']>['suggestedTargets']>,
  sdkLabels?: ReadonlyMap<string, string>,
): string {
  const uiaOnly = targets.filter(t => t.basis === 'uia-bounds')
  if (!uiaOnly.length) return ''
  const normId = normalizeTargetId(selector.id)
  const hintLabel = (normId ? sdkLabels?.get(normId) : undefined) ?? selector.name ?? ''
  const lowerHint = hintLabel.trim().toLowerCase()
  const ranked = lowerHint
    ? uiaOnly.filter(t => t.name.toLowerCase().includes(lowerHint) || lowerHint.includes(t.name.trim().toLowerCase()) && t.name.trim().length > 0)
    : []
  const picked = (ranked.length ? ranked : uiaOnly).slice(0, 3)
  return picked.map(t => `${t.id} (${JSON.stringify(t.name || t.controlType)}, ${t.controlType})`).join(', ')
}

function isUncapturedTarget(target: PrivacyTarget, targetHwndStr?: string): boolean {
  return target.uncaptured === true || (target.sourceHwnd !== undefined && targetHwndStr !== undefined && target.sourceHwnd !== targetHwndStr)
}

function dedupePrivacyTargets(targets: PrivacyTarget[]): PrivacyTarget[] {
  const seen = new Set<string>()
  const out: PrivacyTarget[] = []
  for (const t of targets) {
    const key = `${t.name}|${t.controlType}|${t.bounds.x},${t.bounds.y},${t.bounds.width},${t.bounds.height}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

function nearPrivacyRect(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
  tol = 6,
): boolean {
  return (
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  )
}

function extractQuotedLabels(line: string): { hasQuotes: boolean; labels: string[] } {
  const labels: string[] = []
  let hasQuotes = false
  const pattern = /"((?:\\.|[^"\\])*)"/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(line)) !== null) {
    hasQuotes = true
    const rawInner = match[1].trim()
    if (rawInner) labels.push(rawInner)
    if (match[1].includes('\\')) {
      try {
        const parsed = JSON.parse(match[0])
        if (typeof parsed === 'string') {
          const trimmed = parsed.trim()
          if (trimmed && trimmed !== rawInner) labels.push(trimmed)
        }
      } catch {
        // Ignore invalid JSON escapes; raw inner text is already recorded.
      }
    }
  }
  return { hasQuotes, labels }
}

function matchesUnquotedLine(line: string, name: string, role: string): boolean {
  const withoutId = line
    .replace(/\[id=[A-Za-z0-9_-]+\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:[-*•]\s+)+/, '')
  if (!withoutId) return false
  if (!role) return withoutId === name
  const lower = withoutId.toLowerCase()
  let idx = lower.indexOf(role)
  while (idx !== -1) {
    const beforeOk = idx === 0 || /\s/.test(lower[idx - 1])
    const afterIdx = idx + role.length
    const afterOk = afterIdx < lower.length && /\s/.test(lower[afterIdx])
    if (beforeOk && afterOk) {
      if (withoutId.slice(afterIdx).trim() === name) return true
    }
    idx = lower.indexOf(role, idx + 1)
  }
  return false
}

function parseTreeLineRole(line: string): {
  lineId?: string
  role: string
  hasQuotes: boolean
  labels: string[]
  emptyAfterRole: boolean
} {
  const idMatch = /\[id=([A-Za-z0-9_-]+)\]/.exec(line)
  const lineId = idMatch?.[1]
  const withoutId = line
    .replace(/\[id=[A-Za-z0-9_-]+\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:[-*•]\s+)+/, '')
  const roleMatch = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s+(.*))?$/.exec(withoutId)
  const role = roleMatch ? roleMatch[1].toLowerCase() : ''
  const { hasQuotes, labels } = extractQuotedLabels(line)
  const emptyAfterRole = Boolean(role && (!roleMatch?.[2] || !roleMatch[2].trim()))
  return { lineId, role, hasQuotes, labels, emptyAfterRole }
}

function filterUncapturedControls<T extends { elementIndex?: bigint; elementToken?: string; role: string; label?: string; frame?: { x: number; y: number; w?: number; h?: number; width?: number; height?: number } }>(
  elements: T[] | undefined,
  sdkTree: string,
  uncaptured: PrivacyTarget[],
  captured: PrivacyTarget[],
  screen: { x: number; y: number; width: number; height: number },
): { elements: T[] | undefined; tree: string } {
  const keyOf = (name: string, role: string) => `${role.trim().toLowerCase()}\u0000${name.trim()}`
  const capturedCounts = new Map<string, number>()
  for (const c of captured) {
    const key = keyOf(c.name, c.controlType)
    capturedCounts.set(key, (capturedCounts.get(key) ?? 0) + 1)
  }
  const uncapturedKeys = new Map<string, { name: string; role: string }>()
  for (const u of uncaptured) {
    const trimmed = u.name.trim()
    const role = u.controlType.trim().toLowerCase()
    const key = keyOf(trimmed, role)
    if (!uncapturedKeys.has(key)) uncapturedKeys.set(key, { name: trimmed, role })
  }

  const sdkTreeIds = new Set<string>()
  if (sdkTree) {
    const idPattern = /\[id=([A-Za-z0-9_-]+)\]/g
    let match: RegExpExecArray | null
    while ((match = idPattern.exec(sdkTree)) !== null) {
      sdkTreeIds.add(match[1])
    }
  }

  const excludedIds = new Set<string>()
  const confirmedIds = new Set<string>()
  const allConfirmedCounts = new Map<string, number>()
  const treeConfirmedCounts = new Map<string, number>()
  const recordId = (set: Set<string>, elem: T) => {
    if (elem.elementToken) set.add(elem.elementToken)
    if (elem.elementIndex !== undefined) set.add(String(elem.elementIndex))
  }
  const hasTreeId = (elem: T) =>
    (elem.elementToken !== undefined && sdkTreeIds.has(elem.elementToken)) ||
    (elem.elementIndex !== undefined && sdkTreeIds.has(String(elem.elementIndex)))

  // Pass 1: classify framed elements first so confirmed captured controls reserve quota.
  const pass1 = elements?.map(elem => {
    const rawFrame = elem.frame
    const elemW = rawFrame ? (rawFrame.w ?? rawFrame.width ?? 0) : 0
    const elemH = rawFrame ? (rawFrame.h ?? rawFrame.height ?? 0) : 0
    if (rawFrame && elemW > 0 && elemH > 0) {
      const elemScreen = { x: screen.x + rawFrame.x, y: screen.y + rawFrame.y, width: elemW, height: elemH }
      const matchesUncaptured = uncaptured.some(u => nearPrivacyRect(elemScreen, u.bounds))
      const matchesCaptured = captured.some(c => nearPrivacyRect(elemScreen, c.bounds))
      if (matchesUncaptured && !matchesCaptured) {
        recordId(excludedIds, elem)
        return { elem, status: 'excluded' as const }
      }
      if (matchesCaptured) {
        recordId(confirmedIds, elem)
        const key = keyOf(elem.label ?? '', elem.role)
        allConfirmedCounts.set(key, (allConfirmedCounts.get(key) ?? 0) + 1)
        if (hasTreeId(elem)) {
          treeConfirmedCounts.set(key, (treeConfirmedCounts.get(key) ?? 0) + 1)
        }
        return { elem, status: 'confirmed' as const }
      }
      return { elem, status: 'framed' as const }
    }
    return { elem, status: 'unframed' as const }
  })

  // Pass 2: filter unframed elements (both named and unnamed) against remaining quota.
  const seenUnframedByKey = new Map<string, number>()
  const filteredElements = pass1?.filter(entry => {
    if (entry.status === 'excluded') return false
    if (entry.status !== 'unframed') return true
    const key = keyOf(entry.elem.label ?? '', entry.elem.role)
    if (!uncapturedKeys.has(key)) return true
    const allowed = capturedCounts.get(key) ?? 0
    const confirmed = allConfirmedCounts.get(key) ?? 0
    const unconfirmedQuota = Math.max(0, allowed - confirmed)
    const seen = seenUnframedByKey.get(key) ?? 0
    if (seen >= unconfirmedQuota) {
      recordId(excludedIds, entry.elem)
      return false
    }
    seenUnframedByKey.set(key, seen + 1)
    return true
  }).map(entry => entry.elem)

  if (!sdkTree) return { elements: filteredElements, tree: sdkTree }

  const seenUnconfirmedByKey = new Map<string, number>()
  const keptLines: string[] = []
  for (const line of sdkTree.split(/\r?\n/)) {
    const { lineId, role: lineRole, hasQuotes, labels, emptyAfterRole } = parseTreeLineRole(line)
    let drop = false
    if (lineId && excludedIds.has(lineId)) {
      drop = true
    } else if (!lineId || !confirmedIds.has(lineId)) {
      const matchedKeys: string[] = []
      for (const [key, { name, role }] of uncapturedKeys.entries()) {
        if (lineRole && role && lineRole !== role) continue
        const matched = name === ''
          ? ((hasQuotes && labels.length === 0) || (!hasQuotes && emptyAfterRole))
          : (hasQuotes ? labels.includes(name) : matchesUnquotedLine(line, name, role))
        if (matched) matchedKeys.push(key)
      }
      if (matchedKeys.length > 0) {
        const shouldDrop = matchedKeys.some(key => {
          const allowed = capturedCounts.get(key) ?? 0
          const confirmed = treeConfirmedCounts.get(key) ?? 0
          const unconfirmedQuota = Math.max(0, allowed - confirmed)
          const seen = seenUnconfirmedByKey.get(key) ?? 0
          return seen >= unconfirmedQuota
        })
        if (shouldDrop) {
          drop = true
        } else {
          for (const key of matchedKeys) {
            seenUnconfirmedByKey.set(key, (seenUnconfirmedByKey.get(key) ?? 0) + 1)
          }
        }
      }
    }
    if (!drop) keptLines.push(line)
  }
  return { elements: filteredElements, tree: keptLines.join('\n') }
}
