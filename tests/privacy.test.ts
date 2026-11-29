import test from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { randomUUID } from 'node:crypto'
import { maskScreenshot, privacyOptionsSchema, scanPasswordRegions, scanResultSchema, type PrivacyScan } from '../src/privacy.ts'
import { redactDiagnostics, redactText } from '../src/redaction.ts'
import { NativeRuntime, type IdentityPort, type DriverPort } from '../src/native-runtime.ts'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { hasInteractiveWindowsDesktop } from '../scripts/windows-desktop-tests.mjs'

const bounds={x:-100,y:50,width:100,height:100}
const clean:PrivacyScan={complete:true,passwordRegions:[]}
async function source(){return await sharp({create:{width:200,height:200,channels:3,background:'white'}}).png().toBuffer()}
async function pixel(bytes:Buffer,x:number,y:number){return [...await sharp(bytes).extract({left:x,top:y,width:1,height:1}).removeAlpha().raw().toBuffer()]}

test('password bounds are solid black before crop/resize and outside content survives',async()=>{
  const masked=await maskScreenshot(await source(),bounds,{complete:true,passwordRegions:[{x:-75,y:75,width:20,height:20}]},'fixture',{},false,'verified')
  assert.deepEqual(await pixel(masked.bytes,60,60),[0,0,0])
  assert.deepEqual(await pixel(masked.bytes,10,10),[255,255,255])
  assert.equal(masked.privacy.status,'redacted');assert.equal(masked.suppressTree,true)
  const cropped=await sharp(masked.bytes).extract({left:50,top:50,width:30,height:30}).resize(15,15).jpeg().toBuffer()
  assert.deepEqual(await pixel(cropped,7,7),[0,0,0])
})
test('configured rectangles use physical screen coordinates including negative monitor positions',async()=>{
  const masked=await maskScreenshot(await source(),bounds,clean,'fixture',{excludedRectangles:[{x:-100,y:50,width:20,height:20}]},false,'verified')
  assert.deepEqual(await pixel(masked.bytes,10,10),[0,0,0]);assert.deepEqual(await pixel(masked.bytes,100,100),[255,255,255])
  assert.equal(masked.privacy.configuredRegions,1)
})
test('title match, failed privacy scan and desktop capture fail closed',async()=>{
  for(const [scan,title,config,desktop] of [
    [clean,'Sensitive Account',{windowTitleBlacklist:['sensitive']},false],
    [{complete:false,passwordRegions:[]},'fixture',{},false],
    [clean,'fixture',{},true],
  ] as const){
    const masked=await maskScreenshot(await source(),bounds,scan,title,config,desktop)
    assert.deepEqual(await pixel(masked.bytes,100,100),[0,0,0]);assert.equal(masked.suppressTree,true)
  }
  assert.equal((await scanPasswordRegions('not-a-hwnd',1)).complete,false)
  assert.equal(privacyOptionsSchema.safeParse({excludedRectangles:[{x:0,y:0,width:-1,height:1}]}).success,false)
})
test('redaction removes vmrun credentials, arbitrary secrets and username path segments without mutating input',()=>{
  const input={argv:['-gu','alice','-gp','super-secret','--token=abc','C:\\Users\\Alice\\VMs\\test.vmx'],stderr:'vmrun -gu "Alice Smith" -gp password123',nonce:'private',path:'C:/Users/Alice/test.txt',nested:{password:'hidden'}}
  const result=redactDiagnostics(input)
  assert.equal(result.argv[1],'[redacted]');assert.equal(result.argv[3],'[redacted]')
  assert.equal(result.argv[4],'--token=[redacted]')
  for(const secret of ['Alice','super-secret','password123','private','hidden']) assert.equal(JSON.stringify(result).includes(secret),false)
  assert.equal(input.argv[1],'alice');assert.equal(redactText('token=abc'),'token=[redacted]')
  assert.equal(redactText('C:\\Users\\Alice Smith\\private.txt'),'C:\\Users\\[redacted]\\private.txt')
  assert.equal(redactText('D:/Users/Alice Smith/private.txt'),'D:/Users/[redacted]/private.txt')
})
test('runtime never emits password UIA text or permits input from failed privacy observations',async t=>{
  const png=await source();let complete=true;let calls=0
  const identity:IdentityPort={assertInteractive(){},process:()=>({birth:'fixture',image:'fixture.exe'}),window:()=>({...bounds,foreground:'1'}),windowShellInfo:()=>({shellDesktop:false,className:'Fixture'}),rawTopLevelCount:()=>1,acquireLease:()=>()=>{},movePointer(){calls++}}
  const driver:DriverPort={listWindows:async()=>({windows:[{windowId:1n,pid:42,title:'Fixture',appName:'Fixture',bounds,isOnScreen:true}]}),
    getWindowState:async()=>({pid:42,windowId:1n,images:[{mimeType:'image/png',dataBase64:png.toString('base64')}],treeMarkdown:'secret-password-in-uia'}),
    getDesktopState:async()=>({isError:false,text:'',rawJson:'{}',images:[],degraded:false}),callTool:async()=>{calls++;return {isError:false,text:'',rawJson:'{}',images:[],degraded:false}},shutdown:async()=>{}}
  const runtime=new NativeRuntime({frameAgeMs:60000,maxDimension:320,imageBytes:100000},identity,()=>driver,undefined,true,undefined,async()=>({complete,passwordRegions:[{x:-75,y:75,width:20,height:20}]}))
  t.after(()=>runtime.pause(true));await runtime.enable();const [w]=await runtime.listWindows();await runtime.select(w.id,false)
  const frame=await runtime.capture();assert.equal(frame.tree,'');assert.equal(frame.privacy?.status,'blocked');assert.deepEqual(await pixel(Buffer.from(frame.data,'base64'),60,60),[0,0,0])
  await assert.rejects(runtime.execute({operationId:randomUUID(),frameId:frame.id,epoch:frame.epoch,action:{type:'click',x:100,y:100}}),/隐私/)
  complete=false;const blocked=await runtime.capture();assert.equal(blocked.privacy?.status,'blocked')
  await assert.rejects(runtime.execute({operationId:randomUUID(),frameId:blocked.id,epoch:blocked.epoch,action:{type:'click',x:100,y:100}}),/隐私/)
  assert.equal(calls,0)
})
test('unverified sensitive bitmap geometry blocks every pixel even when UIA and HWND agree',async()=>{
  for(const [scan,options] of [[{complete:true,passwordRegions:[{x:-75,y:75,width:20,height:20}]},{}],[clean,{excludedRectangles:[{x:-75,y:75,width:20,height:20}]}]] as const){
    const masked=await maskScreenshot(await source(),bounds,scan,'fixture',options)
    assert.equal(masked.privacy.status,'blocked');assert.equal(masked.privacy.reason,'sensitive-geometry-unverified')
    assert.ok((await sharp(masked.bytes).removeAlpha().raw().toBuffer()).every(value=>value===0))
  }
})

test('family-wide privacy scan blocks on owned popup password/title (even in strict routing) without false-blocking unowned same-PID window', async t => {
  const png = await source()
  const mainHwnd = 100n
  const ownedHwnd = 200n
  const unownedHwnd = 300n
  const pid = 4242
  let ownedHasPassword = true
  let ownedTitle = 'Owned Dialog'
  let unownedHasPassword = true
  let unownedTitle = 'SecretVault Unowned'

  const nodes = new Map<bigint, { root: bigint; rootOwner: bigint; owner: bigint; title: string }>([
    [mainHwnd, { root: mainHwnd, rootOwner: mainHwnd, owner: 0n, title: 'Main Window' }],
    [ownedHwnd, { root: ownedHwnd, rootOwner: mainHwnd, owner: mainHwnd, title: ownedTitle }],
    [unownedHwnd, { root: unownedHwnd, rootOwner: unownedHwnd, owner: 0n, title: unownedTitle }],
  ])

  const identity: IdentityPort = {
    assertInteractive() {},
    process: () => ({ birth: 'b1', image: 'fixture.exe' }),
    window: () => ({ ...bounds, foreground: String(mainHwnd) }),
    windowShellInfo: () => ({ shellDesktop: false, className: 'Fixture' }),
    rawTopLevelCount: () => 3,
    acquireLease: () => () => {},
    movePointer() {},
    enumVisibleTopLevel: () => [
      { windowId: mainHwnd, pid, title: 'Main Window', bounds, zOrder: 2, hasOwner: false, isToolWindow: false, enabled: true },
      { windowId: ownedHwnd, pid, title: ownedTitle, bounds, zOrder: 1, hasOwner: true, isToolWindow: false, enabled: true },
      { windowId: unownedHwnd, pid, title: unownedTitle, bounds, zOrder: 0, hasOwner: false, isToolWindow: false, enabled: true },
    ],
    windowFamilyInfo: (id: string) => {
      const n = nodes.get(BigInt(id))
      if (!n) return undefined
      return {
        alive: true, visible: true, enabled: true, pid,
        root: n.root, rootOwner: n.rootOwner, owner: n.owner, enabledPopup: 0n,
        bounds: [-100, 50, 0, 150] as const,
      }
    },
  }
  const driver: DriverPort = {
    listWindows: async () => ({
      windows: [{ windowId: mainHwnd, pid, title: 'Main Window', appName: 'Fixture', bounds, isOnScreen: true }],
    }),
    getWindowState: async () => ({
      pid, windowId: mainHwnd, screenshotFrameValid: true, windowBounds: bounds,
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64') }],
      treeMarkdown: 'Button "OK"',
    }),
    getDesktopState: async () => ({ isError: false, text: '', rawJson: '{}', images: [] }),
    callTool: async () => ({ isError: false, text: 'ok', rawJson: '{}', images: [] }),
    shutdown: async () => {},
  }
  const scanner = async (hwndStr: string): Promise<PrivacyScan> => {
    const hwnd = BigInt(hwndStr)
    if (hwnd === ownedHwnd) {
      return {
        complete: true,
        windowTitle: ownedTitle,
        passwordRegions: ownedHasPassword ? [{ x: -90, y: 60, width: 30, height: 20 }] : [],
      }
    }
    if (hwnd === unownedHwnd) {
      return {
        complete: true,
        windowTitle: unownedTitle,
        passwordRegions: unownedHasPassword ? [{ x: -90, y: 60, width: 30, height: 20 }] : [],
      }
    }
    return { complete: true, windowTitle: 'Main Window', passwordRegions: [] }
  }

  // Even with childWindowRouting: 'strict', C-5 family privacy scan still covers owned popups.
  const runtime = new NativeRuntime(
    { frameAgeMs: 60000, maxDimension: 320, imageBytes: 100000, childWindowRouting: 'strict', privacy: { windowTitleBlacklist: ['secretvault'] } },
    identity, () => driver, undefined, true, undefined, scanner,
  )
  t.after(() => runtime.pause(true))
  await runtime.enable()
  const windows = await runtime.listWindows()
  const main = windows.find(w => w.title === 'Main Window')!
  await runtime.select(main.id, false)

  // 1. Owned popup has password -> blocked
  const blockedPwd = await runtime.capture()
  assert.equal(blockedPwd.privacy?.status, 'blocked')
  assert.ok((blockedPwd.privacy?.passwordRegions ?? 0) >= 1)

  // 2. Owned popup password cleared, but title hits blacklist -> blocked
  ownedHasPassword = false
  ownedTitle = 'SecretVault Owned'
  const blockedTitle = await runtime.capture()
  assert.equal(blockedTitle.privacy?.status, 'blocked')
  assert.equal(blockedTitle.privacy?.reason, 'private-window-title')

  // 3. Owned popup is clean; unowned same-PID window still has password & blacklisted title -> main frame is clear!
  ownedTitle = 'Clean Owned'
  const clearFrame = await runtime.capture()
  assert.equal(clearFrame.privacy?.status, 'clear')
  assert.equal(clearFrame.privacy?.passwordRegions, 0)
  assert.equal(clearFrame.privacy?.titleMatched, false)
})

test('scanResultSchema accepts uncapturedTargets and target provenance fields', () => {
  const parsed = scanResultSchema.parse({
    complete: true,
    windowTitle: 'Main',
    ownedPopupTargets: 1,
    passwordRegions: [],
    targets: [{ name: 'MainBtn', controlType: 'Button', bounds: { x: 10, y: 10, width: 40, height: 20 }, enabled: true }],
    uncapturedTargets: [{
      name: 'PopupBtn', controlType: 'Button', bounds: { x: 200, y: 200, width: 50, height: 24 },
      enabled: true, sourceHwnd: '12345', uncaptured: true,
    }],
  })
  assert.equal(parsed.uncapturedTargets?.length, 1)
  assert.equal(parsed.uncapturedTargets?.[0].sourceHwnd, '12345')
})

test('scanPasswordRegions inspects real Win32 fixture owned dialog password box', { skip: !hasInteractiveWindowsDesktop }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-privacy-fx-'))
  const exePath = join(dir, 'dsh-desktop-fixture.exe')
  const statePath = join(dir, 'fixture-state.json')
  let child: ReturnType<typeof spawn> | undefined
  let closed: Promise<unknown> | undefined
  t.after(async () => {
    if (child && child.exitCode === null) child.kill()
    await closed?.catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  await copyFile(resolve('tests/fixtures/dsh-desktop-fixture.exe'), exePath)
  child = spawn(exePath, [], {
    cwd: dir,
    env: { ...process.env, DSH_VD_FIXTURE_MODE: 'multi-window', DSH_VD_FIXTURE_DIALOG_PASSWORD: '1' },
    stdio: 'ignore',
  })
  closed = once(child, 'close')
  const waitState = async (pred: (s: any) => boolean) => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      try {
        const s = JSON.parse((await readFile(statePath, 'utf8')).replace(/^\uFEFF/, ''))
        if (pred(s)) return s
      } catch {}
      await new Promise(r => setTimeout(r, 40))
    }
    throw new Error('Timed out waiting for fixture state')
  }
  const initial = await waitState(s => s.mainHwnd > 0)
  await writeFile(join(dir, 'fixture-command.json'), JSON.stringify({ pid: initial.pid, token: randomUUID(), action: 'open-owned-dialog' }), 'utf8')
  const withDialog = await waitState(s => s.ownedDialogOpen && s.ownedDialogHwnd > 0 && s.ownedDialogHasPassword)
  const dialogScan = await scanPasswordRegions(String(withDialog.ownedDialogHwnd), withDialog.pid)
  assert.equal(dialogScan.complete, true)
  assert.ok(dialogScan.passwordRegions.length >= 1, 'real Win32 owned dialog password box must be detected')
})
