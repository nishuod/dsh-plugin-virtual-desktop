import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { NativeSession } from './native-session.ts'
import type { ApplicationResult, DesktopRuntimeState, DesktopWindow } from './native-contract.ts'
import { applicationInput, resolveApplication, type ApplicationInput, type ResolvedApplication } from './application-catalog.ts'
import { applicationAdapters, isAuxiliaryPopupWindow } from './application-adapters.ts'

type Port = Pick<NativeSession,'status'|'enable'|'windows'|'launch'|'select'|'capture'|'control'>
export type ApplicationAuthorization = (reason: string) => Promise<void | (() => void)>
const pathKey = (path: string) => path.replaceAll('/','\\').toLowerCase()
const errorTitle = /\berror\b|unrecoverable|fatal|错误|失败|崩溃/i

export function defaultProcessAlive(pid: number): boolean | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    return undefined
  }
}

interface UncertainRecord {
  result: ApplicationResult
  observedWindowIds: string[]
  observedPids: number[]
}

function child(state: DesktopRuntimeState): void {
  if (state.status==='stopping'||state.status==='pausing') throw Object.assign(new Error('桌面连接正在结束或排空，请稍后重试'),{reason:'connection-closing',retryAfterMs:500,nextTool:'desktop_open_application'})
  if (state.backend!=='windows-child-session'||!state.isolated||!state.connectionId||!state.childSessionId||
      !state.parentSessionId||state.childSessionId===state.parentSessionId||!['observing','enabled'].includes(state.status))
    throw new Error('需要正在运行的已核实 PiP 子会话；暂停后可调用 desktop_resume_task 恢复，或在面板继续')
}
export function sameApplicationScope(a: DesktopRuntimeState,b: DesktopRuntimeState): boolean {
  return a.connectionId===b.connectionId&&a.epoch===b.epoch&&a.status===b.status&&a.backend===b.backend&&
    a.isolated===b.isolated&&a.childSessionId===b.childSessionId&&a.parentSessionId===b.parentSessionId&&
    a.window?.id===b.window?.id&&a.window?.pid===b.window?.pid
}
export function applicationWindowKind(window: DesktopWindow, adapter: ResolvedApplication['adapter']): 'error'|'main'|'popup'|'review' {
  if ((adapter==='vmware'||window.windowClass==='#32770'||window.hasOwner===true)&&errorTitle.test(window.title)) return 'error'
  if (!window.responsive || !window.windowClass) return 'review'
  if (adapter !== 'vmware' && isAuxiliaryPopupWindow(window)) return 'popup'
  if (window.windowClass==='#32770') return 'popup'
  return applicationAdapters.get(adapter).mainWindow(window) ? 'main' : 'review'
}

/** VD-04: Select a clearly dominant primary window among multiple generic main candidates. */
export function pickPrimaryMainWindow(main: DesktopWindow[], executablePath: string): DesktopWindow | undefined {
  if (main.length === 0) return undefined
  if (main.length === 1) return main[0]
  const stem = basename(executablePath, '.exe').toLowerCase()
  const ranked = [...main].sort((a, b) => {
    const ownerDiff = Number(Boolean(a.hasOwner)) - Number(Boolean(b.hasOwner))
    if (ownerDiff !== 0) return ownerDiff
    const areaDiff = (b.width * b.height) - (a.width * a.height)
    if (areaDiff !== 0) return areaDiff
    const aStem = stem.length >= 3 && a.title.toLowerCase().includes(stem) ? 1 : 0
    const bStem = stem.length >= 3 && b.title.toLowerCase().includes(stem) ? 1 : 0
    if (bStem !== aStem) return bStem - aStem
    return (a.zOrder ?? Number.MAX_SAFE_INTEGER) - (b.zOrder ?? Number.MAX_SAFE_INTEGER)
  })
  const top = ranked[0]
  const runnerUp = ranked[1]
  // Unowned candidate beats owned candidate cleanly.
  if (!top.hasOwner && runnerUp.hasOwner) return top
  // Decisively larger primary window (>= 2x area of runner-up) beats auxiliary/dialog window.
  const topArea = top.width * top.height
  const runnerArea = runnerUp.width * runnerUp.height
  if (topArea >= runnerArea * 2 && top.width >= 320 && top.height >= 200) return top
  // Unique executable-stem match in window title.
  if (stem.length >= 3) {
    const stemMatches = ranked.filter(w => w.title.toLowerCase().includes(stem))
    if (stemMatches.length === 1) return stemMatches[0]
  }
  return undefined
}

/** Shared owner-panel and chat lifecycle. It never retries a blind launch after uncertainty. */
export class ApplicationLifecycle {
  private busy = false
  private receipts = new Map<string,{key:string;result:ApplicationResult}>()
  private uncertain = new Map<string,UncertainRecord>()
  private progress?: {status:string;stage:string;startedAt:number;elapsedMs:number;operationId:string}
  constructor(
    private readonly native: Port,
    private readonly resolve = resolveApplication,
    private readonly waitMs = 20000,
    private readonly isProcessAlive: (pid: number) => boolean | undefined = defaultProcessAlive,
    private readonly earlyExitGraceMs = 2000,
  ) {}
  snapshot(){return this.progress?{...this.progress,elapsedMs:this.busy?Date.now()-this.progress.startedAt:this.progress.elapsedMs}:null}
  assertIdle(): void { if(this.busy) throw new Error('应用启动与绑定正在进行，请等待结果或终止连接') }
  /** VD-05: Drop cached uncertain records when a connection closes or resets. */
  clearConnection(connectionId?: string): void {
    if (!connectionId) { this.uncertain.clear(); return }
    const prefix = `${connectionId}|`
    for (const key of [...this.uncertain.keys()]) {
      if (key.startsWith(prefix)) this.uncertain.delete(key)
    }
  }
  async open(value: ApplicationInput, authorize: ApplicationAuthorization, signal: AbortSignal): Promise<ApplicationResult> {
    const input = applicationInput.parse(value)
    this.assertIdle();this.busy=true
    let scope: DesktopRuntimeState|undefined, bound: DesktopRuntimeState|undefined
    let path='', stage='resolve', pid:number|undefined, issued=false
    let lastObserved: DesktopWindow[] = []
    this.progress={status:'launching',stage,startedAt:Date.now(),elapsedMs:0,operationId:input.operationId}
    const setStage=(next:string)=>{stage=next;this.progress={...this.progress!,stage:next,status:next==='waiting_window'?'waiting_window':'launching'}}
    const key=JSON.stringify({appId:input.appId,path:input.path})
    const result=(status:ApplicationResult['status'],message:string,extra:Partial<ApplicationResult>={}):ApplicationResult=>({
      operationId:input.operationId,status,stage,path,message,connectionId:scope?.connectionId,childSessionId:scope?.childSessionId,epoch:scope?.epoch,pid,
      ...(scope?.pipDisplay ? { pipDisplay: scope.pipDisplay } : {}),...extra,
    })
    const remember=(value:ApplicationResult)=>{
      if(this.progress)this.progress={...this.progress,status:value.status,stage:value.stage,elapsedMs:Date.now()-this.progress.startedAt}
      this.receipts.set(input.operationId,{key,result:value})
      if(scope?.connectionId) {
        const uncertainKey = `${scope.connectionId}|${pathKey(path)}`
        if (value.status === 'ready') {
          this.uncertain.delete(uncertainKey)
        } else {
          const observedWindowIds = [...new Set([
            ...lastObserved.map(w => w.id),
            ...(value.window ? [value.window.id] : []),
          ])]
          const observedPids = [...new Set([
            ...lastObserved.map(w => w.pid),
            ...(value.pid ? [value.pid] : []),
          ])]
          this.uncertain.set(uncertainKey, { result: value, observedWindowIds, observedPids })
        }
      }
      return value
    }
    try {
      signal.throwIfAborted()
      const old=this.receipts.get(input.operationId)
      if(old){
        if(old.key!==key)throw new Error('同一 operationId 不能改换应用')
        const state=await this.native.status(signal)
        this.progress={...this.progress!,status:old.result.status,stage:old.result.stage,elapsedMs:Date.now()-this.progress!.startedAt}
        if(state.connectionId!==old.result.connectionId||state.epoch!==old.result.epoch||!['observing','enabled'].includes(state.status))
          {this.progress.status='unknown';return {...old.result,status:'unknown',frame:undefined,message:'原请求已完成，但连接或授权已变化；没有重放启动。'}}
        return {...old.result,frame:undefined}
      }
      if(this.receipts.size>=128)throw new Error('本次 Host 的启动请求已达上限，请检查已有结果')
      const app=await this.resolve(input);path=app.path
      const before=await this.native.status(signal)
      const inactive=['disabled','stopped','failed'].includes(before.status)
      if(!inactive)child(before)
      setStage('authorize')
      const recheck=await authorize(`在 PiP 打开并绑定应用 ${JSON.stringify(path)}。必要时建立当前账户的 Windows 子会话；只启动此 .exe，不传参数。将检查窗口并采集截图，应用仍共享当前账户的文件和设置。`)
      signal.throwIfAborted()
      if(!sameApplicationScope(before,await this.native.status(signal)))throw new Error('批准期间连接或授权已变化')
      recheck?.()
      setStage('connect')
      scope=inactive?await this.native.enable(signal,'windows-child-session'):before
      child(scope)
      const guard=async()=>{
        signal.throwIfAborted()
        const now=await this.native.status(signal);child(now)
        if(!sameApplicationScope(scope!,now))throw new Error('应用启动期间连接或授权已改变，已停止后续操作')
        signal.throwIfAborted();recheck?.()
      }
      setStage('discover')
      const matches=async()=> (await this.native.windows(signal)).filter(w=>w.imagePath&&pathKey(w.imagePath)===pathKey(path))
      let candidates=await matches();await guard()
      lastObserved = candidates

      // VD-05: Auto-clear stale conflict markers when conflicting windows/processes disappear or resolve,
      // or when the caller explicitly passes clearConflict=true.
      const uncertainKey = `${scope.connectionId}|${pathKey(path)}`
      const blockedRecord = this.uncertain.get(uncertainKey)
      if (blockedRecord) {
        let shouldClear = input.clearConflict === true
        if (!shouldClear) {
          const prevStatus = blockedRecord.result.status
          const allPreviousGone = blockedRecord.observedWindowIds.length > 0 && candidates.length === 0
          const hasErrorNow = candidates.some(w => applicationWindowKind(w, app.adapter) === 'error')
          const mainNow = candidates.filter(w => applicationWindowKind(w, app.adapter) === 'main')
          const resolvedMainNow = app.adapter === 'vmware'
            ? (mainNow.length === 1 ? mainNow[0] : undefined)
            : pickPrimaryMainWindow(mainNow, path)
          if (allPreviousGone) {
            shouldClear = true
          } else if (prevStatus === 'instance_conflict' && !hasErrorNow && resolvedMainNow) {
            shouldClear = true
          } else if (prevStatus === 'app_error' && !hasErrorNow) {
            shouldClear = true
          } else if (prevStatus === 'timed_out' && candidates.length > 0) {
            shouldClear = true
          }
        }
        if (shouldClear) {
          this.uncertain.delete(uncertainKey)
        } else {
          const blocked = blockedRecord.result
          return remember(result(blocked.status,`此前请求 ${blocked.operationId} 未确认就绪：${blocked.message} 没有重复启动；可在确认窗口清理后传 clearConflict=true 重试，或在面板检查。`))
        }
      }

      const reused=candidates.length>0
      if(!reused){
        setStage('launch');await guard();issued=true
        const launch=await this.native.launch(path,input.operationId,scope.connectionId!,scope.epoch,signal);pid=launch.pid
      }
      setStage('waiting_window')
      const deadline=Date.now()+this.waitMs
      let previous='',target:DesktopWindow|undefined
      let exitedAt: number | undefined
      let earlyExited = false
      const earlyExitEnabled = !reused && pid !== undefined && this.earlyExitGraceMs >= 0 && this.earlyExitGraceMs < this.waitMs
      while(Date.now()<deadline){
        await guard();candidates=await matches();await guard()
        lastObserved = candidates
        if (candidates.length > 0) {
          exitedAt = undefined
        } else if (earlyExitEnabled && pid !== undefined) {
          const alive = this.isProcessAlive(pid)
          if (alive === false) {
            exitedAt ??= Date.now()
            if (Date.now() - exitedAt >= this.earlyExitGraceMs) {
              earlyExited = true
              break
            }
          } else if (alive === true) {
            exitedAt = undefined
          }
        }
        const failure=candidates.find(w=>applicationWindowKind(w,app.adapter)==='error')
        if(failure)return remember(result('app_error',`应用显示错误窗口：${failure.title}。没有绑定该错误窗口。`,{window:failure,pid:failure.pid}))
        const main=candidates.filter(w=>applicationWindowKind(w,app.adapter)==='main')
        const selectedMain = app.adapter === 'vmware'
          ? (main.length === 1 ? main[0] : undefined)
          : pickPrimaryMainWindow(main, path)
        if(main.length>1 && !selectedMain) {
          const summary = main.slice(0, 4).map(w => `${w.id} ("${w.title}", ${w.width}x${w.height})`).join('; ')
          return remember(result('instance_conflict',`发现多个同级主窗口（${summary}），无法唯一确认目标；请调用 desktop_select_window 指定 windowId，或关闭多余窗口后重试。`))
        }
        if(selectedMain){
          if(selectedMain.id===previous){target=selectedMain;break}
          previous=selectedMain.id
        } else previous=''
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const graceRemaining = exitedAt !== undefined
          ? Math.max(10, this.earlyExitGraceMs - (Date.now() - exitedAt))
          : 400
        await delay(Math.min(400, remaining, graceRemaining),undefined,{signal})
      }
      if(!target){
        if(earlyExited && candidates.length === 0){
          return remember(result('timed_out',
            `已启动的应用进程（PID ${pid}）在出现可验证窗口前已提前退出，未继续空等；可能为单实例应用将请求转发至已有实例（如 Chrome/Edge 共享宿主机用户配置）或启动闪退。请关闭宿主机冲突实例或使用独立配置启动，确认后传 clearConflict=true 重试，没有重复启动。`,
            {pid,reused:false}))
        }
        return remember(result(candidates.length?'needs_review':'timed_out',candidates.length?
          '应用窗口已出现，但尚无匹配的主窗口证据。请调用 desktop_get_windows / desktop_select_window 或在面板核对并授权；没有重复启动。':'在等待期限内没有可验证的应用窗口。结果未确认，请检查后再处理，不要重复启动；确认进程已退出后可传 clearConflict=true 重试。',
          {window:candidates[0],pid:candidates[0]?.pid??pid,reused}))
      }
      setStage('bind');await guard()
      bound=await this.native.select(target.id,false,signal,scope.epoch)
      if(bound.connectionId!==scope.connectionId||bound.childSessionId!==scope.childSessionId||bound.parentSessionId!==scope.parentSessionId||
        bound.epoch!==scope.epoch+1||bound.status!=='enabled'||bound.window?.id!==target.id||bound.foregroundAllowed)throw new Error('绑定回执不匹配')
      scope=bound
      setStage('verify_frame');await guard()
      const frame=await this.native.capture('window',undefined,signal,undefined,true)
      if(frame.windowId!==target.id||frame.epoch!==scope.epoch)throw new Error('截图不属于本次绑定')
      const visual=frame.visualContent===true
      const mainUi=applicationAdapters.get(app.adapter).readyEvidence(frame)
      await guard()
      if(!visual||!mainUi){
        await this.native.control('pause',signal);bound=undefined
        scope=await this.native.status(signal)
        return remember(result('needs_review','已取得窗口，但主界面验证不足；连接已暂停。可调用 desktop_resume_task 恢复连接后重新截图，或在面板检查并继续。',{window:target,pid:target.pid,reused,frame,paused:true,nextTool:'desktop_resume_task'}))
      }
      const fresh=await matches();await guard()
      lastObserved = fresh
      if(fresh.some(w=>applicationWindowKind(w,app.adapter)==='error')||!fresh.some(w=>w.id===target!.id&&applicationWindowKind(w,app.adapter)==='main'))
        throw new Error('截图后主窗口状态已变化')
      setStage('ready')
      return remember(result('ready','应用主窗口、子会话、绑定和截图验证通过；任务完成仍需实际结果验收。',{window:target,pid:target.pid,reused,frame}))
    } catch(error) {
      if(this.progress)this.progress={...this.progress,status:'failed',elapsedMs:Date.now()-this.progress.startedAt}
      if(bound){
        try {const now=await this.native.status(AbortSignal.timeout(5000));if(sameApplicationScope(bound,now))await this.native.control('pause',AbortSignal.timeout(5000))}catch{}
      }
      if(!issued&&!bound)throw error
      return remember(result('unknown',`${error instanceof Error?error.message:'启动结果未知'}；没有自动重试。`))
    } finally {this.busy=false}
  }
}
