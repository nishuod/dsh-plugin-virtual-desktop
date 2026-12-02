import koffi from 'koffi'
import { basename } from 'node:path'
import { compareWindowSamples, type RawWindowObservation } from './window-selection.ts'
import { NativeWindowError } from './native-contract.ts'
import {
  GA_ROOT,
  GA_ROOTOWNER,
  GW_ENABLEDPOPUP,
  GW_OWNER,
  isWindowInFamily as isHwndInFamily,
  resolveWindowFamily as resolveHwndFamily,
  validHwnd,
  type ChildWindowRouting,
  type WindowFamilyNode,
  type WindowFamilyPort,
} from './window-family.ts'

type WindowBounds = { x: number; y: number; width: number; height: number }
type WindowObservation = WindowBounds & { foreground: string }

function containsBounds(outer: WindowBounds, inner: WindowBounds): boolean {
  return inner.width > 1 && inner.height > 1 &&
    inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height
}

function decodeBounds(rect: number[]): WindowBounds {
  return {x:rect[0],y:rect[1],width:rect[2]-rect[0],height:rect[3]-rect[1]}
}

/** Worker-only DPI setup, identity preflight, input lease and explicitly approved pointer movement. */
export class WindowsIdentity {
  private kernel = koffi.load('kernel32.dll')
  private user = koffi.load('user32.dll')
  private advapi = koffi.load('advapi32.dll')
  private dwm = koffi.load('dwmapi.dll')
  private open = this.kernel.func('void* __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)')
  private close = this.kernel.func('int __stdcall CloseHandle(void* handle)')
  private times = this.kernel.func('int __stdcall GetProcessTimes(void* process, _Out_ uint8_t* creation, _Out_ uint8_t* exit, _Out_ uint8_t* kernel, _Out_ uint8_t* user)')
  private image = this.kernel.func('int __stdcall QueryFullProcessImageNameW(void* process, uint32_t flags, _Out_ uint8_t* name, _Inout_ uint32_t* length)')
  private openToken = this.advapi.func('int __stdcall OpenProcessToken(void* process, uint32_t access, _Out_ void** token)')
  private tokenInfo = this.advapi.func('int __stdcall GetTokenInformation(void* token, int kind, _Out_ uint8_t* information, uint32_t length, _Out_ uint32_t* returned)')
  private owner = this.user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t* pid)')
  private enumProc = koffi.proto('__stdcall', 'int', ['uintptr_t', 'intptr_t'])
  private enumWindows = this.user.func('__stdcall', 'EnumWindows', 'int', [koffi.pointer(this.enumProc), 'intptr_t'])
  private shellWindow = this.user.func('uintptr_t __stdcall GetShellWindow()')
  private className = this.user.func('int __stdcall GetClassNameW(uintptr_t hwnd, _Out_ uint8_t* name, int capacity)')
  private bounds = this.user.func('int __stdcall GetWindowRect(uintptr_t hwnd, _Out_ int32_t* rect)')
  private extendedBounds = this.dwm.func('int32_t __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32_t attribute, _Out_ int32_t* rect, uint32_t size)')
  private dwmCloaked = this.dwm.func('int32_t __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32_t attribute, _Out_ uint32_t* value, uint32_t size)')
  private systemMetric = this.user.func('int __stdcall GetSystemMetrics(int index)')
  private clientRect = this.user.func('int __stdcall GetClientRect(uintptr_t hwnd, _Out_ int32_t* rect)')
  private clientOrigin = this.user.func('int __stdcall ClientToScreen(uintptr_t hwnd, _Inout_ int32_t* point)')
  private hung = this.user.func('int __stdcall IsHungAppWindow(uintptr_t hwnd)')
  private minimized = this.user.func('int __stdcall IsIconic(uintptr_t hwnd)')
  private exists = this.user.func('int __stdcall IsWindow(uintptr_t hwnd)')
  private restore = this.user.func('int __stdcall ShowWindowAsync(uintptr_t hwnd, int command)')
  private visible = this.user.func('int __stdcall IsWindowVisible(uintptr_t hwnd)')
  private enabled = this.user.func('int __stdcall IsWindowEnabled(uintptr_t hwnd)')
  private getWindow = this.user.func('uintptr_t __stdcall GetWindow(uintptr_t hwnd, uint32_t command)')
  private ancestor = this.user.func('uintptr_t __stdcall GetAncestor(uintptr_t hwnd, uint32_t flags)')
  private isChildFn = this.user.func('int __stdcall IsChild(uintptr_t parent, uintptr_t child)')
  private getWindowLong = this.user.func('int32_t __stdcall GetWindowLongW(uintptr_t hwnd, int index)')
  private windowText = this.user.func('int __stdcall GetWindowTextW(uintptr_t hwnd, _Out_ uint8_t* text, int capacity)')
  private setForeground = this.user.func('int __stdcall SetForegroundWindow(uintptr_t hwnd)')
  private bringToTop = this.user.func('int __stdcall BringWindowToTop(uintptr_t hwnd)')
  private setWindowPos = this.user.func('int __stdcall SetWindowPos(uintptr_t hwnd, uintptr_t insertAfter, int x, int y, int cx, int cy, uint32_t flags)')
  private postMessage = this.user.func('int __stdcall PostMessageW(uintptr_t hwnd, uint32_t message, uintptr_t wParam, intptr_t lParam)')
  private foreground = this.user.func('uintptr_t __stdcall GetForegroundWindow()')
  private desktop = this.user.func('void* __stdcall OpenInputDesktop(uint32_t flags, int inherit, uint32_t access)')
  private desktopName = this.user.func('int __stdcall GetUserObjectInformationW(void* object, int index, _Out_ uint8_t* value, uint32_t length, _Out_ uint32_t* needed)')
  private closeDesktop = this.user.func('int __stdcall CloseDesktop(void* desktop)')
  private createMutex = this.kernel.func('void* __stdcall CreateMutexW(void* attributes, int owner, const char16_t* name)')
  private wait = this.kernel.func('uint32_t __stdcall WaitForSingleObject(void* handle, uint32_t milliseconds)')
  private release = this.kernel.func('int __stdcall ReleaseMutex(void* handle)')
  private cursor = this.user.func('int __stdcall SetPhysicalCursorPos(int x, int y)')
  private dpiContext = this.user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)')
  constructor() {
    // The SDK owns capture/input threads. Configure the dedicated process, not only this JS thread,
    // before it creates those threads; otherwise mixed-DPI captures can be physically clipped.
    const set=this.user.func('int __stdcall SetProcessDpiAwarenessContext(intptr_t context)')
    const current=this.user.func('intptr_t __stdcall GetThreadDpiAwarenessContext()')
    const awareness=this.user.func('int __stdcall GetAwarenessFromDpiAwarenessContext(intptr_t context)')
    if(!set(-4n) && awareness(current())!==2)throw new Error('执行器无法启用每显示器 DPI 感知；拒绝不可靠的坐标映射')
  }

  process(pid: number): {birth: string; image: string; imagePath?: string} {
    const handle = this.open(0x1000, 0, pid)
    if (!handle) throw new Error('目标进程不可查询；可能已退出或受保护')
    try {
      const birth = Buffer.alloc(8)
      if (!this.times(handle, birth, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) throw new Error('无法核实进程创建身份')
      const name = Buffer.alloc(8192); const length = [4096]
      if (!this.image(handle, 0, name, length)) throw new Error('无法核实进程路径')
      const token: unknown[] = [null]
      if (!this.openToken(handle, 8, token)) throw new Error('无法核实目标权限')
      try {
        const elevated = Buffer.alloc(4)
        if (!this.tokenInfo(token[0], 20, elevated, 4, [0]) || elevated.readUInt32LE() !== 0) throw new Error('不操作提升权限的窗口')
      } finally { this.close(token[0]) }
      return { birth: birth.toString('hex'), imagePath: name.toString('utf16le', 0, length[0] * 2), image: basename(name.toString('utf16le', 0, length[0] * 2)).toLowerCase() }
    } finally { this.close(handle) }
  }
  rawTopLevelCount(): number | null {
    let count = 0
    try {
      // EnumWindows is synchronous and confined to this worker's desktop.
      const ok = this.enumWindows(() => { count++; return 1 }, 0)
      return ok ? count : null
    } catch {
      return null
    }
  }
  rawWindowDiscovery(candidates: string[]) {
    const raw: RawWindowObservation[] = []
    try {
      const ok = this.enumWindows((hwnd: bigint | number) => {
        const rect=[0,0,0,0]
        const boundsValid=Boolean(this.bounds(hwnd,rect))&&rect[2]-rect[0]>1&&rect[3]-rect[1]>1
        raw.push({id:String(hwnd),visible:Boolean(this.visible(hwnd)),minimized:Boolean(this.minimized(hwnd)),boundsValid})
        return 1
      },0)
      return ok ? {rawTopLevel:raw.length,sdkSelection:compareWindowSamples(raw,candidates)} : null
    } catch { return null }
  }
  responsive(id: string): boolean { return !this.hung(BigInt(id)) }
  private isCloaked(hwnd: bigint): boolean {
    const cloaked = [0]
    return this.dwmCloaked(hwnd, 14, cloaked, 4) === 0 && cloaked[0] !== 0
  }
  windowShellInfo(id: string, pid: number): {
    shellDesktop: boolean; className: string
    hasOwner?: boolean; isToolWindow?: boolean; enabled?: boolean; enabledPopupHwnd?: string
    rootHwnd?: string; rootOwnerHwnd?: string; ownerHwnd?: string; cloaked?: boolean
  } {
    const hwnd = BigInt(id)
    const owner = [0]
    this.assertWindowOwner(hwnd, pid, owner)
    const name = Buffer.alloc(512)
    const length = this.className(hwnd, name, name.length / 2)
    if (!length) throw new Error('无法核实目标窗口类别')
    const rootHwnd = BigInt(this.ancestor(hwnd, GA_ROOT))
    const rootOwnerHwnd = BigInt(this.ancestor(hwnd, GA_ROOTOWNER))
    const ownerHwnd = BigInt(this.getWindow(hwnd, GW_OWNER))
    const popupHwnd = BigInt(this.getWindow(hwnd, GW_ENABLEDPOPUP))
    const exStyle = this.getWindowLong(hwnd, -20) // GWL_EXSTYLE
    const cloaked = this.isCloaked(hwnd)
    return {
      shellDesktop: hwnd === BigInt(this.shellWindow()),
      className: name.toString('utf16le', 0, length * 2),
      hasOwner: ownerHwnd !== 0n,
      isToolWindow: (exStyle & 0x00000080) !== 0,
      enabled: Boolean(this.enabled(hwnd)),
      ...(cloaked ? { cloaked: true } : {}),
      ...(validHwnd(rootHwnd) ? { rootHwnd: rootHwnd.toString() } : {}),
      ...(validHwnd(rootOwnerHwnd) ? { rootOwnerHwnd: rootOwnerHwnd.toString() } : {}),
      ...(validHwnd(ownerHwnd) ? { ownerHwnd: ownerHwnd.toString() } : {}),
      ...(popupHwnd !== 0n && popupHwnd !== hwnd ? { enabledPopupHwnd: popupHwnd.toString() } : {}),
    }
  }
  windowFamilyInfo(id: string): {
    alive: boolean; visible: boolean; enabled: boolean; pid: number
    root: bigint; rootOwner: bigint; owner: bigint; enabledPopup: bigint
    bounds: readonly [number, number, number, number]
  } | undefined {
    if (!/^[1-9]\d{0,19}$/.test(id)) return undefined
    const hwnd = BigInt(id)
    if (!validHwnd(hwnd) || !this.exists(hwnd)) return undefined
    const pid = [0]
    if (!this.owner(hwnd, pid) || pid[0] <= 0) return undefined
    const previous = this.dpiContext(-4n)
    const rect: [number, number, number, number] = [0, 0, 0, 0]
    let boundsOk = false
    try {
      boundsOk = Boolean(this.bounds(hwnd, rect)) && rect[0] < rect[2] && rect[1] < rect[3]
    } finally {
      if (previous) this.dpiContext(previous)
    }
    const isVisible = Boolean(this.visible(hwnd)) && !this.minimized(hwnd) && boundsOk
    const root = BigInt(this.ancestor(hwnd, GA_ROOT))
    const rootOwner = BigInt(this.ancestor(hwnd, GA_ROOTOWNER))
    const ownerHwnd = BigInt(this.getWindow(hwnd, GW_OWNER))
    const popupHwnd = BigInt(this.getWindow(hwnd, GW_ENABLEDPOPUP))
    return {
      alive: true,
      visible: isVisible,
      enabled: Boolean(this.enabled(hwnd)),
      pid: pid[0],
      root,
      rootOwner,
      owner: ownerHwnd,
      enabledPopup: popupHwnd,
      bounds: rect,
    }
  }
  isChildWindow(parentId: string, childId: string): boolean {
    if (!/^[1-9]\d{0,19}$/.test(parentId) || !/^[1-9]\d{0,19}$/.test(childId)) return false
    const parent = BigInt(parentId)
    const child = BigInt(childId)
    return validHwnd(parent) && validHwnd(child) && Boolean(this.isChildFn(parent, child))
  }
  private familyPort(): WindowFamilyPort {
    const cache = new Map<bigint, ReturnType<WindowFamilyPort['window']>>()
    return {
      window: (hwnd: bigint) => {
        if (cache.has(hwnd)) return cache.get(hwnd)
        const info = this.windowFamilyInfo(hwnd.toString())
        const mapped = !info || !info.alive || !info.visible
          ? undefined
          : {
              pid: info.pid,
              root: info.root,
              rootOwner: info.rootOwner,
              owner: info.owner,
              enabled: info.enabled,
              bounds: info.bounds,
              enabledPopup: info.enabledPopup,
            }
        cache.set(hwnd, mapped)
        return mapped
      },
      isChild: (parent: bigint, child: bigint) =>
        validHwnd(parent) && validHwnd(child) && Boolean(this.isChildFn(parent, child)),
      enabledPopup: (hwnd: bigint) =>
        validHwnd(hwnd) ? BigInt(this.getWindow(hwnd, GW_ENABLEDPOPUP)) : 0n,
      getAncestor: (hwnd: bigint, flags: number) =>
        validHwnd(hwnd) ? BigInt(this.ancestor(hwnd, flags)) : 0n,
      getOwner: (hwnd: bigint) =>
        validHwnd(hwnd) ? BigInt(this.getWindow(hwnd, GW_OWNER)) : 0n,
    }
  }
  isWindowInFamily(boundRootId: string, boundPid: number, targetId: string, mode: ChildWindowRouting = 'family'): boolean {
    if (!/^[1-9]\d{0,19}$/.test(boundRootId) || !/^[1-9]\d{0,19}$/.test(targetId)) return false
    return isHwndInFamily(this.familyPort(), BigInt(boundRootId), boundPid, BigInt(targetId), mode)
  }
  resolveWindowFamily(id: string, boundRootId?: string): WindowFamilyNode | undefined {
    if (!/^[1-9]\d{0,19}$/.test(id)) return undefined
    if (boundRootId !== undefined && !/^[1-9]\d{0,19}$/.test(boundRootId)) return undefined
    return resolveHwndFamily(this.familyPort(), BigInt(id), boundRootId ? BigInt(boundRootId) : undefined)
  }
  enumVisibleTopLevel(): Array<{
    windowId: bigint; pid: number; title: string; bounds: WindowBounds; zOrder: number
    hasOwner: boolean; isToolWindow: boolean; enabled: boolean
    rootOwnerHwnd?: string; ownerHwnd?: string
  }> {
    const previous = this.dpiContext(-4n)
    const results: Array<{
      windowId: bigint; pid: number; title: string; bounds: WindowBounds; zOrder: number
      hasOwner: boolean; isToolWindow: boolean; enabled: boolean
      rootOwnerHwnd?: string; ownerHwnd?: string
    }> = []
    let zOrder = 0
    try {
      this.enumWindows((hwnd: bigint | number) => {
        const handle = BigInt(hwnd)
        const order = zOrder++
        if (!this.visible(handle) || this.minimized(handle)) return 1
        if (this.isCloaked(handle)) return 1
        const rect = [0, 0, 0, 0]
        if (!this.bounds(handle, rect)) return 1
        const bounds = decodeBounds(rect)
        if (bounds.width <= 1 || bounds.height <= 1 || bounds.x <= -30000 || bounds.y <= -30000) return 1
        const pid = [0]
        if (!this.owner(handle, pid) || pid[0] <= 0) return 1
        const titleBuf = Buffer.alloc(1024)
        const titleLen = this.windowText(handle, titleBuf, titleBuf.length / 2)
        const title = titleLen > 0 ? titleBuf.toString('utf16le', 0, titleLen * 2) : ''
        const ownerHwnd = BigInt(this.getWindow(handle, GW_OWNER))
        const rootOwnerHwnd = BigInt(this.ancestor(handle, GA_ROOTOWNER))
        const exStyle = this.getWindowLong(handle, -20)
        results.push({
          windowId: handle, pid: pid[0], title, bounds, zOrder: order,
          hasOwner: ownerHwnd !== 0n, isToolWindow: (exStyle & 0x00000080) !== 0, enabled: Boolean(this.enabled(handle)),
          ...(validHwnd(rootOwnerHwnd) ? { rootOwnerHwnd: rootOwnerHwnd.toString() } : {}),
          ...(validHwnd(ownerHwnd) ? { ownerHwnd: ownerHwnd.toString() } : {}),
        })
        return 1
      }, 0)
    } catch {
      return results
    } finally {
      if (previous) this.dpiContext(previous)
    }
    return results
  }
  activateWindow(id: string, pid: number): void {
    this.assertInteractive()
    const hwnd = BigInt(id)
    this.assertWindowOwner(hwnd, pid)
    if (this.minimized(hwnd) || !this.visible(hwnd)) {
      this.restore(hwnd, 9) // SW_RESTORE
    }
    this.setWindowPos(hwnd, 0, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040) // SWP_NOSIZE | SWP_NOMOVE | SWP_SHOWWINDOW
    this.bringToTop(hwnd)
    this.setForeground(hwnd)
  }
  closeWindow(id: string, pid: number): void {
    this.assertInteractive()
    const hwnd = BigInt(id)
    this.assertWindowOwner(hwnd, pid)
    // Graceful WM_CLOSE only; never kills process abruptly.
    if (!this.postMessage(hwnd, 0x0010, 0n, 0n)) {
      throw new Error('Windows 拒绝向目标窗口发送关闭消息')
    }
  }
  isWindowAliveAndVisible(id: string, pid: number): boolean {
    const hwnd = BigInt(id)
    const owner = [0]
    if (!this.exists(hwnd) || !this.owner(hwnd, owner) || owner[0] !== pid) return false
    return Boolean(this.visible(hwnd))
  }
  window(id: string, pid: number): WindowObservation {
    const previous=this.dpiContext(-4n)
    try {
      const hwnd = BigInt(id)
      const rect = [0, 0, 0, 0]
      this.assertWindowOwner(hwnd, pid)
      this.assertVisibleWindow(hwnd)
      const sampled = this.bounds(hwnd, rect)
      this.assertWindowOwner(hwnd, pid)
      this.assertVisibleWindow(hwnd)
      // IsIconic can clear before the asynchronous restore updates GetWindowRect.
      if (rect[0] <= -30000 && rect[1] <= -30000) {
        throw new NativeWindowError('minimized', '目标窗口仍处于最小化几何状态')
      }
      const geometry = decodeBounds(rect)
      if (!sampled || geometry.width <= 1 || geometry.height <= 1) {
        throw new NativeWindowError('resized', '窗口尺寸暂不可捕获，请重新截图')
      }
      return { ...geometry, foreground: String(this.foreground()) }
    } finally { if(previous)this.dpiContext(previous) }
  }
  private assertVisibleWindow(hwnd: bigint): void {
    if (this.minimized(hwnd)) throw new NativeWindowError('minimized', '目标窗口已最小化；请调用 desktop_restore_window')
    if (!this.visible(hwnd)) throw new NativeWindowError('hidden', '目标窗口已隐藏；请调用 desktop_restore_window')
  }
  restoredWindow(id: string, pid: number): { rect: WindowObservation; bounds: WindowBounds } {
    const previous = this.dpiContext(-4n)
    if (!previous) throw new Error('无法核实还原窗口的 DPI 坐标')
    try {
      const rect = this.window(id, pid)
      const nativeFrame = [0, 0, 0, 0]
      const frameRead = this.extendedBounds(BigInt(id), 9, nativeFrame, 16) === 0
      const frame = decodeBounds(nativeFrame)
      // The compositor bounds remove the invisible resize border of a maximized window.
      const bounds = frameRead && containsBounds(rect, frame) ? frame : rect
      const virtualScreen = {
        x: this.systemMetric(76), y: this.systemMetric(77),
        width: this.systemMetric(78), height: this.systemMetric(79),
      }
      const current = this.window(id, pid)
      if (bounds.x <= -30000 || bounds.y <= -30000 || !containsBounds(virtualScreen, bounds) ||
          current.x !== rect.x || current.y !== rect.y || current.width !== rect.width || current.height !== rect.height) {
        throw new NativeWindowError('resized', '暂未核实虚拟屏幕内稳定的窗口几何')
      }
      return { rect: current, bounds }
    } finally { this.dpiContext(previous) }
  }
  private assertWindowOwner(hwnd: bigint, pid: number, owner = [0]): void {
    if (!this.exists(hwnd) || !this.owner(hwnd, owner)) throw new NativeWindowError('exited', '目标窗口已退出，请重新发现窗口')
    if (owner[0] !== pid) throw new NativeWindowError('identity-changed', '窗口所属进程已改变，旧窗口许可失效')
  }
  clientBounds(id:string,pid:number):{x:number;y:number;width:number;height:number}{
    const previous=this.dpiContext(-4n)
    if(!previous)throw new Error('无法核实客户区 DPI 坐标')
    try{
      const hwnd=BigInt(id),rect=[0,0,0,0],origin=[0,0]
      this.assertWindowOwner(hwnd,pid)
      if(!this.clientRect(hwnd,rect)||!this.clientOrigin(hwnd,origin)||rect[2]<=rect[0]||rect[3]<=rect[1])throw new Error('无法核实窗口客户区')
      this.assertWindowOwner(hwnd,pid)
      return {x:origin[0],y:origin[1],width:rect[2]-rect[0],height:rect[3]-rect[1]}
    }finally{this.dpiContext(previous)}
  }
  restoreWindow(id: string, pid: number): void {
    this.assertInteractive()
    const hwnd = BigInt(id)
    this.assertWindowOwner(hwnd, pid)
    // SW_RESTORE is only sent after the Host's independent restore approval.
    // Async avoids waiting indefinitely on an application-owned UI thread.
    if ((this.minimized(hwnd) || !this.visible(hwnd)) && !this.restore(hwnd, 9)) {
      throw new Error('Windows 拒绝恢复目标窗口；请检查应用是否响应')
    }
  }
  assertInteractive(): void {
    const handle = this.desktop(0, 0, 1)
    if (!handle) throw new Error('桌面已锁定或处于安全桌面')
    try {
      const name = Buffer.alloc(512)
      if (!this.desktopName(handle, 2, name, name.length, [0]) || name.toString('utf16le').split('\0')[0] !== 'Default') throw new Error('不操作登录或安全桌面')
    } finally { this.closeDesktop(handle) }
  }
  acquireLease(): () => void {
    const handle = this.createMutex(null, 0, 'Local\\DSHVirtualDesktopInputV1')
    if (!handle) throw new Error('无法建立本机输入租约')
    const result = this.wait(handle, 0)
    if (result !== 0 && result !== 0x80) { this.close(handle); throw new Error('另一个 DSH 执行器正在持有本机输入租约') }
    return () => { this.release(handle); this.close(handle) }
  }
  movePointer(x: number, y: number): void {
    const previous=this.dpiContext(-4n)
    try {if (!this.cursor(Math.round(x), Math.round(y))) throw new Error('Windows 拒绝移动鼠标')}
    finally {if(previous)this.dpiContext(previous)}
  }
}
