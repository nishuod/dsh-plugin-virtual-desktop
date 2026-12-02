import { createRequire } from 'node:module'
import { childKey } from './child-key.ts'
import type { HitTestEvidence } from './native-contract.ts'
import type { CaptionButton, PrivacyRectangle, PrivacyTarget } from './privacy.ts'
import {
  GA_ROOT,
  GA_ROOTOWNER,
  GW_ENABLEDPOPUP,
  GW_OWNER,
  WindowFamilyRefused,
  collectEnabledPopupChain,
  isFamilyWindowEnabled,
  isWindowInFamily,
  resolveFamilyInputRoot,
  validHwnd,
  type ChildWindowRouting,
  type WindowFamilyWindow,
} from './window-family.ts'

export class BackgroundInputRefused extends Error {}
interface Point { x: number; y: number }
interface ClientPoint extends Point { width: number; height: number }
interface TargetWindow extends WindowFamilyWindow { thread: number; bounds: readonly [number, number, number, number] }
type SendResult = 'delivered' | 'access-denied' | 'unknown'
export interface BackgroundInputPort {
  withPerMonitorV2<T>(operation: () => T): T
  sessionOf(pid: number): number | undefined
  window(hwnd: bigint): TargetWindow | undefined
  isChild?(parent: bigint, child: bigint): boolean
  enabledPopup?(hwnd: bigint): bigint
  getAncestor?(hwnd: bigint, flags: number): bigint
  getOwner?(hwnd: bigint): bigint
  familyTopLevels?(root: bigint): readonly bigint[]
  focus(thread: number): bigint
  windowClass?(hwnd: bigint): string | undefined
  standardEdit?(hwnd:bigint):boolean
  replaceSelection?(hwnd:bigint,text:string):SendResult
  charScanCode?(codeUnit: number): number
  clientPoint(hwnd: bigint, point: Point): ClientPoint | undefined
  childAt(hwnd: bigint, point: Point): bigint
  hitTest(hwnd: bigint, point: Point, timeoutMs?: number): number | undefined
  scanCode(virtualKey: number): number
  withControlState<T>(thread: number, operation: () => T): T
  withModifierState?<T>(thread: number, modifiers: { control?: boolean; shift?: boolean }, operation: () => T): T
  send(hwnd: bigint, message: number, wParam: bigint, lParam: bigint, timeoutMs: number): SendResult
}
const signedWord = (value: number) => Number.isInteger(value) && value >= -32768 && value <= 32767
const sameWindowIdentity = (a: TargetWindow, b: TargetWindow | undefined): b is TargetWindow => !!b && a.pid === b.pid && a.thread === b.thread && a.root === b.root
const sameWindow = (a: TargetWindow, b: TargetWindow | undefined) => sameWindowIdentity(a, b) && a.bounds.every((n, i) => n === b.bounds[i])
const xamlWindowClassPattern = /^(?:ApplicationFrameWindow|WinUIDesktopWin32WindowClass|Windows\.UI\.Core\.CoreWindow|Microsoft\.UI\.Content\.DesktopChildSiteBridge)$/i
export function isXamlWindowClass(className?: string): boolean {
  return Boolean(className && xamlWindowClassPattern.test(className.trim()))
}
const packPoint = (x: number, y: number) => (BigInt(y & 0xffff) << 16n) | BigInt(x & 0xffff)
const hitClasses:Record<number,string>={[-2]:'HTERROR',[-1]:'HTTRANSPARENT',0:'HTNOWHERE',1:'HTCLIENT',2:'HTCAPTION',3:'HTSYSMENU',4:'HTGROWBOX',5:'HTMENU',6:'HTHSCROLL',7:'HTVSCROLL',8:'HTMINBUTTON',9:'HTMAXBUTTON',10:'HTLEFT',11:'HTRIGHT',12:'HTTOP',13:'HTTOPLEFT',14:'HTTOPRIGHT',15:'HTBOTTOM',16:'HTBOTTOMLEFT',17:'HTBOTTOMRIGHT',18:'HTBORDER',19:'HTOBJECT',20:'HTCLOSE',21:'HTHELP'}
const captionHits={minimize:8,maximize:9,close:20} as const

/** Child worker only. All messages address a verified HWND; no foreground or SendInput fallback. */
export class WindowsBackgroundInput {
  constructor(private port?: BackgroundInputPort, private readonly routing: ChildWindowRouting = 'family') {}
  private belongsToTarget(port: BackgroundInputPort, root: bigint, pid: number, hwnd: bigint, target: TargetWindow | undefined): boolean {
    return !!target && target.pid === pid && isWindowInFamily(port, root, pid, hwnd, this.routing, target)
  }
  private modalBlockedError(port: BackgroundInputPort, root: bigint): BackgroundInputRefused {
    const chain = collectEnabledPopupChain(port, root)
    const popup = chain.findLast(p => port.window(p)?.enabled !== false) ?? chain[0] ?? 0n
    const detail = validHwnd(popup) && popup !== root ? `（检测到同进程弹窗 HWND=${popup.toString()}）` : ''
    return new BackgroundInputRefused(`目标窗口当前已被模态弹窗禁用${detail}；请调用 desktop_get_windows 或 desktop_window_control(action="dismiss_dialog"|"activate") 处理弹窗后再操作，未发送输入`)
  }
  private target(rootId: string, pid: number, allowFamilyModalPopup = false) {
    if (!/^[1-9]\d{0,19}$/.test(rootId) || !Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff || pid === process.pid) throw new BackgroundInputRefused('后台输入目标身份无效；未发送输入')
    const root = BigInt(rootId)
    if (!validHwnd(root)) throw new BackgroundInputRefused('后台输入窗口句柄无效；未发送输入')
    const port = this.port ??= createWin32Port()
    const session = port.sessionOf(process.pid)
    const window = port.window(root)
    if (!session || port.sessionOf(pid) !== session || !window || !this.belongsToTarget(port, root, pid, root, window)) {
      throw new BackgroundInputRefused('后台输入目标不在当前子会话的授权窗口；未发送输入')
    }
    if (window.enabled === false && (!allowFamilyModalPopup || this.routing === 'strict')) {
      throw this.modalBlockedError(port, root)
    }
    return { root, port, session, window }
  }
  tryMinimizeCaption(rootId: string, pid: number, point: Point, onDispatch: () => void, onHitTest?: (hit:HitTestEvidence)=>void): boolean {
    if (!signedWord(point.x) || !signedWord(point.y)) return false
    const port = this.port ??= createWin32Port()
    return port.withPerMonitorV2(() => {
      // GetWindowRect and WM_NCHITTEST must share the physical-pixel DPI context.
      const { root, session, window } = this.target(rootId, pid)
      const [left, top, right, bottom] = window.bounds
      if (point.x < left || point.x >= right || point.y < top || point.y >= bottom) return false
      // A caption action is allowed only when the actual target HWND confirms HTMINBUTTON.
      const code=port.hitTest(root, point)
      if(code===undefined)return false
      if (!sameWindow(window, port.window(root)) || port.sessionOf(pid) !== session) {
        throw new BackgroundInputRefused('标题栏命中后窗口身份或位置变化；未发送输入')
      }
      onHitTest?.({point:{x:point.x-left,y:point.y-top},screenPoint:{...point},windowOrigin:{x:left,y:top},windowRelative:true,class:hitClasses[code]??'HTUNKNOWN',code})
      if(code!==8)return false
      onDispatch()
      // WM_SYSCOMMAND / SC_MINIMIZE avoids entering the non-client mouse capture loop.
      // A timeout may have changed the window already, so the caller must not retry via the SDK.
      this.send(port, root, 0x0112, 0xf020n, packPoint(point.x, point.y), 0)
      return true
    })
  }
  /** UIA identifies standard buttons. The owned HWND supplies their hit regions. */
  captionButtons(rootId:string,pid:number,targets:PrivacyTarget[]):Partial<Record<CaptionButton,PrivacyRectangle>> {
    const port=this.port??=createWin32Port()
    try{
      return port.withPerMonitorV2(()=>{
        const {root,window,session}=this.target(rootId,pid)
        const [left,top,right,bottom]=window.bounds
        const captionTargets=targets.filter(target=>target.captionButton&&target.enabled)
        if(!captionTargets.length)return {}
        const rectangles=captionTargets.map(target=>target.bounds)
        // UIA caption bounds can be displaced by the width difference between
        // themed and proxy buttons. Limit queries to an expanded caption band.
        const expansion=Math.min(120,3*Math.max(...rectangles.map(rect=>rect.width)))
        const x1=Math.max(left,Math.floor(Math.min(...rectangles.map(rect=>rect.x))-expansion))
        const x2=Math.min(right,Math.ceil(Math.max(...rectangles.map(rect=>rect.x+rect.width))+expansion))
        const y1=Math.max(top,Math.floor(Math.min(...rectangles.map(rect=>rect.y))))
        const y2=Math.min(bottom,Math.ceil(Math.max(...rectangles.map(rect=>rect.y+rect.height))))
        if(x2-x1<8||x2-x1>512||y2-y1<7||y2>top+128)return {}
        const wanted=new Map<number,CaptionButton>(captionTargets.map(target=>[captionHits[target.captionButton!],target.captionButton!]))
        const result:Partial<Record<CaptionButton,PrivacyRectangle>>={}
        const deadline=performance.now()+100
        const query=(x:number,y:number)=>performance.now()<deadline&&signedWord(x)&&signedWord(y)
          ?port.hitTest(root,{x,y},25):undefined
        const step=Math.max(4,Math.ceil((x2-x1)/48))
        for(const fraction of [.5,.3,.7]){
          const y=y1+Math.floor((y2-y1)*fraction)
          if(y-3<y1||y+3>=y2)continue
          let start=x1
          let previous:number|undefined
          for(let x=x1;x<x2+step;x+=step){
            const code=x<x2?query(x,y):undefined
            if(code===previous)continue
            const button=previous===undefined?undefined:wanted.get(previous)
            const end=x-step
            if(button&&!result[button]&&end-start>=step&&
              [start,end].every(px=>[y-3,y+3].every(py=>query(px,py)===previous))){
              result[button]={x:start,y:y-3,width:end-start+1,height:7}
            }
            start=x
            previous=code
          }
          if(Object.keys(result).length===wanted.size||performance.now()>=deadline)break
        }
        if(!sameWindow(window,port.window(root))||port.sessionOf(pid)!==session)return {}
        return result
      })
    }catch(error){
      if(error instanceof BackgroundInputRefused)return {}
      throw error
    }
  }
  private resolveFamilyFocus(port: BackgroundInputPort, root: bigint, pid: number, window: TargetWindow) {
    let targetThread = window.thread
    let focus = port.focus(targetThread)
    let focused = port.window(focus)
    const focusValid = (f: bigint, fw: TargetWindow | undefined, thread: number) =>
      validHwnd(f) && !!fw && fw.enabled !== false &&
      (fw.root === root ? window.enabled !== false : port.window(fw.root)?.enabled !== false) &&
      this.belongsToTarget(port, root, pid, f, fw) && fw.thread === thread
    if (!focusValid(focus, focused, targetThread) && this.routing === 'family') {
      const candidates: bigint[] = []
      const seen = new Set<bigint>([root])
      for (const p of collectEnabledPopupChain(port, root, window)) {
        if (!seen.has(p)) {
          seen.add(p)
          candidates.push(p)
        }
      }
      for (const h of port.familyTopLevels?.(root) ?? []) {
        if (validHwnd(h) && !seen.has(h)) {
          seen.add(h)
          candidates.push(h)
        }
      }
      const checkedThreads = new Set<number>([targetThread])
      for (const cand of candidates) {
        const popupWin = port.window(cand)
        if (!popupWin || popupWin.enabled === false) continue
        if (!this.belongsToTarget(port, root, pid, cand, popupWin)) continue
        if (checkedThreads.has(popupWin.thread)) continue
        checkedThreads.add(popupWin.thread)
        const popupFocus = port.focus(popupWin.thread)
        const popupFocused = port.window(popupFocus)
        if (focusValid(popupFocus, popupFocused, popupWin.thread)) {
          targetThread = popupWin.thread
          focus = popupFocus
          focused = popupFocused
          break
        }
      }
    }
    return { targetThread, focus, focused, valid: focusValid(focus, focused, targetThread) }
  }
  key(rootId: string, pid: number, key: string, modifiers: readonly string[]): void {
    const spec = childKey(key, modifiers)
    if (!spec) throw new BackgroundInputRefused('按键不在子会话后台白名单；未发送输入')
    const { root, port, session, window } = this.target(rootId, pid, this.routing === 'family')
    port.withPerMonitorV2(() => {
      const resolved = this.resolveFamilyFocus(port, root, pid, window)
      if (!resolved.valid || !resolved.focused) {
        if (window.enabled === false) throw this.modalBlockedError(port, root)
        throw new BackgroundInputRefused('目标线程没有属于授权窗口的焦点控件；请先调用 desktop_window_control(action="activate") 激活窗口或点击输入框，未发送输入')
      }
      const { targetThread, focus, focused } = resolved
      let sent = 0
      const standardEdit=port.standardEdit?.(focus)===true
      const validate = () => {
        const currentRoot = port.window(root)
        const currentFocused = port.window(focus)
        if (!sameWindow(window, currentRoot) || !sameWindow(focused, currentFocused) || port.sessionOf(pid) !== session) {
          if (sent) throw new Error('后台按键期间窗口身份或位置变化；已投递部分结果未知')
          throw new BackgroundInputRefused('后台按键目标身份或位置变化；未发送输入')
        }
        if (!isFamilyWindowEnabled(port, root, window, currentFocused)) {
          if (sent) throw new Error('后台按键期间目标窗口已禁用；已投递部分结果未知')
          throw new BackgroundInputRefused('后台按键前目标窗口已禁用；未发送输入')
        }
      }
      const send = (vk: number, up: boolean, extended: boolean) => {
        const flags = 1n | BigInt(port.scanCode(vk) & 0xff) << 16n | (extended ? 1n << 24n : 0n) | (up ? 0xc0000000n : 0n)
        if (up && sent > 0) {
          if (port.sessionOf(pid) !== session) {
            throw new Error('后台按键期间子会话变化；已投递部分结果未知')
          }
          const currentRoot = port.window(root)
          const currentFocused = port.window(focus)
          if (sameWindow(window, currentRoot) && sameWindow(focused, currentFocused) && isFamilyWindowEnabled(port, root, window, currentFocused)) {
            this.send(port, focus, 0x101, BigInt(vk), flags, sent)
            sent++
            return
          }
          // VD-20 parity: F11 fullscreen or Enter opening/closing a dialog on WM_KEYDOWN legitimately
          // changes window geometry/enabled state before trailing WM_KEYUP. Complete key-up on the
          // verified same window identity so keys are not left stuck down, and keep action delivered.
          if (currentRoot && currentFocused) {
            if (!sameWindowIdentity(window, currentRoot) || !sameWindowIdentity(focused, currentFocused) ||
                !this.belongsToTarget(port, root, pid, root, currentRoot) ||
                !this.belongsToTarget(port, root, pid, focus, currentFocused)) {
              throw new Error('后台按键期间窗口身份变化；已投递部分结果未知')
            }
            port.send(focus, 0x101, BigInt(vk), flags, 750)
            sent++
            return
          }
          if ((currentRoot && !sameWindowIdentity(window, currentRoot)) ||
              (currentFocused && !sameWindowIdentity(focused, currentFocused))) {
            throw new Error('后台按键期间窗口身份变化；已投递部分结果未知')
          }
          return
        }
        validate()
        this.send(port, focus, up ? 0x101 : 0x100, BigInt(vk), flags, sent)
        sent++
      }
      validate()
      if (port.focus(targetThread) !== focus) throw new BackgroundInputRefused('后台按键焦点已变化；未发送输入')
      const deliver = () => {
        if (spec.control) send(0x11, false, false)
        if (spec.shift) send(0x10, false, false)
        send(spec.virtualKey, false, spec.extended)
        // SendMessage does not traverse the target's TranslateMessage loop.
        // Complete only fixed text keys for a verified standard EDIT HWND.
        if(standardEdit&&!spec.control&&!spec.shift&&[0x0d,0x08,0x20].includes(spec.virtualKey)){
          validate()
          if(port.focus(targetThread)!==focus||port.standardEdit?.(focus)!==true)throw new Error('文本按键期间焦点或控件类别变化；已投递部分结果未知')
          this.send(port,focus,0x102,BigInt(spec.virtualKey),1n|(BigInt(port.scanCode(spec.virtualKey)&0xff)<<16n),sent)
          sent++
        }
        send(spec.virtualKey, true, spec.extended)
        if (spec.shift) send(0x10, true, false)
        if (spec.control) send(0x11, true, false)
      }
      // WM_KEYDOWN itself does not update GetKeyState. Scope the queue state to this
      // owned child UI thread so controls can observe Ctrl/Shift, then restore and detach.
      if (spec.shift) {
        if (port.withModifierState) port.withModifierState(targetThread, { control: spec.control, shift: true }, deliver)
        else if (spec.control) port.withControlState(targetThread, deliver)
        else deliver()
      } else if (spec.control) {
        port.withControlState(targetThread, deliver)
      } else {
        deliver()
      }
      if(standardEdit&&spec.control&&!spec.shift&&spec.virtualKey===0x41){
        validate()
        if(port.focus(targetThread)!==focus||port.standardEdit?.(focus)!==true)throw new Error('全选期间焦点或控件类别变化；已投递部分结果未知')
        // Fixed EM_SETSEL(0,-1), never caller-supplied window messages/parameters.
        this.send(port,focus,0x00b1,0n,-1n,sent)
      }
    })
  }
  replaceText(rootId:string,pid:number,point:Point,text:string):boolean {
    if(!text||text.length>2000||text.includes('\0'))throw new BackgroundInputRefused('文本参数无效；未发送输入')
    if(!signedWord(point.x)||!signedWord(point.y))throw new BackgroundInputRefused('文本输入坐标无效；未发送输入')
    const {root,port,session,window}=this.target(rootId,pid,this.routing==='family')
    if(!port.replaceSelection){
      if(window.enabled===false)throw this.modalBlockedError(port,root)
      return false
    }
    return port.withPerMonitorV2(()=>{
      const resolved=this.resolveFamilyFocus(port,root,pid,window)
      if(!resolved.valid||!resolved.focused){
        if(window.enabled===false)throw this.modalBlockedError(port,root)
        return false
      }
      const {targetThread,focus,focused}=resolved
      if(port.standardEdit?.(focus)!==true)return false
      const local=port.clientPoint(focus,point)
      if(!local||local.x<0||local.y<0||local.x>=local.width||local.y>=local.height)return false
      const currentFocused=port.window(focus)
      if(!sameWindow(window,port.window(root))||!sameWindow(focused,currentFocused)||!isFamilyWindowEnabled(port,root,window,currentFocused)||port.sessionOf(pid)!==session||port.focus(targetThread)!==focus||port.standardEdit?.(focus)!==true)
        throw new BackgroundInputRefused('文本输入前目标或焦点变化；未发送输入')
      const result=port.replaceSelection!(focus,text)
      if(result==='access-denied')throw new BackgroundInputRefused('Windows 拒绝文本输入；未发送输入')
      if(result!=='delivered')throw new Error('文本替换消息结果未知；未重放，请检查新观察')
      return true
    })
  }
  typeText(rootId: string, pid: number, point: Point, text: string): boolean {
    if (!text || text.length > 2000 || text.includes('\0')) throw new BackgroundInputRefused('文本参数无效；未发送输入')
    if (!signedWord(point.x) || !signedWord(point.y)) throw new BackgroundInputRefused('文本输入坐标无效；未发送输入')
    const normalized = text.replace(/\r\n/g, '\r').replace(/\n/g, '\r')
    for (let i = 0; i < normalized.length; i++) {
      const code = normalized.charCodeAt(i)
      if ((code < 0x20 && code !== 0x0d && code !== 0x09) || code === 0x7f) {
        throw new BackgroundInputRefused('文本包含不支持的控制字符；请使用按键动作发送控制键，未发送输入')
      }
    }
    const { root, port, session, window } = this.target(rootId, pid, this.routing === 'family')
    return port.withPerMonitorV2(() => {
      const resolved = this.resolveFamilyFocus(port, root, pid, window)
      if (!resolved.valid || !resolved.focused) {
        if (window.enabled === false) throw this.modalBlockedError(port, root)
        return false
      }
      const { targetThread, focus, focused } = resolved
      if (isXamlWindowClass(port.windowClass?.(root)) || isXamlWindowClass(port.windowClass?.(focus))) {
        return false
      }
      const local = port.clientPoint(focus, point)
      if (!local || local.x < 0 || local.y < 0 || local.x >= local.width || local.y >= local.height) return false
      let sent = 0
      for (let i = 0; i < normalized.length; i++) {
        const currentRoot = port.window(root)
        const currentFocused = port.window(focus)
        if (!sameWindow(window, currentRoot) || !sameWindow(focused, currentFocused) || port.sessionOf(pid) !== session) {
          if (sent) throw new Error('后台文本输入期间窗口身份或位置变化；已投递部分结果未知')
          throw new BackgroundInputRefused('文本输入前目标窗口身份或位置变化；未发送输入')
        }
        if (!isFamilyWindowEnabled(port, root, window, currentFocused)) {
          if (sent) throw new Error('后台文本输入期间目标窗口已禁用；已投递部分结果未知')
          throw new BackgroundInputRefused('文本输入前目标窗口已禁用；未发送输入')
        }
        if (port.focus(targetThread) !== focus) {
          if (sent) throw new Error('后台文本输入期间焦点已变化；已投递部分结果未知')
          throw new BackgroundInputRefused('文本输入前焦点已变化；未发送输入')
        }
        const code = normalized.charCodeAt(i)
        const scan = port.charScanCode ? (port.charScanCode(code) & 0xff) : 0
        const lParam = 1n | (BigInt(scan) << 16n)
        this.send(port, focus, 0x0102, BigInt(code), lParam, sent)
        sent++
      }
      return true
    })
  }
  private resolveClientHit(port: BackgroundInputPort, root: bigint, pid: number, x: number, y: number, label: string, rootWindow: TargetWindow) {
    let entryHwnd: bigint
    try {
      entryHwnd = resolveFamilyInputRoot(port, root, pid, { x, y }, this.routing, rootWindow)
    } catch (error) {
      if (error instanceof WindowFamilyRefused) {
        if (rootWindow.enabled === false) throw this.modalBlockedError(port, root)
        throw new BackgroundInputRefused(`${label}未命中授权窗口族；未发送输入`)
      }
      throw error
    }
    let hwnd = entryHwnd
    for (let depth = 0; depth < 32; depth++) {
      const target = depth === 0 && hwnd === root ? rootWindow : port.window(hwnd)
      const point = port.clientPoint(hwnd, { x, y })
      if (!target || !isFamilyWindowEnabled(port, root, rootWindow, target) ||
          !this.belongsToTarget(port, root, pid, hwnd, target) || !point ||
          point.x < 0 || point.y < 0 || point.x >= point.width || point.y >= point.height) {
        throw new BackgroundInputRefused(`${label}未命中授权窗口客户区控件；未发送输入`)
      }
      const child = port.childAt(hwnd, point)
      if (child === hwnd) return { hwnd, target, point }
      if (!validHwnd(child)) throw new BackgroundInputRefused(`${label}控件命中无效；未发送输入`)
      hwnd = child
    }
    throw new BackgroundInputRefused(`${label}控件层级过深；未发送输入`)
  }
  click(rootId: string, pid: number, x: number, y: number, button: 'left' | 'right' | 'middle', count: 1 | 2): void {
    const label = count === 2 ? '后台双击' : button === 'right' ? '后台右键点击' : button === 'middle' ? '后台中键点击' : '后台点击'
    if (!signedWord(x) || !signedWord(y)) throw new BackgroundInputRefused(`${label}坐标无效；未发送输入`)
    const { root, port, session, window } = this.target(rootId, pid, this.routing === 'family')
    const msgMap = {
      left: { down: 0x201, up: 0x202, dbl: 0x203, wParam: 1 },
      right: { down: 0x204, up: 0x205, dbl: 0x206, wParam: 2 },
      middle: { down: 0x207, up: 0x208, dbl: 0x209, wParam: 16 },
    }[button]
    const sequence: [number, number][] = count === 2
      ? [[msgMap.down, msgMap.wParam], [msgMap.up, 0], [msgMap.dbl, msgMap.wParam], [msgMap.up, 0]]
      : [[msgMap.down, msgMap.wParam], [msgMap.up, 0]]
    port.withPerMonitorV2(() => {
      const first = this.resolveClientHit(port, root, pid, x, y, label, window)
      const second = this.resolveClientHit(port, root, pid, x, y, label, window)
      if (!sameWindow(window, port.window(root)) || first.hwnd !== second.hwnd || !sameWindow(first.target, second.target) || first.point.x !== second.point.x || first.point.y !== second.point.y || port.sessionOf(pid) !== session) {
        throw new BackgroundInputRefused(`${label}目标身份或位置变化；未发送输入`)
      }
      const point = packPoint(second.point.x, second.point.y)
      let sent = 0
      for (let i = 0; i < sequence.length; i++) {
        const [message, wParam] = sequence[i]
        const trailingUpAfterAction = (count === 2 && i === 3) || (count === 1 && i === 1)
        const currentRoot = port.window(root)
        const currentChild = port.window(second.hwnd)
        const sessionOk = port.sessionOf(pid) === session
        if (!sessionOk) {
          if (sent === 0) throw new BackgroundInputRefused(`${label}前子会话变化；未发送输入`)
          throw new Error(`${label}期间子会话变化；已投递部分结果未知`)
        }
        if (sent === 0 && !isFamilyWindowEnabled(port, root, window, currentChild)) {
          throw new BackgroundInputRefused(`${label}前目标窗口已禁用；未发送输入`)
        }
        if (!sameWindow(window, currentRoot) || !sameWindow(second.target, currentChild)) {
          // VD-20: Opening a table/tab/dialog on WM_*BUTTONDBLCLK or WM_*BUTTONDOWN legitimately
          // changes child bounds/title before the trailing button-up. Keep the action delivered!
          if (trailingUpAfterAction && sent > 0) {
            if (currentChild && currentRoot &&
                this.belongsToTarget(port, root, pid, root, currentRoot) &&
                this.belongsToTarget(port, root, pid, second.hwnd, currentChild)) {
              port.send(second.hwnd, message, BigInt(wParam), point, 750)
            }
            return
          }
          if (sent === 0) throw new BackgroundInputRefused(`${label}目标身份或位置变化；未发送输入`)
          throw new Error(`${label}期间窗口变化；已投递部分结果未知`)
        }
        this.send(port, second.hwnd, message, BigInt(wParam), point, sent)
        sent++
      }
    })
  }
  doubleClick(rootId: string, pid: number, x: number, y: number): void {
    this.click(rootId, pid, x, y, 'left', 2)
  }
  drag(rootId: string, pid: number, fromX: number, fromY: number, toX: number, toY: number, steps = 12): void {
    if (!signedWord(fromX) || !signedWord(fromY) || !signedWord(toX) || !signedWord(toY)) {
      throw new BackgroundInputRefused('后台拖拽坐标无效；未发送输入')
    }
    const clampedSteps = Math.max(2, Math.min(30, Math.round(steps)))
    const { root, port, session, window } = this.target(rootId, pid, this.routing === 'family')
    port.withPerMonitorV2(() => {
      const startFirst = this.resolveClientHit(port, root, pid, fromX, fromY, '后台拖拽起点', window)
      const startSecond = this.resolveClientHit(port, root, pid, fromX, fromY, '后台拖拽起点', window)
      const endClient = port.clientPoint(startSecond.hwnd, { x: toX, y: toY })
      if (!sameWindow(window, port.window(root)) || startFirst.hwnd !== startSecond.hwnd || !sameWindow(startFirst.target, startSecond.target) ||
          startFirst.point.x !== startSecond.point.x || startFirst.point.y !== startSecond.point.y || !endClient || port.sessionOf(pid) !== session) {
        throw new BackgroundInputRefused('后台拖拽目标身份或位置变化；未发送输入')
      }
      let sent = 0
      const checkStable = () => {
        const currentRoot = port.window(root)
        const currentTarget = port.window(startSecond.hwnd)
        if (!sameWindow(window, currentRoot) || !sameWindow(startSecond.target, currentTarget) || port.sessionOf(pid) !== session) {
          if (sent) throw new Error('后台拖拽期间窗口变化；已投递部分结果未知')
          throw new BackgroundInputRefused('后台拖拽目标身份或位置变化；未发送输入')
        }
        if (!isFamilyWindowEnabled(port, root, window, currentTarget)) {
          if (sent) throw new Error('后台拖拽期间目标窗口已禁用；已投递部分结果未知')
          throw new BackgroundInputRefused('后台拖拽前目标窗口已禁用；未发送输入')
        }
      }
      checkStable()
      this.send(port, startSecond.hwnd, 0x201, 1n, packPoint(startSecond.point.x, startSecond.point.y), sent)
      sent++
      for (let i = 1; i <= clampedSteps; i++) {
        checkStable()
        const mx = Math.round(startSecond.point.x + (endClient.x - startSecond.point.x) * i / clampedSteps)
        const my = Math.round(startSecond.point.y + (endClient.y - startSecond.point.y) * i / clampedSteps)
        this.send(port, startSecond.hwnd, 0x200, 1n, packPoint(mx, my), sent)
        sent++
      }
      const currentRoot = port.window(root)
      const currentChild = port.window(startSecond.hwnd)
      if (port.sessionOf(pid) === session && currentChild && currentRoot &&
          this.belongsToTarget(port, root, pid, root, currentRoot) &&
          this.belongsToTarget(port, root, pid, startSecond.hwnd, currentChild)) {
        this.send(port, startSecond.hwnd, 0x202, 0n, packPoint(endClient.x, endClient.y), sent)
      }
    })
  }
  private send(port: BackgroundInputPort, hwnd: bigint, message: number, wParam: bigint, lParam: bigint, sent: number): void {
    const result = port.send(hwnd, message, wParam, lParam, 750)
    if (result === 'access-denied' && sent === 0) throw new BackgroundInputRefused('Windows 拒绝后台输入消息；未发送输入')
    if (result !== 'delivered') throw new Error('后台输入消息处理结果未知；未重放，请检查新观察')
  }
}

function createWin32Port(): BackgroundInputPort {
  if (process.platform !== 'win32') throw new BackgroundInputRefused('后台输入仅支持 Windows')
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')
  const kernel = koffi.load('kernel32.dll')
  const user = koffi.load('user32.dll')
  const session = kernel.func('int __stdcall ProcessIdToSessionId(uint32_t pid, _Out_ uint32_t* session)')
  const currentThread = kernel.func('uint32_t __stdcall GetCurrentThreadId()')
  const setLastError = kernel.func('void __stdcall SetLastError(uint32_t error)')
  const lastError = kernel.func('uint32_t __stdcall GetLastError()')
  const dpi = user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)')
  const owner = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t* pid)')
  const enumProc = koffi.proto('__stdcall', 'int', ['uintptr_t', 'intptr_t'])
  const enumWindowsFn = user.func('__stdcall', 'EnumWindows', 'int', [koffi.pointer(enumProc), 'intptr_t'])
  const className = user.func('int __stdcall GetClassNameW(uintptr_t hwnd, _Out_ void* name, int count)')
  const ancestor = user.func('uintptr_t __stdcall GetAncestor(uintptr_t hwnd, uint32_t flags)')
  const isChildFn = user.func('int __stdcall IsChild(uintptr_t parent, uintptr_t child)')
  const getWindowFn = user.func('uintptr_t __stdcall GetWindow(uintptr_t hwnd, uint32_t cmd)')
  const visible = user.func('int __stdcall IsWindowVisible(uintptr_t hwnd)')
  const iconic = user.func('int __stdcall IsIconic(uintptr_t hwnd)')
  const enabled = user.func('int __stdcall IsWindowEnabled(uintptr_t hwnd)')
  const windowRect = user.func('int __stdcall GetWindowRect(uintptr_t hwnd, _Out_ int32_t* rect)')
  const clientRect = user.func('int __stdcall GetClientRect(uintptr_t hwnd, _Out_ int32_t* rect)')
  const pointType = koffi.struct({ x: 'int32_t', y: 'int32_t' })
  const screenToClient = user.func('__stdcall', 'ScreenToClient', 'int', ['uintptr_t', koffi.inout(koffi.pointer(pointType))])
  const childFromPoint = user.func('__stdcall', 'ChildWindowFromPointEx', 'uintptr_t', ['uintptr_t', pointType, 'uint32_t'])
  const gui = koffi.struct({ cbSize: 'uint32_t', flags: 'uint32_t', active: 'uintptr_t', focus: 'uintptr_t', capture: 'uintptr_t', menuOwner: 'uintptr_t', moveSize: 'uintptr_t', caret: 'uintptr_t', rect: koffi.array('int32_t', 4) })
  const threadInfo = user.func('int __stdcall GetGUIThreadInfo(uint32_t thread, _Inout_ void* info)')
  const scan = user.func('uint32_t __stdcall MapVirtualKeyW(uint32_t key, uint32_t type)')
  const vkKeyScan = user.func('int16_t __stdcall VkKeyScanW(uint16_t ch)')
  const attach = user.func('int __stdcall AttachThreadInput(uint32_t from, uint32_t to, int attach)')
  const getState = user.func('int __stdcall GetKeyboardState(_Out_ uint8_t* state)')
  const setState = user.func('int __stdcall SetKeyboardState(uint8_t* state)')
  const send = user.func('intptr_t __stdcall SendMessageTimeoutW(uintptr_t hwnd, uint32_t message, uintptr_t wParam, intptr_t lParam, uint32_t flags, uint32_t timeout, void* result)')
  const replace = user.func('__stdcall','SendMessageTimeoutW','intptr_t',['uintptr_t','uint32_t','uintptr_t','str16','uint32_t','uint32_t','void*'])
  const query = user.func('intptr_t __stdcall SendMessageTimeoutW(uintptr_t hwnd, uint32_t message, uintptr_t wParam, intptr_t lParam, uint32_t flags, uint32_t timeout, _Out_ uintptr_t* result)')
  function withModifiers<T>(thread: number, modifiers: { control?: boolean; shift?: boolean }, operation: () => T): T {
    const own = currentThread()
    if (own === thread || !attach(own, thread, 1)) throw new BackgroundInputRefused('无法建立子会话目标线程的按键状态作用域；未发送输入')
    const state = Buffer.alloc(256)
    let saved = false
    try {
      if (!getState(state)) throw new BackgroundInputRefused('无法保存后台按键状态；未发送输入')
      saved = true
      const next = Buffer.from(state)
      if (modifiers.control) { next[0x11] |= 0x80; next[0xa2] |= 0x80 }
      if (modifiers.shift) { next[0x10] |= 0x80; next[0xa0] |= 0x80 }
      if (!setState(next)) throw new BackgroundInputRefused('无法设置后台修饰键状态；未发送输入')
      return operation()
    } finally {
      const restored = !saved || Boolean(setState(state))
      const detached = Boolean(attach(own, thread, 0))
      if (!restored || !detached) throw new Error('后台按键状态清理未确认；请停止并检查子会话')
    }
  }
  return {
    withPerMonitorV2(operation) {
      const previous = dpi(-4n)
      if (!previous) throw new BackgroundInputRefused('无法核实后台输入的 DPI 坐标；未发送输入')
      try { return operation() } finally { dpi(previous) }
    },
    sessionOf(pid) { const value = [0]; return session(pid, value) ? value[0] : undefined },
    window(hwnd) {
      const pid = [0]
      const thread = owner(hwnd, pid)
      const bounds: [number, number, number, number] = [0, 0, 0, 0]
      if (!thread || !visible(hwnd) || iconic(hwnd) || !windowRect(hwnd, bounds) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) return
      return {
        pid: pid[0],
        thread,
        root: BigInt(ancestor(hwnd, GA_ROOT)),
        rootOwner: BigInt(ancestor(hwnd, GA_ROOTOWNER)),
        owner: BigInt(getWindowFn(hwnd, GW_OWNER)),
        bounds,
        enabled: Boolean(enabled(hwnd)),
      }
    },
    isChild(parent, child) { return Boolean(isChildFn(parent, child)) },
    enabledPopup(hwnd) { return BigInt(getWindowFn(hwnd, GW_ENABLEDPOPUP)) },
    getAncestor(hwnd, flags) { return BigInt(ancestor(hwnd, flags)) },
    getOwner(hwnd) { return BigInt(getWindowFn(hwnd, GW_OWNER)) },
    familyTopLevels(root) {
      const pid = [0]
      if (!owner(root, pid) || !pid[0]) return []
      const targetPid = pid[0]
      const stopRoot = BigInt(ancestor(root, GA_ROOT)) || root
      const candidates: bigint[] = []
      enumWindowsFn((hwnd: bigint | number) => {
        const handle = BigInt(hwnd)
        if (handle === root || handle === stopRoot) return 0
        if (!visible(handle) || iconic(handle) || !enabled(handle)) return 1
        const cpid = [0]
        if (owner(handle, cpid) && cpid[0] === targetPid) candidates.push(handle)
        return 1
      }, 0)
      return candidates
    },
    focus(thread) {
      const bytes = Buffer.alloc(koffi.sizeof(gui))
      bytes.writeUInt32LE(bytes.length)
      return threadInfo(thread, bytes) ? BigInt(koffi.decode(bytes, gui).focus) : 0n
    },
    windowClass(hwnd) {
      const buffer = Buffer.alloc(512), length = className(hwnd, buffer, 256)
      return length > 0 ? buffer.toString('utf16le', 0, length * 2) : undefined
    },
    standardEdit(hwnd){
      const buffer=Buffer.alloc(512),length=className(hwnd,buffer,256)
      return length>0&&/^(?:Edit|WindowsForms10\.EDIT\..+)$/i.test(buffer.toString('utf16le',0,length*2))
    },
    charScanCode(codeUnit) {
      const mapped = vkKeyScan(codeUnit & 0xffff)
      return mapped === -1 ? 0 : (scan(mapped & 0xff, 0) & 0xff)
    },
    replaceSelection(hwnd,text){
      setLastError(0)
      if(replace(hwnd,0x00c2,1n,text,0x23,750,null))return 'delivered'
      return lastError()===5?'access-denied':'unknown'
    },
    clientPoint(hwnd, point) {
      const client = { ...point }; const rect = [0, 0, 0, 0]
      if (!screenToClient(hwnd, client) || !clientRect(hwnd, rect)) return
      return { ...client, width: rect[2], height: rect[3] }
    },
    childAt(hwnd, { x, y }) { return BigInt(childFromPoint(hwnd, { x, y }, 7)) },
    hitTest(hwnd, point, timeoutMs=200) {
      const result = [0n]
      return query(hwnd, 0x0084, 0n, packPoint(point.x, point.y), 0x23, timeoutMs, result) ? Number(result[0]) : undefined
    },
    scanCode(key) { return scan(key, 0) },
    withControlState(thread, operation) {
      return withModifiers(thread, { control: true }, operation)
    },
    withModifierState(thread, modifiers, operation) {
      return withModifiers(thread, modifiers, operation)
    },
    send(hwnd, message, wParam, lParam, timeout) {
      setLastError(0)
      if (send(hwnd, message, wParam, lParam, 0x23, timeout, null)) return 'delivered'
      return lastError() === 5 ? 'access-denied' : 'unknown'
    },
  }
}
